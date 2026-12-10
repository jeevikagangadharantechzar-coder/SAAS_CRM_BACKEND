import mongoose from "mongoose";

/**
 * Team hierarchy: Admin → Manager → users (one level only).
 *
 *   - A "manager" is any user whose role has the `team_manager` permission
 *     (Sales Manager, Finance Manager, ... — the role name doesn't matter).
 *   - Users point at their manager with `reportsTo` (one manager each).
 *   - Admins and managers never report to anyone.
 *   - Only the Admin sets / changes `reportsTo` (Users & Roles).
 *
 * Every "whose records can this user see?" question goes through
 * getVisibleUserIds so the rule lives in one place.
 */

const roleNameOf = (role) => String(role?.name || "").trim().toLowerCase();

export const isAdminRole   = (role) => roleNameOf(role) === "admin";
export const isManagerRole = (role) => !isAdminRole(role) && !!role?.permissions?.team_manager;

// `user.role` must be populated (protect() already does this for req.user).
export const isAdminUser   = (user) => isAdminRole(user?.role);
export const isManagerUser = (user) => isManagerRole(user?.role);

/** Ids of every user who reports to `managerId` (any status). */
export const getTeamMemberIds = async (User, managerId) => {
  if (!managerId) return [];
  const members = await User.find({ reportsTo: managerId }).select("_id").lean();
  return members.map((m) => m._id);
};

/**
 * Whose records can `user` see?
 *   - Admin   → null (everyone, no filter)
 *   - Manager → themselves + their team members
 *   - others  → only themselves
 * The manager's own id is included for records waiting with them before they
 * hand them to a team member.
 */
export const getVisibleUserIds = async (User, user) => {
  if (!user) return [];
  if (isAdminUser(user)) return null;
  if (isManagerUser(user)) return [user._id, ...(await getTeamMemberIds(User, user._id))];
  return [user._id];
};

/** True when `user` may see records owned by `ownerId` (Admin, self, or the owner's manager). */
export const canAccessUserRecords = async (User, user, ownerId) => {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  if (!ownerId) return false;
  if (String(ownerId) === String(user._id)) return true;
  if (!isManagerUser(user)) return false;
  return !!(await User.exists({ _id: ownerId, reportsTo: user._id }));
};

// ─── Request helpers (req.user is populated by protect()) ────────────────────

// req.user is a document of the tenant's User model, so its constructor is
// that model — no need to thread the connection through every controller.
const userModelOf = (req) => req.user?.constructor;

export const isManagerRequest = (req) => isManagerUser(req.user);
export const isAdminRequest   = (req) => isAdminUser(req.user);

/** getVisibleUserIds for the logged-in user, computed once per request. */
export const getRequestVisibleIds = async (req) => {
  if (req._visibleUserIds !== undefined) return req._visibleUserIds;
  req._visibleUserIds = await getVisibleUserIds(userModelOf(req), req.user);
  return req._visibleUserIds;
};

/**
 * Mongo filter limiting `field` (e.g. "assignTo") to the records the
 * logged-in user may see. {} for Admin. Non-managers keep the exact original
 * `{ field: me }` shape.
 *
 * Managers see their team's records PLUS any single lead/deal the Admin
 * attached them to (`manager` field on the record). That's an $or, so it's
 * wrapped in $and — callers that add their own $and must append to it, not
 * replace it.
 */
export const scopeFilter = async (req, field) => {
  if (!isManagerRequest(req)) return isAdminRequest(req) ? {} : { [field]: req.user._id };
  const ids = await getRequestVisibleIds(req);
  if (ids === null) return {};
  return { $and: [{ $or: [{ [field]: { $in: ids } }, { manager: req.user._id }] }] };
};

/**
 * Narrows an existing query[field] (e.g. from an "assignee" filter) to what
 * the logged-in user may see. Admin: unchanged. Returns false when nothing is
 * left (caller can return an empty result).
 *
 * Managers: unchanged too — their scopeFilter lives in $and, so an assignee
 * filter can only narrow it further (it can't leak), and it must still be
 * able to match the sales person on a lead they were attached to.
 */
export const restrictFieldToVisible = async (req, query, field) => {
  if (isAdminRequest(req) || isManagerRequest(req)) return true;
  const visible = (await getRequestVisibleIds(req)) || [];
  const allowed = new Set(visible.map(String));
  const current = query[field];
  let wanted;
  if (current === undefined || current === null) wanted = [...allowed];
  else if (current?.$in) wanted = current.$in.map(String).filter((id) => allowed.has(id));
  else wanted = allowed.has(String(current)) ? [String(current)] : [];
  if (!wanted.length) return false;
  query[field] = wanted.length === 1 && !isManagerRequest(req) ? req.user._id : { $in: wanted };
  return true;
};

/**
 * May the logged-in user work on a record owned by `ownerId`?
 * Pass the record's `manager` as `recordManagerId` to also allow the manager
 * the Admin attached to that one record. Leave it out to ask "is this a
 * record of MY team?" (used for reassigning — an attached manager can work
 * on the record but can't hand it to someone else).
 */
export const canActOnRecord = async (req, ownerId, recordManagerId = null) => {
  if (isAdminRequest(req)) return true;
  if (
    recordManagerId &&
    isManagerRequest(req) &&
    String(recordManagerId?._id || recordManagerId) === String(req.user._id)
  ) return true;
  if (!ownerId) return false;
  const owner = String(ownerId?._id || ownerId);
  if (owner === String(req.user._id)) return true;
  if (!isManagerRequest(req)) return false;
  const ids = await getRequestVisibleIds(req);
  return (ids || []).some((id) => String(id) === owner);
};

/**
 * True when a save would remove (drop or flag isDeleted) any file the record
 * currently has. Used to stop team managers deleting attachments/images —
 * managers never delete anything. Files are matched by _id, else by path.
 */
export const removesAnyFile = (beforeFiles = [], afterFiles = []) =>
  removedFiles(beforeFiles, afterFiles).length > 0;

/**
 * The files (still live in `beforeFiles`) that a save removes — dropped from
 * the list or newly flagged isDeleted. Files are matched by _id, else by path.
 */
export const removedFiles = (beforeFiles = [], afterFiles = []) => {
  const pathOf = (f) => String((typeof f === "string" ? f : f?.path) || "").replace(/^\/+/, "");
  const byId = new Map();
  const byPath = new Map();
  for (const f of afterFiles || []) {
    if (!f) continue;
    if (f._id) byId.set(String(f._id), f);
    if (pathOf(f)) byPath.set(pathOf(f), f);
  }
  return (beforeFiles || [])
    .filter((f) => f && !f.isDeleted && !f.deletedAt)
    .filter((f) => {
      const now = (f._id && byId.get(String(f._id))) || byPath.get(pathOf(f));
      return !now || !!now.isDeleted;
    });
};

/**
 * fileHistory entries ("deleted") for a save — one per removed attachment
 * and image — for the lead/deal Activity Log.
 */
export const fileDeletionEntries = (before, { attachments, images }, userId) => {
  const at = new Date();
  const entry = (kind) => (f) => ({
    action: "deleted", kind, fileId: f._id || null,
    name: f.name || pathOfName(f.path), performedBy: userId || null, at,
  });
  return [
    ...removedFiles(before?.attachments, attachments).map(entry("attachment")),
    ...removedFiles(before?.images, images).map(entry("image")),
  ];
};

const pathOfName = (p) => String(p || "").split("/").pop() || "file";

/**
 * File access (preview / download) for a lead or deal file. Anyone who may
 * work on the record may open its files: Admin, the assignee, their team
 * manager, or the manager the Admin attached to that one record.
 */
export const canOpenRecordFiles = (req, record, ownerField) =>
  canActOnRecord(req, record?.[ownerField], record?.manager);

/** Is `userId` an assignee the logged-in manager may pick (an active member of their team)? */
export const isAssignableTeamMember = async (req, userId) => {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return false;
  const User = userModelOf(req);
  const u = await User.findOne({ _id: userId, reportsTo: req.user._id }).select("status").lean();
  return !!u && String(u.status || "").trim().toLowerCase() !== "inactive";
};

/** "Admin Priya" / "Sales Manager Ravi" — used in notification wording. */
export const actorTitle = (user) => {
  const name = `${user?.firstName || ""} ${user?.lastName || ""}`.trim();
  const roleName = user?.role?.name || "";
  return [roleName, name].filter(Boolean).join(" ") || "Admin";
};

// "" / "null" / null → null; undefined → undefined (field not sent).
const normalizeId = (value) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const s = String(value).trim();
  return !s || s === "null" || s === "undefined" ? null : s;
};

/**
 * Works out the `reportsTo` to save for a user being created / updated.
 *
 *   userId  — the user being saved (null when creating)
 *   role    — the user's (new) role document, populated with permissions
 *   value   — what the Admin sent (undefined = not sent, keep as-is)
 *
 * Returns { value } (undefined = leave unchanged) or { error }.
 * Admins and managers are always forced to "no manager".
 */
export const resolveReportsTo = async (User, { userId = null, role, value }) => {
  if (isAdminRole(role) || isManagerRole(role)) {
    const wanted = normalizeId(value);
    if (wanted) return { error: "Admins and managers can't report to a manager" };
    return { value: null };
  }

  const wanted = normalizeId(value);
  if (wanted === undefined || wanted === null) return { value: wanted };

  if (!mongoose.Types.ObjectId.isValid(wanted)) return { error: "Invalid manager" };
  if (userId && String(userId) === wanted) return { error: "A user can't report to themselves" };

  const manager = await User.findById(wanted).populate("role", "name permissions").lean();
  if (!manager) return { error: "Selected manager doesn't exist" };
  if (!isManagerUser(manager)) return { error: "Selected user is not a manager (their role needs the Team Manager permission)" };

  return { value: manager._id };
};

/**
 * Validates the `manager` the Admin attaches to one lead/deal.
 * Returns { value } (undefined = not sent, null = remove) or { error }.
 * Must be an active user whose role has the Team Manager permission.
 */
export const resolveRecordManager = async (User, value) => {
  const wanted = normalizeId(value);
  if (wanted === undefined || wanted === null) return { value: wanted };
  if (!mongoose.Types.ObjectId.isValid(wanted)) return { error: "Invalid manager" };
  const manager = await User.findById(wanted).populate("role", "name permissions").lean();
  if (!manager) return { error: "Selected manager doesn't exist" };
  if (!isManagerUser(manager)) return { error: "Selected user is not a team manager" };
  if (String(manager.status || "").trim().toLowerCase() === "inactive")
    return { error: "Selected manager is inactive" };
  return { value: manager._id };
};

/** Removes everyone from `managerIds`' teams (manager deleted / no longer a manager). */
export const releaseTeams = async (User, managerIds) => {
  const ids = (Array.isArray(managerIds) ? managerIds : [managerIds]).filter(Boolean);
  if (!ids.length) return;
  await User.updateMany({ reportsTo: { $in: ids } }, { $set: { reportsTo: null } });
};

/**
 * Adds `role` (the role name, e.g. "Sales Manager") to every
 * `{ id, name }` person object found under `keys` on each item — one user
 * lookup for the whole list. Used by the lead/deal activity timelines so they
 * read "Ravi K (Sales Manager)". Never throws: a failed lookup just leaves
 * the items without a role.
 */
export const attachPersonRoles = async (User, items, keys = ["performedBy"]) => {
  try {
    if (!User || !Array.isArray(items) || !items.length) return items;
    const ids = new Set();
    for (const item of items) {
      for (const k of keys) {
        const id = item?.[k]?.id;
        if (id && mongoose.Types.ObjectId.isValid(String(id))) ids.add(String(id));
      }
    }
    if (!ids.size) return items;

    const users = await User.find({ _id: { $in: [...ids] } })
      .select("role")
      .populate("role", "name")
      .lean();
    const roleById = new Map(users.map((u) => [String(u._id), u.role?.name || null]));

    for (const item of items) {
      for (const k of keys) {
        const person = item?.[k];
        if (person?.id) person.role = roleById.get(String(person.id)) || null;
      }
    }
  } catch (err) {
    console.error("attachPersonRoles failed:", err.message);
  }
  return items;
};

export default {
  isAdminRole,
  isManagerRole,
  isAdminUser,
  isManagerUser,
  getTeamMemberIds,
  getVisibleUserIds,
  canAccessUserRecords,
  resolveReportsTo,
  releaseTeams,
};
