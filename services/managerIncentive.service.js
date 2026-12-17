import { getTenantModels } from "../models/tenant/index.js";
import { isManagerRole, isManagerUser } from "./team.service.js";
import { sendNotification, sendNotificationToAdmins } from "./notificationService.js";
import { INCENTIVE_MANUAL_STATUSES } from "../models/schemas/incentiveSchema.js";
import {
  HttpError, STATUS_LABEL, actor, calculate, canManageIncentives, fullName, getSettingsDoc, idOf, isValidId,
  methodText, money, parsePayment, parsePercent, requireManage, round2, saveChange, tenantCurrencyOf,
} from "./incentive.service.js";

/**
 * Manager incentives (part of the Sales Incentives module).
 *
 *   A team manager earns the manager % of every paid invoice of their team
 *   (after discount, without tax), collected per month. The sales person's own
 *   incentive is not touched.
 *
 *   A deal can have its own manager (deal.manager, set by the Admin, also for a
 *   sales person outside their team): then that manager gets it instead of the
 *   sales person's own one. One manager per invoice.
 *
 *   - The month is the one the client paid in.
 *   - The % and the manager are the ones at that moment; changing
 *     either later only affects invoices paid after it. The % of one invoice
 *     in a month can be changed by hand until the month is paid out.
 *   - A month can be paid out once it is over.
 *
 *   Visibility: incentives permission → all; team manager → their own,
 *   read-only; everyone else → nothing.
 */

const models = (req) => {
  const m = getTenantModels(req.tenantDB);
  return { ManagerIncentive: m.ManagerIncentive, IncentiveSetting: m.IncentiveSetting, Deal: m.Deal, User: m.User, Role: m.Role };
};

/* ───────────────────────── Months (India time, like the rest of the CRM) ───────────────────────── */

const monthFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit" });
export const monthOf = (date) => {
  const p = Object.fromEntries(monthFormat.formatToParts(new Date(date)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}`;
};
const nextMonth = (month) => {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
};
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthText = (month) => `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
const isRunning = (month) => month >= monthOf(new Date());

/* ───────────────────────── Settings (Admin) ───────────────────────── */

const percentOf = (settings, userId) => {
  const own = (settings?.managers || []).find((m) => idOf(m.user) === String(userId));
  return own
    ? { percent: Number(own.percent) || 0, custom: true }
    : { percent: Number(settings?.managerPercent) || 0, custom: false };
};

const managerUsers = async (req) => {
  const { User, Role } = models(req);
  const roles = (await Role.find({ "permissions.team_manager": true }).select("name permissions.team_manager").lean()).filter(isManagerRole);
  if (!roles.length) return [];
  return User.find({ role: { $in: roles.map((r) => r._id) } })
    .select("firstName lastName email status role")
    .populate("role", "name")
    .sort({ firstName: 1, lastName: 1 })
    .lean();
};

export const getManagerSettings = async (req) => {
  const { IncentiveSetting, User } = models(req);
  const [settings, managers] = await Promise.all([getSettingsDoc(IncentiveSetting), managerUsers(req)]);
  const teams = await User.aggregate([
    { $match: { reportsTo: { $in: managers.map((m) => m._id) } } },
    { $group: { _id: "$reportsTo", size: { $sum: 1 } } },
  ]);
  const sizeOf = new Map(teams.map((t) => [String(t._id), t.size]));
  return {
    percent: settings.managerPercent || 0,
    currency: tenantCurrencyOf(req),
    managers: managers.map((m) => ({
      _id: m._id, firstName: m.firstName, lastName: m.lastName, email: m.email, status: m.status,
      roleName: m.role?.name || "", teamSize: sizeOf.get(String(m._id)) || 0, ...percentOf(settings, m._id),
    })),
  };
};

/** The % of every manager who has no own %. */
export const updateManagerPercent = async (req, { percent }) => {
  const value = parsePercent(percent);
  const settings = await getSettingsDoc(models(req).IncentiveSetting);
  settings.history.push({ action: "manager_percent", from: settings.managerPercent || 0, to: value, by: req.user._id, at: new Date() });
  settings.managerPercent = value;
  settings.updatedBy = req.user._id;
  await settings.save();
  return getManagerSettings(req);
};

/** One manager's own %, or { reset: true } to use the shared one again. */
export const updateOneManagerPercent = async (req, userId, { percent, reset }) => {
  if (!isValidId(userId)) throw new HttpError(400, "Invalid user");
  if (!(await managerUsers(req)).some((m) => String(m._id) === String(userId))) {
    throw new HttpError(400, "Only team managers get a manager incentive %");
  }
  const settings = await getSettingsDoc(models(req).IncentiveSetting);
  const from = percentOf(settings, userId).percent;
  const value = reset ? settings.managerPercent || 0 : parsePercent(percent);
  settings.managers = (settings.managers || []).filter((m) => idOf(m.user) !== String(userId));
  if (!reset) settings.managers.push({ user: userId, percent: value });
  settings.history.push({ action: reset ? "manager_reset" : "manager_own_percent", user: userId, from, to: value, by: req.user._id, at: new Date() });
  settings.updatedBy = req.user._id;
  await settings.save();
  return getManagerSettings(req);
};

/* ───────────────────────── Invoice hooks (called by incentive.service) ───────────────────────── */

const recount = (doc) => {
  doc.invoiceCount = doc.lines.length;
  doc.teamAmount = round2(doc.lines.reduce((s, l) => s + l.baseAmount, 0));
  doc.amount = round2(doc.lines.reduce((s, l) => s + l.amount, 0));
};

/** A paid-out month that holds invoices which are no longer paid needs a look. */
const refreshReview = (doc) => {
  const open = doc.lines.filter((l) => l.reversed).length;
  doc.needsReview = open > 0;
  doc.reviewReason = open ? `${open} invoice${open > 1 ? "s are" : " is"} no longer paid` : "";
};

const addInvoice = async (req, invoice) => {
  const { ManagerIncentive, IncentiveSetting, Deal } = models(req);

  const known = await ManagerIncentive.findOne({ "lines.invoice": invoice._id });
  if (known) {
    const line = known.lines.find((l) => idOf(l.invoice) === String(invoice._id));
    if (!line.reversed) return;
    // Its month was already paid out with this invoice in it: nothing more to give
    line.reversed = false;
    refreshReview(known);
    known.history.push({ action: "invoice_repaid", invoiceNumber: line.invoiceNumber, at: new Date() });
    await known.save();
    return;
  }

  const dealId = idOf((invoice.items || []).find((i) => i?.deal)?.deal);
  if (!dealId || !isValidId(dealId)) return;
  const managerFields = { select: "firstName lastName role", populate: { path: "role", select: "name permissions.team_manager" } };
  const deal = await Deal.findById(dealId)
    .select("dealName assignedTo manager")
    .populate({ path: "assignedTo", select: "firstName lastName reportsTo", populate: { path: "reportsTo", ...managerFields } })
    .populate({ path: "manager", ...managerFields })
    .lean();
  const member = deal?.assignedTo;
  if (!member?._id) return;
  // The manager the Admin set on this deal gets it, else the sales person's own manager: never both
  const manager = [deal.manager, member.reportsTo].find((m) => m?._id && isManagerRole(m.role) && idOf(m) !== idOf(member));
  if (!manager) return;

  const { percent } = percentOf(await getSettingsDoc(IncentiveSetting), manager._id);
  if (!(percent > 0)) return;
  const calc = await calculate(req, invoice, percent);

  // A month someone already paid / held / rejected is not touched: the next open one gets it
  let month = monthOf(invoice.paidAt || new Date());
  let doc = await ManagerIncentive.findOne({ manager: manager._id, month });
  while (doc && doc.status !== "pending") {
    month = [nextMonth(month), monthOf(new Date())].sort().pop();
    doc = await ManagerIncentive.findOne({ manager: manager._id, month });
  }
  if (!doc) doc = new ManagerIncentive({ manager: manager._id, month });
  doc.managerName = fullName(manager);
  doc.currency = calc.tenantCurrency;
  doc.lines.push({
    invoice: invoice._id, invoiceNumber: invoice.invoicenumber || "", deal: deal._id, dealName: deal.dealName || "",
    member: member._id, memberName: fullName(member), paidAt: invoice.paidAt || new Date(),
    baseAmount: calc.tenantBaseAmount, percentage: percent, amount: calc.tenantAmount,
  });
  doc.history.push({
    action: "invoice_added", invoiceNumber: invoice.invoicenumber || "", changes: { percentage: percent, amount: calc.tenantAmount },
    ...actor(req), at: new Date(),
  });
  recount(doc);
  await doc.save();
};

const removeInvoice = async (req, invoiceId, reason) => {
  const doc = await models(req).ManagerIncentive.findOne({ "lines.invoice": invoiceId });
  if (!doc) return;
  const line = doc.lines.find((l) => idOf(l.invoice) === String(invoiceId));
  if (line.reversed) return;
  const now = new Date();
  const { invoiceNumber, amount } = line;

  if (doc.status !== "paid") {
    doc.history.push({ action: "invoice_removed", invoiceNumber, note: reason, changes: { amount }, at: now });
    doc.lines = doc.lines.filter((l) => idOf(l.invoice) !== String(invoiceId));
    recount(doc);
    await doc.save();
    return;
  }

  line.reversed = true;
  refreshReview(doc);
  doc.history.push({ action: "invoice_unpaid", invoiceNumber, note: reason, changes: { amount }, at: now });
  await doc.save();
  sendNotificationToAdmins(
    `${doc.managerName}'s manager incentive for ${monthText(doc.month)} was already paid out, but invoice #${invoiceNumber} changed: ${reason.toLowerCase()}. Please review.`,
    "invoice",
    { managerIncentiveId: String(doc._id), event: "manager_incentive_review", incentive: true },
    { title: "Incentive Needs Review", referenceId: `manager-incentive:${doc._id}:review:${now.getTime()}` },
    [],
    req.tenantDB
  ).catch((err) => console.error("Manager incentive review notification error:", err));
};

/**
 * Invoices of one team paid at the same moment write the same month. The one
 * that loses (changed meanwhile, or both creating the month) reads it again.
 */
const untilSaved = async (fn) => {
  for (let attempt = 1; ; attempt += 1) {
    try { return await fn(); } catch (err) {
      if ((err?.name !== "VersionError" && err?.code !== 11000) || attempt >= 20) throw err;
      await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
    }
  }
};

export const addInvoiceToManager = (req, invoice) => untilSaved(() => addInvoice(req, invoice));
export const removeInvoiceFromManager = (req, invoiceId, reason) => untilSaved(() => removeInvoice(req, invoiceId, reason));

/* ───────────────────────── Reading ───────────────────────── */

const scopeOf = (req) => {
  if (canManageIncentives(req)) return { scope: "all", filter: {} };
  if (isManagerUser(req.user)) return { scope: "own", filter: { manager: req.user._id } };
  return { scope: "none", filter: { _id: null } };
};

/** doc → its manager with the current name; a deleted manager keeps the saved one. */
const managerLookup = async (req, docs) => {
  const users = await models(req).User.find({ _id: { $in: docs.map((d) => d.manager) } })
    .select("firstName lastName email profileImage status").lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  return (d) => {
    const u = byId.get(idOf(d.manager));
    return u
      ? { _id: u._id, firstName: u.firstName, lastName: u.lastName, email: u.email, profileImage: u.profileImage, status: u.status, deleted: false }
      : { _id: d.manager, firstName: d.managerName || "Deleted user", lastName: "", deleted: true };
  };
};

const shape = (d, manager) => ({
  _id: d._id,
  manager,
  month: d.month,
  running: d.status === "pending" && isRunning(d.month),
  currency: d.currency,
  invoiceCount: d.invoiceCount,
  teamAmount: d.teamAmount,
  amount: d.amount,
  percentages: [...new Set((d.lines || []).map((l) => l.percentage))].sort((a, b) => a - b),
  status: d.status,
  statusNote: d.statusNote,
  payment: d.payment?.method
    ? { method: d.payment.method, otherName: d.payment.otherName || "", paidOn: d.payment.paidOn, reference: d.payment.reference, notes: d.payment.notes }
    : null,
  needsReview: !!d.needsReview,
  reviewReason: d.reviewReason || "",
});

const STAGES = ["running", "pending", "paid", "on_hold", "rejected"];

/** Query: month (YYYY-MM), manager, status (STAGES or needs_review), page, limit. */
export const listManagerIncentives = async (req, q = {}) => {
  const { ManagerIncentive } = models(req);
  const { scope, filter } = scopeOf(req);
  const current = monthOf(new Date());
  // A month left empty (its only invoice stopped being paid) is not worth showing
  const base = { ...filter, invoiceCount: { $gt: 0 } };
  const f = { ...base };
  if (/^\d{4}-\d{2}$/.test(String(q.month || ""))) f.month = String(q.month);
  if (scope === "all" && q.manager && isValidId(q.manager)) f.manager = q.manager;

  const all = await ManagerIncentive.find(f).select("month status amount needsReview").lean();
  const byStage = Object.fromEntries(STAGES.map((s) => [s, { count: 0, amount: 0 }]));
  let needsReview = 0;
  for (const d of all) {
    const b = byStage[d.status === "pending" && d.month >= current ? "running" : d.status];
    b.count += 1;
    b.amount = round2(b.amount + d.amount);
    if (d.needsReview) needsReview += 1;
  }

  const paged = { ...f };
  if (q.status === "needs_review") paged.needsReview = true;
  else if (q.status === "running" || q.status === "pending") {
    paged.$and = [{ status: "pending" }, { month: q.status === "running" ? { $gte: current } : { $lt: current } }];
  } else if (STAGES.includes(q.status)) paged.status = q.status;

  const limit = Math.min(Math.max(Number(q.limit) || 25, 1), 200);
  const page = Math.max(Number(q.page) || 1, 1);
  const [total, docs, months, ids] = await Promise.all([
    ManagerIncentive.countDocuments(paged),
    ManagerIncentive.find(paged).select("-history").sort({ month: -1, amount: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    ManagerIncentive.distinct("month", base),
    scope === "all"
      ? ManagerIncentive.aggregate([{ $match: base }, { $sort: { month: 1 } }, { $group: { _id: "$manager", managerName: { $last: "$managerName" } } }])
      : [],
  ]);
  const people = ids.map((m) => ({ manager: m._id, managerName: m.managerName }));
  const managerOf = await managerLookup(req, [...docs, ...people]);
  return {
    scope,
    canManage: scope === "all",
    currency: tenantCurrencyOf(req),
    currentMonth: current,
    page, limit, total, pages: Math.max(1, Math.ceil(total / limit)),
    byStage,
    needsReview,
    months: months.sort().reverse(),
    managers: people.map(managerOf).sort((a, b) => fullName(a).localeCompare(fullName(b))),
    rows: docs.map((d) => shape(d, managerOf(d))),
  };
};

const loadVisible = async (req, id) => {
  if (!isValidId(id)) throw new HttpError(404, "Incentive not found");
  const doc = await models(req).ManagerIncentive.findOne({ $and: [{ _id: id }, scopeOf(req).filter] });
  if (!doc) throw new HttpError(404, "Incentive not found");
  return doc;
};

const describe = (h, d) => {
  const inv = `Invoice #${h.invoiceNumber}`;
  switch (h.action) {
    case "invoice_added": return `${inv} added — ${h.changes.percentage}% = ${money(d.currency, h.changes.amount)}`;
    case "percent_changed": {
      const { percentage: p, amount: a } = h.changes;
      return `${inv} changed from ${p[0]}% to ${p[1]}% (${money(d.currency, a[0])} → ${money(d.currency, a[1])})${h.note ? ` — ${h.note}` : ""}`;
    }
    case "payment_recorded": return `${money(d.currency, h.changes?.amount ?? d.amount)} paid to ${d.managerName} via ${methodText(h.changes)}`;
    case "payment_updated": return "Payment details updated";
    case "status_changed": return `Moved from ${STATUS_LABEL[h.fromStatus]} to ${STATUS_LABEL[h.toStatus]}${h.note ? ` — ${h.note}` : ""}`;
    case "invoice_removed": return `${inv} taken out (${money(d.currency, h.changes?.amount)}) — ${h.note}`;
    case "invoice_unpaid": return `${inv} changed after this month was paid out — ${h.note}. Needs review`;
    case "invoice_repaid": return `${inv} paid again`;
    default: return h.action;
  }
};

/** The saved history, plus an "added" step for invoices counted before that step was saved. */
const fullHistory = (d) => {
  const saved = new Set(d.history.filter((h) => h.action === "invoice_added").map((h) => h.invoiceNumber));
  const added = d.lines.filter((l) => !saved.has(l.invoiceNumber)).map((l) => {
    // Its % at that time, if it was changed by hand since
    const first = d.history.find((h) => h.action === "percent_changed" && h.invoiceNumber === l.invoiceNumber)?.changes;
    return {
      _id: `added-${l.invoice}`, action: "invoice_added", invoiceNumber: l.invoiceNumber, at: l.paidAt,
      changes: { percentage: first ? first.percentage[0] : l.percentage, amount: first ? first.amount[0] : l.amount },
    };
  });
  return [...added, ...d.history].sort((a, b) => new Date(b.at) - new Date(a.at));
};

export const getManagerIncentive = async (req, id) => {
  const d = (await loadVisible(req, id)).toObject();
  const { scope } = scopeOf(req);
  const managerOf = await managerLookup(req, [d]);
  const members = new Map();
  for (const l of d.lines) {
    const k = idOf(l.member);
    const m = members.get(k) || { _id: l.member, name: l.memberName, invoiceCount: 0, teamAmount: 0, amount: 0 };
    m.invoiceCount += 1;
    m.teamAmount = round2(m.teamAmount + l.baseAmount);
    m.amount = round2(m.amount + l.amount);
    members.set(k, m);
  }
  return {
    ...shape(d, managerOf(d)),
    canManage: scope === "all",
    canSeeHistory: scope === "all",
    members: [...members.values()].sort((a, b) => b.amount - a.amount),
    invoices: [...d.lines].sort((a, b) => new Date(b.paidAt) - new Date(a.paidAt)),
    paymentRecordedBy: d.payment?.recordedByName || "",
    history: scope !== "all" ? [] : fullHistory(d).map((h) => ({
      _id: h._id, action: h.action, note: h.note, at: h.at, by: h.byName || (h.by ? "Deleted user" : "System"), description: describe(h, d),
    })),
  };
};

/* ───────────────────────── Managing (incentives permission) ───────────────────────── */

const notifyManager = (req, doc, text, title, event) =>
  sendNotification(
    String(doc.manager), text, "invoice",
    { managerIncentiveId: String(doc._id), event: `manager_incentive_${event}`, incentive: true },
    { title, referenceId: `manager-incentive:${doc._id}:${event}:${Date.now()}` },
    req.tenantDB
  ).catch((err) => console.error("Manager incentive notification error:", err));

/** Body: { status, note, payment } — same as a sales person's incentive. */
export const changeManagerStatus = async (req, id, body = {}) => {
  requireManage(req);
  const doc = await loadVisible(req, id);
  const to = body.status;
  const from = doc.status;
  if (!INCENTIVE_MANUAL_STATUSES.includes(to)) throw new HttpError(400, "Invalid stage");
  if (from === "pending" && isRunning(doc.month)) {
    throw new HttpError(400, `${monthText(doc.month)} is still running. You can pay it when the month is over.`);
  }
  if (from === to) throw new HttpError(400, `Already ${STATUS_LABEL[to]}`);
  if (!doc.lines.length) throw new HttpError(400, "There are no paid invoices in this month");

  const note = String(body.note || "").trim().slice(0, 500);
  const now = new Date();
  const who = actor(req);
  if (to === "paid") {
    const p = parsePayment(body.payment || {}, { requireAll: true });
    const payment = { method: p.method, otherName: p.method === "other" ? p.otherName || "" : "", paidOn: p.paidOn, reference: p.reference || "", notes: p.notes || "" };
    doc.payment = { ...payment, recordedBy: who.by, recordedByName: who.byName, recordedAt: now };
    doc.history.push({ action: "payment_recorded", fromStatus: from, toStatus: to, note, changes: { ...payment, amount: doc.amount }, ...who, at: now });
  } else {
    const changes = from === "paid" ? { previousPayment: doc.toObject().payment, amount: doc.amount } : undefined;
    doc.history.push({ action: "status_changed", fromStatus: from, toStatus: to, note, changes, ...who, at: now });
    if (from === "paid") {
      // Payout undone: invoices that stopped being paid leave the total now
      doc.payment = {};
      doc.lines = doc.lines.filter((l) => !l.reversed);
      recount(doc);
      refreshReview(doc);
    }
  }
  doc.status = to;
  doc.statusNote = ["on_hold", "rejected"].includes(to) ? note : "";
  await saveChange(doc);

  const what = `Your manager incentive for ${monthText(doc.month)}`;
  if (to === "paid") notifyManager(req, doc, `${what} (${money(doc.currency, doc.amount)}) was paid via ${methodText(doc.payment)}.`, "Incentive Paid", "paid");
  else if (to === "rejected") notifyManager(req, doc, `${what} was rejected${note ? `: ${note}` : "."}`, "Incentive Rejected", "rejected");
  else if (to === "on_hold") notifyManager(req, doc, `${what} is on hold${note ? `: ${note}` : "."}`, "Incentive On Hold", "on_hold");
  return getManagerIncentive(req, id);
};

/** Another % for one invoice of the month. Body: { percentage, note }. The other invoices and the sales person's incentive stay as they are. */
export const changeInvoicePercent = async (req, id, invoiceId, body = {}) => {
  requireManage(req);
  const doc = await loadVisible(req, id);
  if (doc.status === "paid") throw new HttpError(400, "This month is already paid out. Move it out of Paid to change a %.");
  const line = doc.lines.find((l) => idOf(l.invoice) === String(invoiceId));
  if (!line) throw new HttpError(404, "This invoice is not in this month");
  const to = parsePercent(body.percentage);
  const { percentage: from, amount } = line;
  if (to === from) throw new HttpError(400, `It is already ${to}%`);

  line.percentage = to;
  line.amount = round2((line.baseAmount * to) / 100);
  recount(doc);
  doc.history.push({
    action: "percent_changed", invoiceNumber: line.invoiceNumber, note: String(body.note || "").trim().slice(0, 500),
    changes: { percentage: [from, to], amount: [amount, line.amount] }, ...actor(req), at: new Date(),
  });
  await saveChange(doc);
  return getManagerIncentive(req, id);
};

export const updateManagerPayment = async (req, id, body = {}) => {
  requireManage(req);
  const doc = await loadVisible(req, id);
  if (doc.status !== "paid") throw new HttpError(400, "Only a paid incentive has payment details");
  const p = parsePayment(body, { requireAll: false });
  for (const k of ["method", "otherName", "paidOn", "reference", "notes"]) if (p[k] !== undefined) doc.payment[k] = p[k];
  if (doc.payment.method !== "other") doc.payment.otherName = "";
  doc.history.push({ action: "payment_updated", ...actor(req), at: new Date() });
  await saveChange(doc);
  return getManagerIncentive(req, id);
};
