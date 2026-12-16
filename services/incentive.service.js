import mongoose from "mongoose";
import { getTenantModels } from "../models/tenant/index.js";
import { getConversionRate } from "./currencyService.js";
import { sendNotification, sendNotificationToAdmins } from "./notificationService.js";
import { hasRolePermission } from "../middlewares/auth.middleware.js";
import { INCENTIVE_MANUAL_STATUSES, PAYMENT_METHODS } from "../models/schemas/incentiveSchema.js";
import { addInvoiceToManager, removeInvoiceFromManager } from "./managerIncentive.service.js";

/**
 * Sales Incentives module.
 *
 *   Settings (Users & Roles, Admin only): a company-wide % and, per Sales user,
 *   either "follows company %" or a custom %.
 *
 *   When an invoice becomes fully PAID, its deal's assignee — if their role is
 *   "Sales" and their % > 0 — automatically gets an Incentive record:
 *   % × invoice amount without tax (after discount), frozen in the tenant currency.
 *
 *   Users with the "incentives" permission (Admin always) move it through the
 *   stages pending → paid / on_hold / rejected and record the payout.
 *   "cancelled" is system-only: the invoice stopped being paid (or was
 *   deleted) before the incentive was paid out. Already paid out → flagged
 *   needsReview instead.
 *
 *   Visibility: incentives permission → all; everyone else → their own
 *   (read-only). A team manager does not see the team's incentives.
 */

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const idOf = (v) => (v?._id ? String(v._id) : v ? String(v) : "");
export const fullName = (u) => `${u?.firstName || ""} ${u?.lastName || ""}`.trim();
/** Who did it — id + name, so the name survives the user being deleted. */
export const actor = (req) => ({ by: req.user?._id, byName: fullName(req.user) });
export const isValidId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));

export const getIncentiveModels = (req) => {
  const m = getTenantModels(req.tenantDB);
  return { Incentive: m.Incentive, IncentiveSetting: m.IncentiveSetting, Invoice: m.Invoice, Deal: m.Deal, User: m.User, Role: m.Role };
};

/** The tenant's currency (chosen when the tenant was created). */
export const tenantCurrencyOf = (req, invoice = null) =>
  req.tenant?.currency || req.user?.currency || invoice?.preferredCurrency || invoice?.currency || "USD";

/**
 * Invoice-currency amount → tenant currency. Uses the rate frozen on the
 * invoice when there is one (the Invoices list shows that same figure), else
 * today's rate.
 */
export const toTenantAmount = async (amount, invoice, tenantCurrency) => {
  if (!amount) return 0;
  if ((invoice.currency || "") === tenantCurrency) return round2(amount);
  const total = Number(invoice.total) || 0;
  if (invoice.preferredCurrency === tenantCurrency && invoice.totalPreferredCurrencyValue != null && total > 0) {
    return round2(amount * (Number(invoice.totalPreferredCurrencyValue) / total));
  }
  const rate = await getConversionRate(invoice.currency || "USD", tenantCurrency);
  return round2(amount * rate);
};

/** Only users whose role is named "Sales" earn incentives. */
export const isSalesRole = (role) => String(role?.name || "").trim().toLowerCase() === "sales";

/** Can see everything + change stages / payouts / amounts. */
export const canManageIncentives = (req) => hasRolePermission(req, "incentives");

/** Save a change made by a person; someone else changed it meanwhile → clear message, nothing saved. */
export const saveChange = async (doc) => {
  try {
    await doc.save();
  } catch (err) {
    if (err?.name !== "VersionError") throw err;
    throw new HttpError(409, "Someone else just changed this incentive. Refresh and check it again.");
  }
};
/** For the invoice hooks: re-read and try again instead of failing. */
const retryOnConflict = async (fn) => {
  for (let attempt = 1; ; attempt += 1) {
    try { return await fn(); } catch (err) {
      if (err?.name !== "VersionError" || attempt >= 5) throw err;
    }
  }
};

/* ───────────────────────── People (names that survive a user delete) ───────────────────────── */

/**
 * Fill in the people on lean incentive rows: salesPerson, payment.recordedBy
 * and history.by become { _id, firstName, ... }. A deleted user keeps their id
 * and the name saved on the incentive. (populate() would turn them into null.)
 */
const withPeople = async (req, rows) => {
  const { User } = getIncentiveModels(req);
  const ids = new Set();
  const add = (v) => { if (v) ids.add(idOf(v)); };
  for (const r of rows) {
    add(r.salesPerson);
    add(r.payment?.recordedBy);
    (r.history || []).forEach((h) => add(h.by));
  }
  if (!ids.size) return rows;
  const users = await User.find({ _id: { $in: [...ids] } }).select("firstName lastName email profileImage status role").lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  const person = (id, savedName) =>
    byId.get(idOf(id)) || { _id: id, firstName: savedName || "Deleted user", lastName: "", deleted: true };
  for (const r of rows) {
    if (r.salesPerson) r.salesPerson = person(r.salesPerson, r.salesPersonName);
    if (r.payment?.recordedBy) r.payment.recordedBy = person(r.payment.recordedBy, r.payment.recordedByName);
    (r.history || []).forEach((h) => { if (h.by) h.by = person(h.by, h.byName); });
  }
  return rows;
};

/** The sales person's name and manager right now (assignee populated with reportsTo). */
const personSnapshot = (person) => ({
  salesPersonName: fullName(person),
  manager: person.reportsTo?._id || null,
  managerName: fullName(person.reportsTo),
});

/**
 * Incentives made before names were saved: fill them from the current users,
 * once per tenant per server start. Never fails the request.
 */
const snapshotsChecked = new Set();
const fillOldSnapshots = async (req) => {
  const key = req.tenantDB?.name || "default";
  if (snapshotsChecked.has(key)) return;
  snapshotsChecked.add(key);
  try {
    const { Incentive, User } = getIncentiveModels(req);
    const missing = { salesPersonName: { $in: [null, ""] } };
    const ids = await Incentive.distinct("salesPerson", missing);
    const users = ids.length
      ? await User.find({ _id: { $in: ids } }).select("firstName lastName reportsTo").populate("reportsTo", "firstName lastName").lean()
      : [];
    for (const u of users) {
      await Incentive.updateMany({ salesPerson: u._id, ...missing }, { $set: personSnapshot(u) }, { timestamps: false });
    }

    // Who did each step / recorded the payment
    const noName = { $in: [null, ""] };
    const [steps, payers] = await Promise.all([
      Incentive.aggregate([
        { $match: { history: { $elemMatch: { by: { $ne: null }, byName: noName } } } },
        { $unwind: "$history" },
        { $match: { "history.by": { $ne: null }, "history.byName": noName } },
        { $group: { _id: "$history.by" } },
      ]),
      Incentive.distinct("payment.recordedBy", { "payment.recordedBy": { $ne: null }, "payment.recordedByName": noName }),
    ]);
    const actorIds = [...steps.map((s) => s._id), ...payers];
    const actors = actorIds.length ? await User.find({ _id: { $in: actorIds } }).select("firstName lastName").lean() : [];
    for (const u of actors) {
      const name = fullName(u);
      if (!name) continue;
      await Incentive.updateMany(
        { history: { $elemMatch: { by: u._id, byName: noName } } },
        { $set: { "history.$[step].byName": name } },
        { arrayFilters: [{ "step.by": u._id, "step.byName": noName }], timestamps: false }
      );
      await Incentive.updateMany(
        { "payment.recordedBy": u._id, "payment.recordedByName": noName },
        { $set: { "payment.recordedByName": name } },
        { timestamps: false }
      );
    }
  } catch (err) {
    snapshotsChecked.delete(key);
    console.error("Incentive name snapshot error:", err);
  }
};

/* ───────────────────────── Settings (Admin) ───────────────────────── */

export const getSettingsDoc = async (IncentiveSetting) => {
  let doc = await IncentiveSetting.findOne({ key: "default" });
  if (!doc) {
    try {
      doc = await IncentiveSetting.create({ key: "default", companyPercent: 0, users: [] });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      doc = await IncentiveSetting.findOne({ key: "default" }); // created in parallel
    }
  }
  return doc;
};

/** The % a user gets right now (custom, else the company %). */
export const percentFor = (settings, userId) => {
  const row = (settings?.users || []).find((u) => idOf(u.user) === String(userId));
  if (row?.custom) return { percent: Number(row.percent) || 0, source: "custom" };
  return { percent: Number(settings?.companyPercent) || 0, source: "company" };
};

const salesUsers = async (req) => {
  const { User, Role } = getIncentiveModels(req);
  const roles = await Role.find({ name: { $regex: /^\s*sales\s*$/i } }).select("_id").lean();
  if (!roles.length) return [];
  return User.find({ role: { $in: roles.map((r) => r._id) } })
    .select("firstName lastName email status profileImage reportsTo")
    .sort({ firstName: 1, lastName: 1 })
    .lean();
};

export const getSettings = async (req) => {
  const { IncentiveSetting } = getIncentiveModels(req);
  const settings = await getSettingsDoc(IncentiveSetting);
  const users = await salesUsers(req);
  return {
    companyPercent: settings.companyPercent,
    currency: tenantCurrencyOf(req),
    users: users.map((u) => {
      const { percent, source } = percentFor(settings, u._id);
      return {
        _id: u._id, firstName: u.firstName, lastName: u.lastName, email: u.email,
        status: u.status, profileImage: u.profileImage,
        percent, custom: source === "custom",
      };
    }),
    updatedAt: settings.updatedAt,
  };
};

export const parsePercent = (value) => {
  if (value === "" || value === null || value === undefined) throw new HttpError(400, "Enter a percentage");
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(400, "Percentage must be between 0 and 100");
  return round2(n);
};

/**
 * Company % change. applyTo:
 *   "all"       → company % = X, everyone follows it (custom % cleared)
 *   "following" → company % = X, custom % untouched
 *   "selected"  → company % unchanged; the given Sales users get X
 */
export const updateCompanyPercent = async (req, { percent, applyTo = "following", userIds = [] }) => {
  const { IncentiveSetting } = getIncentiveModels(req);
  const value = parsePercent(percent);
  if (!["all", "following", "selected"].includes(applyTo)) throw new HttpError(400, "Invalid apply option");
  const settings = await getSettingsDoc(IncentiveSetting);
  const now = new Date();
  const by = req.user._id;
  const from = settings.companyPercent;

  if (applyTo === "selected") {
    const allowed = new Set((await salesUsers(req)).map((u) => String(u._id)));
    const ids = [...new Set((userIds || []).map(String))].filter((id) => allowed.has(id));
    if (!ids.length) throw new HttpError(400, "Select at least one sales person");
    for (const id of ids) {
      const row = settings.users.find((u) => idOf(u.user) === id);
      const custom = value !== settings.companyPercent;
      if (row) Object.assign(row, { percent: value, custom, updatedBy: by, updatedAt: now });
      else settings.users.push({ user: id, percent: value, custom, updatedBy: by, updatedAt: now });
    }
    settings.history.push({ action: "company_percent", applyTo, users: ids, from: null, to: value, by, at: now });
  } else {
    settings.companyPercent = value;
    if (applyTo === "all") {
      settings.users.forEach((u) => { u.custom = false; u.percent = value; u.updatedBy = by; u.updatedAt = now; });
    } else {
      settings.users.forEach((u) => { if (!u.custom) u.percent = value; });
    }
    settings.history.push({ action: "company_percent", applyTo, from, to: value, by, at: now });
  }
  if (settings.history.length > 500) settings.history = settings.history.slice(-500);
  settings.updatedBy = by;
  await settings.save();
  return getSettings(req);
};

/** One Sales user's own %, or { reset: true } to follow the company % again. */
export const updateUserPercent = async (req, userId, { percent, reset }) => {
  const { IncentiveSetting } = getIncentiveModels(req);
  if (!isValidId(userId)) throw new HttpError(400, "Invalid user");
  const isSales = (await salesUsers(req)).some((u) => String(u._id) === String(userId));
  if (!isSales) throw new HttpError(400, "Only Sales users get an incentive %");

  const settings = await getSettingsDoc(IncentiveSetting);
  const now = new Date();
  const by = req.user._id;
  const row = settings.users.find((u) => idOf(u.user) === String(userId));
  const from = percentFor(settings, userId).percent;

  if (reset) {
    if (row) Object.assign(row, { custom: false, percent: settings.companyPercent, updatedBy: by, updatedAt: now });
    settings.history.push({ action: "user_reset", user: userId, from, to: settings.companyPercent, by, at: now });
  } else {
    const value = parsePercent(percent);
    if (row) Object.assign(row, { custom: true, percent: value, updatedBy: by, updatedAt: now });
    else settings.users.push({ user: userId, percent: value, custom: true, updatedBy: by, updatedAt: now });
    settings.history.push({ action: "user_percent", user: userId, from, to: value, by, at: now });
  }
  if (settings.history.length > 500) settings.history = settings.history.slice(-500);
  settings.updatedBy = by;
  await settings.save();
  return getSettings(req);
};

/* ─────────────────── Invoice hooks (create / update / delete) ─────────────────── */

const notify = (userId, text, title, incentive, event, tenantDB) =>
  sendNotification(
    String(userId),
    text,
    "invoice",
    { incentiveId: String(incentive._id), event: `incentive_${event}`, incentive: true },
    // unique reference so the notification de-duplication never swallows it
    { title, referenceId: `incentive:${incentive._id}:${event}:${Date.now()}` },
    tenantDB
  ).catch((err) => console.error("Incentive notification error:", err));

export const money = (cur, n) => `${cur} ${(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Create (or bring back) the incentive for a newly paid invoice. */
const createForPaidInvoice = async (req, invoice) => {
  const { Incentive, IncentiveSetting, Deal } = getIncentiveModels(req);
  const dealId = idOf((invoice.items || []).find((i) => i?.deal)?.deal);
  if (!dealId || !isValidId(dealId)) return;

  const deal = await Deal.findById(dealId)
    .select("dealName assignedTo")
    .populate({
      path: "assignedTo",
      select: "firstName lastName role reportsTo",
      populate: [{ path: "role", select: "name" }, { path: "reportsTo", select: "firstName lastName" }],
    })
    .lean();
  const person = deal?.assignedTo;
  if (!person?._id || !isSalesRole(person.role)) return;

  const existing = await Incentive.findOne({ invoice: invoice._id, salesPerson: person._id });
  if (existing) {
    if (existing.status === "cancelled") {
      // Paid again after a cancel → back to pending with today's %
      const settings = await getSettingsDoc(IncentiveSetting);
      const { percent, source } = percentFor(settings, person._id);
      const calc = await calculate(req, invoice, percent);
      Object.assign(existing, calc, personSnapshot(person), {
        percentage: percent, percentSource: source, status: "pending", statusNote: "",
        invoicePaidAt: invoice.paidAt || new Date(), invoiceNumber: invoice.invoicenumber || existing.invoiceNumber,
        dealName: deal.dealName || existing.dealName,
      });
      existing.history.push({ action: "reinstated", fromStatus: "cancelled", toStatus: "pending", note: "Invoice paid again", at: new Date() });
      await existing.save();
      notify(person._id, `Your incentive of ${money(existing.tenantCurrency, existing.tenantAmount)} on invoice #${existing.invoiceNumber} is back (invoice paid again).`, "Incentive Earned", existing, "created", req.tenantDB);
    } else if (existing.needsReview) {
      existing.needsReview = false;
      existing.reviewReason = "";
      existing.history.push({ action: "invoice_repaid", note: "Invoice paid again — review flag cleared", at: new Date() });
      await existing.save();
    }
    return;
  }

  const settings = await getSettingsDoc(IncentiveSetting);
  const { percent, source } = percentFor(settings, person._id);
  if (!(percent > 0)) return;

  const calc = await calculate(req, invoice, percent);
  try {
    const incentive = await Incentive.create({
      invoice: invoice._id,
      invoiceNumber: invoice.invoicenumber || "",
      deal: deal._id,
      dealName: deal.dealName || "",
      salesPerson: person._id,
      ...personSnapshot(person),
      percentage: percent,
      percentSource: source,
      ...calc,
      invoicePaidAt: invoice.paidAt || new Date(),
      status: "pending",
      history: [{ action: "created", toStatus: "pending", note: `${percent}% of invoice amount without tax`, ...actor(req), at: new Date() }],
    });
    notify(
      person._id,
      `You earned an incentive of ${money(incentive.tenantCurrency, incentive.tenantAmount)} (${percent}%) on invoice #${incentive.invoiceNumber}${incentive.dealName ? ` for "${incentive.dealName}"` : ""}.`,
      "Incentive Earned", incentive, "created", req.tenantDB
    );
  } catch (err) {
    if (err?.code !== 11000) throw err; // created by a parallel request — fine
  }
};

/**
 * What the client pays minus every tax, in the invoice currency. Worked out
 * from the saved total, so discounts and a hand-edited price are respected.
 * Tax can sit in two places:
 *   • the invoice's own tax (a % or a fixed amount) on top of the price
 *   • product tax: a deal's catalog items carry their tax inside their line amount
 */
export const amountWithoutTax = (invoice) => {
  const total = Number(invoice.total) || 0;
  const tax = Math.max(Number(invoice.tax) || 0, 0);
  let net = total;
  // A tax value can be left on an invoice saved as "no tax": then the total is just the price
  const onTop = tax > 0 && Math.abs(total - ((Number(invoice.subtotal) || 0) - (Number(invoice.discount) || 0))) > 0.01;
  if (onTop) net = invoice.taxType === "percentage" ? total / (1 + tax / 100) : Math.max(total - tax, 0);

  let gross = 0, withoutTax = 0;
  for (const item of invoice.items || []) {
    const amount = Number(item?.amount) || 0;
    const rate = Math.max(Number(item?.taxRate) || 0, 0);
    const plain = (Number(item?.price) || 0) * (Number(item?.quantity) || 1);
    // price × quantity with no discount = the line was saved without its tax
    const taxInside = rate > 0 && (Number(item?.discount) > 0 || amount > plain + 0.01);
    gross += amount;
    withoutTax += taxInside ? amount / (1 + rate / 100) : amount;
  }
  return round2(gross > 0 ? net * (withoutTax / gross) : net);
};

export const calculate = async (req, invoice, percent) => {
  const tenantCurrency = tenantCurrencyOf(req, invoice);
  const baseAmount = amountWithoutTax(invoice);
  const amount = round2((baseAmount * percent) / 100);
  const tenantBaseAmount = await toTenantAmount(baseAmount, invoice, tenantCurrency);
  const tenantAmount = round2((tenantBaseAmount * percent) / 100);
  return { baseAmount, amount, currency: invoice.currency || tenantCurrency, tenantCurrency, tenantBaseAmount, tenantAmount, taxExcluded: true };
};

/** Invoice no longer paid / deleted: cancel open incentives, flag paid-out ones. */
const releaseForInvoice = async (req, invoiceId, reason) => {
  const { Incentive } = getIncentiveModels(req);
  const list = await Incentive.find({ invoice: invoiceId, status: { $in: ["pending", "on_hold", "paid"] } });
  const now = new Date();
  for (const inc of list) {
    if (inc.status === "paid") {
      inc.needsReview = true;
      inc.reviewReason = reason;
      inc.history.push({ action: "invoice_unpaid", note: reason, at: now });
      await inc.save();
      sendNotificationToAdmins(
        `Incentive on invoice #${inc.invoiceNumber} was already paid out, but ${reason.toLowerCase()}. Please review.`,
        "invoice",
        { incentiveId: String(inc._id), event: "incentive_review", incentive: true },
        { title: "Incentive Needs Review", referenceId: `incentive:${inc._id}:review:${now.getTime()}` },
        [],
        req.tenantDB
      ).catch((err) => console.error("Incentive review notification error:", err));
    } else {
      const from = inc.status;
      inc.status = "cancelled";
      inc.history.push({ action: "cancelled", fromStatus: from, toStatus: "cancelled", note: reason, at: now });
      await inc.save();
    }
  }
};

/**
 * Call after an invoice was created / updated. Never throws — an incentive
 * problem must not fail the invoice save.
 */
export const onInvoiceStatusChange = async (req, invoice, previousStatus) => {
  try {
    if (!req.tenantDB || !invoice) return;
    const wasPaid = previousStatus === "paid";
    const isPaid = invoice.status === "paid";
    if (isPaid && !wasPaid) await retryOnConflict(() => createForPaidInvoice(req, invoice));
    else if (!isPaid && wasPaid) await retryOnConflict(() => releaseForInvoice(req, invoice._id, "Invoice is no longer paid"));
  } catch (err) {
    console.error("Incentive (invoice status change) error:", err);
  }
  // The manager's monthly incentive is separate: a problem in one never stops the other
  try {
    if (!req.tenantDB || !invoice) return;
    const wasPaid = previousStatus === "paid";
    const isPaid = invoice.status === "paid";
    if (isPaid && !wasPaid) await addInvoiceToManager(req, invoice);
    else if (!isPaid && wasPaid) await removeInvoiceFromManager(req, invoice._id, "Invoice is no longer paid");
  } catch (err) {
    console.error("Manager incentive (invoice status change) error:", err);
  }
};

/** Call after invoices were deleted. Never throws. */
export const onInvoicesDeleted = async (req, invoiceIds = []) => {
  try {
    if (!req.tenantDB) return;
    for (const id of invoiceIds) await retryOnConflict(() => releaseForInvoice(req, id, "Invoice was deleted"));
  } catch (err) {
    console.error("Incentive (invoice delete) error:", err);
  }
  try {
    if (!req.tenantDB) return;
    for (const id of invoiceIds) await removeInvoiceFromManager(req, id, "Invoice was deleted");
  } catch (err) {
    console.error("Manager incentive (invoice delete) error:", err);
  }
};

/* ───────────────────────── Reading ───────────────────────── */

/**
 * Mongo filter for what this user may see:
 *   incentives permission → everything; everyone else → only their own.
 * A team manager does not see the team's incentives, only their own monthly
 * one (managerIncentive.service).
 * Returns { filter, scope } where scope is "all" | "own".
 */
export const visibilityFilter = async (req) => {
  await fillOldSnapshots(req);
  if (canManageIncentives(req)) return { filter: {}, scope: "all" };
  return { filter: { salesPerson: req.user._id }, scope: "own" };
};

/** Minutes between UTC and the viewer's clock (JS getTimezoneOffset), so "a day" is their day. */
const tzOf = (q) => {
  const n = Number(q?.tz);
  return Number.isFinite(n) && Math.abs(n) <= 14 * 60 ? n : 0;
};

const listFilter = async (req, q = {}, { ignoreStatus = false } = {}) => {
  const { filter, scope } = await visibilityFilter(req);
  const f = { ...filter };
  if (!ignoreStatus && q.status && q.status !== "all") {
    if (q.status === "needs_review") f.needsReview = true;
    else f.status = q.status;
  }
  if (q.salesPerson && isValidId(q.salesPerson) && scope !== "own") {
    // stay inside the visible set
    if (f.salesPerson?.$in) {
      f.salesPerson = f.salesPerson.$in.some((id) => String(id) === String(q.salesPerson))
        ? q.salesPerson
        : { $in: [] };
    } else {
      f.salesPerson = q.salesPerson;
    }
  }
  if (q.method && PAYMENT_METHODS.includes(q.method)) f["payment.method"] = q.method;
  if (q.from || q.to) {
    const shift = tzOf(q) * 60000;
    f.invoicePaidAt = {};
    if (q.from) f.invoicePaidAt.$gte = new Date(new Date(`${q.from}T00:00:00.000Z`).getTime() + shift);
    if (q.to) f.invoicePaidAt.$lte = new Date(new Date(`${q.to}T23:59:59.999Z`).getTime() + shift);
  }
  if (q.search && String(q.search).trim()) {
    const rx = new RegExp(String(q.search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    f.$or = [{ invoiceNumber: rx }, { dealName: rx }];
  }
  return { filter: f, scope };
};

const shapeRow = (r) => ({
  _id: r._id,
  invoice: idOf(r.invoice),
  invoiceNumber: r.invoiceNumber,
  deal: idOf(r.deal) || null,
  dealName: r.dealName,
  salesPerson: {
    _id: r.salesPerson._id, firstName: r.salesPerson.firstName, lastName: r.salesPerson.lastName,
    email: r.salesPerson.email, profileImage: r.salesPerson.profileImage, status: r.salesPerson.status,
    deleted: !!r.salesPerson.deleted,
  },
  percentage: r.percentage,
  percentSource: r.percentSource,
  baseAmount: r.baseAmount,
  amount: r.amount,
  currency: r.currency,
  tenantCurrency: r.tenantCurrency,
  tenantBaseAmount: r.tenantBaseAmount,
  tenantAmount: r.tenantAmount,
  taxExcluded: !!r.taxExcluded,
  invoicePaidAt: r.invoicePaidAt,
  status: r.status,
  statusNote: r.statusNote,
  payment: r.payment?.method
    ? { method: r.payment.method, otherName: r.payment.otherName || "", paidOn: r.payment.paidOn, reference: r.payment.reference, notes: r.payment.notes }
    : null,
  needsReview: !!r.needsReview,
  reviewReason: r.reviewReason || "",
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

/** Totals per status in the tenant currency. */
const sumByStatus = (rows) => {
  const out = { pending: { count: 0, amount: 0 }, paid: { count: 0, amount: 0 }, on_hold: { count: 0, amount: 0 }, rejected: { count: 0, amount: 0 }, cancelled: { count: 0, amount: 0 } };
  for (const r of rows) {
    const b = out[r.status] || (out[r.status] = { count: 0, amount: 0 });
    b.count += 1;
    b.amount = round2(b.amount + (Number(r.tenantAmount) || 0));
  }
  return out;
};

/** "Earned" = everything still owed or paid (not rejected / cancelled). */
const EARNED = ["pending", "paid", "on_hold"];

const sortOf = (sort) =>
  ({ oldest: { invoicePaidAt: 1, createdAt: 1, _id: 1 }, amount: { tenantAmount: -1, _id: -1 } }[sort] || { invoicePaidAt: -1, createdAt: -1, _id: -1 });

/**
 * Stage totals + small extra facts for the summary cards. The database does the
 * counting, so a big list stays fast: one group per stage, person and method.
 */
const cardTotals = async (Incentive, filter, tz) => {
  const DAY = 864e5;
  const now = Date.now();
  const local = new Date(now - tz * 60000); // the viewer's clock, read with getUTC*
  const today = Math.floor(local / DAY);
  const monthStart = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) + tz * 60000);
  const over30 = new Date((today - 30) * DAY + tz * 60000);
  const since = { $ifNull: ["$invoicePaidAt", "$createdAt"] };
  const otherName = { $cond: [{ $eq: ["$payment.method", "other"] }, { $ifNull: ["$payment.otherName", ""] }, ""] };
  const amountIf = (cond) => ({ $sum: { $cond: [cond, "$tenantAmount", 0] } });
  const countIf = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });

  const groups = await Incentive.aggregate([
    { $match: Incentive.find(filter).cast(Incentive) }, // aggregate doesn't turn text ids into ids itself
    { $group: {
      _id: { status: "$status", person: "$salesPerson", method: "$payment.method", other: { $toLower: otherName } },
      count: { $sum: 1 }, amount: { $sum: "$tenantAmount" }, biggest: { $max: "$tenantAmount" },
      thisMonth: amountIf({ $gte: [since, monthStart] }),
      oldest: { $min: since }, over30: countIf({ $lt: [since, over30] }),
      review: countIf("$needsReview"), reviewAmount: amountIf("$needsReview"),
      lastPaidOn: { $max: "$payment.paidOn" }, otherName: { $first: otherName },
    } },
  ]);

  const byStatus = sumByStatus([]);
  const facts = {
    people: new Set(groups.map((g) => String(g._id.person))).size,
    earnedThisMonth: 0, lastPaidOn: null, topMethod: null,
    pendingLongestDays: 0, pendingOver30: 0, onHoldLongestDays: 0, onHoldBiggest: 0, reviewAmount: 0,
  };
  const methods = new Map();
  let needsReview = 0;
  for (const g of groups) {
    const { status, method, other } = g._id;
    const days = g.oldest ? Math.max(0, today - Math.floor((g.oldest - tz * 60000) / DAY)) : 0;
    if (byStatus[status]) {
      byStatus[status].count += g.count;
      byStatus[status].amount += g.amount;
    }
    needsReview += g.review;
    facts.reviewAmount += g.reviewAmount;
    if (["pending", "paid", "on_hold"].includes(status)) facts.earnedThisMonth += g.thisMonth;
    if (status === "pending") {
      facts.pendingLongestDays = Math.max(facts.pendingLongestDays, days);
      facts.pendingOver30 += g.over30;
    } else if (status === "on_hold") {
      facts.onHoldLongestDays = Math.max(facts.onHoldLongestDays, days);
      facts.onHoldBiggest = Math.max(facts.onHoldBiggest, g.biggest);
    } else if (status === "paid" && method) {
      if (g.lastPaidOn && (!facts.lastPaidOn || g.lastPaidOn > facts.lastPaidOn)) facts.lastPaidOn = g.lastPaidOn;
      const k = `${method}:${other}`;
      if (!methods.has(k)) methods.set(k, { method, otherName: g.otherName, count: 0 });
      methods.get(k).count += g.count;
    }
  }
  for (const k of Object.keys(byStatus)) byStatus[k].amount = round2(byStatus[k].amount);
  facts.earnedThisMonth = round2(facts.earnedThisMonth);
  facts.reviewAmount = round2(facts.reviewAmount);
  facts.topMethod = [...methods.values()].sort((a, b) => b.count - a.count)[0] || null;
  return { byStatus, needsReview, facts };
};

export const listIncentives = async (req, q = {}) => {
  const { Incentive } = getIncentiveModels(req);
  const { filter, scope } = await listFilter(req, q);
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(q.limit, 10) || 25));

  const [rows, total] = await Promise.all([
    Incentive.find(filter).select("-history").sort(sortOf(q.sort)).skip((page - 1) * limit).limit(limit).lean(),
    Incentive.countDocuments(filter),
  ]);
  await withPeople(req, rows);

  // Stage totals for the same filters (any status) → the summary chips
  const { filter: allStatus } = await listFilter(req, q, { ignoreStatus: true });
  const totals = await cardTotals(Incentive, allStatus, tzOf(q));

  return {
    scope,
    canManage: scope === "all",
    currency: tenantCurrencyOf(req),
    page, limit, total, pages: Math.max(1, Math.ceil(total / limit)),
    ...totals, // byStatus, needsReview, facts
    incentives: rows.map(shapeRow),
  };
};

/** Every row matching the list's filters + search (no paging) — for the Excel export. */
export const exportIncentives = async (req, q = {}) => {
  const { Incentive } = getIncentiveModels(req);
  const { filter, scope } = await listFilter(req, q);
  const rows = await withPeople(req, await Incentive.find(filter).select("-history").sort(sortOf(q.sort)).lean());
  return { scope, currency: tenantCurrencyOf(req), total: rows.length, incentives: rows.map(shapeRow) };
};

/**
 * "You can earn": what the logged-in sales person gets once their unpaid
 * invoices are paid. An estimate at today's % — nothing is stored. Invoices
 * that already have an incentive for them are left out (no second one would
 * be created).
 */
export const getPotential = async (req) => {
  const { Incentive, IncentiveSetting, Invoice, Deal } = getIncentiveModels(req);
  const result = { currency: tenantCurrencyOf(req), percentage: 0, total: 0, count: 0, invoices: [] };
  if (!isSalesRole(req.user?.role)) return result;

  const { percent } = percentFor(await getSettingsDoc(IncentiveSetting), req.user._id);
  result.percentage = percent;
  if (!(percent > 0)) return result;

  const deals = await Deal.find({ assignedTo: req.user._id }).select("dealName").lean();
  if (!deals.length) return result;
  const dealNames = new Map(deals.map((d) => [String(d._id), d.dealName || ""]));

  const [invoices, existing] = await Promise.all([
    Invoice.find({ "items.deal": { $in: deals.map((d) => d._id) }, status: { $ne: "paid" } })
      .select("invoicenumber items subtotal discount tax taxType total currency preferredCurrency totalPreferredCurrencyValue status dueDate")
      .sort({ dueDate: 1 })
      .lean(),
    Incentive.find({ salesPerson: req.user._id, status: { $ne: "cancelled" } }).select("invoice").lean(),
  ]);
  const done = new Set(existing.map((e) => idOf(e.invoice)));

  for (const inv of invoices) {
    const dealId = idOf((inv.items || []).find((i) => i?.deal)?.deal);
    if (!dealNames.has(dealId) || done.has(String(inv._id))) continue;
    const { tenantAmount } = await calculate(req, inv, percent);
    if (!(tenantAmount > 0)) continue;
    result.invoices.push({
      _id: inv._id, invoiceNumber: inv.invoicenumber || "", dealName: dealNames.get(dealId),
      status: inv.status, dueDate: inv.dueDate, tenantAmount,
    });
    result.total = round2(result.total + tenantAmount);
  }
  result.count = result.invoices.length;
  return result;
};

const loadVisible = async (req, id) => {
  const { Incentive } = getIncentiveModels(req);
  if (!isValidId(id)) throw new HttpError(404, "Incentive not found");
  const { filter } = await visibilityFilter(req);
  const doc = await Incentive.findOne({ _id: id, ...filter });
  if (!doc) throw new HttpError(404, "Incentive not found");
  return doc;
};

const ACTION_TEXT = {
  created: "Incentive created",
  status_changed: "Stage changed",
  payment_recorded: "Payment recorded",
  payment_updated: "Payment details updated",
  edited: "Incentive amount changed",
  cancelled: "Incentive cancelled",
  reinstated: "Incentive reinstated",
  invoice_unpaid: "Invoice no longer paid — needs review",
  invoice_repaid: "Invoice paid again",
};
export const STATUS_LABEL = { pending: "Pending", paid: "Paid", on_hold: "On Hold", rejected: "Rejected", cancelled: "Cancelled" };
export const METHOD_LABEL = { cash: "Cash", cheque: "Cheque", upi: "UPI", bank_transfer: "Bank Transfer", online: "Online Payment", other: "Other" };
/** "Gift card" when an "other" payment was given a name, else the normal label. */
export const methodText = (p) => (p?.method === "other" && p.otherName) || METHOD_LABEL[p?.method] || p?.method || "";

/** One readable line per history entry (also used for deal / invoice activity). */
export const describeHistory = (h, inc) => {
  const who = fullName(inc.salesPerson) || "the sales person";
  const amt = money(inc.tenantCurrency, inc.tenantAmount);
  const inv = inc.invoiceNumber ? ` on Invoice #${inc.invoiceNumber}` : "";
  switch (h.action) {
    case "created":
      return `Incentive of ${amt} (${inc.percentage}%) created for ${who}${inv}`;
    case "payment_recorded":
      return `Incentive of ${amt} paid to ${who}${inv}${h.changes?.method ? ` via ${methodText(h.changes)}` : ""}`;
    case "payment_updated":
      return `Incentive payment details updated for ${who}${inv}`;
    case "status_changed":
      return `Incentive for ${who}${inv} moved from ${STATUS_LABEL[h.fromStatus] || h.fromStatus} to ${STATUS_LABEL[h.toStatus] || h.toStatus}${h.note ? ` — ${h.note}` : ""}`;
    case "edited": {
      const p = h.changes?.percentage;
      const a = h.changes?.tenantAmount;
      return `Incentive for ${who}${inv} changed${p ? ` from ${p[0]}% to ${p[1]}%` : ""}${a ? ` (${money(inc.tenantCurrency, a[0])} → ${money(inc.tenantCurrency, a[1])})` : ""}${h.note ? ` — ${h.note}` : ""}`;
    }
    case "cancelled":
      return `Incentive for ${who}${inv} cancelled — ${h.note || "invoice no longer paid"}`;
    case "reinstated":
      return `Incentive for ${who}${inv} reinstated — invoice paid again`;
    case "invoice_unpaid":
      return `Incentive already paid to ${who}${inv}, but ${String(h.note || "the invoice is no longer paid").toLowerCase()} — needs review`;
    case "invoice_repaid":
      return `Invoice${inc.invoiceNumber ? ` #${inc.invoiceNumber}` : ""} paid again — incentive review cleared`;
    default:
      return ACTION_TEXT[h.action] || "Incentive updated";
  }
};

export const getIncentive = async (req, id) => {
  const doc = await loadVisible(req, id);
  await doc.populate([
    { path: "invoice", select: "invoicenumber total currency status paidAt dueDate createdAt" },
    { path: "deal", select: "dealName stage value" },
  ]);
  const [o] = await withPeople(req, [doc.toObject()]);
  const { scope } = await visibilityFilter(req);
  return {
    ...shapeRow({ ...o, invoice: o.invoice?._id || o.invoice, deal: o.deal?._id || o.deal }),
    canManage: scope === "all",
    invoiceInfo: o.invoice?._id
      ? { _id: o.invoice._id, invoiceNumber: o.invoice.invoicenumber, total: Number(o.invoice.total) || 0, currency: o.invoice.currency, status: o.invoice.status, paidAt: o.invoice.paidAt }
      : null, // invoice deleted
    dealInfo: o.deal?._id ? { _id: o.deal._id, dealName: o.deal.dealName, stage: o.deal.stage } : null,
    paymentRecordedBy: o.payment?.recordedBy?._id ? fullName(o.payment.recordedBy) : "",
    paymentRecordedAt: o.payment?.recordedAt || null,
    // Only those who manage incentives see the history (not sales persons or team managers)
    canSeeHistory: scope === "all",
    history: (scope !== "all" ? [] : [...(o.history || [])])
      .sort((a, b) => new Date(b.at) - new Date(a.at))
      .map((h) => ({
        _id: h._id, action: h.action, fromStatus: h.fromStatus, toStatus: h.toStatus, note: h.note,
        changes: h.changes, at: h.at,
        by: h.by?._id ? fullName(h.by) : "System",
        description: describeHistory(h, o),
      })),
  };
};

/** Incentives of one invoice (scoped) — for the invoice page card + activity. */
export const incentivesForInvoice = async (req, invoiceId) => {
  const { Incentive } = getIncentiveModels(req);
  if (!isValidId(invoiceId)) return { incentives: [] };
  const { filter, scope } = await visibilityFilter(req);
  const docs = await withPeople(req, await Incentive.find({ invoice: invoiceId, ...filter }).lean());
  return {
    canManage: scope === "all",
    incentives: docs.map((d) => ({
      ...shapeRow(d),
      events: (d.history || []).map((h) => ({ action: h.action, description: describeHistory(h, d), by: h.by?._id ? fullName(h.by) : "System", at: h.at })),
    })),
  };
};

/** invoiceId → small badge info for the Invoices list (scoped). */
export const invoiceIncentiveMap = async (req) => {
  const { Incentive } = getIncentiveModels(req);
  const { filter } = await visibilityFilter(req);
  const docs = await withPeople(req, await Incentive.find(filter)
    .select("invoice status tenantAmount tenantCurrency percentage salesPerson salesPersonName needsReview")
    .lean());
  const map = {};
  for (const d of docs) {
    const k = idOf(d.invoice);
    // one invoice = one deal = one sales person; keep the most relevant if ever more
    if (map[k] && map[k].status !== "cancelled") continue;
    map[k] = {
      _id: d._id, status: d.status, tenantAmount: d.tenantAmount, tenantCurrency: d.tenantCurrency,
      percentage: d.percentage, salesPerson: fullName(d.salesPerson), needsReview: !!d.needsReview,
    };
  }
  return map;
};

/** Deal activity entries for this deal's incentives (only those this user may see). */
export const dealIncentiveEvents = async (req, dealId) => {
  if (!req.tenantDB || !isValidId(dealId)) return [];
  const { Incentive } = getIncentiveModels(req);
  const { filter } = await visibilityFilter(req);
  const docs = await withPeople(req, await Incentive.find({ deal: dealId, ...filter }).lean());
  const events = [];
  for (const d of docs) {
    for (const h of d.history || []) events.push({ incentive: d, h });
  }
  return events;
};

/**
 * Analysis for the module's dashboard. Same visibility rules.
 * Query: from, to (invoice paid date), salesPerson.
 */
export const getAnalysis = async (req, q = {}) => {
  const { Incentive } = getIncentiveModels(req);
  const { filter, scope } = await listFilter(req, { from: q.from, to: q.to, salesPerson: q.salesPerson }, { ignoreStatus: true });
  const rows = await withPeople(req, await Incentive.find(filter)
    .select("status tenantAmount invoicePaidAt salesPerson salesPersonName payment.method payment.paidOn needsReview")
    .lean());

  const byStatus = sumByStatus(rows);
  const earnedRows = rows.filter((r) => EARNED.includes(r.status));

  // Month by month: earned (by invoice paid date) vs paid out (by pay date)
  const months = new Map();
  const bucket = (k) => months.get(k) || months.set(k, { month: k, earned: 0, paid: 0, count: 0 }).get(k);
  const keyOf = (d) => { const x = new Date(d); return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, "0")}`; };
  for (const r of earnedRows) {
    if (r.invoicePaidAt) { const b = bucket(keyOf(r.invoicePaidAt)); b.earned = round2(b.earned + r.tenantAmount); b.count += 1; }
  }
  for (const r of rows) {
    if (r.status === "paid" && r.payment?.paidOn) { const b = bucket(keyOf(r.payment.paidOn)); b.paid = round2(b.paid + r.tenantAmount); }
  }

  const result = {
    scope,
    currency: tenantCurrencyOf(req),
    totals: {
      earned: round2(earnedRows.reduce((s, r) => s + r.tenantAmount, 0)),
      paid: byStatus.paid.amount,
      outstanding: round2(byStatus.pending.amount + byStatus.on_hold.amount),
      count: rows.length,
      needsReview: rows.filter((r) => r.needsReview).length,
    },
    byStatus,
    byMonth: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)),
  };

  if (scope !== "own") {
    const people = new Map();
    for (const r of rows) {
      const k = idOf(r.salesPerson);
      const p = people.get(k) || {
        salesPerson: { _id: r.salesPerson._id, firstName: r.salesPerson.firstName, lastName: r.salesPerson.lastName, profileImage: r.salesPerson.profileImage, deleted: !!r.salesPerson.deleted },
        earned: 0, paid: 0, outstanding: 0, count: 0,
      };
      if (EARNED.includes(r.status)) { p.earned = round2(p.earned + r.tenantAmount); p.count += 1; }
      if (r.status === "paid") p.paid = round2(p.paid + r.tenantAmount);
      if (r.status === "pending" || r.status === "on_hold") p.outstanding = round2(p.outstanding + r.tenantAmount);
      people.set(k, p);
    }
    result.byPerson = [...people.values()].filter((p) => p.count > 0).sort((a, b) => b.earned - a.earned);
  }
  if (scope === "all") {
    const methods = new Map();
    for (const r of rows) {
      if (r.status !== "paid" || !r.payment?.method) continue;
      const m = methods.get(r.payment.method) || { method: r.payment.method, count: 0, amount: 0 };
      m.count += 1; m.amount = round2(m.amount + r.tenantAmount);
      methods.set(r.payment.method, m);
    }
    result.byMethod = [...methods.values()].sort((a, b) => b.amount - a.amount);
  }
  return result;
};

const DAY = 24 * 60 * 60 * 1000;
export const INSIGHT_PERIODS = ["overall", "this_month", "last_month", "this_quarter", "this_year"];

/**
 * The chosen period and the one before it, as [from, to) in the viewer's time.
 * A period still running is compared with the same number of days of the
 * previous one (1–15 Dec with 1–15 Nov), so nobody looks "down" mid-month.
 */
const periodRanges = (period, tz, now = new Date()) => {
  const local = new Date(now.getTime() - tz * 60000); // read with getUTC*
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const at = (yy, mm, dd = 1) => new Date(Date.UTC(yy, mm, dd) + tz * 60000);
  if (period === "last_month") {
    return { from: at(y, m - 1), to: at(y, m), prevFrom: at(y, m - 2), prevTo: at(y, m - 1) };
  }
  const [start, months] = period === "this_year" ? [0, 12] : period === "this_quarter" ? [m - (m % 3), 3] : [m, 1];
  const from = at(y, start);
  const prevFrom = at(y, start - months);
  const elapsed = at(y, m, local.getUTCDate() + 1) - from; // up to the end of today
  return { from, to: at(y, start + months), prevFrom, prevTo: new Date(Math.min(prevFrom.getTime() + elapsed, from.getTime())) };
};

// Days between the client paying and the sales person being paid
const waitZone = (days) => (days <= 7 ? "new" : days <= 30 ? "waiting" : "late");
const emptyZones = () => ({ new: { count: 0, amount: 0 }, waiting: { count: 0, amount: 0 }, late: { count: 0, amount: 0 } });
const DOTS_PER_ZONE = 25; // the chart draws at most this many; totals always cover all

/**
 * Data for the Analysis tab. Same visibility as the list.
 * Query: period (INSIGHT_PERIODS, default overall), salesPerson, tz.
 *   waiting — pending incentives right now, whatever the period
 *   months  — earned in each of the last 6 months (12 for overall / this year)
 *   top     — per person: sales brought in (paid invoices) and incentive earned
 *   growth  — earned per person, this period vs the previous one (not for overall)
 *   stages  — incentives of invoices paid in the period, per stage
 *   methods — payouts in the period per payment method; a named "other" method is its own row
 *   speed   — days from invoice paid to incentive paid, for payouts in the period
 */
export const getInsights = async (req, q = {}) => {
  const { Incentive } = getIncentiveModels(req);
  const tz = tzOf(q);
  const period = INSIGHT_PERIODS.includes(q.period) ? q.period : "overall";
  const overall = period === "overall";
  const now = new Date();
  const range = overall ? null : periodRanges(period, tz, now);
  const { filter, scope } = await listFilter(req, { salesPerson: q.salesPerson }, { ignoreStatus: true });
  const onePerson = scope === "own" || !!(q.salesPerson && isValidId(q.salesPerson));

  const local = (d) => new Date(new Date(d).getTime() - tz * 60000); // the viewer's clock, read with getUTC*
  const monthKey = (d) => {
    const x = local(d);
    return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, "0")}`;
  };
  const daysBetween = (a, b) => Math.max(0, Math.floor(local(b) / DAY) - Math.floor(local(a) / DAY)); // calendar days
  const monthStart = (back) => new Date(Date.UTC(local(now).getUTCFullYear(), local(now).getUTCMonth() - back, 1) + tz * 60000);
  const monthCount = overall || period === "this_year" ? 12 : 6;

  const earnedSince = range && { invoicePaidAt: { $gte: new Date(Math.min(range.prevFrom, monthStart(monthCount - 1))) } };
  const paidSince = range && { "payment.paidOn": { $gte: range.prevFrom, $lt: range.to } };
  const [earnedRows, paidRows, pendingRows] = await Promise.all([
    Incentive.find({ ...filter, ...earnedSince })
      .select("status tenantAmount tenantBaseAmount invoicePaidAt salesPerson salesPersonName").lean(),
    Incentive.find({ ...filter, status: "paid", ...paidSince })
      .select("invoiceNumber tenantAmount invoicePaidAt payment.method payment.otherName payment.paidOn salesPerson salesPersonName").lean(),
    Incentive.find({ ...filter, status: "pending" })
      .select("invoiceNumber tenantAmount invoicePaidAt createdAt salesPerson salesPersonName").lean(),
  ]);
  const inNow = (d) => !range || (d && d >= range.from && d < range.to);
  const inBefore = (d) => !!range && d && d >= range.prevFrom && d < range.prevTo;
  const add = (o, r) => { o.count += 1; o.amount = round2(o.amount + r.tenantAmount); };
  const sum = (rows) => round2(rows.reduce((s, r) => s + r.tenantAmount, 0));

  // Waiting right now, longest first
  const zones = emptyZones();
  const items = [];
  pendingRows
    .map((r) => ({ r, days: daysBetween(r.invoicePaidAt || r.createdAt, now) }))
    .sort((a, b) => b.days - a.days)
    .forEach(({ r, days }) => {
      const zone = waitZone(days);
      add(zones[zone], r);
      if (zones[zone].count <= DOTS_PER_ZONE) items.push({ r, days, zone });
    });
  await withPeople(req, items.map((i) => i.r));

  // Paid out in the period: how, and how fast
  const paidNow = paidRows.filter((r) => inNow(r.payment?.paidOn));
  const methods = new Map();
  for (const r of paidNow) {
    const method = r.payment?.method || "other";
    // Named "other" methods count on their own; "gift card" and "Gift Card" are the same one
    const name = method === "other" ? r.payment?.otherName || "" : "";
    const k = `${method}:${name.toLowerCase()}`;
    if (!methods.has(k)) methods.set(k, { method, name, count: 0, amount: 0 });
    add(methods.get(k), r);
  }
  const timed = (rows) => rows
    .filter((r) => r.invoicePaidAt && r.payment?.paidOn)
    .map((r) => ({ r, days: daysBetween(r.invoicePaidAt, r.payment.paidOn) }));
  const average = (list) => (list.length ? Math.round((list.reduce((s, x) => s + x.days, 0) / list.length) * 10) / 10 : null);
  const speedNow = timed(paidNow).sort((a, b) => a.days - b.days);
  const speedZones = emptyZones();
  speedNow.forEach(({ r, days }) => add(speedZones[waitZone(days)], r));
  const ends = speedNow.length ? [speedNow[0], speedNow[speedNow.length - 1]] : [];
  await withPeople(req, [...new Set(ends.map((e) => e.r))]);
  const [fastest = null, slowest = null] = ends.map(({ r, days }) => ({
    _id: r._id, invoiceNumber: r.invoiceNumber, salesPerson: fullName(r.salesPerson), days,
  }));

  // Earned
  const earned = earnedRows.filter((r) => EARNED.includes(r.status));
  const earnedNow = earned.filter((r) => inNow(r.invoicePaidAt));
  const earnedBefore = earned.filter((r) => inBefore(r.invoicePaidAt));
  const byMonth = new Map(Array.from({ length: monthCount }, (_, i) => [monthKey(monthStart(monthCount - 1 - i)), 0]));
  for (const r of earned) {
    const k = r.invoicePaidAt && monthKey(r.invoicePaidAt);
    if (byMonth.has(k)) byMonth.set(k, round2(byMonth.get(k) + r.tenantAmount));
  }

  const result = {
    scope, onePerson, period, range,
    currency: tenantCurrencyOf(req),
    earned: { now: sum(earnedNow), before: range ? sum(earnedBefore) : null },
    waiting: {
      count: pendingRows.length,
      amount: sum(pendingRows),
      zones,
      items: items.map(({ r, days, zone }) => ({
        _id: r._id, invoiceNumber: r.invoiceNumber, salesPerson: fullName(r.salesPerson), amount: r.tenantAmount, days, zone,
      })),
    },
    months: [...byMonth].map(([month, amount]) => ({ month, amount })),
    stages: sumByStatus(earnedRows.filter((r) => inNow(r.invoicePaidAt))),
    methods: [...methods.values()].sort((a, b) => b.amount - a.amount),
    speed: {
      count: speedNow.length, average: average(speedNow), averageBefore: range ? average(timed(paidRows.filter((r) => inBefore(r.payment?.paidOn)))) : null,
      zones: speedZones, fastest, slowest,
    },
    top: null, growth: null,
  };
  if (onePerson) return result;

  const people = new Map();
  for (const [key, rows] of [["now", earnedNow], ["before", earnedBefore]]) {
    for (const r of rows) {
      const k = idOf(r.salesPerson);
      if (!people.has(k)) people.set(k, { salesPerson: r.salesPerson, salesPersonName: r.salesPersonName, now: 0, before: 0, sales: 0, count: 0 });
      const p = people.get(k);
      p[key] = round2(p[key] + r.tenantAmount);
      if (key === "now") { p.sales = round2(p.sales + (Number(r.tenantBaseAmount) || 0)); p.count += 1; }
    }
  }
  const list = (await withPeople(req, [...people.values()]))
    .map((p) => ({ _id: p.salesPerson._id, name: fullName(p.salesPerson), now: p.now, before: p.before, sales: p.sales, count: p.count }));
  result.top = list.filter((p) => p.count > 0)
    .sort((a, b) => b.sales - a.sales || b.now - a.now)
    .map(({ _id, name, sales, now: amount, count }) => ({ _id, name, sales, earned: amount, count }));
  if (range) {
    result.growth = list
      .map(({ _id, name, now: amount, before }) => ({ _id, name, now: amount, before }))
      .sort((a, b) => (b.now - b.before) - (a.now - a.before));
  }
  return result;
};

/** Small summary for the dashboard card. */
export const getSummary = async (req) => {
  const a = await getAnalysis(req, {});
  const { Incentive } = getIncentiveModels(req);
  const { filter } = await visibilityFilter(req);
  const recent = await withPeople(req, await Incentive.find({ ...filter, status: { $ne: "cancelled" } })
    .select("invoiceNumber dealName status tenantAmount tenantCurrency percentage invoicePaidAt salesPerson salesPersonName")
    .sort({ invoicePaidAt: -1, createdAt: -1 })
    .limit(20)
    .lean());
  // Own card also shows what's still waiting on client payment; an extra, so
  // a problem here must not break the card.
  const potential = a.scope === "own"
    ? await getPotential(req).then((p) => ({ total: p.total, count: p.count }))
      .catch((err) => { console.error("Incentive potential error:", err); return null; })
    : null;
  return {
    potential,
    scope: a.scope,
    currency: a.currency,
    totals: a.totals,
    byStatus: a.byStatus,
    byPerson: a.byPerson || null,
    recent: recent.map((r) => ({
      _id: r._id, invoiceNumber: r.invoiceNumber, dealName: r.dealName, status: r.status,
      tenantAmount: r.tenantAmount, percentage: r.percentage, invoicePaidAt: r.invoicePaidAt,
      salesPerson: fullName(r.salesPerson),
    })),
  };
};

/* ───────────────────────── Managing (incentives permission) ───────────────────────── */

export const requireManage = (req) => {
  if (!canManageIncentives(req)) throw new HttpError(403, "You don't have permission to manage incentives");
};

export const parsePayment = (p = {}, { requireAll = true } = {}) => {
  const method = p.method;
  if (requireAll || method !== undefined) {
    if (!PAYMENT_METHODS.includes(method)) throw new HttpError(400, "Choose a payment method");
  }
  let paidOn;
  if (p.paidOn === undefined || p.paidOn === null || p.paidOn === "") {
    if (requireAll) paidOn = new Date();
  } else {
    paidOn = new Date(p.paidOn);
    if (Number.isNaN(paidOn.getTime())) throw new HttpError(400, "Invalid pay date");
  }
  const clean = (s) => (s === undefined ? undefined : String(s || "").trim().slice(0, 500));
  const otherName = p.otherName === undefined ? undefined : String(p.otherName || "").trim().replace(/\s+/g, " ").slice(0, 50);
  return { method, otherName, paidOn, reference: clean(p.reference), notes: clean(p.notes) };
};

/**
 * Move to another stage. Body: { status, note, payment: { method, otherName, paidOn, reference, notes } }.
 * Payment is required when moving to "paid".
 */
export const changeStatus = async (req, id, body = {}) => {
  requireManage(req);
  const doc = await loadVisible(req, id);
  await applyStatus(req, doc, body);
  return getIncentive(req, id);
};

const applyStatus = async (req, doc, body) => {
  const to = body.status;
  if (!INCENTIVE_MANUAL_STATUSES.includes(to)) throw new HttpError(400, "Invalid stage");
  if (doc.status === "cancelled") throw new HttpError(400, "A cancelled incentive can't be changed — its invoice is no longer paid");
  if (doc.status === to) throw new HttpError(400, `Already ${STATUS_LABEL[to]}`);

  const from = doc.status;
  const note = String(body.note || "").trim().slice(0, 500);
  const now = new Date();
  const who = actor(req);

  if (to === "paid") {
    const p = parsePayment(body.payment || {}, { requireAll: true });
    const otherName = p.method === "other" ? p.otherName || "" : "";
    doc.payment = { method: p.method, otherName, paidOn: p.paidOn, reference: p.reference || "", notes: p.notes || "", recordedBy: who.by, recordedByName: who.byName, recordedAt: now };
    doc.history.push({ action: "payment_recorded", fromStatus: from, toStatus: "paid", note, changes: { method: p.method, otherName, paidOn: p.paidOn, reference: p.reference || "" }, ...who, at: now });
  } else {
    if (from === "paid") {
      // payout undone — keep what it was in the log
      const previousPayment = {
        method: doc.payment?.method, otherName: doc.payment?.otherName || "", paidOn: doc.payment?.paidOn,
        reference: doc.payment?.reference || "", notes: doc.payment?.notes || "",
      };
      doc.history.push({ action: "status_changed", fromStatus: from, toStatus: to, note, changes: { previousPayment }, ...who, at: now });
      doc.payment = {};
      doc.needsReview = false;
      doc.reviewReason = "";
    } else {
      doc.history.push({ action: "status_changed", fromStatus: from, toStatus: to, note, ...who, at: now });
    }
  }
  doc.status = to;
  doc.statusNote = ["on_hold", "rejected"].includes(to) ? note : "";
  await saveChange(doc);

  if (to === "paid") {
    notify(doc.salesPerson, `Your incentive of ${money(doc.tenantCurrency, doc.tenantAmount)} on invoice #${doc.invoiceNumber} was paid via ${methodText(doc.payment)}.`, "Incentive Paid", doc, "paid", req.tenantDB);
  } else if (to === "rejected") {
    notify(doc.salesPerson, `Your incentive on invoice #${doc.invoiceNumber} was rejected${note ? `: ${note}` : "."}`, "Incentive Rejected", doc, "rejected", req.tenantDB);
  } else if (to === "on_hold") {
    notify(doc.salesPerson, `Your incentive on invoice #${doc.invoiceNumber} is on hold${note ? `: ${note}` : "."}`, "Incentive On Hold", doc, "on_hold", req.tenantDB);
  }
};

const BULK_LIMIT = 200;

/**
 * Mark many pending incentives as paid with one payment (method, pay date, ...).
 * Body: { ids, payment }. Only pending ones are paid; on hold / rejected need a
 * decision each, so they're skipped and reported, never paid silently.
 */
export const bulkPay = async (req, { ids, payment } = {}) => {
  requireManage(req);
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter(isValidId);
  if (!list.length) throw new HttpError(400, "Select at least one incentive");
  if (list.length > BULK_LIMIT) throw new HttpError(400, `Select up to ${BULK_LIMIT} incentives at a time`);
  parsePayment(payment || {}, { requireAll: true }); // wrong payment → stop before touching anything

  const { Incentive } = getIncentiveModels(req);
  const docs = await Incentive.find({ _id: { $in: list } });
  const skipped = [];
  let paidCount = 0;
  let paidAmount = 0;
  for (const doc of docs) {
    if (doc.status !== "pending") {
      skipped.push({ _id: doc._id, invoiceNumber: doc.invoiceNumber, reason: `Is ${STATUS_LABEL[doc.status]}` });
      continue;
    }
    try {
      await applyStatus(req, doc, { status: "paid", payment });
      paidCount += 1;
      paidAmount = round2(paidAmount + doc.tenantAmount);
    } catch (err) {
      console.error("Bulk incentive payment error:", err);
      skipped.push({ _id: doc._id, invoiceNumber: doc.invoiceNumber, reason: err?.status ? err.message : "Could not be saved" });
    }
  }
  const found = new Set(docs.map((d) => String(d._id)));
  for (const id of list) if (!found.has(id)) skipped.push({ _id: id, invoiceNumber: "", reason: "Not found" });
  return { paidCount, paidAmount, currency: tenantCurrencyOf(req), skipped };
};

/** Edit the payment details of a paid incentive. */
export const updatePayment = async (req, id, body = {}) => {
  requireManage(req);
  const doc = await loadVisible(req, id);
  if (doc.status !== "paid") throw new HttpError(400, "Only a paid incentive has payment details");
  const p = parsePayment(body, { requireAll: false });
  const snapshot = () => ({ method: doc.payment.method, otherName: doc.payment.otherName || "", paidOn: doc.payment.paidOn, reference: doc.payment.reference, notes: doc.payment.notes });
  const before = snapshot();
  if (p.method !== undefined) doc.payment.method = p.method;
  if (doc.payment.method !== "other") doc.payment.otherName = "";
  else if (p.otherName !== undefined) doc.payment.otherName = p.otherName;
  if (p.paidOn !== undefined) doc.payment.paidOn = p.paidOn;
  if (p.reference !== undefined) doc.payment.reference = p.reference;
  if (p.notes !== undefined) doc.payment.notes = p.notes;
  doc.history.push({ action: "payment_updated", changes: { before, after: snapshot() }, ...actor(req), at: new Date() });
  await saveChange(doc);
  return getIncentive(req, id);
};

/**
 * Change the % or the amount of one incentive (special cases).
 * Body: { percentage } or { tenantAmount }, plus an optional note.
 * Not allowed once paid (move it out of Paid first) or when cancelled.
 */
export const editAmount = async (req, id, body = {}) => {
  requireManage(req);
  const doc = await loadVisible(req, id);
  if (doc.status === "paid") throw new HttpError(400, "Move the incentive out of Paid before changing its amount");
  if (doc.status === "cancelled") throw new HttpError(400, "A cancelled incentive can't be changed");

  const base = Number(doc.baseAmount) || 0;
  const tBase = Number(doc.tenantBaseAmount) || 0;
  let pct;
  let exactTenantAmount = null; // amount typed directly → keep it exact
  if (body.percentage !== undefined && body.percentage !== "" && body.percentage !== null) {
    pct = parsePercent(body.percentage);
  } else if (body.tenantAmount !== undefined && body.tenantAmount !== "" && body.tenantAmount !== null) {
    const amt = round2(Number(body.tenantAmount));
    if (!Number.isFinite(amt) || amt < 0) throw new HttpError(400, "Invalid amount");
    if (amt > tBase) throw new HttpError(400, "The incentive can't be more than the invoice amount");
    pct = tBase > 0 ? Math.round((amt / tBase) * 100 * 10000) / 10000 : 0;
    exactTenantAmount = amt;
  } else {
    throw new HttpError(400, "Enter a percentage or an amount");
  }

  const before = { percentage: doc.percentage, tenantAmount: doc.tenantAmount };
  doc.percentage = pct;
  doc.percentSource = "manual";
  doc.amount = round2((base * pct) / 100);
  doc.tenantAmount = exactTenantAmount ?? round2((tBase * pct) / 100);
  if (before.percentage === doc.percentage && before.tenantAmount === doc.tenantAmount) {
    throw new HttpError(400, "Nothing changed");
  }
  doc.history.push({
    action: "edited",
    note: String(body.note || "").trim().slice(0, 500),
    changes: { percentage: [before.percentage, doc.percentage], tenantAmount: [before.tenantAmount, doc.tenantAmount] },
    ...actor(req),
    at: new Date(),
  });
  await saveChange(doc);
  notify(doc.salesPerson, `Your incentive on invoice #${doc.invoiceNumber} was changed to ${money(doc.tenantCurrency, doc.tenantAmount)} (${doc.percentage}%).`, "Incentive Updated", doc, "edited", req.tenantDB);
  return getIncentive(req, id);
};

export { HttpError };
