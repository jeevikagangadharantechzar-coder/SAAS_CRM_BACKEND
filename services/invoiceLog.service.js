// Invoice activity log (models/schemas/invoiceLogSchema.js): who edited,
// emailed or deleted an invoice, and what changed. Read by the invoice's
// Activity tab and by the deal's activity, also after the invoice is deleted.
//
// Writing never throws — a failed log line must not fail the real action.
import { getTenantModels } from "../models/tenant/index.js";
import { invoiceDealIds } from "./dealContactSync.service.js";

const idOf = (v) => String(v?._id || v || "");
const nameOf = (u) => (u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.email || "" : "");
const LogOf = (req) => (req.tenantDB ? getTenantModels(req.tenantDB).InvoiceLog : null);
const UserOf = (req) => (req.tenantDB ? getTenantModels(req.tenantDB).User : null);
const actor = (req) => ({ by: req.user?._id || null, byName: nameOf(req.user) });

const PAID_FAMILY = ["paid", "partially_paid"];
const STATUS_TEXT = { paid: "Paid", unpaid: "Unpaid", partially_paid: "Partially Paid" };

/* ── formatting (India time, like the rest of the CRM's invoice dates) ── */
const day = (v) => {
  if (!v) return "";
  const d = new Date(v);
  return isNaN(d) ? "" : d.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" });
};
const num = (v) => Number(v || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const moneyText = (currency, v) => `${currency || ""} ${num(v)}`.trim();
const pct = (value, type) => (type === "percentage" ? `${Number(value || 0)}%` : num(value));
const text = (v) => String(v ?? "").trim();
// The old misspelling is the same type, not a change
const typeText = (v) => (text(v) === "Performa Invoice" ? "Proforma Invoice" : text(v));
const itemsKey = (items = []) =>
  JSON.stringify(items.map((i) => [idOf(i.deal), text(i.name), text(i.description), Number(i.price) || 0, Number(i.quantity) || 1, Number(i.taxRate) || 0, Number(i.discount) || 0]));

/* ── what changed in one edit ── */
// Long texts only say "updated"; everything else shows from → to.
const LONG = new Set(["Billing address", "Note"]);
const FIELDS = [
  ["Issue date", (i) => day(i.issueDate)],
  ["Due date", (i) => day(i.dueDate)],
  ["Currency", (i) => text(i.currency)],
  ["Discount", (i) => (Number(i.discountValue) ? pct(i.discountValue, i.discountType) : "0")],
  ["Tax", (i) => (Number(i.tax) ? pct(i.tax, i.taxType) : "0")],
  ["Total", (i) => moneyText(i.currency, i.total)],
  ["Client name", (i) => text(i.clientName)],
  ["Client email", (i) => text(i.clientEmail)],
  ["Client phone", (i) => text(i.clientPhone)],
  ["Billing address", (i) => text(i.billingAddress)],
  ["State", (i) => text(i.clientState)],
  ["Client tax ID", (i) => text(i.clientTaxId)],
  ["PO number", (i) => text(i.poNumber)],
  ["Note", (i) => text(i.note)],
];

const editChanges = async (req, before, after) => {
  const changes = [];
  if (itemsKey(before.items) !== itemsKey(after.items)) {
    const a = (before.items || []).length, b = (after.items || []).length;
    changes.push({ field: "Items", from: a === b ? "" : `${a} item${a !== 1 ? "s" : ""}`, to: a === b ? "updated" : `${b} item${b !== 1 ? "s" : ""}` });
  }
  for (const [field, get] of FIELDS) {
    const from = get(before), to = get(after);
    if (from !== to) changes.push(LONG.has(field) ? { field, from: "", to: "updated" } : { field, from, to });
  }
  // A status change sets the type by itself (paid → Service Invoice): only a picked type counts
  if (before.status === after.status && typeText(before.invoiceType) !== typeText(after.invoiceType)) {
    changes.push({ field: "Type", from: typeText(before.invoiceType), to: typeText(after.invoiceType) });
  }
  if (idOf(before.assignTo) !== idOf(after.assignTo)) {
    const User = UserOf(req);
    const ids = [idOf(before.assignTo), idOf(after.assignTo)].filter(Boolean);
    const people = User && ids.length ? await User.find({ _id: { $in: ids } }).select("firstName lastName email").lean() : [];
    const who = (v) => nameOf(people.find((p) => idOf(p) === idOf(v))) || (idOf(v) ? "Deleted user" : "Nobody");
    changes.push({ field: "Assigned to", from: who(before.assignTo), to: who(after.assignTo) });
  }
  return changes;
};

/** After an edit. `before` is the invoice as it was loaded, `after` as saved. */
export const logInvoiceEdit = async (req, before, after) => {
  try {
    const InvoiceLog = LogOf(req);
    if (!InvoiceLog || !before || !after) return;
    const changes = await editChanges(req, before, after);
    if (!changes.length) return; // e.g. only the status / payment changed — that is in statusHistory
    await InvoiceLog.create({
      invoice: after._id, invoiceNumber: after.invoicenumber,
      deals: [...new Set([...invoiceDealIds(before.items), ...invoiceDealIds(after.items)])],
      action: "edited", changes, ...actor(req), at: new Date(),
    });
  } catch (err) {
    console.error("Invoice log (edit) error:", err);
  }
};

/** After the invoice was emailed to the client. */
export const logInvoiceEmail = async (req, invoice, to = [], cc = []) => {
  try {
    const InvoiceLog = LogOf(req);
    if (!InvoiceLog || !invoice) return;
    await InvoiceLog.create({
      invoice: invoice._id, invoiceNumber: invoice.invoicenumber, deals: invoiceDealIds(invoice.items),
      action: "emailed", meta: { to, cc }, ...actor(req), at: new Date(),
    });
  } catch (err) {
    console.error("Invoice log (email) error:", err);
  }
};

/**
 * Call BEFORE deleting. Keeps a short copy of each invoice with its whole
 * status history (names included), so the deal still shows what happened.
 */
export const logInvoiceDeletes = async (req, invoices = []) => {
  try {
    const InvoiceLog = LogOf(req);
    const User = UserOf(req);
    if (!InvoiceLog || !invoices.length) return;
    const ids = [...new Set(invoices.flatMap((inv) => [idOf(inv.createdBy), ...(inv.statusHistory || []).map((h) => idOf(h.changedBy))]).filter(Boolean))];
    const people = ids.length ? await User.find({ _id: { $in: ids } }).select("firstName lastName email").lean() : [];
    const nameFor = (v) => nameOf(people.find((p) => idOf(p) === idOf(v))) || (idOf(v) ? "Deleted user" : "");
    const now = new Date();
    await InvoiceLog.insertMany(invoices.map((inv) => ({
      invoice: inv._id, invoiceNumber: inv.invoicenumber, deals: invoiceDealIds(inv.items),
      action: "deleted",
      meta: {
        status: inv.status, total: Number(inv.total) || 0, amountPaid: Number(inv.amountPaid) || 0,
        currency: inv.currency, invoiceType: typeText(inv.invoiceType),
        createdAt: inv.createdAt, createdBy: inv.createdBy || null, createdByName: nameFor(inv.createdBy),
        statusHistory: (inv.statusHistory || []).map((h) => ({
          status: h.status, amountPaid: h.amountPaid || 0, changedAt: h.changedAt, changedBy: h.changedBy || null, byName: nameFor(h.changedBy),
        })),
      },
      ...actor(req), at: now,
    })));
  } catch (err) {
    console.error("Invoice log (delete) error:", err);
  }
};

/* ── reading ── */

/** One line of text, e.g. `edited — Discount: "0" → "500"`. withNumber adds "Invoice #TZI-0010 ". */
export const describeInvoiceLog = (log, withNumber = false) => {
  const inv = withNumber ? `Invoice #${log.invoiceNumber} ` : "Invoice ";
  if (log.action === "edited") {
    const parts = (log.changes || []).map((c) => {
      if (c.to === "updated" && !c.from) return `${c.field} updated`;
      if (!c.from) return `${c.field} set to "${c.to}"`;
      if (!c.to) return `${c.field} "${c.from}" removed`;
      return `${c.field}: "${c.from}" → "${c.to}"`;
    });
    return `${inv}edited — ${parts.join(", ")}`;
  }
  if (log.action === "emailed") {
    const to = (log.meta?.to || []).filter(Boolean);
    const cc = (log.meta?.cc || []).filter(Boolean);
    return `${inv}emailed to the client${to.length ? ` (${to.join(", ")})` : ""}${cc.length ? ` · CC: ${cc.join(", ")}` : ""}`;
  }
  if (log.action === "deleted") {
    const m = log.meta || {};
    const was = `was ${STATUS_TEXT[m.status] || m.status || "—"} · ${moneyText(m.currency, m.total)}`;
    // Fully paid: the total is what was received; partly paid: say how much
    const got = m.status === "partially_paid" && m.amountPaid ? `, ${moneyText(m.currency, m.amountPaid)} received` : "";
    return `${PAID_FAMILY.includes(m.status) ? "Paid i" : "I"}${inv.slice(1)}deleted (${was}${got})`;
  }
  return `${inv}${log.action}`;
};

/** Was the invoice (partly) paid when it was deleted? — shown in red. */
export const wasPaidDelete = (log) => log.action === "deleted" && PAID_FAMILY.includes(log.meta?.status);

/** Log rows of one invoice, newest first, for its Activity tab. */
export const invoiceActivityLog = async (req, invoiceId) => {
  try {
    const InvoiceLog = LogOf(req);
    if (!InvoiceLog) return [];
    const logs = await InvoiceLog.find({ invoice: invoiceId }).sort({ at: -1 }).lean();
    return logs.map((l) => ({
      _id: l._id, action: l.action, description: describeInvoiceLog(l), changes: l.changes || [],
      to: l.meta?.to || [], cc: l.meta?.cc || [], by: l.byName || (l.by ? "Deleted user" : "System"), at: l.at,
    }));
  } catch (err) {
    console.error("Invoice log (read) error:", err);
    return [];
  }
};

/** Log rows of every invoice linked to a deal (deleted invoices included). */
export const dealInvoiceLogs = async (req, dealId) => {
  const InvoiceLog = LogOf(req);
  if (!InvoiceLog) return [];
  return InvoiceLog.find({ deals: dealId }).sort({ at: -1 }).lean();
};
