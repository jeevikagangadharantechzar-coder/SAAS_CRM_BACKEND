import jwt from "jsonwebtoken";
import dotenv from "dotenv";

import { getTenantDB } from "../config/tenantDB.js";
import { getTenantModels } from "../models/tenant/index.js";
import Tenant from "../models/master/Tenant.js";

// Legacy single-tenant imports — still used when req.tenantDB is absent
import UserLegacy from "../models/user.model.js";
import LeadLegacy from "../models/leads.model.js";
import DealLegacy from "../models/deals.model.js";
import { isManagerUser, canActOnRecord } from "../services/team.service.js";

dotenv.config();

export const protect = async (req, res, next) => {
  let token;

  if (req.headers.authorization?.startsWith("Bearer")) {
    token = req.headers.authorization.split(" ")[1];
  }

  if (!token) {
    return res.status(401).json({ message: "Not authorized, no token" });
  }

  try {
    const decoded = jwt.verify(token, process.env.SECRET_KEY);

    // Confirm the tenant this token was issued for still exists before ever
    // touching its database — otherwise a stale token for a deleted tenant
    // silently recreates the dropped database on first write (login history,
    // streak, etc.)
    if (!req.tenant && decoded.dbName) {
      if (decoded.tenantId) {
        req.tenant = await Tenant.findById(decoded.tenantId);
      } else {
        req.tenant = await Tenant.findOne({ dbName: decoded.dbName });
      }

      if (!req.tenant) {
        return res.status(401).json({ message: "This workspace no longer exists. Please sign in again." });
      }
    }

    // Resolve tenantDB from token payload if not already set by resolveTenant
    if (!req.tenantDB && decoded.dbName) {
      req.tenantDB = await getTenantDB(decoded.dbName);
    }

    const User = req.tenantDB
      ? getTenantModels(req.tenantDB).User
      : UserLegacy;

    req.user = await User.findById(decoded.id).populate("role");

    if (!req.user) {
      return res.status(401).json({ message: "User not found" });
    }

    if (req.user.status && String(req.user.status).trim().toLowerCase() === "inactive") {
      return res.status(403).json({ message: "Account is inactive. Access revoked." });
    }

    const tenant = req.tenant;
    if (tenant && tenant.plan_end_date && new Date() > new Date(tenant.plan_end_date)) {
      const isTrial = tenant.plan_status === "trial";
      return res.status(401).json({
        message: isTrial
          ? "Your 14 days free trial has ended. Please upgrade your plan to continue using the CRM."
          : "Subscription expired. Access restricted.",
        trialExpired: isTrial,
        planExpired: true,
      });
    }

    // Verify token version matches database version to support logout invalidation
    const expectedVersion = req.user.tokenVersion || 0;
    const tokenVersion = decoded.tokenVersion || 0;
    if (tokenVersion !== expectedVersion) {
      return res.status(401).json({ message: "Token expired or invalidated" });
    }

    // Per-device session check — only present on tokens issued through the
    // Sales device-approval flow (see user.controller.js loginUser). Tokens
    // without a sessionId (Admin, other roles, pre-existing sessions) skip
    // this entirely and behave exactly as before.
    if (decoded.sessionId) {
      req.sessionId = decoded.sessionId;
      if (req.tenantDB) {
        const { DeviceSession } = getTenantModels(req.tenantDB);
        const session = await DeviceSession.findOne({ sessionId: decoded.sessionId });
        if (!session || session.status !== "active") {
          return res.status(401).json({ message: "This session was ended. Please sign in again.", sessionRevoked: true });
        }
      }
    }

    next();
  } catch (err) {
    return res.status(401).json({ message: "Token failed" });
  }
};

// Roles that get the same route access as Sales (adminOnly / adminOrSales).
// Access only — "sales team" membership (lead auto-assignment, leaderboard,
// location tracking, sales stats) still checks for the "sales" name alone.
export const SALES_LIKE_ROLES = ["sales", "finance", "accounts"];
export const isSalesLike = (roleName) =>
  SALES_LIKE_ROLES.includes(String(roleName || "").toLowerCase());

// True for Admin, or any role with the given permission toggle on — for
// controllers that widen a user's data scope (e.g. invoices_view_all).
export const hasRolePermission = (req, key) =>
  req.user?.role?.name?.toLowerCase() === "admin" || !!req.user?.role?.permissions?.[key];

export const adminOnly = (req, res, next) => {
  const roleName = req.user.role.name?.toLowerCase();
  if (roleName !== "admin" && !isSalesLike(roleName)) {
    return res.status(403).json({ message: "Access denied: Admins only" });
  }
  next();
};

export const adminCreateOnly = (req, res, next) => {
  const roleName = req.user.role?.name?.toLowerCase();
  if (roleName !== "admin") {
    return res.status(403).json({ message: "Access denied: Admins only" });
  }
  next();
};

export const adminOrAssigned = async (req, res, next) => {
  try {
    const roleName = req.user.role?.name?.toLowerCase();

    const Lead = req.tenantDB
      ? getTenantModels(req.tenantDB).Lead
      : LeadLegacy;

    const leadId = req.params.id;
    const lead   = await Lead.findById(leadId);

    if (!lead) {
      return res.status(404).json({ message: "Lead not found" });
    }

    // Rejected/Converted leads are terminal — read-only for everyone, Admin
    // included — except DELETE, which Admin can always use to permanently
    // remove a rejected lead (e.g. from the dedicated Rejected Leads page).
    const isTerminal = lead.status === "Rejected" || lead.status === "Converted";
    const isAdminDelete = roleName === "admin" && req.method === "DELETE";
    if (isTerminal && req.method !== "GET" && !isAdminDelete) {
      return res.status(403).json({
        message: `This lead is ${lead.status.toLowerCase()} and can no longer be edited.`,
      });
    }

    if (roleName === "admin") return next();

    // Team managers work on their team's leads — and on any single lead the
    // Admin attached them to (lead.manager) — like the Admin does, except
    // deleting, which stays Admin-only (see blockManagers).
    if (isManagerUser(req.user) && (await canActOnRecord(req, lead.assignTo, lead.manager))) return next();

    if (lead.assignTo && lead.assignTo.toString() === req.user._id.toString()) {
      // Disabled (overdue, pending admin reassignment) leads are read-only for
      // the sales person — GET is fine, any write is blocked until reassigned.
      if (lead.isActive === false && req.method !== "GET") {
        return res.status(403).json({
          message: "This lead is disabled pending admin reassignment.",
        });
      }
      return next();
    }

    return res.status(403).json({
      message: "Access denied: You can only access leads assigned to you",
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const adminOrAssignedToDeal = async (req, res, next) => {
  try {
    const roleName = req.user.role.name?.toLowerCase();

    const Deal = req.tenantDB
      ? getTenantModels(req.tenantDB).Deal
      : DealLegacy;

    const dealId = req.params.id;
    const deal   = await Deal.findById(dealId);

    if (!deal) {
      return res.status(404).json({ message: "Deal not found" });
    }

    // Rejected/Closed Won deals are terminal — read-only for everyone, Admin
    // included — except DELETE, which Admin can always use to permanently
    // remove a rejected deal (e.g. from the dedicated Reject Deals page).
    // Closed Won deals can still be edited; only deleting them stays blocked.
    const isTerminal =
      deal.stage === "Rejected" ||
      (deal.stage === "Closed Won" && req.method === "DELETE");
    const isAdminDelete = roleName === "admin" && req.method === "DELETE";
    if (isTerminal && req.method !== "GET" && !isAdminDelete) {
      return res.status(403).json({
        message: `This deal is ${deal.stage.toLowerCase()} and can no longer be edited.`,
      });
    }

    if (roleName === "admin") return next();

    // Team managers work on their team's deals — and on any single deal the
    // Admin attached them to (deal.manager) — like the Admin does, except
    // deleting, which stays Admin-only (see blockManagers).
    if (isManagerUser(req.user) && (await canActOnRecord(req, deal.assignedTo, deal.manager))) return next();

    // "View All Deals" grants read access to any deal; writes still require
    // being the assignee.
    if (req.method === "GET" && req.user.role?.permissions?.deals_view_all) return next();

    if (deal.assignedTo && deal.assignedTo.toString() === req.user._id.toString()) {
      // Disabled (overdue, pending admin reassignment) deals are read-only for
      // the sales person — GET is fine, any write is blocked until reassigned.
      if (deal.isActive === false && req.method !== "GET") {
        return res.status(403).json({
          message: "This deal is disabled pending admin reassignment.",
        });
      }
      return next();
    }

    return res.status(403).json({
      message: "Access denied: You can only access deals assigned to you",
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const adminOrSales = (req, res, next) => {
  const roleName = req.user.role.name?.toLowerCase();
  if (roleName === "admin" || isSalesLike(roleName) || isManagerUser(req.user)) return next();
  return res.status(403).json({ message: "Access denied: Admins, Sales, Finance or Accounts only" });
};

export const adminOrSelf = (req, res, next) => {
  const roleName = req.user.role?.name?.toLowerCase();
  if (roleName === "admin" || req.user._id.toString() === req.params.id) return next();
  return res.status(403).json({ message: "Access denied" });
};

// Enforces one of the toggles in the Edit Role "Permissions Configuration"
// modal (roleSchema.js's permissionsSchema) — Admin always passes, everyone
// else needs at least one of the given keys set true on their role. Must run
// after protect, which already populates req.user.role.
//
// The frontend hides the corresponding sidebar link/tab when a permission is
// off, but that's UI only — without this middleware on the matching route,
// anyone with a valid login token could call the API directly regardless of
// what their role's permissions say.
export const requirePermission = (...keys) => (req, res, next) => {
  const roleName = req.user.role?.name?.toLowerCase();
  if (roleName === "admin") return next();
  const permissions = req.user.role?.permissions || {};
  if (keys.some((key) => permissions[key])) return next();
  return res.status(403).json({ message: "Access denied: your role does not have permission for this feature" });
};

// Admin and sales-like roles keep their existing access; any other role gets
// in when the Admin has ticked the given toggle (e.g. "create_deal").
export const salesLikeOrPermission = (key) => (req, res, next) =>
  isSalesLike(req.user.role?.name) ? next() : requirePermission(key)(req, res, next);

// Admin + sales-like roles (adminOnly) plus team managers — for routes a
// manager needs on their team's records (reject, rejected lists). The
// controller still limits a manager to their own team.
export const adminSalesOrManager = (req, res, next) =>
  isManagerUser(req.user) ? next() : adminOnly(req, res, next);

// Deleting / trashing stays with the Admin (and whoever could already do it);
// team managers supervise but never delete.
export const blockManagers = (req, res, next) => {
  if (isManagerUser(req.user)) {
    return res.status(403).json({ message: "Only the Admin can delete or trash records" });
  }
  next();
};
