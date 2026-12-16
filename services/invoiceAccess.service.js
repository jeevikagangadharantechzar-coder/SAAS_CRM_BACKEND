import { getTenantModels } from "../models/tenant/index.js";
import DealLegacy from "../models/deals.model.js";
import { hasRolePermission } from "../middlewares/auth.middleware.js";
import { getRequestVisibleIds, isManagerRequest } from "./team.service.js";

/**
 * Which invoices a team manager may open — the same rule as deals:
 *   - invoices of their team (the invoice's or the deal's sales person),
 *   - invoices of a deal the Admin attached them to,
 *   - their own (assigned to or created by them).
 * They can only VIEW them; just their own ones can be changed.
 *
 * Nobody else is affected: for Admin, roles with "View All Invoices" and
 * everyone who is not a team manager, these functions change nothing.
 */

const idOf = (v) => String(v?._id || v || "");

/** Is the logged-in user a manager limited to their team's invoices? */
export const isTeamInvoiceUser = (req) => isManagerRequest(req) && !hasRolePermission(req, "invoices_view_all");

/** Mongo filter for the invoices a manager may see. */
export const teamInvoiceFilter = async (req) => {
  const Deal = req.tenantDB ? getTenantModels(req.tenantDB).Deal : DealLegacy;
  const people = await getRequestVisibleIds(req); // the manager + their team
  const deals = await Deal.distinct("_id", { $or: [{ assignedTo: { $in: people } }, { manager: req.user._id }] });
  return { $or: [{ assignTo: { $in: people } }, { createdBy: req.user._id }, { "items.deal": { $in: deals } }] };
};

const isOwn = (req, invoice) => [invoice.assignTo, invoice.createdBy].some((v) => idOf(v) === String(req.user._id));

/** Adds `readOnly: true` to the invoices a manager can see but not change (one or a list). */
export const markReadOnly = (req, invoices) => {
  if (!isTeamInvoiceUser(req)) return invoices;
  const mark = (inv) => ({ ...(inv.toObject ? inv.toObject() : inv), readOnly: !isOwn(req, inv) });
  return Array.isArray(invoices) ? invoices.map(mark) : mark(invoices);
};

/** null when allowed, else { status, message }. A manager opens only what is in their list. */
export const viewDenied = async (req, Invoice, id) => {
  if (!isTeamInvoiceUser(req)) return null;
  const found = await Invoice.exists({ $and: [{ _id: id }, await teamInvoiceFilter(req)] });
  return found ? null : { status: 404, message: "Invoice not found" };
};

/** null when allowed, else { status, message }. A manager changes only their own invoices. */
export const changeDenied = async (req, Invoice, id) => {
  if (!isTeamInvoiceUser(req)) return null;
  const invoice = await Invoice.findById(id).select("assignTo createdBy").lean();
  return invoice && isOwn(req, invoice) ? null : { status: 403, message: "Managers can only view their team's invoices" };
};
