import sendEmail from "../services/email.js";
import { sendEmailWithAttachments } from "../utils/gmailService.js";
import { notifyUser } from "../realtime/socket.js";
import clientLTVController from "./clientLTVController.js";
import { getTenantModels } from "../models/tenant/index.js";
import SettingsLegacy from "../models/Settings.js";
import {
  deleteNotificationsByEntity,
  deleteAllNotificationsByEntity,
  sendNotification,
  sendNotificationToAdmins,
} from "../services/notificationService.js";
import {
  notifyLeadConvertedByAdmin,
  notifyLeadOrDealEdited,
  notifyLeadOrDealAssigned,
  notifyDealClosedWonAndArchiveTask,
  notifyDealStageChangedByAdmin,
  notifyRecordManagerAttached,
} from "../services/taskNotificationService.js";
import { hasRolePermission } from "../middlewares/auth.middleware.js";
import { handleReassignmentOptions } from "../services/taskReassignmentService.js";
import { propagateClientDetails } from "../services/dealContactSync.service.js";
import { createAssignmentRotator, buildUserMatcher, isUserActive } from "../services/leadAssignment.js";
import {
  isManagerRequest,
  scopeFilter,
  restrictFieldToVisible,
  canActOnRecord,
  isAssignableTeamMember,
  actorTitle,
  resolveRecordManager,
  removesAnyFile,
  fileDeletionEntries,
} from "../services/team.service.js";

// Deals the logged-in user may see: everything with "View All Deals" (Admin
// included), a manager's team, otherwise only their own.
const dealScope = async (req) =>
  hasRolePermission(req, "deals_view_all") ? {} : scopeFilter(req, "assignedTo");

// Admin, or a team manager acting on their team (managers act like the Admin).
const isAdminOrManager = (req) => req.user.role?.name === "Admin" || isManagerRequest(req);

// Legacy fallbacks
import DealLegacy         from "../models/deals.model.js";
import LeadLegacy         from "../models/leads.model.js";
import NotificationLegacy from "../models/notification.model.js";

const getModels = (req) => {
  if (req.tenantDB) return getTenantModels(req.tenantDB);
  return { Deal: DealLegacy, Lead: LeadLegacy, Notification: NotificationLegacy, Task: null, Target: null };
};

// Standard MDN escape so a raw search value can be dropped into a
// case-insensitive RegExp without a stray regex special character
// (e.g. "?", "(") breaking the match or throwing an invalid-regex error.
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const getSettings = (req) =>
  req.tenantDB ? getTenantModels(req.tenantDB).Settings : SettingsLegacy;

// Notify the client themselves once their deal is marked Closed Won. Uses the
// tenant's connected Gmail (Settings.invoiceSenderEmail) when available, same
// as proposals/invoices, so it doesn't send from the generic shared mailbox.
const sendClosedWonEmail = async (req, deal) => {
  if (!deal.email) return;
  try {
    const Settings = getSettings(req);
    const settings = await Settings.findOne();
    const companyName = settings?.companyName || req.tenant?.name || "CRM Software";
    const subject = `Congratulations! "${deal.dealName}" is now closed`;
    const html = `
      <div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#333;max-width:600px;margin:auto;">
        <p>Hi,</p>
        <p>We're happy to let you know that your deal <strong>${deal.dealName}</strong> has been marked as <strong>Closed Won</strong>.</p>
        <p>Thank you for choosing ${companyName}. We look forward to working with you.</p>
      </div>
    `;
    if (settings?.invoiceSenderEmail) {
      await sendEmailWithAttachments(deal.email, subject, html, "", "", [], [], settings.invoiceSenderEmail);
    } else {
      await sendEmail({ to: deal.email, subject, html });
    }
  } catch (err) {
    console.error("Closed Won email error:", err.message);
  }
};

const mapFileToAttachment = (file, uploadedBy = null) => ({
  name: file.originalname,
  path: file.path.replace(/\\/g, "/").replace(/^\/+/, ""),
  type: file.mimetype, size: file.size, uploadedAt: new Date(), uploadedBy,
});

const normalizeAttachment = (att) => {
  if (!att) return null;
  if (typeof att === "string") {
    const cleanPath = att.replace(/^\/+/, "");
    return { name: cleanPath.split("/").pop() || "file", path: cleanPath, type: "application/octet-stream", size: 0, uploadedAt: new Date() };
  }
  const norm = { _id: att._id, name: att.name || att.path?.split("/").pop() || "file",
    path: (att.path || "").replace(/^\/+/, ""), type: att.type || "application/octet-stream",
    size: att.size || 0, uploadedAt: att.uploadedAt || new Date(), uploadedBy: att.uploadedBy || null
  };
  
  if (att.isDeleted) {
    norm.isDeleted = true;
  }
  
  return norm;
};

const formatDealValue = (dealValue, currency = "INR") => {
  const numeric = Number(String(dealValue).replace(/,/g, ""));
  if (isNaN(numeric)) return "0";
  return `${new Intl.NumberFormat("en-IN").format(numeric)} ${currency}`;
};

/**
 * Validates selected catalog items against current tenant CatalogItem collection,
 * enforces active status for new items, creates snapshots, and calculates financials.
 */
const validateAndCalculateDealItems = async (req, rawItems, allowPriceOverride = false) => {
  if (!rawItems) return { items: undefined, subtotal: undefined, tax: undefined, total: undefined };
  
  let parsed = rawItems;
  if (typeof rawItems === "string") {
    try {
      parsed = JSON.parse(rawItems);
    } catch {
      parsed = [];
    }
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { items: [], subtotal: 0, tax: 0, total: 0 };
  }

  const { CatalogItem } = getModels(req);
  const validatedItems = [];
  let subtotal = 0;
  let totalTax = 0;

  for (const item of parsed) {
    const catalogItemId = item.catalogItem || item._id;
    if (!catalogItemId) {
      throw new Error("Each selected item must have a valid catalog item reference");
    }

    const catalogDoc = await CatalogItem.findById(catalogItemId);
    if (!catalogDoc) {
      throw new Error(`Catalog item with ID ${catalogItemId} not found in this tenant`);
    }

    // Only active items can be newly added/selected
    if (!catalogDoc.isActive && item.isNewSelection) {
      throw new Error(`Catalog item "${catalogDoc.name}" (${catalogDoc.sku}) is inactive and cannot be selected`);
    }

    const quantity = Math.max(Number(item.quantity) || 1, 0.01);
    
    // Check price override policy: salesperson must have permission or be Admin
    let unitPrice = catalogDoc.unitPrice;
    if (item.unitPrice !== undefined && Number(item.unitPrice) >= 0) {
      if (allowPriceOverride || req.user?.role?.name?.toLowerCase() === "admin") {
        unitPrice = Number(item.unitPrice);
      } else {
        unitPrice = catalogDoc.unitPrice; // Enforce catalog unit price if override not allowed
      }
    }

    const taxRate = item.taxRate !== undefined && Number(item.taxRate) >= 0
      ? Number(item.taxRate)
      : (catalogDoc.taxRate || 0);

    const discount = Math.max(Number(item.discount) || 0, 0);

    const itemSubtotal = unitPrice * quantity;
    const discountedSubtotal = Math.max(itemSubtotal - discount, 0);
    const itemTax = (discountedSubtotal * taxRate) / 100;
    const lineTotal = discountedSubtotal + itemTax;

    subtotal += itemSubtotal;
    totalTax += itemTax;

    validatedItems.push({
      catalogItem: catalogDoc._id,
      name: catalogDoc.name,
      sku: catalogDoc.sku,
      type: catalogDoc.type,
      category: catalogDoc.category,
      categoryName: catalogDoc.categoryName,
      description: catalogDoc.description,
      billingUnit: catalogDoc.billingUnit,
      hsnSac: catalogDoc.hsnSac,
      unitPrice,
      quantity,
      taxRate,
      discount,
      lineTotal: Number(lineTotal.toFixed(2)),
    });
  }

  const overallDiscount = Math.max(Number(req.body.discountGiven) || 0, 0);
  let total = subtotal + totalTax;
  if (overallDiscount > 0) {
    total = total - (total * overallDiscount) / 100;
  }
  total = Math.max(total, 0);

  return {
    items: validatedItems,
    subtotal: Number(subtotal.toFixed(2)),
    tax: Number(totalTax.toFixed(2)),
    total: Number(total.toFixed(2)),
  };
};

// Deal details shown in the Activity Log when they change, with the label
// users see. Stage, assignee, follow-up and attachments have their own
// history entries, so they're not repeated here.
const TRACKED_DEAL_FIELDS = [
  ["dealName", "Deal name"],
  ["value", "Deal value"],
  ["currency", "Currency"],
  ["discountGiven", "Discount"],
  ["companyName", "Company name"],
  ["clientType", "Client type"],
  ["phoneNumber", "Phone number"],
  ["alternativeNumber", "Alternative number"],
  ["email", "Email"],
  ["alternativeEmail", "Alternative email"],
  ["source", "Source"],
  ["industry", "Industry"],
  ["requirement", "Requirement"],
  ["address", "Address"],
  ["city", "City"],
  ["state", "State"],
  ["pincode", "Pincode"],
  ["country", "Country"],
  ["notes", "Notes"],
];

const toComparable = (v) => (v === undefined || v === null ? "" : String(v).trim());

// Lists { field, from, to } for every tracked field this update changes.
const collectDealDetailChanges = (oldDeal, updateFields) => {
  const changes = [];
  for (const [key, label] of TRACKED_DEAL_FIELDS) {
    if (!(key in updateFields)) continue;
    const from = toComparable(oldDeal[key]);
    const to = toComparable(updateFields[key]);
    if (from !== to) changes.push({ field: label, from, to });
  }
  if ("customFields" in updateFields) {
    const valuesOf = (fields) =>
      JSON.stringify((Array.isArray(fields) ? fields : []).map((f) => [f?.name, toComparable(f?.value)]));
    const oldCustom = typeof oldDeal.toObject === "function" ? oldDeal.toObject().customFields : oldDeal.customFields;
    if (valuesOf(oldCustom) !== valuesOf(updateFields.customFields)) {
      changes.push({ field: "Custom fields", from: "", to: "" });
    }
  }
  return changes;
};

export default {
  createDealFromLead: async (req, res) => {
    try {
      const models = getModels(req);
      const { Lead, Deal } = models;
      const lead = await Lead.findById(req.params.leadId).populate("assignTo");
      if (!lead) return res.status(404).json({ message: "Lead not found" });
      if (lead.status === "Converted") return res.status(400).json({ message: "Lead already converted" });

      lead.status = "Converted"; lead.followUpDate = null; lead.lastReminderAt = null;
      await lead.save();

      const deal = new Deal({
        leadId: lead._id,
        dealName: lead.leadName,
        assignedTo: lead.assignTo?._id,
        // The lead's attached manager keeps access to the deal it becomes.
        manager: lead.manager || null,
        ...(lead.manager && { managerHistory: [{ manager: lead.manager, changedBy: req.user._id, changedAt: new Date() }] }),
        stage: "Qualification",
        value: "0",
        destination: lead.destination || "",
        duration: lead.duration || "",
        clientType: lead.clientType || null,
      });
      await deal.save();

      if (isAdminOrManager(req)) {
        notifyLeadConvertedByAdmin(models, { lead, deal, actorId: req.user._id }).catch((err) => console.error("notifyLeadConvertedByAdmin error:", err));
      }

      res.status(200).json({ message: "Lead converted to deal", deal });
    } catch (err) { res.status(500).json({ message: err.message }); }
  },

  createManualDeal: async (req, res) => {
    try {
      const models = getModels(req);
      const { Deal, Notification } = models;
      const tDB = req.tenantDB || null;
      const {
        dealName, assignTo, dealValue, currency, stage, notes, phoneNumber, email,
        alternativeNumber, alternativeEmail,
        source, companyName, companyId, industry, requirement, address, city, state, pincode, country,
        latitude, longitude,
        followUpDate, followUpComment, lossReason, lossNotes, clientType,
        preferredCurrency, preferredCurrencyValue, customFields,
        items, discountGiven,
      } = req.body;

      if (!dealName || !phoneNumber || !companyName)
        return res.status(400).json({ message: "dealName, phoneNumber & companyName are required" });

      // Team managers have no deals of their own — the deal must go to one of
      // their (active) team members.
      if (isManagerRequest(req) && (!assignTo || !(await isAssignableTeamMember(req, assignTo))))
        return res.status(400).json({ message: "Please assign this deal to one of your active team members" });

      // Deal manager (a team manager attached to just this deal) — Admin only.
      let dealManager = null;
      if (req.user.role?.name === "Admin") {
        const picked = await resolveRecordManager(models.User || req.user.constructor, req.body.manager);
        if (picked.error) return res.status(400).json({ message: picked.error });
        dealManager = picked.value || null;
      }

      let parsedCustomFields = [];
      if (customFields) {
        try { parsedCustomFields = JSON.parse(customFields); } catch { parsedCustomFields = []; }
      }

      // Calculate catalog items if provided
      const calculated = await validateAndCalculateDealItems(req, items);
      let calculatedValue = dealValue;
      if (calculated.items && calculated.items.length > 0) {
        calculatedValue = calculated.total;
      }

      const allowedStages = ["Qualification","Proposal Sent-Negotiation","Invoice Sent","Closed Won","Closed Lost"];
      const dealStage = stage && allowedStages.includes(stage) ? stage : "Qualification";
      const formattedValue = calculatedValue !== undefined && calculatedValue !== null && String(calculatedValue).trim() !== ""
        ? formatDealValue(calculatedValue, currency || "INR")
        : "0";

      let parsedFollowUpDate = null;
      let followUpHistory   = [];
      if (followUpDate) {
        parsedFollowUpDate = new Date(followUpDate);
        if (isNaN(parsedFollowUpDate.getTime())) return res.status(400).json({ message: "Invalid follow-up date format" });
        followUpHistory = [{ date: new Date(), followUpDate: parsedFollowUpDate, followUpComment: followUpComment || "", changedBy: req.user._id, action: "Created" }];
      }

      const attachments = (req.files?.attachments || []).map((f) => mapFileToAttachment(f, req.user._id));
      const images = (req.files?.images || []).map((f) => mapFileToAttachment(f, req.user._id));
      const deal = new Deal({
        dealName,
        // Manual deals never use the automatic rotation: the Admin picks the
        // assignee (empty = the Admin keeps it), a Sales-type creator's form
        // sends themselves.
        assignedTo: assignTo || req.user._id,
        manager: dealManager,
        ...(dealManager && { managerHistory: [{ manager: dealManager, changedBy: req.user._id, changedAt: new Date() }] }),
        value: formattedValue,
        currency: currency || "INR",
        stage: dealStage,
        discountGiven: Number(discountGiven) || 0,
        subtotal: calculated.subtotal !== undefined ? calculated.subtotal : 0,
        tax: calculated.tax !== undefined ? calculated.tax : 0,
        items: calculated.items || [],
        notes: notes || "",
        ...(notes && notes.trim() !== "" && { notesUpdatedBy: req.user._id, notesUpdatedAt: new Date() }),
        phoneNumber,
        email: email || "",
        alternativeNumber: alternativeNumber || "",
        alternativeEmail: alternativeEmail || "",
        source: source || "",
        companyName: companyName || "",
        companyId: companyId || null,
        industry: industry || "",
        requirement: requirement || "",
        address: address || "",
        city: city || "",
        state: state || "",
        pincode: pincode || "",
        country: country || "",
        latitude: latitude ? parseFloat(latitude) : null,
        longitude: longitude ? parseFloat(longitude) : null,
        clientType: clientType || null,
        preferredCurrency: preferredCurrency || null,
        preferredCurrencyValue: preferredCurrencyValue ? parseFloat(preferredCurrencyValue) : null,
        followUpDate: parsedFollowUpDate,
        followUpComment: followUpComment || "",
        followUpHistory,
        lossReason: lossReason || "",
        lossNotes: lossNotes || "",
        attachments,
        images,
        customFields: parsedCustomFields,
        // Record the starting stage so the journey view isn't missing steps
        // when a deal is created directly at a later stage (e.g. Closed Won).
        stageHistory: [{ stage: dealStage, movedAt: new Date(), movedBy: req.user._id }],
        ...(dealStage === "Closed Won" && { wonAt: new Date(), wonBy: req.user._id }),
        ...(dealStage === "Closed Lost" && { stageLostAt: "Qualification", lostDate: new Date() }),
      });
      await deal.save();

      if (dealManager) {
        notifyRecordManagerAttached(models, { itemType: "deal", item: deal, managerId: dealManager, actorId: req.user._id })
          .catch((err) => console.error("Deal manager notification error:", err));
      }

      if (assignTo && isAdminOrManager(req) && String(assignTo) !== String(req.user._id)) {
        const adminName = `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || "Admin";
        const byTitle = actorTitle(req.user);
        Notification.create({
          userId: assignTo,
          createdBy: req.user._id,
          type: "task",
          title: `New Deal Assigned by ${byTitle}`,
          message: `${byTitle} assigned you a new deal: "${deal.dealName}"`,
          text: `${byTitle} assigned you a new deal: "${deal.dealName}"`,
          referenceId: String(deal._id),
          meta: { dealAssigned: true, dealId: String(deal._id), dealName: deal.dealName, adminName },
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          read: false,
          isRead: false,
        }).catch((err) => console.error("New deal assigned notification error:", err));
      }

      if (parsedFollowUpDate) {
        if (assignTo) await sendNotification(assignTo, `Deal follow-up scheduled: ${deal.dealName}`, "followup",
          { dealId: deal._id, dealName: deal.dealName, profileImage: null }, { title: "Deal Follow-up", followUpDate: deal.followUpDate }, tDB);
        await sendNotificationToAdmins(`Deal follow-up scheduled: ${deal.dealName}`, "followup",
          { dealId: deal._id, dealName: deal.dealName, profileImage: null },
          { title: "Deal Follow-up", followUpDate: deal.followUpDate }, assignTo ? [assignTo] : [], tDB);
      }
      res.status(201).json({ message: "Manual deal created", deal });
    } catch (err) { console.error("Error creating manual deal:", err); res.status(500).json({ message: err.message }); }
  },

  getAllDeals: async (req, res) => {
    try {
      const { Deal, Task, Target } = getModels(req);
      const isAdmin = req.user.role.name === "Admin";
      let query = { ...(await dealScope(req)) };

      // Rejected deals always live on the dedicated Reject Deals page instead —
      // never in the main list, for anyone (including Admin). Closed Won deals
      // DO stay in the sales person's own list — it's their own deal, whether
      // they or Admin closed it, and there's no separate "Won Deals" page for
      // them to see it on otherwise.
      query.stage = { $nin: ["Rejected"] };

      // Trashed deals never show in the main list for anyone.
      query.trash = { $ne: true };

      const { start, end, hasAttachments, search, assignee } = req.query;
      
      if (search?.trim()) {
        const searchRegex = escapeRegex(search.trim());
        query.$and = query.$and || [];
        query.$and.push({
          $or: [
            { dealName:    { $regex: searchRegex, $options: "i" } },
            { email:       { $regex: searchRegex, $options: "i" } },
            { phoneNumber: { $regex: searchRegex, $options: "i" } },
            { companyName: { $regex: searchRegex, $options: "i" } },
            { "attachments.name": { $regex: searchRegex, $options: "i" } },
            { "images.name": { $regex: searchRegex, $options: "i" } },
          ]
        });
      }

      if (assignee && assignee !== "") {
        if (/^[0-9a-fA-F]{24}$/.test(assignee)) {
          query.assignedTo = assignee;
        } else {
          // If searching by name
          const { User } = getModels(req);
          const nameParts = assignee.split(" ").map(escapeRegex);
          const firstName = nameParts[0];
          const lastName  = nameParts.slice(1).join(" ");
          const userQuery = lastName
            ? { firstName: { $regex: firstName, $options: "i" }, lastName: { $regex: lastName, $options: "i" } }
            : { $or: [{ firstName: { $regex: firstName, $options: "i" } }, { lastName: { $regex: firstName, $options: "i" } }] };
          const users = await User.find(userQuery).select("_id");
          const userIds = users.map((u) => u._id);
          query.assignedTo = { $in: userIds };
        }
        // Never widen past what this user may see (own / team).
        if (!hasRolePermission(req, "deals_view_all") && !(await restrictFieldToVisible(req, query, "assignedTo")))
          query.assignedTo = { $in: [] };
      }

      if (hasAttachments === "true") {
        query.$and = query.$and || [];
        query.$and.push({
          $or: [
            { attachments: { $elemMatch: { isDeleted: { $ne: true } } } },
            { images: { $elemMatch: { isDeleted: { $ne: true } } } }
          ]
        });
      }
      const dealTypes = (req.query.dealType || "").split(",").map((s) => s.trim()).filter(Boolean);

      if (start && end) {
        const rangeStart = new Date(start);
        const rangeEnd = new Date(end + "T23:59:59.999Z");
        if (dealTypes.length) {
          // Custom Range search (sales "Custom Range" panel): match each
          // ticked type against its own meaningful date field — wonAt/lostDate
          // for Won/Lost, createdAt for still-open Pending deals — instead of
          // just createdAt, so e.g. a deal created weeks ago but won this week
          // still matches a "Deal Won" search for this week.
          const orConditions = [];
          if (dealTypes.includes("won")) orConditions.push({ stage: "Closed Won", wonAt: { $gte: rangeStart, $lte: rangeEnd } });
          if (dealTypes.includes("lost")) orConditions.push({ stage: "Closed Lost", lostDate: { $gte: rangeStart, $lte: rangeEnd } });
          if (dealTypes.includes("pending")) orConditions.push({ stage: { $nin: ["Closed Won", "Closed Lost", "Rejected"] }, createdAt: { $gte: rangeStart, $lte: rangeEnd } });
          query.$or = orConditions;
        } else {
          query.createdAt = { $gte: rangeStart, $lte: rangeEnd };
        }
      }

      const deals = await Deal.find(query)
        .populate("assignedTo", "firstName lastName email")
        .populate("manager", "firstName lastName email")
        .populate("rejectedBy", "firstName lastName")
        .populate({ path: "wonBy", select: "firstName lastName role", populate: { path: "role", select: "name" } })
        .populate({ path: "convertedBy", select: "firstName lastName role", populate: { path: "role", select: "name" } })
        .sort({ createdAt: -1 });

      const dealIds = deals.map(d => d._id);

      let allActiveTasks = [];
      if (Task && dealIds.length > 0) {
        allActiveTasks = await Task.find({
          status: { $ne: "Completed" },
          archived: { $ne: true },
          $or: [{ dealRefs: { $in: dealIds } }, { dealRef: { $in: dealIds } }]
        }).select("_id title dueDate dealRef dealRefs").lean();
      }

      let allActiveTargets = [];
      if (Target && dealIds.length > 0) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        allActiveTargets = await Target.find({
          endDate: { $gte: today },
          linkedDeals: { $in: dealIds }
        }).select("_id endDate linkedDeals").lean();
      }

      const dealsWithExtras = deals.map((deal) => {
        const dealObj = deal.toObject();
        
        const activeTasks = allActiveTasks.filter(t => 
          (t.dealRef && String(t.dealRef) === String(deal._id)) || 
          (t.dealRefs && t.dealRefs.some(ref => String(ref) === String(deal._id)))
        );

        const activeTargets = allActiveTargets.filter(t => 
          t.linkedDeals && t.linkedDeals.some(ref => String(ref) === String(deal._id))
        );

        return { ...dealObj, activeTasks, activeTargets };
      });

      res.status(200).json(dealsWithExtras);
    } catch (err) { console.error(err); res.status(500).json({ message: err.message }); }
  },

  getDealById: async (req, res) => {
    try {
      const { Deal } = getModels(req);
      const deal = await Deal.findById(req.params.id)
        .populate("assignedTo", "firstName lastName email")
        .populate("manager", "firstName lastName email")
        .populate("notesUpdatedBy", "firstName lastName")
        .populate("followUpHistory.changedBy", "firstName lastName email")
        .populate({ path: "leadId", populate: { path: "assignTo", select: "firstName lastName email" } })
        .populate("items.catalogItem")
        .populate("items.category", "name color icon");

      if (!deal) return res.status(404).json({ message: "Deal not found" });
      if (!hasRolePermission(req, "deals_view_all") && deal.assignedTo && !(await canActOnRecord(req, deal.assignedTo, deal.manager)))
        return res.status(403).json({ message: "Access denied: You can only view deals assigned to you" });

      res.status(200).json(deal);
    } catch (err) { console.error("Get deal by ID error:", err); res.status(500).json({ message: err.message }); }
  },

  updateStage: async (req, res) => {
    try {
      const { Deal } = getModels(req);
      const { stage } = req.body;
      const allowedStages = ["Qualification","Proposal Sent-Negotiation","Invoice Sent","Closed Won","Closed Lost"];
      if (!allowedStages.includes(stage)) return res.status(400).json({ message: "Invalid stage" });

      const deal = await Deal.findById(req.params.id).populate("assignedTo", "email");
      if (!deal) return res.status(404).json({ message: "Deal not found" });
      if (!(await canActOnRecord(req, deal.assignedTo, deal.manager)))
        return res.status(403).json({ message: "Access denied: You can only update deals assigned to you" });

      // Closed Won deals keep their stage; only their other details are editable.
      if (deal.stage === "Closed Won" && stage !== "Closed Won")
        return res.status(403).json({ message: "The stage of a Closed Won deal cannot be changed." });

      const previousStage = deal.stage;
      deal.stage = stage;
      if (stage === "Closed Lost" && previousStage !== "Closed Lost") {
        deal.stageLostAt = previousStage;
        deal.lostDate = new Date();
      } else if (stage !== "Closed Lost" && previousStage === "Closed Lost") {
        deal.stageLostAt = null;
        deal.lostDate = null;
      }
      if (!deal.stageHistory) deal.stageHistory = [];
      // Always record stage moves for full journey tracking (admin + salesperson)
      deal.stageHistory.push({ stage, movedAt: new Date(), movedBy: req.user._id });

      if (stage === "Closed Won" && previousStage !== "Closed Won") {
        deal.wonAt = new Date();
        deal.wonBy = req.user._id;
      } else if (previousStage === "Closed Won" && stage !== "Closed Won") {
        deal.wonAt = null;
        deal.wonBy = null;
      }

      await deal.save();

      const isAdmin = isAdminOrManager(req);

      if (stage === "Closed Won" && previousStage !== "Closed Won" && deal.companyName?.trim())
        clientLTVController.calculateClientCLV(deal.companyName).catch(err => console.error("Background CLV recalculation error:", err));

      if (stage === "Closed Won" && previousStage !== "Closed Won") {
        notifyDealClosedWonAndArchiveTask(getModels(req), { deal, actorId: req.user._id, isAdminActor: isAdmin })
          .catch(err => console.error("notifyDealClosedWonAndArchiveTask error:", err));
        sendClosedWonEmail(req, deal).catch(err => console.error("sendClosedWonEmail error:", err));
      }

      // Notify admins + the assigned sales person so targets refresh live
      // (transient socket signal only — the persistent notification for an
      // admin-driven stage move is created once, below, via
      // notifyDealStageChangedByAdmin, so it's not duplicated here).
      try {
        const { User, Role } = getModels(req);
        const adminRole = await Role.findOne({ name: "Admin" });
        const payload = {
          dealId: String(deal._id),
          dealName: deal.dealName,
          stage,
          previousStage,
          updatedBy: `${req.user.firstName} ${req.user.lastName}`,
        };
        if (adminRole) {
          const admins = await User.find({ role: adminRole._id, status: "Active" }).select("_id");
          admins.forEach(a => notifyUser(String(a._id), "deal_stage_updated", payload));
        }
        // Also notify the sales person assigned to this deal
        const spId = deal.assignedTo ? String(deal.assignedTo._id || deal.assignedTo) : null;
        if (spId) {
          notifyUser(spId, "deal_stage_updated", payload);
        }
      } catch (_) {}

      if (stage !== "Closed Won" && stage !== previousStage) {
        notifyDealStageChangedByAdmin(getModels(req), { deal, stage, previousStage, actorId: req.user._id })
          .catch(err => console.error("notifyDealStageChangedByAdmin error:", err));
      }

      res.status(200).json(deal);
    } catch (err) { res.status(500).json({ message: err.message }); }
  },

  updateDeal: async (req, res) => {
    try {
      const { Deal } = getModels(req);
      const tDB = req.tenantDB || null;
      const {
        dealName, dealValue, currency, stage, assignTo, notes, phoneNumber, email, source,
        alternativeNumber, alternativeEmail,
        companyName, companyId, industry, requirement, address, city, state, pincode, country,
        latitude, longitude, existingAttachments,
        followUpDate, followUpComment, lossReason, lossNotes, clientType,
        taskAction, newTaskName, extendedTaskDueDate, extendedTaskDescription,
        targetAction, extendedTargetEndDate, extendedTargetDescription,
        customFields,
        items, discountGiven,
      } = typeof req.body === "string" ? JSON.parse(req.body) : req.body;

      const deal = await Deal.findById(req.params.id).populate("assignedTo");
      if (!deal) return res.status(404).json({ message: "Deal not found" });
      if (!(await canActOnRecord(req, deal.assignedTo, deal.manager)))
        return res.status(403).json({ message: "Access denied" });

      // Team managers reassign only their own team's deals, and only within
      // their team. A manager the Admin attached to just this deal works on
      // it but can't hand it to someone else.
      if (isManagerRequest(req) && assignTo && String(assignTo) !== String(deal.assignedTo?._id || deal.assignedTo || "")) {
        if (!(await canActOnRecord(req, deal.assignedTo)))
          return res.status(403).json({ message: "Only the Admin can reassign this deal" });
        if (!(await isAssignableTeamMember(req, assignTo)))
          return res.status(400).json({ message: "You can only assign deals to your active team members" });
      }

      // Deal manager (team manager attached to just this deal) — Admin only;
      // anyone else sending the field is ignored.
      let newDealManager;           // undefined = unchanged
      if (req.user.role?.name === "Admin" && req.body.manager !== undefined) {
        const picked = await resolveRecordManager(getModels(req).User || req.user.constructor, req.body.manager);
        if (picked.error) return res.status(400).json({ message: picked.error });
        if (String(picked.value || "") !== String(deal.manager || "")) newDealManager = picked.value || null;
      }

      const allowedStages = ["Qualification","Proposal Sent-Negotiation","Invoice Sent","Closed Won","Closed Lost"];
      if (stage && !allowedStages.includes(stage)) return res.status(400).json({ message: "Invalid stage" });

      // Closed Won deals keep their stage; only their other details are editable.
      if (deal.stage === "Closed Won" && stage && stage !== "Closed Won")
        return res.status(403).json({ message: "The stage of a Closed Won deal cannot be changed." });

      const oldFollowUpDate = deal.followUpDate;
      const newFollowUpDateParsed = followUpDate ? new Date(followUpDate) : null;
      const followUpChanged = followUpDate !== undefined && oldFollowUpDate?.toDateString() !== newFollowUpDateParsed?.toDateString();

      const updateFields = {
        ...(dealName    && { dealName }),
        ...(assignTo    && { assignedTo: assignTo }),
        ...(stage       && { stage }),
        ...(notes       !== undefined && { notes }),
        ...(phoneNumber && { phoneNumber }),
        ...(email       !== undefined && { email }),
        ...(alternativeNumber !== undefined && { alternativeNumber }),
        ...(alternativeEmail  !== undefined && { alternativeEmail }),
        ...(source      !== undefined && { source }),
        ...(companyName && { companyName }),
        ...(companyId   !== undefined && { companyId }),
        ...(industry    !== undefined && { industry }),
        ...(requirement !== undefined && { requirement }),
        ...(address     !== undefined && { address }),
        ...(city        !== undefined && { city }),
        ...(state       !== undefined && { state }),
        ...(pincode     !== undefined && { pincode }),
        ...(country     !== undefined && { country }),
        ...(latitude    !== undefined && { latitude: latitude ? parseFloat(latitude) : null }),
        ...(longitude   !== undefined && { longitude: longitude ? parseFloat(longitude) : null }),
        ...(lossReason  !== undefined && { lossReason }),
        ...(lossNotes   !== undefined && { lossNotes }),
        // A blank select sends "" — store "not set" instead of an invalid enum value
        ...(clientType  !== undefined && { clientType: clientType || null }),
        updatedAt: new Date(),
      };

      // Track who last wrote/changed the notes, and when — only stamped when
      // the text actually changes, not on every save that happens to include it.
      if (notes !== undefined && notes !== (deal.notes || "")) {
        updateFields.notesUpdatedBy = req.user._id;
        updateFields.notesUpdatedAt = new Date();
      }

      if (stage === "Closed Lost" && deal.stage !== "Closed Lost") { updateFields.stageLostAt = deal.stage; updateFields.lostDate = new Date(); }
      if (deal.stage === "Closed Lost" && stage && stage !== "Closed Lost") { updateFields.stageLostAt = null; updateFields.lostDate = null; }
      if (stage === "Closed Won" && deal.stage !== "Closed Won") { updateFields.wonAt = new Date(); updateFields.wonBy = req.user._id; }
      if (deal.stage === "Closed Won" && stage && stage !== "Closed Won") { updateFields.wonAt = null; updateFields.wonBy = null; }

      // Both pushes merge into one $push object — setting updateFields.$push
      // twice (once here, once for reassignment below) would silently
      // overwrite the first instead of applying both.
      const pushFields = {};
      if (stage && stage !== deal.stage) {
        // Always record stage moves for full journey tracking (admin + salesperson)
        pushFields.stageHistory = { stage, movedAt: new Date(), movedBy: req.user._id };
      }
      const oldAssignedToId = deal.assignedTo?._id?.toString() || deal.assignedTo?.toString() || null;
      if (assignTo && String(assignTo) !== oldAssignedToId) {
        pushFields.assignmentHistory = { assignedTo: assignTo, assignedAt: new Date(), assignedBy: req.user._id };
        if ((taskAction || targetAction) && oldAssignedToId) {
          await handleReassignmentOptions(
            req, getModels(req), "deal", req.params.id, oldAssignedToId, assignTo, 
            {
              taskAction, newTaskName, extendedTaskDueDate, extendedTaskDescription,
              targetAction, extendedTargetEndDate, extendedTargetDescription
            }, req.user._id
          );
        }
      }
      if (newDealManager !== undefined) {
        updateFields.manager = newDealManager;
        pushFields.managerHistory = { manager: newDealManager, changedBy: req.user._id, changedAt: new Date() };
      }
      if (discountGiven !== undefined) {
        updateFields.discountGiven = Number(discountGiven) || 0;
      }

      if (items !== undefined) {
        const calculated = await validateAndCalculateDealItems(req, items);
        updateFields.items = calculated.items || [];
        updateFields.subtotal = calculated.subtotal !== undefined ? calculated.subtotal : 0;
        updateFields.tax = calculated.tax !== undefined ? calculated.tax : 0;
        if (calculated.items && calculated.items.length > 0) {
          updateFields.value = formatDealValue(calculated.total, currency || deal.currency || "INR");
          updateFields.currency = currency || deal.currency || "INR";
        }
      } else if (dealValue !== undefined && dealValue !== null && String(dealValue).trim() !== "") {
        updateFields.value = formatDealValue(dealValue, currency || deal.currency || "INR");
        updateFields.currency = currency || deal.currency || "INR";
      }

      let hasFollowUpChanged = false;
      if (followUpDate !== undefined) {
        let nfud = followUpDate ? new Date(followUpDate) : null;
        if (nfud && isNaN(nfud.getTime())) return res.status(400).json({ message: "Invalid follow-up date format" });
        updateFields.followUpDate = nfud;
        if ((oldFollowUpDate?.toISOString() || null) !== (nfud?.toISOString() || null)) hasFollowUpChanged = true;
      }
      if (followUpComment !== undefined) {
        updateFields.followUpComment = followUpComment;
        if (deal.followUpComment !== followUpComment) hasFollowUpChanged = true;
      }
      if (hasFollowUpChanged) {
        updateFields.lastReminderAt = null;
        updateFields.followUpHistory = [...(deal.followUpHistory || []),
          { date: new Date(), followUpDate: updateFields.followUpDate || null,
            followUpComment: updateFields.followUpComment || "", changedBy: req.user._id,
            action: oldFollowUpDate ? "Updated" : "Created" }];
      }

      let keptAttachments = [];
      if (req.body.existingAttachments !== undefined) {
        try {
          const parsed = typeof req.body.existingAttachments === "string" ? JSON.parse(req.body.existingAttachments) : req.body.existingAttachments;
          keptAttachments = (Array.isArray(parsed) ? parsed : []).map(normalizeAttachment).filter(Boolean);
        } catch { keptAttachments = (deal.attachments || []).map(normalizeAttachment).filter(Boolean); }
      } else {
        keptAttachments = (deal.attachments || []).map(normalizeAttachment).filter(Boolean);
      }
      updateFields.attachments = [...keptAttachments, ...(req.files?.attachments || []).map((f) => mapFileToAttachment(f, req.user._id))];

      let keptImages = [];
      if (req.body.existingImages !== undefined) {
        try {
          const parsed = typeof req.body.existingImages === "string" ? JSON.parse(req.body.existingImages) : req.body.existingImages;
          keptImages = (Array.isArray(parsed) ? parsed : []).map(normalizeAttachment).filter(Boolean);
        } catch { keptImages = (deal.images || []).map(normalizeAttachment).filter(Boolean); }
      } else {
        keptImages = (deal.images || []).map(normalizeAttachment).filter(Boolean);
      }
      updateFields.images = [...keptImages, ...(req.files?.images || []).map((f) => mapFileToAttachment(f, req.user._id))];

      // Team managers can add files but never delete them (Admin / owner only).
      if (
        isManagerRequest(req) &&
        (removesAnyFile(deal.attachments, keptAttachments) || removesAnyFile(deal.images, keptImages))
      ) {
        return res.status(403).json({ message: "Only the Admin can delete or trash records" });
      }

      // Activity Log: who deleted which attachment / image.
      const deletedFileEntries = fileDeletionEntries(deal, { attachments: keptAttachments, images: keptImages }, req.user._id);
      if (deletedFileEntries.length) pushFields.fileHistory = { $each: deletedFileEntries };

      if (customFields !== undefined) {
        try {
          updateFields.customFields = typeof customFields === "string" ? JSON.parse(customFields) : customFields;
        } catch { /* leave customFields untouched on parse failure */ }
      }

      // Activity Log: record which details this save actually changed.
      const detailChanges = collectDealDetailChanges(deal, updateFields);
      if (detailChanges.length > 0) {
        pushFields.editHistory = { changes: detailChanges, editedAt: new Date(), editedBy: req.user._id };
      }
      if (Object.keys(pushFields).length > 0) updateFields.$push = pushFields;

      const updatedDeal = await Deal.findByIdAndUpdate(req.params.id, updateFields, { new: true })
        .populate("assignedTo", "firstName lastName email")
        .populate("manager", "firstName lastName email")
        .populate("notesUpdatedBy", "firstName lastName")
        .populate("followUpHistory.changedBy", "firstName lastName email");

      if (newDealManager) {
        notifyRecordManagerAttached(getModels(req), { itemType: "deal", item: updatedDeal, managerId: newDealManager, actorId: req.user._id })
          .catch((err) => console.error("Deal manager notification error:", err));
      }

      try {
        // Deal is the source of truth: push changed contact details to its invoices & proposals
        await propagateClientDetails(req, updatedDeal._id, updatedDeal.toObject(), { oldDeal: deal, dealSaved: true, allowBlank: true });
      } catch (syncErr) {
        console.error("Deal contact sync to invoices/proposals failed:", syncErr);
      }

      if (assignTo && String(assignTo) !== oldAssignedToId) {
        notifyLeadOrDealAssigned(getModels(req), { itemType: "deal", item: updatedDeal, actorId: req.user._id, isReassignment: !!oldAssignedToId })
          .catch(err => console.error("notifyLeadOrDealAssigned error:", err));
      }

      if (followUpChanged) {
        await deleteAllNotificationsByEntity("deal", req.params.id, tDB);
        const assignedUserId = deal.assignedTo?._id || deal.assignedTo || null;
        if (assignedUserId)
          await sendNotification(assignedUserId, `Deal follow-up scheduled: ${updatedDeal.dealName}`, "followup",
            { dealId: updatedDeal._id, dealName: updatedDeal.dealName, profileImage: updatedDeal.assignedTo?.profileImage },
            { title: "Deal Follow-up", followUpDate: updatedDeal.followUpDate }, tDB);
        await sendNotificationToAdmins(`Deal follow-up scheduled: ${updatedDeal.dealName}`, "followup",
          { dealId: updatedDeal._id, dealName: updatedDeal.dealName, profileImage: updatedDeal.assignedTo?.profileImage },
          { title: "Deal Follow-up", followUpDate: updatedDeal.followUpDate },
          assignedUserId ? [assignedUserId] : [], tDB);
      }

      if (stage === "Closed Won" && deal.stage !== "Closed Won" && updatedDeal.companyName?.trim())
        clientLTVController.calculateClientCLV(updatedDeal.companyName).catch(err => console.error("Background CLV recalculation error:", err));

      if (stage === "Closed Won" && deal.stage !== "Closed Won") {
        notifyDealClosedWonAndArchiveTask(getModels(req), { deal: updatedDeal, actorId: req.user._id, isAdminActor: isAdminOrManager(req) })
          .catch(err => console.error("notifyDealClosedWonAndArchiveTask error:", err));
        sendClosedWonEmail(req, updatedDeal).catch(err => console.error("sendClosedWonEmail error:", err));
      }

      // Admin edited general details (not just stage/follow-up) — notify the assignee
      if (isAdminOrManager(req)) {
        const coreEditPairs = [
          [dealName, deal.dealName], [phoneNumber, deal.phoneNumber], [email, deal.email],
          [companyName, deal.companyName], [industry, deal.industry], [requirement, deal.requirement],
          [address, deal.address], [country, deal.country],
        ];
        const hasCoreEdit = coreEditPairs.some(([next, prev]) => next !== undefined && String(next) !== String(prev || ""));
        if (hasCoreEdit) {
          notifyLeadOrDealEdited(getModels(req), { itemType: "deal", item: updatedDeal, actorId: req.user._id, adminName: actorTitle(req.user) })
            .catch(err => console.error("notifyLeadOrDealEdited error:", err));
        }
      }

      // Notify admins + assigned sales person so targets refresh live
      // (transient socket signal only — the persistent notification for an
      // admin-driven stage move is created once, below).
      if (stage && stage !== deal.stage) {
        try {
          const { User, Role } = getModels(req);
          const adminRole = await Role.findOne({ name: "Admin" });
          const payload2 = {
            dealId: String(updatedDeal._id),
            dealName: updatedDeal.dealName,
            stage,
            previousStage: deal.stage,
            updatedBy: `${req.user.firstName} ${req.user.lastName}`,
          };
          if (adminRole) {
            const admins = await User.find({ role: adminRole._id, status: "Active" }).select("_id");
            admins.forEach(a => notifyUser(String(a._id), "deal_stage_updated", payload2));
          }
          if (updatedDeal.assignedTo) {
            notifyUser(String(updatedDeal.assignedTo._id || updatedDeal.assignedTo), "deal_stage_updated", payload2);
          }
        } catch (_) {}

        if (stage !== "Closed Won") {
          notifyDealStageChangedByAdmin(getModels(req), { deal: updatedDeal, stage, previousStage: deal.stage, actorId: req.user._id })
            .catch(err => console.error("notifyDealStageChangedByAdmin error:", err));
        }
      }

      res.status(200).json({ message: "Deal updated successfully", deal: updatedDeal });
    } catch (err) { console.error("Update deal error:", err); res.status(500).json({ message: err.message }); }
  },

  completeFollowUp: async (req, res) => {
    try {
      const { Deal } = getModels(req);
      const { id } = req.params;
      const { outcome, notes } = req.body;
      const deal = await Deal.findById(id);
      if (!deal) return res.status(404).json({ message: "Deal not found" });
      if (!(await canActOnRecord(req, deal.assignedTo, deal.manager)))
        return res.status(403).json({ message: "Access denied" });
      if (!deal.followUpDate) return res.status(400).json({ message: "No active follow-up to complete" });

      const updatedDeal = await Deal.findByIdAndUpdate(id, {
        followUpDate: null, followUpComment: "",
        followUpHistory: [...(deal.followUpHistory || []),
          { date: new Date(), followUpDate: deal.followUpDate, followUpComment: deal.followUpComment,
            changedBy: req.user._id, action: "Completed", outcome: outcome || "Completed", notes: notes || "" }],
        updatedAt: new Date(),
      }, { new: true })
        .populate("assignedTo", "firstName lastName email")
        .populate("followUpHistory.changedBy", "firstName lastName email");

      res.status(200).json({ message: "Follow-up completed successfully", deal: updatedDeal });
    } catch (err) { console.error("Complete follow-up error:", err); res.status(500).json({ message: err.message }); }
  },

  scheduleFollowUp: async (req, res) => {
    try {
      const { Deal } = getModels(req);
      const tDB = req.tenantDB || null;
      const { id } = req.params;
      const { followUpDate, followUpComment, previousOutcome, previousNotes } = req.body;
      const deal = await Deal.findById(id).populate("assignedTo");
      if (!deal) return res.status(404).json({ message: "Deal not found" });

      if (!(await canActOnRecord(req, deal.assignedTo, deal.manager)))
        return res.status(403).json({ message: "Access denied" });
      if (!followUpDate) return res.status(400).json({ message: "Follow-up date is required" });

      if (deal.followUpDate && (!previousOutcome || !previousNotes)) {
        return res.status(400).json({ message: "Previous outcome and notes are required to reschedule" });
      }

      const parsedDate = new Date(followUpDate);
      if (isNaN(parsedDate.getTime())) return res.status(400).json({ message: "Invalid date format" });

      const newHistory = [...(deal.followUpHistory || [])];

      // Mark the old follow-up as completed/missed using the user provided outcome
      if (deal.followUpDate) {
        newHistory.push({
          date: new Date(),
          followUpDate: deal.followUpDate,
          followUpComment: deal.followUpComment || "",
          changedBy: req.user._id,
          action: "Completed",
          outcome: previousOutcome,
          notes: previousNotes
        });
      }

      // Add the newly scheduled follow-up
      newHistory.push({
        date: new Date(),
        followUpDate: parsedDate,
        followUpComment: followUpComment || "",
        changedBy: req.user._id,
        action: "Scheduled"
      });

      const updatedDeal = await Deal.findByIdAndUpdate(id, {
        followUpDate: parsedDate, followUpComment: followUpComment || "",
        lastReminderAt: null,
        followUpHistory: newHistory,
      }, { new: true })
        .populate("assignedTo", "firstName lastName email")
        .populate("followUpHistory.changedBy", "firstName lastName email");

      await deleteAllNotificationsByEntity("deal", id, tDB);
      const assignedUserId = deal.assignedTo?._id || deal.assignedTo || null;
      if (assignedUserId)
        await sendNotification(assignedUserId, `Deal follow-up scheduled: ${updatedDeal.dealName}`, "followup",
          { dealId: updatedDeal._id, dealName: updatedDeal.dealName, profileImage: updatedDeal.assignedTo?.profileImage },
          { title: "Deal Follow-up", followUpDate: updatedDeal.followUpDate }, tDB);
      await sendNotificationToAdmins(`Deal follow-up scheduled: ${updatedDeal.dealName}`, "followup",
        { dealId: updatedDeal._id, dealName: updatedDeal.dealName, profileImage: updatedDeal.assignedTo?.profileImage },
        { title: "Deal Follow-up", followUpDate: updatedDeal.followUpDate },
        assignedUserId ? [assignedUserId] : [], tDB);

      res.status(200).json({ message: "Follow-up scheduled successfully", deal: updatedDeal });
    } catch (err) { console.error("Schedule follow-up error:", err); res.status(500).json({ message: err.message }); }
  },

  editFollowUpTime: async (req, res) => {
    try {
      const { Deal } = getModels(req);
      const { id } = req.params;
      const { newTime, editReason } = req.body;
      const deal = await Deal.findById(id);
      
      if (!deal) return res.status(404).json({ message: "Deal not found" });
      if (!(await canActOnRecord(req, deal.assignedTo, deal.manager)))
        return res.status(403).json({ message: "Access denied" });

      if (!deal.followUpDate) return res.status(400).json({ message: "No active follow-up to edit" });
      if (!newTime) return res.status(400).json({ message: "New time is required" });
      if (!editReason || !editReason.trim()) return res.status(400).json({ message: "Edit reason is required" });

      const parsedDate = new Date(newTime);
      if (isNaN(parsedDate.getTime())) return res.status(400).json({ message: "Invalid date format" });

      // Verify it's on the same day
      const oldDate = new Date(deal.followUpDate);
      if (
        oldDate.getFullYear() !== parsedDate.getFullYear() ||
        oldDate.getMonth() !== parsedDate.getMonth() ||
        oldDate.getDate() !== parsedDate.getDate()
      ) {
        return res.status(400).json({ message: "You can only change the time, not the date." });
      }

      const updatedDeal = await Deal.findByIdAndUpdate(id, {
        followUpDate: parsedDate,
        lastReminderAt: null, // Reset reminder
        followUpHistory: [...(deal.followUpHistory || []), {
          date: new Date(),
          followUpDate: parsedDate,
          followUpComment: deal.followUpComment,
          changedBy: req.user._id,
          action: "Updated",
          notes: editReason.trim()
        }],
        updatedAt: new Date(),
      }, { new: true })
        .populate("assignedTo", "firstName lastName email")
        .populate("followUpHistory.changedBy", "firstName lastName email");

      res.status(200).json({ message: "Follow-up time updated successfully", deal: updatedDeal });
    } catch (err) {
      console.error("Edit follow-up time error:", err);
      res.status(500).json({ message: err.message });
    }
  },

  deleteDeal: async (req, res) => {
    try {
      const { Deal, Notification } = getModels(req);
      const tDB = req.tenantDB || null;
      const { id } = req.params;
      const deal = await Deal.findById(id).populate("assignedTo");
      if (!deal) return res.status(404).json({ message: "Deal not found" });
      if (req.user.role.name !== "Admin" && deal.assignedTo._id.toString() !== req.user._id.toString())
        return res.status(403).json({ message: "Access denied: You can only delete deals assigned to you" });

      if (deal.assignedTo) await deleteNotificationsByEntity("deal", id, deal.assignedTo._id, tDB);
      await Notification.deleteMany({ "meta.dealId": id });
      await Deal.findByIdAndDelete(id);
      res.status(200).json({ message: "Deal and related notifications deleted successfully" });
    } catch (error) { console.error("Delete deal error:", error); res.status(500).json({ message: "Server error", error: error.message }); }
  },

  bulkDeleteDeals: async (req, res) => {
    try {
      const { Deal, Notification } = getModels(req);
      const tDB = req.tenantDB || null;
      const { ids } = req.body;
      if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ message: "No deal IDs provided" });

      const roleName = req.user.role.name?.toLowerCase();
      let query = { _id: { $in: ids } };
      // Only Admin may bulk-delete other users' deals — every other role
      // (Sales, Finance, Accounts, custom) is limited to their own.
      if (roleName !== "admin") query.assignedTo = req.user._id;

      const deals = await Deal.find(query).populate("assignedTo");
      for (const deal of deals) {
        if (deal.assignedTo) await deleteNotificationsByEntity("deal", deal._id, deal.assignedTo._id, tDB);
        await Notification.deleteMany({ "meta.dealId": deal._id });
      }
      const result = await Deal.deleteMany(query);
      res.status(200).json({ message: `${result.deletedCount} deal(s) and their notifications deleted successfully`, deletedCount: result.deletedCount });
    } catch (error) { console.error("Bulk delete error:", error); res.status(500).json({ message: "Server error", error: error.message }); }
  },

  // Admin: reject a deal with a reason instead of deleting it — the deal moves
  // to the dedicated Reject Deals page, stage flips to Rejected, and it
  // disappears from the sales person's own account entirely.
  rejectDeal: async (req, res) => {
    try {
      // Admin, or a team manager for their team (the route guard already
      // checked the deal belongs to their team).
      if (!isAdminOrManager(req)) {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Deal } = getModels(req);
      const { reason } = req.body;
      if (!reason?.trim()) return res.status(400).json({ message: "Rejection reason is required" });

      const deal = await Deal.findById(req.params.id).populate("assignedTo");
      if (!deal) return res.status(404).json({ message: "Deal not found" });

      const previousStage = deal.stage;
      deal.stage = "Rejected";
      deal.rejectionReason = reason.trim();
      deal.rejectedBy = req.user._id;
      deal.rejectedAt = new Date();
      if (!deal.stageHistory) deal.stageHistory = [];
      deal.stageHistory.push({ stage: "Rejected", movedAt: new Date(), movedBy: req.user._id });
      if (previousStage === "Closed Won") { deal.wonAt = null; deal.wonBy = null; }
      await deal.save();

      if (deal.assignedTo) {
        const adminName = actorTitle(req.user);
        const spId = String(deal.assignedTo._id || deal.assignedTo);
        notifyUser(spId, "deal_rejected", { dealId: deal._id, dealName: deal.dealName, reason: reason.trim() });
        await sendNotification(spId, `Deal "${deal.dealName}" was rejected by ${adminName}. Reason: ${reason.trim()}`, "deal",
          { dealId: deal._id, dealName: deal.dealName }, { title: "Deal Rejected" }, req.tenantDB || null);
      }

      res.status(200).json({ message: "Deal rejected", deal });
    } catch (error) {
      console.error("Error rejecting deal:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: soft-hide a deal from the main list without deleting it.
  trashDeal: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Deal } = getModels(req);
      const deal = await Deal.findById(req.params.id);
      if (!deal) return res.status(404).json({ message: "Deal not found" });

      deal.trash = true;
      deal.trashedAt = new Date();
      await deal.save();

      res.status(200).json({ message: "Deal moved to trash", deal });
    } catch (error) {
      console.error("Error trashing deal:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: restore a single trashed deal back to the main list.
  restoreDeal: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Deal } = getModels(req);
      const deal = await Deal.findById(req.params.id);
      if (!deal) return res.status(404).json({ message: "Deal not found" });

      deal.trash = false;
      deal.trashedAt = null;
      await deal.save();

      res.status(200).json({ message: "Deal restored", deal });
    } catch (error) {
      console.error("Error restoring deal:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: dedicated list of trashed deals — search, filter, and paginate
  // independently of the main Deals list. Mirrors getRejectedDeals.
  getTrashDeals: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Deal, User } = getModels(req);
      const { search = "", assignee, page = 1, limit = 10 } = req.query;
      const query = { trash: true };

      if (search?.trim()) {
        const searchRegex = escapeRegex(search.trim());
        query.$or = [
          { dealName:    { $regex: searchRegex, $options: "i" } },
          { email:       { $regex: searchRegex, $options: "i" } },
          { phoneNumber: { $regex: searchRegex, $options: "i" } },
          { companyName: { $regex: searchRegex, $options: "i" } },
        ];
      }

      if (assignee && assignee !== "") {
        if (/^[0-9a-fA-F]{24}$/.test(assignee)) {
          query.assignedTo = assignee;
        } else {
          const nameParts = assignee.split(" ").map(escapeRegex);
          const firstName = nameParts[0];
          const lastName  = nameParts.slice(1).join(" ");
          const userQuery = lastName
            ? { firstName: { $regex: firstName, $options: "i" }, lastName: { $regex: lastName, $options: "i" } }
            : { $or: [{ firstName: { $regex: firstName, $options: "i" } }, { lastName: { $regex: firstName, $options: "i" } }] };
          const users   = await User.find(userQuery).select("_id");
          const userIds = users.map((u) => u._id);
          if (!userIds.length)
            return res.status(200).json({ deals: [], totalDeals: 0, totalPages: 0, currentPage: Number(page) });
          query.assignedTo = { $in: userIds };
        }
      }

      const skip       = (page - 1) * limit;
      const totalDeals = await Deal.countDocuments(query);
      const deals      = await Deal.find(query)
        .populate("assignedTo", "firstName lastName email")
        .sort({ trashedAt: -1 })
        .skip(skip)
        .limit(Number(limit));

      res.status(200).json({ deals, totalDeals, totalPages: Math.ceil(totalDeals / limit), currentPage: Number(page) });
    } catch (error) {
      console.error("Get trash deals error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: restore multiple trashed deals at once
  bulkRestoreDeals: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Deal } = getModels(req);
      const { ids } = req.body;
      if (!Array.isArray(ids) || !ids.length) {
        return res.status(400).json({ message: "ids array is required" });
      }

      const result = await Deal.updateMany(
        { _id: { $in: ids }, trash: true },
        { $set: { trash: false, trashedAt: null } }
      );

      res.status(200).json({ message: "Deals restored", restoredCount: result.modifiedCount });
    } catch (error) {
      console.error("Bulk restore deals error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: permanently delete multiple trashed deals at once
  bulkDeleteTrashDeals: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Deal, Notification } = getModels(req);
      const { ids } = req.body;
      if (!Array.isArray(ids) || !ids.length) {
        return res.status(400).json({ message: "ids array is required" });
      }

      const trashIds = await Deal.find({ _id: { $in: ids }, trash: true }).distinct("_id");
      await Notification.deleteMany({ "meta.dealId": { $in: trashIds.map(String) } });
      await Deal.deleteMany({ _id: { $in: trashIds } });

      res.status(200).json({ message: "Trashed deals deleted", deletedCount: trashIds.length });
    } catch (error) {
      console.error("Bulk delete trash deals error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: dedicated list of rejected deals, with reason/who/when — search,
  // filter, and paginate independently of the main Deals list.
  getRejectedDeals: async (req, res) => {
    try {
      if (!isAdminOrManager(req)) {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Deal, User } = getModels(req);
      const { search = "", clientType, assignee, startDate, endDate, page = 1, limit = 10 } = req.query;
      const query = { stage: "Rejected", ...(await scopeFilter(req, "assignedTo")) };

      if (search?.trim()) {
        query.$or = [
          { dealName:        { $regex: search, $options: "i" } },
          { email:           { $regex: search, $options: "i" } },
          { phoneNumber:     { $regex: search, $options: "i" } },
          { companyName:     { $regex: search, $options: "i" } },
          { rejectionReason: { $regex: search, $options: "i" } },
        ];
      }
      if (clientType && clientType !== "") query.clientType = clientType;

      if (assignee && assignee !== "") {
        if (/^[0-9a-fA-F]{24}$/.test(assignee)) {
          query.assignedTo = assignee;
        } else {
          const nameParts = assignee.split(" ");
          const firstName = nameParts[0];
          const lastName  = nameParts.slice(1).join(" ");
          const userQuery = lastName
            ? { firstName: { $regex: firstName, $options: "i" }, lastName: { $regex: lastName, $options: "i" } }
            : { $or: [{ firstName: { $regex: firstName, $options: "i" } }, { lastName: { $regex: firstName, $options: "i" } }] };
          const users   = await User.find(userQuery).select("_id");
          const userIds = users.map((u) => u._id);
          if (!userIds.length)
            return res.status(200).json({ deals: [], totalDeals: 0, totalPages: 0, currentPage: Number(page) });
          query.assignedTo = { $in: userIds };
        }
        if (!(await restrictFieldToVisible(req, query, "assignedTo")))
          return res.status(200).json({ deals: [], totalDeals: 0, totalPages: 0, currentPage: Number(page) });
      }

      if (startDate || endDate) {
        query.rejectedAt = {};
        if (startDate) query.rejectedAt.$gte = new Date(startDate);
        if (endDate) query.rejectedAt.$lte = new Date(`${endDate}T23:59:59.999Z`);
      }

      const skip       = (page - 1) * limit;
      const totalDeals = await Deal.countDocuments(query);
      const deals      = await Deal.find(query)
        .populate("assignedTo", "firstName lastName email")
        .populate("rejectedBy", "firstName lastName")
        .sort({ rejectedAt: -1 })
        .skip(skip)
        .limit(Number(limit));

      res.status(200).json({ deals, totalDeals, totalPages: Math.ceil(totalDeals / limit), currentPage: Number(page) });
    } catch (error) {
      console.error("Get rejected deals error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: permanently delete multiple rejected deals at once
  bulkDeleteRejectedDeals: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Deal, Notification } = getModels(req);
      const { ids } = req.body;
      if (!Array.isArray(ids) || !ids.length) {
        return res.status(400).json({ message: "ids array is required" });
      }

      const rejectedIds = await Deal.find({ _id: { $in: ids }, stage: "Rejected" }).distinct("_id");
      await Notification.deleteMany({ "meta.dealId": { $in: rejectedIds.map(String) } });
      await Deal.deleteMany({ _id: { $in: rejectedIds } });

      res.status(200).json({ message: "Rejected deals deleted", deletedCount: rejectedIds.length });
    } catch (error) {
      console.error("Bulk delete rejected deals error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  pendingDeals: async (req, res) => {
    try {
      const { Deal } = getModels(req);
      let query = { stage: { $nin: ["Closed Won", "Closed Lost"] }, ...(await dealScope(req)) };
      const deals = await Deal.find(query).populate("assignedTo", "firstName lastName email").sort({ createdAt: -1 }).limit(10);
      res.status(200).json(deals);
    } catch (error) { console.error("Pending deals error:", error); res.status(500).json({ message: "Server error" }); }
  },

  updateDealFollowUp: async (req, res) => {
    try {
      const { Deal } = getModels(req);
      const tDB = req.tenantDB || null;
      const { id } = req.params;
      const { followUpDate, followUpComment } = req.body;
      const deal = await Deal.findById(id).populate("assignedTo");
      if (!deal) return res.status(404).json({ message: "Deal not found" });
      if (!(await canActOnRecord(req, deal.assignedTo, deal.manager)))
        return res.status(403).json({ message: "Access denied" });

      const oldDate = deal.followUpDate;
      const newDate = followUpDate ? new Date(followUpDate) : null;
      const dateChanged = oldDate?.toDateString() !== newDate?.toDateString();

      deal.followUpDate    = newDate;
      deal.followUpComment = followUpComment || deal.followUpComment;
      deal.lastReminderAt  = null;
      if (dateChanged) deal.followUpHistory = [...(deal.followUpHistory || []),
        { date: new Date(), followUpDate: newDate, followUpComment: followUpComment || "", changedBy: req.user._id, action: oldDate ? "Updated" : "Created" }];
      await deal.save();

      if (dateChanged) {
        const assignedUserId = deal.assignedTo?._id || deal.assignedTo || null;
        if (assignedUserId) {
          await deleteNotificationsByEntity("deal", id, assignedUserId, tDB);
          await sendNotification(assignedUserId, `Deal follow-up scheduled: ${deal.dealName}`, "followup",
            { dealId: deal._id, dealName: deal.dealName, profileImage: deal.assignedTo?.profileImage },
            { title: "Deal Follow-up", followUpDate: deal.followUpDate }, tDB);
        }
        await sendNotificationToAdmins(`Deal follow-up scheduled: ${deal.dealName}`, "followup",
          { dealId: deal._id, dealName: deal.dealName, profileImage: deal.assignedTo?.profileImage },
          { title: "Deal Follow-up", followUpDate: deal.followUpDate },
          assignedUserId ? [assignedUserId] : [], tDB);
      }
      res.status(200).json({ message: "Follow-up updated successfully", deal });
    } catch (error) { console.error("Update follow-up error:", error); res.status(500).json({ message: error.message }); }
  },

  // GET /deals/check-duplicate?email=&phoneNumber=&excludeId= — live
  // as-you-type "already exists" hint on the Create/Edit Deal form, same
  // shape as checkDuplicateLead (leads.controller.js). excludeId is the
  // deal's own id in edit mode, so a deal never flags itself.
  checkDuplicateDeal: async (req, res) => {
    try {
      const { Deal } = getModels(req);
      const { email, phoneNumber, excludeId } = req.query;
      const result = {};

      // Same visibility rule as every other deal-list endpoint (getAllDeals,
      // exportDeals, bulk import): a Sales user only ever sees their own
      // deals, so flagging a duplicate they have no way to see or act on
      // would just be a confusing, unexplained warning — and would leak
      // the existence of another rep's deal they otherwise can't view.
      const scope = await scopeFilter(req, "assignedTo");

      if (email && email.trim()) {
        const escaped = email.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const query = { email: { $regex: `^${escaped}$`, $options: "i" }, trash: { $ne: true }, ...scope };
        if (excludeId) query._id = { $ne: excludeId };
        const match = await Deal.findOne(query).select("dealName");
        result.email = match ? { exists: true, dealName: match.dealName } : { exists: false };
      }

      if (phoneNumber && phoneNumber.trim()) {
        const query = { phoneNumber: phoneNumber.trim(), trash: { $ne: true }, ...scope };
        if (excludeId) query._id = { $ne: excludeId };
        const match = await Deal.findOne(query).select("dealName");
        result.phoneNumber = match ? { exists: true, dealName: match.dealName } : { exists: false };
      }

      res.status(200).json(result);
    } catch (err) {
      console.error("Check duplicate deal error:", err);
      res.status(500).json({ message: err.message });
    }
  },

  // Full, unpaginated dataset for the Export-to-Excel button — same
  // visibility rules as getAllDeals (own deals only for non-admin, rejected
  // deals always excluded) but ignores any active search/filter state.
  exportDeals: async (req, res) => {
    try {
      const { Deal } = getModels(req);
      const viewAll = hasRolePermission(req, "deals_view_all");
      const query = { ...(await dealScope(req)) };

      const hiddenStages = !viewAll && !isManagerRequest(req) ? ["Rejected", "Closed Won"] : ["Rejected"];
      query.stage = { $nin: hiddenStages };

      // Optional date range filter (by createdAt) — omit either/both to
      // export without that bound; omit both to export everything.
      const { startDate, endDate } = req.query;
      if (startDate || endDate) {
        query.createdAt = {};
        if (startDate) query.createdAt.$gte = new Date(startDate);
        if (endDate) query.createdAt.$lte = new Date(endDate + "T23:59:59.999Z");
      }

      const deals = await Deal.find(query)
        .populate("assignedTo", "firstName lastName email")
        .sort({ createdAt: -1 })
        .lean();

      const data = deals.map((deal) => ({
        dealName:        deal.dealName || "",
        companyName:     deal.companyName || "",
        phoneNumber:     deal.phoneNumber || "",
        dealTitle:       deal.dealTitle || "",
        assignedTo:      deal.assignedTo?.email || "",
        value:           deal.value || "",
        currency:        deal.currency || "",
        clientType:      deal.clientType || "",
        discountGiven:   deal.discountGiven ?? "",
        stage:           deal.stage || "",
        email:           deal.email || "",
        alternativeNumber: deal.alternativeNumber || "",
        alternativeEmail:  deal.alternativeEmail || "",
        source:          deal.source || "",
        companySize:     deal.companySize || "",
        industry:        deal.industry || "",
        requirement:     deal.requirement || "",
        address:         deal.address || "",
        country:         deal.country || "",
        notes:           deal.notes || "",
        followUpDate:    deal.followUpDate ? new Date(deal.followUpDate).toISOString().slice(0, 10) : "",
        followUpComment: deal.followUpComment || "",
        createdAt:       deal.createdAt ? new Date(deal.createdAt).toISOString().slice(0, 10) : "",
      }));

      res.status(200).json({ success: true, data });
    } catch (error) {
      console.error("Error exporting deals:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  },

  // Bulk-create deals parsed from an uploaded Excel template. Mirrors
  // createManualDeal's defaults but never fails the whole batch for one bad
  // row — each row succeeds or fails independently and is reported back.
  bulkImportDeals: async (req, res) => {
    try {
      const { Deal, User } = getModels(req);
      const rows = Array.isArray(req.body.deals) ? req.body.deals : [];
      if (!rows.length) {
        return res.status(400).json({ success: false, message: "No deal rows provided" });
      }

      const allowedStages = ["Qualification", "Proposal Sent-Negotiation", "Invoice Sent", "Closed Won", "Closed Lost"];
      const results = { created: 0, failed: 0, errors: [] };

      // A Sales user's own import always lands on their own desk — the
      // "Assigned To" column only applies to Admin imports, same as
      // bulkImportLeads. Without this, a Sales user could hand their own
      // imported deals to someone else via that column (or an Admin's
      // half-filled template), which shouldn't be possible for a Sales import.
      const isAdminImporter = req.user.role?.name === "Admin";

      // Admin only — same choice as lead import (the frontend asks when the
      // file has assignees in it):
      //   "file"     → the row's Assigned To (email or full name); no match /
      //                inactive user → the rotation
      //   "rotation" → everyone goes to the rotation
      // Uses the same users as leads (Settings → Lead Assignment), with its
      // own rotation position.
      const assignMode = req.body.assignMode === "rotation" ? "rotation" : "file";

      let matchUser = () => null;
      let rotator = null;
      // Team managers import for their team: file matches limited to active
      // team members, everything else round robin across the active team.
      const isManagerImporter = isManagerRequest(req);
      if (isManagerImporter) {
        const team = await User.find({ reportsTo: req.user._id })
          .select("_id email firstName lastName status")
          .sort({ firstName: 1, lastName: 1, _id: 1 })
          .lean();
        const activeTeam = team.filter(isUserActive);
        if (!activeTeam.length) {
          return res.status(400).json({ success: false, message: "You have no active team members to assign these deals to" });
        }
        if (assignMode === "file") matchUser = buildUserMatcher(activeTeam);
        let idx = -1;
        rotator = { next: () => activeTeam[(idx = (idx + 1) % activeTeam.length)]._id, commit: async () => {} };
      } else if (isAdminImporter) {
        if (assignMode === "file") {
          const users = await User.find({}).select("_id email firstName lastName status").lean();
          matchUser = buildUserMatcher(users);
        }
        rotator = await createAssignmentRotator(User, "deal");
      }
      const assignStats = { fromFile: 0, fromRotation: 0, unassigned: 0 };

      const ops = [];
      const opRowNums = [];

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i] || {};
        const rowNum = i + 2;

        const dealName    = String(row.dealName || "").trim();
        const companyName = String(row.companyName || "").trim();
        const phoneNumber = String(row.phoneNumber || "").trim();

        if (!dealName || !phoneNumber || !companyName) {
          results.failed++;
          results.errors.push(`Row ${rowNum}: dealName, phoneNumber, and companyName are required`);
          continue;
        }

        let assignedTo = null;
        if (isAdminImporter || isManagerImporter) {
          if (assignMode === "file") {
            const matched = matchUser(row.assignedTo);
            if (matched && isUserActive(matched)) {
              assignedTo = matched._id;
              assignStats.fromFile++;
            }
          }
          if (!assignedTo) {
            assignedTo = rotator.next();
            assignedTo ? assignStats.fromRotation++ : assignStats.unassigned++;
          }
        } else {
          assignedTo = req.user._id;
        }

        const stage = allowedStages.includes(row.stage) ? row.stage : "Qualification";
        const currency = String(row.currency || "INR").trim() || "INR";
        const formattedValue = row.value && String(row.value).trim() !== "" ? formatDealValue(row.value, currency) : "0";
        const clientType = row.clientType === "B2B" || row.clientType === "B2C" ? row.clientType : undefined;
        const companySize = ["Small", "Medium", "Large", "Enterprise"].includes(row.companySize) ? row.companySize : undefined;
        const followUpDate = row.followUpDate && !isNaN(new Date(row.followUpDate).getTime())
          ? new Date(row.followUpDate)
          : null;

        ops.push({
          insertOne: {
            document: {
              dealName, companyName, phoneNumber,
              dealTitle:  String(row.dealTitle || "").trim(),
              assignedTo,
              value:      formattedValue,
              currency,
              clientType,
              discountGiven: Number(row.discountGiven) || 0,
              stage,
              email:      String(row.email || "").trim(),
              alternativeNumber: String(row.alternativeNumber || "").trim(),
              alternativeEmail:  String(row.alternativeEmail || "").trim(),
              source:     String(row.source || "").trim(),
              companySize,
              industry:   String(row.industry || "").trim(),
              requirement: String(row.requirement || "").trim(),
              address:    String(row.address || "").trim(),
              country:    String(row.country || "").trim(),
              notes:      String(row.notes || "").trim(),
              followUpDate,
              followUpComment: String(row.followUpComment || "").trim(),
              stageHistory: [{ stage, movedAt: new Date(), movedBy: req.user._id }],
            },
          },
        });
        opRowNums.push(rowNum);
      }

      if (ops.length) {
        try {
          const bulkResult = await Deal.bulkWrite(ops, { ordered: false });
          results.created += bulkResult.insertedCount || 0;
        } catch (bulkErr) {
          const writeErrors = bulkErr.writeErrors || [];
          results.created += ops.length - writeErrors.length;
          for (const we of writeErrors) {
            results.failed++;
            const rowNum = opRowNums[we.index];
            results.errors.push(`Row ${rowNum}: ${we.errmsg || we.err?.errmsg || "Insert failed"}`);
          }
        }
      }

      // Save where the rotation stopped so the next import continues from there.
      if (rotator) await rotator.commit();

      res.status(200).json({ success: true, ...results, ...((isAdminImporter || isManagerImporter) && { assignment: assignStats }) });
    } catch (error) {
      console.error("Error bulk-importing deals:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  },
};
