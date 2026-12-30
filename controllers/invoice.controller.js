import mongoose from "mongoose";
import path from "path";
import ejs from "ejs";
import fs from "fs";
import puppeteer from "puppeteer";
import nodemailer from "nodemailer";
import { getExchangeRate } from "../services/currencyService.js";
import { getTenantModels } from "../models/tenant/index.js";
import { notifyUser } from "../realtime/socket.js";
import InvoiceLegacy from "../models/invoice.model.js";
import SettingsLegacy from "../models/Settings.js";
import { sendEmailWithAttachments } from "../utils/gmailService.js";
import { sendNotification, sendNotificationToAdmins } from "../services/notificationService.js";
import { hasRolePermission } from "../middlewares/auth.middleware.js";
import { resolveInvoiceType } from "../utils/invoiceType.js";
import DocumentAssignmentLegacy from "../models/schemas/documentAssignmentSchema.js";
import { propagateClientDetails, invoiceToDealFields, invoiceDealIds } from "../services/dealContactSync.service.js";
// Sales Incentives module — auto-creates / cancels incentives on paid-status changes (never throws)
import { onInvoiceStatusChange, onInvoicesDeleted } from "../services/incentive.service.js";
// Team managers: see their team's invoices (same rule as deals), change only their own
import { isTeamInvoiceUser, teamInvoiceFilter, markReadOnly, viewDenied, changeDenied } from "../services/invoiceAccess.service.js";
// Activity log: who edited / emailed / deleted an invoice (kept after a delete, never throws)
import { logInvoiceEdit, logInvoiceEmail, logInvoiceDeletes, invoiceActivityLog } from "../services/invoiceLog.service.js";

// Push client details typed on an invoice to its deal(s) and every invoice/proposal of
// that deal. Never fails the invoice request — errors are only logged.
const syncInvoiceClientToDeals = async (req, items, changes) => {
  if (!changes || !Object.values(changes).some((v) => v !== undefined)) return;
  for (const dealId of invoiceDealIds(items)) {
    try { await propagateClientDetails(req, dealId, changes); }
    catch (err) { console.error("Invoice client-details sync failed:", err); }
  }
};

const getInvoice = (req) => req.tenantDB ? getTenantModels(req.tenantDB).Invoice : InvoiceLegacy;

// Move a deleted invoice's Document Hub assignments to the Recycle Bin so they don't stay active as orphans
const softDeleteInvoiceAssignments = async (req, invoiceIds) => {
  if (!req.tenantDB) return;
  const { DocumentAssignment } = getTenantModels(req.tenantDB);
  await DocumentAssignment.updateMany(
    { sourceType: "Invoice", sourceId: { $in: invoiceIds }, deletedAt: null },
    { $set: { deletedAt: new Date() } }
  );
};

// Statuses where an invoice is considered (at least partly) paid and tracks amountPaid
const PAID_FAMILY = ["paid", "partially_paid"];

// "Send to Email" To / CC: an array or "a@x.com, b@y.com" → clean list, no repeats
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const emailList = (v) => {
  const all = (Array.isArray(v) ? v : String(v || "").split(/[,;\s]+/)).map(e => String(e || "").trim()).filter(Boolean);
  const seen = new Set();
  return all.filter(e => { const k = e.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
};

// Invoice PDFs use the Message Template Logo from Settings, same as proposals
// and email campaigns — the Company Logo is only a fallback when none is set.
const getInvoiceLogoDataURI = (settings) => {
  const logoRelativePath = settings?.invoiceLogo || settings?.logo;
  if (!logoRelativePath) return "";
  const logoPath = path.join(process.cwd(), logoRelativePath);
  if (!fs.existsSync(logoPath)) return "";
  const ext = path.extname(logoPath).substring(1).toLowerCase();
  // "image/svg" / "image/jpg" aren't real MIME types — the browser drops the image
  const mime = { svg: "svg+xml", jpg: "jpeg" }[ext] || ext;
  const base64 = fs.readFileSync(logoPath, { encoding: "base64" });
  return `data:image/${mime};base64,${base64}`;
};

// Sequential invoice numbers built from Settings > Business Details:
// invoicePrefix ("TZI-") + running number starting at invoiceStartNumber ("0001").
// The digit count of the start number sets the zero-padding. The counter lives in
// its own "counters" collection (one per prefix), so old random-numbered invoices
// don't affect it. Changing the start number restarts the sequence from it.
// $inc is atomic, so simultaneous invoices never share a number; a number that is
// already taken (e.g. by an older invoice) is skipped.
const getNextInvoiceNumber = async (Invoice, settings) => {
  const prefix = settings?.invoicePrefix ?? "TZI-";
  const startStr = /^\d{1,9}$/.test(String(settings?.invoiceStartNumber || "").trim())
    ? String(settings.invoiceStartNumber).trim() : "0001";
  const start = parseInt(startStr, 10);
  const width = startStr.length;
  const counters = Invoice.db.collection("counters");
  const key = `invoiceNumber:${prefix}`;

  // (Re)start the sequence when the counter is new or the start number was changed
  try {
    await counters.updateOne(
      { _id: key, start: { $ne: start } },
      { $set: { seq: start - 1, start } },
      { upsert: true }
    );
  } catch (err) {
    if (err?.code !== 11000) throw err; // counter already set to this start by a parallel request
  }

  for (let attempt = 0; attempt < 1000; attempt++) {
    const res = await counters.findOneAndUpdate(
      { _id: key }, { $inc: { seq: 1 } }, { returnDocument: "after" }
    );
    const seq = (res?.value ?? res)?.seq;
    const number = `${prefix}${String(seq).padStart(width, "0")}`;
    if (!(await Invoice.exists({ invoicenumber: number }))) return number;
  }
  throw new Error("Could not allocate a unique invoice number");
};

let browserInstance = null;
const getBrowser = async () => {
  if (!browserInstance || !browserInstance.isConnected()) {
    const launchOptions = {
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
    };

    // Auto-detect system Chrome, Edge, or Brave on Windows/Linux/Mac
    const candidatePaths = [
      process.env.PUPPETEER_EXECUTABLE_PATH,
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : null,
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Microsoft\\Edge\\Application\\msedge.exe` : null,
      "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
    ].filter(Boolean);

    for (const exePath of candidatePaths) {
      if (fs.existsSync(exePath)) {
        launchOptions.executablePath = exePath;
        break;
      }
    }

   

    browserInstance = await puppeteer.launch(launchOptions);
  }
  return browserInstance;
};

export default {
  createInvoice: async (req, res) => {
    try {
      // Access is enforced on the route by requirePermission("create_invoice").
      const Invoice = getInvoice(req);
      let {
        items, tax = 0, taxType = "percentage", discountValue = 0, discountType = "percentage",
        currency = "USD", assignTo, dueDate, status = "unpaid", paymentReceivedNow,
        preferredCurrency, preferredCurrencyValue, ...rest
      } = req.body;
      if (!items || items.length === 0) return res.status(400).json({ error: "Invoice must contain at least one item" });

      tax = Number(tax) || 0; discountValue = Number(discountValue) || 0;
      const formattedItems = items.map(item => {
        const qty = Number(item.quantity) || 1;
        const prc = Number(item.price) || 0;
        const amt = Number(item.amount) || (prc * qty);
        return {
          deal: item.deal,
          catalogItem: item.catalogItem || null,
          name: item.name || "",
          sku: item.sku || "",
          type: item.type || "Product",
          categoryName: item.categoryName || "",
          description: item.description || "",
          billingUnit: item.billingUnit || "unit",
          hsnSac: item.hsnSac || "",
          price: prc,
          quantity: qty,
          taxRate: Number(item.taxRate) || 0,
          discount: Number(item.discount) || 0,
          amount: Number(amt.toFixed(2)),
        };
      });
      const subtotal = formattedItems.reduce((acc, item) => acc + (Number(item.price) || 0) * (Number(item.quantity) || 1), 0);
      // Discount is applied first (on the raw subtotal), then tax is computed on what's left —
      // matches the frontend invoice form and updateInvoice below.
      const discount = discountType === "percentage" ? (subtotal * discountValue) / 100 : discountValue;
      const discountedSubtotal = subtotal - discount;
      const taxAmount = taxType === "percentage" ? (discountedSubtotal * tax) / 100 : tax;
      let total = discountedSubtotal + taxAmount;
      if (total < 0) total = 0;

      const invoiceFields = { items: formattedItems, subtotal, tax, taxType, taxAmount, discountValue, discountType, discount, total, currency, assignTo, dueDate, status, createdBy: req.user._id, ...rest };
      invoiceFields.invoiceType = resolveInvoiceType(rest.invoiceType, status);

      if (PAID_FAMILY.includes(status)) {
        const payment = Math.min(Math.max(Number(paymentReceivedNow) || 0, 0), total);
        invoiceFields.amountPaid = Number(payment.toFixed(2));
        if (preferredCurrency) invoiceFields.preferredCurrency = preferredCurrency;
        if (preferredCurrencyValue != null) invoiceFields.preferredCurrencyValue = parseFloat(preferredCurrencyValue);

        if (status === "paid") {
          const exchangeRate = await getExchangeRate(currency);
          invoiceFields.paidAt = new Date();
          invoiceFields.exchangeRate = exchangeRate;
          invoiceFields.inrAmount = invoiceFields.amountPaid * exchangeRate;
        }
      }

      invoiceFields.statusHistory = [
        { status, amountPaid: invoiceFields.amountPaid || 0, changedAt: new Date(), changedBy: req.user._id },
      ];

      const SettingsModel = req.tenantDB ? getTenantModels(req.tenantDB).Settings : SettingsLegacy;
      const numberingSettings = await SettingsModel.findOne().select("invoicePrefix invoiceStartNumber").lean();
      invoiceFields.invoicenumber = await getNextInvoiceNumber(Invoice, numberingSettings);
      const newInvoice = new Invoice(invoiceFields);
      await newInvoice.save();
      await syncInvoiceClientToDeals(req, newInvoice.items, invoiceToDealFields(newInvoice));
      await onInvoiceStatusChange(req, newInvoice, null); // created straight as paid → incentive
      res.status(201).json({ message: "Invoice created successfully", invoice: newInvoice });
      notifyUser(String(req.user._id), "invoice_updated", { invoiceId: String(newInvoice._id), action: "created" });

      try {
        if (assignTo) {
          await sendNotification(assignTo, `Invoice #${newInvoice.invoicenumber} created and assigned to you`, "invoice",
            { invoiceId: String(newInvoice._id), event: "created" }, { title: "Invoice Assigned" }, req.tenantDB);
        }
        await sendNotificationToAdmins(`Invoice #${newInvoice.invoicenumber} was created`, "invoice",
          { invoiceId: String(newInvoice._id), event: "created" }, { title: "Invoice Created" },
          [req.user._id], req.tenantDB);
      } catch (notifyErr) {
        console.error("invoice created notification error:", notifyErr);
      }
    } catch (error) {
      console.error("Error creating invoice:", error);
      res.status(500).json({ error: error.message || "Internal server error" });
    }
  },

  getInvoiceById: async (req, res) => {
    try {
      const Invoice = getInvoice(req);
      const denied = await viewDenied(req, Invoice, req.params.id);
      if (denied) return res.status(denied.status).json({ message: denied.message, error: denied.message });
      const invoice = await Invoice.findById(req.params.id)
        .populate("assignTo", "firstName lastName email")
        .populate("items.deal", "dealName value stage companyName email address country phoneNumber")
        .populate("statusHistory.changedBy", "firstName lastName"); // "who" in the Activity tab
      if (!invoice) return res.status(404).json({ message: "Invoice not found" });
      const shown = markReadOnly(req, invoice);
      // Edits, emails (each send) with who did them — for the Activity tab
      const activityLog = await invoiceActivityLog(req, invoice._id);
      res.status(200).json({ ...(shown.toJSON ? shown.toJSON() : shown), activityLog });
    } catch (error) { res.status(500).json({ error: error.message }); }
  },

  getAllInvoices: async (req, res) => {
    try {
      if (!req.user) return res.status(401).json({ error: "Unauthorized: No user found" });
      const Invoice = getInvoice(req);
      const roleName = req.user.role?.name?.toLowerCase();
      const filter = {};
      // Only applied when a caller actually asks for a range (the dashboard
      // does) — callers that fetch without start/end, like the Invoices page,
      // keep getting every invoice exactly as before.
      const { start, end } = req.query;
      if (start && end) {
        filter.createdAt = { $gte: new Date(start), $lte: new Date(end + "T23:59:59.999Z") };
      }
      // Admin and roles with "View All Invoices" see everything; any other
      // role (route already requires "invoices") sees invoices assigned to or
      // created by them. Team managers also see their team's.
      if (isTeamInvoiceUser(req)) Object.assign(filter, await teamInvoiceFilter(req));
      else if (!hasRolePermission(req, "invoices_view_all"))
        filter.$or = [{ assignTo: req.user._id }, { createdBy: req.user._id }];

      const invoices = await Invoice.find(filter)
        .populate("assignTo", "firstName lastName email")
        .populate("items.deal", "dealName value stage companyName")
        .sort({ createdAt: -1 });
      // "Created By" column: a name next to createdBy (createdBy itself stays the plain id)
      const User = req.tenantDB ? getTenantModels(req.tenantDB).User : null;
      const creatorIds = [...new Set(invoices.map(i => String(i.createdBy || "")).filter(Boolean))];
      const creators = User && creatorIds.length ? await User.find({ _id: { $in: creatorIds } }).select("firstName lastName").lean() : [];
      const creatorName = new Map(creators.map(u => [String(u._id), `${u.firstName || ""} ${u.lastName || ""}`.trim()]));
      const shown = markReadOnly(req, invoices).map(inv => {
        const o = inv.toJSON ? inv.toJSON() : inv;
        return { ...o, createdByName: creatorName.get(String(o.createdBy || "")) || "" };
      });
      res.status(200).json(shown);
    } catch (error) {
      console.error("Error fetching invoices:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  },

  updateInvoice: async (req, res) => {
    try {
      const Invoice = getInvoice(req);
      const denied = await changeDenied(req, Invoice, req.params.id);
      if (denied) return res.status(denied.status).json({ message: denied.message, error: denied.message });
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ message: "Invoice not found" });

      let { items, tax = 0, discount = 0, discountType = "fixed", discountValue = 0, taxType = "fixed", price, status, paymentReceivedNow, ...rest } = req.body;
      let subtotal = 0, finalDiscount = 0, taxAmount = 0, finalTotal = 0;

      if (items && items.length > 0) {
        items = items.map(item => {
          const qty = Number(item.quantity) || 1;
          const prc = Number(item.price) || 0;
          const amt = Number(item.amount) || (prc * qty);
          return {
            ...item,
            deal: item.deal || rest.deal || invoice.items?.[0]?.deal,
            catalogItem: item.catalogItem || null,
            name: item.name || "",
            sku: item.sku || "",
            type: item.type || "Product",
            categoryName: item.categoryName || "",
            description: item.description || "",
            billingUnit: item.billingUnit || "unit",
            hsnSac: item.hsnSac || "",
            price: prc,
            quantity: qty,
            taxRate: Number(item.taxRate) || 0,
            discount: Number(item.discount) || 0,
            amount: Number(amt.toFixed(2)),
          };
        });
        subtotal = items.reduce((s, i) => s + Number(i.amount), 0);
      } else if (price) {
        subtotal = Number(price) || 0;
        items = [{ deal: rest.deal || invoice.items?.[0]?.deal, price: subtotal, amount: subtotal, quantity: 1 }];
      } else {
        subtotal = invoice.subtotal || 0;
      }

      finalDiscount = discountType === "percentage" ? (subtotal * discountValue) / 100 : (Number(discountValue) || Number(discount) || 0);
      if (finalDiscount > subtotal) finalDiscount = subtotal;
      const discountedSubtotal = subtotal - finalDiscount;
      taxAmount = taxType === "percentage" ? (discountedSubtotal * tax) / 100 : (Number(tax) || 0);
      finalTotal = Math.max(discountedSubtotal + taxAmount, 0);

      const updateData = {
        ...rest, items,
        subtotal: Number(subtotal.toFixed(2)), discount: Number(finalDiscount.toFixed(2)),
        discountValue: Number(discountValue) || Number(discount) || 0, discountType: discountType || "fixed",
        tax: Number(tax) || 0, taxType: taxType || "fixed", taxAmount: Number(taxAmount.toFixed(2)),
        total: Number(finalTotal.toFixed(2)),
        lastUpdatedBy: req.user._id,
      };

      const currentStatus = invoice.status;
      const newStatus = status || currentStatus;
      updateData.invoiceType = resolveInvoiceType(rest.invoiceType || invoice.invoiceType, newStatus);

      if (PAID_FAMILY.includes(newStatus)) {
        // Cumulative amount collected so far carries over between paid/partially_paid.
        // Switching in from unpaid starts the count fresh.
        const previousAmountPaid = PAID_FAMILY.includes(currentStatus)
          ? Number(invoice.amountPaid) || 0
          : 0;
        const payment = Number(paymentReceivedNow) || 0;
        const maxAllowed = Math.max(finalTotal - previousAmountPaid, 0);

        if (payment > maxAllowed) {
          return res.status(400).json({
            error: `Payment exceeds invoice total. Maximum you can add now: ${maxAllowed.toFixed(2)}`,
          });
        }

        const newAmountPaid = Number((previousAmountPaid + payment).toFixed(2));
        updateData.status = newStatus;
        updateData.amountPaid = newAmountPaid;

        // Frontend sends preferredCurrency/preferredCurrencyValue computed for the cumulative amount paid
        const { preferredCurrency, preferredCurrencyValue } = req.body;
        if (preferredCurrency) updateData.preferredCurrency = preferredCurrency;
        if (preferredCurrencyValue != null) updateData.preferredCurrencyValue = parseFloat(preferredCurrencyValue);

        if (newStatus === "paid" && currentStatus !== "paid") {
          const exchangeRate = await getExchangeRate(invoice.currency);
          updateData.paidAt = new Date();
          updateData.inrAmount = newAmountPaid * exchangeRate;
          updateData.exchangeRate = exchangeRate;
        }
      } else {
        updateData.status = newStatus;
        // Reset payment tracking + frozen currency when moving away from paid/partially_paid
        if (PAID_FAMILY.includes(currentStatus)) {
          updateData.amountPaid = 0;
          updateData.preferredCurrency = null;
          updateData.preferredCurrencyValue = null;
          updateData.paidAt = null;
          updateData.inrAmount = null;
          updateData.exchangeRate = null;
        }
      }

      // Log a transition whenever the status itself changed, or — since
      // partially_paid can be hit multiple times as more payments come in —
      // whenever the amount collected changed even with the status held the
      // same, so the payment journey isn't lost between two partial payments.
      const amountChanged = updateData.amountPaid !== undefined && updateData.amountPaid !== (Number(invoice.amountPaid) || 0);
      if (newStatus !== currentStatus || amountChanged) {
        updateData.$push = {
          statusHistory: {
            status: newStatus,
            amountPaid: updateData.amountPaid ?? invoice.amountPaid ?? 0,
            changedAt: new Date(),
            changedBy: req.user._id,
          },
        };
      }

      const updated = await Invoice.findByIdAndUpdate(req.params.id, updateData, { new: true, runValidators: true })
        .populate("assignTo", "firstName lastName email role")
        .populate("items.deal", "dealName value stage");

      // Only client fields the user actually changed on this invoice are synced, so an
      // older invoice saved for another reason (e.g. status) can't overwrite the deal.
      const CLIENT_FIELDS = ["clientEmail", "clientPhone", "clientName", "billingAddress", "clientState"];
      const changedClient = {};
      for (const f of CLIENT_FIELDS) {
        if (req.body[f] !== undefined && String(req.body[f] ?? "").trim() !== String(invoice[f] ?? "").trim())
          changedClient[f] = req.body[f];
      }
      if (updated && Object.keys(changedClient).length)
        await syncInvoiceClientToDeals(req, updated.items, invoiceToDealFields(changedClient));

      await logInvoiceEdit(req, invoice, updated);

      // Became paid → incentive created; left paid → incentive cancelled / flagged
      await onInvoiceStatusChange(req, updated, currentStatus);

      res.status(200).json(updated);
      try {
        notifyUser(String(req.user._id), "invoice_updated", { invoiceId: String(updated._id), action: "updated", status: updateData.status });
      } catch (notifyErr) {
        console.error("invoice_updated notify error:", notifyErr);
      }

      if (newStatus !== currentStatus) {
        try {
          const statusLabel = newStatus === "paid" ? "paid" : newStatus === "partially_paid" ? "partially paid" : "unpaid";
          const message = `Invoice #${updated.invoicenumber} marked as ${statusLabel}`;
          const meta = { invoiceId: String(updated._id), event: "status_change", status: newStatus };
          const assignedToId = updated.assignTo?._id;
          if (assignedToId) {
            await sendNotification(assignedToId, message, "invoice", meta, { title: "Invoice Payment Update" }, req.tenantDB);
          }
          await sendNotificationToAdmins(message, "invoice", meta, { title: "Invoice Payment Update" },
            assignedToId ? [assignedToId] : [], req.tenantDB);
        } catch (notifyErr) {
          console.error("invoice status change notification error:", notifyErr);
        }
      }
    } catch (error) {
      console.error("Error updating invoice:", error);
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
    }
  },

  deleteInvoice: async (req, res) => {
    try {
      const Invoice = getInvoice(req);
      const denied = await changeDenied(req, Invoice, req.params.id);
      if (denied) return res.status(denied.status).json({ message: denied.message, error: denied.message });
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ message: "Invoice not found" });
      await logInvoiceDeletes(req, [invoice]); // before the delete: keeps its history for the deal
      await softDeleteInvoiceAssignments(req, [invoice._id]);
      await Invoice.findByIdAndDelete(req.params.id);
      await onInvoicesDeleted(req, [invoice._id]);
      res.status(200).json({ message: "Invoice deleted successfully" });
    } catch (error) { res.status(500).json({ error: error.message }); }
  },

  bulkDeleteInvoices: async (req, res) => {
    try {
      const { ids } = req.body;
      if (!ids || !Array.isArray(ids) || ids.length === 0)
        return res.status(400).json({ success: false, message: "Please provide an array of invoice IDs to delete" });
      const Invoice = getInvoice(req);
      const roleName = req.user.role?.name?.toLowerCase();
      let query = { _id: { $in: ids } };
      if (roleName !== "admin") query.assignTo = req.user._id;
      const toDelete = await Invoice.find(query);
      if (toDelete.length === 0) return res.status(404).json({ success: false, message: "No invoices found to delete" });
      await logInvoiceDeletes(req, toDelete); // before the delete: keeps their history for the deals
      await softDeleteInvoiceAssignments(req, toDelete.map((inv) => inv._id));
      const result = await Invoice.deleteMany(query);
      await onInvoicesDeleted(req, toDelete.map((inv) => inv._id));
      res.status(200).json({ success: true, message: `${result.deletedCount} invoice(s) deleted successfully`, deletedCount: result.deletedCount });
    } catch (error) {
      console.error("Bulk delete invoices error:", error);
      res.status(500).json({ success: false, message: "Failed to delete invoices", error: error.message });
    }
  },

  generateInvoicePDF: async (req, res) => {
    try {
      const invoiceId = req.params.id;
      if (!mongoose.Types.ObjectId.isValid(invoiceId)) return res.status(400).json({ error: "Invalid invoice ID" });
      const Invoice = getInvoice(req);
      const denied = await viewDenied(req, Invoice, invoiceId);
      if (denied) return res.status(denied.status).json({ message: denied.message, error: denied.message });
      const invoice = await Invoice.findById(invoiceId)
        .populate("assignTo", "firstName lastName email")
        .populate("items.deal", "dealName value stage email companyName address country phoneNumber");
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });

      const Settings = req.tenantDB ? getTenantModels(req.tenantDB).Settings : SettingsLegacy;
      const settings = await Settings.findOne();

      const logoDataURI = getInvoiceLogoDataURI(settings);

      const templatePath = path.join(process.cwd(), "views", "invoiceTemplate.ejs");
      if (!fs.existsSync(templatePath)) return res.status(500).json({ error: "Template file not found" });

      const templateData = await ejs.renderFile(templatePath, { invoice, logoDataURI, settings }, { async: true });
      const browser = await getBrowser();
      const page = await browser.newPage();
      await page.setContent(templateData, { waitUntil: "networkidle0" });
      // Puppeteer's page.pdf() returns a plain Uint8Array, not a Node Buffer —
      // Buffer.from(...) is required here so downstream .toString("base64")
      // actually base64-encodes the bytes instead of silently ignoring the
      // encoding argument and stringifying as comma-separated decimal values.
      const pdfBuffer = Buffer.from(await page.pdf({ format: "A4", margin: { top: "20mm", right: "10mm", bottom: "20mm", left: "10mm" }, printBackground: true }));
      await page.close();

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename=Invoice_${invoice.invoicenumber || invoice._id}.pdf`);
      res.setHeader("Content-Length", pdfBuffer.length);
      return res.end(pdfBuffer);
    } catch (error) {
      console.error("Error generating PDF:", error);
      res.status(500).json({ error: "Failed to generate PDF", details: error.message });
    }
  },

  // View-only preview: the same invoice template as the PDF, sent as one PNG
  // picture (A4 width, page margins kept) instead of a PDF file. Used by every
  // role that can view the invoice — sales persons and managers have no PDF
  // download, so this is how they see it.
  previewInvoiceImage: async (req, res) => {
    let page;
    try {
      const invoiceId = req.params.id;
      if (!mongoose.Types.ObjectId.isValid(invoiceId)) return res.status(400).json({ error: "Invalid invoice ID" });
      const Invoice = getInvoice(req);
      const denied = await viewDenied(req, Invoice, invoiceId);
      if (denied) return res.status(denied.status).json({ message: denied.message, error: denied.message });
      const invoice = await Invoice.findById(invoiceId)
        .populate("assignTo", "firstName lastName email")
        .populate("items.deal", "dealName value stage email companyName address country phoneNumber");
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });

      const Settings = req.tenantDB ? getTenantModels(req.tenantDB).Settings : SettingsLegacy;
      const settings = await Settings.findOne();
      const logoDataURI = getInvoiceLogoDataURI(settings);

      const templatePath = path.join(process.cwd(), "views", "invoiceTemplate.ejs");
      if (!fs.existsSync(templatePath)) return res.status(500).json({ error: "Template file not found" });

      const templateData = await ejs.renderFile(templatePath, { invoice, logoDataURI, settings }, { async: true });
      const browser = await getBrowser();
      page = await browser.newPage();
      // 210mm at 96dpi ≈ 794px; scale 1.5 keeps the text sharp when zoomed
      await page.setViewport({ width: 794, height: 1123, deviceScaleFactor: 1.5 });
      await page.emulateMediaType("print");
      await page.setContent(templateData, { waitUntil: "networkidle0" });
      // Same page margins as the PDF (20mm top/bottom, 10mm left/right)
      await page.addStyleTag({ content: "html{background:#fff}body{margin:0!important;padding:20mm 10mm!important;box-sizing:border-box}" });
      const image = Buffer.from(await page.screenshot({ type: "png", fullPage: true }));

      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Length", image.length);
      return res.end(image);
    } catch (error) {
      console.error("Error generating invoice preview:", error);
      res.status(500).json({ error: "Failed to generate preview", details: error.message });
    } finally {
      if (page) await page.close().catch(() => {});
    }
  },

  sendInvoiceEmail: async (req, res) => {
    try {
      const { id } = req.params;
      const { fromEmail, toEmail, ccEmails } = req.body || {};
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid invoice ID" });
      const Invoice = getInvoice(req);
      const denied = await changeDenied(req, Invoice, id);
      if (denied) return res.status(denied.status).json({ message: denied.message, error: denied.message });
      const invoice = await Invoice.findById(id).populate("items.deal", "dealName email value stage companyName address country phoneNumber");
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });

      // The invoice's own client email (autofilled from the deal, editable) wins over the deal's
      const clientEmails = invoice.clientEmail
        ? [invoice.clientEmail]
        : (invoice.items || []).map(i => i.deal?.email).filter(Boolean);
      // To: typed in the send popup ("a@x.com, b@y.com" allowed), else the client email
      const typedTo = emailList(toEmail);
      const targetEmails = typedTo.length ? typedTo : [...new Set(clientEmails.map(e => String(e).trim()).filter(Boolean))];
      if (targetEmails.length === 0) return res.status(400).json({ error: "No client emails found in invoice deals" });
      // CC: sent with the popup (saved for next time); not sent → the saved CC
      const ccGiven = ccEmails !== undefined;
      const ccRaw = ccGiven ? emailList(ccEmails) : emailList(invoice.ccEmails);
      const bad = [...typedTo, ...ccRaw].filter(e => !EMAIL_RE.test(e));
      if (bad.length) return res.status(400).json({ error: `Not a valid email: ${bad.join(", ")}` });
      const toKeys = new Set(targetEmails.map(e => e.toLowerCase()));
      const cc = ccRaw.filter(e => !toKeys.has(e.toLowerCase()));
      if (cc.length > 20) return res.status(400).json({ error: "You can add up to 20 CC emails" });

      const Settings = req.tenantDB ? getTenantModels(req.tenantDB).Settings : SettingsLegacy;
      const settings = await Settings.findOne();

      const logoDataURI = getInvoiceLogoDataURI(settings);

      const templatePath = path.join(process.cwd(), "views", "invoiceTemplate.ejs");
      if (!fs.existsSync(templatePath)) return res.status(500).json({ error: "Invoice template not found" });
      const templateData = await ejs.renderFile(templatePath, { invoice, logoDataURI, settings }, { async: true });
      const browser = await getBrowser();
      const page = await browser.newPage();
      await page.setContent(templateData, { waitUntil: "networkidle0" });
      // See note in generateInvoicePDF above — Buffer.from(...) is required because
      // page.pdf() returns a Uint8Array, and Uint8Array#toString ignores the
      // "base64" argument entirely.
      const pdfBuffer = Buffer.from(await page.pdf({ format: "A4", margin: { top: "20mm", right: "10mm", bottom: "20mm", left: "10mm" }, printBackground: true }));
      await page.close();

      const subject = `${invoice.invoiceType || "Invoice"} #${invoice.invoicenumber || invoice._id}`;
      const message = `Hello,\n\nPlease find attached your invoice #${invoice.invoicenumber || invoice._id}.\n\nIncluded deals:\n${(invoice.items || []).map(i => `- ${i.deal?.dealName || 'Unknown Deal'}`).join("\n")}\n\nThank you!`;
      const attachmentFilename = `Invoice_${invoice.invoicenumber || invoice._id}.pdf`;

      if (settings?.invoiceSenderEmail) {
        // Tenant connected their own Gmail via OAuth — send genuinely as that account
        // through the Gmail API, no SMTP credentials involved at all.
        const attachment = {
          filename: attachmentFilename,
          content: pdfBuffer.toString("base64"),
          mimetype: "application/pdf",
          size: pdfBuffer.length,
        };
        // One email: everyone in To and CC can see each other
        await sendEmailWithAttachments(targetEmails.join(", "), subject, message, cc.join(", "), "", [attachment], [], settings.invoiceSenderEmail);
      } else {
        // No tenant Gmail connected — fall back to the shared platform mailbox
        const transporter = nodemailer.createTransport({
          service: "gmail",
          auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
        });

        const finalFromEmail = fromEmail || req.tenant?.adminEmail || process.env.EMAIL_USER;
        const fromName = settings?.companyName || req.tenant?.name || "CRM Software";

        await transporter.sendMail({
          from: `"${fromName}" <${finalFromEmail}>`,
          to: targetEmails,
          ...(cc.length ? { cc } : {}),
          subject,
          text: message,
          attachments: [{ filename: attachmentFilename, content: pdfBuffer }],
        });
      }

      invoice.emailSentAt = new Date();
      if (ccGiven) invoice.ccEmails = cc; // remembered for the next send
      await invoice.save();
      await logInvoiceEmail(req, invoice, targetEmails, cc);

      // --- NEW LOGIC: Store sent invoice in Document Hub ---
      const invoicesDir = path.join(process.cwd(), "uploads", "invoices");
      if (!fs.existsSync(invoicesDir)) fs.mkdirSync(invoicesDir, { recursive: true });
      const savedPdfPath = path.join(invoicesDir, attachmentFilename);
      fs.writeFileSync(savedPdfPath, pdfBuffer);

      const DocumentAssignment = req.tenantDB ? getTenantModels(req.tenantDB).DocumentAssignment : DocumentAssignmentLegacy;
      const docPathRelative = `/uploads/invoices/${attachmentFilename}`;

      // Check if assignment already exists (if they send it multiple times)
      let assignment = await DocumentAssignment.findOne({ sourceId: invoice._id, sourceType: "Invoice" });
      if (!assignment) {
        assignment = new DocumentAssignment({
          sourceType: "Invoice",
          sourceId: invoice._id,
          documentId: invoice._id,
          sourceName: `Invoice #${invoice.invoicenumber || invoice._id}`,
          documentName: attachmentFilename,
          documentPath: docPathRelative,
          documentType: "application/pdf",
          documentSize: pdfBuffer.length,
          assignedBy: req.user?._id || invoice.assignTo, // the person sending it
          assignedTo: invoice.assignTo || req.user?._id, // Assign to the invoice owner
          status: "Sent"
        });
      } else {
        assignment.documentId = assignment.documentId || invoice._id;
        assignment.status = "Sent";
        assignment.documentSize = pdfBuffer.length;
        assignment.documentPath = docPathRelative;
        assignment.assignedTo = invoice.assignTo || req.user?._id;
        assignment.assignedBy = req.user?._id || invoice.assignTo;
      }

      assignment.activity.push({
        action: "Sent",
        note: `Invoice sent to client on ${new Date().toLocaleString()}`,
        performedBy: req.user?._id || invoice.assignTo,
        role: req.user?.role?.name || "System"
      });
      await assignment.save();
      // -----------------------------------------------------

      res.status(200).json({ message: "Invoice email sent successfully!" });
    } catch (error) {
      console.error("Error sending invoice email:", error);
      res.status(500).json({ error: "Failed to send invoice email", details: error.message });
    }
  },

  getRecentInvoices: async (req, res) => {
    try {
      const Invoice = getInvoice(req);
      const now = new Date(); const oneMonthAgo = new Date(); oneMonthAgo.setMonth(now.getMonth() - 1);
      const invoices = await Invoice.find({ createdAt: { $gte: oneMonthAgo, $lte: now }, ...(isTeamInvoiceUser(req) ? await teamInvoiceFilter(req) : {}) })
        .sort({ createdAt: -1 }).populate("assignTo", "firstName lastName email");
      res.status(200).json(invoices);
    } catch (err) { res.status(500).json({ error: err.message }); }
  },

  getPendingInvoices: async (req, res) => {
    try {
      const Invoice = getInvoice(req);
      const invoices = await Invoice.find({ status: { $in: ["unpaid"] }, ...(isTeamInvoiceUser(req) ? await teamInvoiceFilter(req) : {}) })
        .sort({ createdAt: -1 }).limit(5).populate("assignTo", "firstName lastName email");
      res.status(200).json(invoices);
    } catch (err) { res.status(500).json({ error: err.message }); }
  },
};
