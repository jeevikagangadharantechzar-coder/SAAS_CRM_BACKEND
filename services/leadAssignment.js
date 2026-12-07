import assignmentConfigSchema from "../models/schemas/assignmentConfigSchema.js";

/**
 * Automatic assignment for INCOMING and BULK-IMPORTED leads/deals:
 *   - Facebook/Instagram, website form, IndiaMART, LinkedIn, 99acres,
 *     JustDial, Sulekha leads
 *   - Admin Excel imports (leads and deals) when the rotation is chosen /
 *     a row's assignee can't be matched
 *
 * Manual creation never uses this: the Admin picks the assignee (empty =
 * the Admin), a Sales-type user always gets their own.
 *
 * Rules (Settings → Lead Assignment):
 *   - Admin picked users → round robin over ONLY those users, in their order.
 *     Inactive picked users are skipped until they're active again — unless
 *     every picked user is inactive, then they still receive in rotation.
 *   - Nobody picked → round robin over every active "Sales" user (the
 *     original behaviour).
 *   - Leads and deals keep separate rotation positions.
 */

export const isUserActive = (u) => !u?.status || String(u.status).trim().toLowerCase() !== "inactive";

const roleNameOf = (u) =>
  String(typeof u.role === "string" ? u.role : u.role?.name || u.role?.roleName || "").toLowerCase();

// Accepts a Mongoose connection or any model on it (model.db = its connection).
const toConnection = (connOrModel) => (connOrModel?.modelName && connOrModel?.db ? connOrModel.db : connOrModel);

export const getAssignmentConfigModel = (connOrModel) => {
  const conn = toConnection(connOrModel);
  return conn.models.AssignmentConfig || conn.model("AssignmentConfig", assignmentConfigSchema);
};

/**
 * Loads the rotation once; `next()` hands out assignees in order (in memory,
 * so a 5,000-row import is one query, not 5,000), `commit()` saves the
 * position so the next lead/deal continues where this left off.
 */
export const createAssignmentRotator = async (connOrModel, kind = "lead") => {
  const conn = toConnection(connOrModel);
  const User = conn.models.User;
  const Config = getAssignmentConfigModel(conn);
  const pointerField = kind === "deal" ? "lastDealAssignee" : "lastLeadAssignee";

  const config = User ? await Config.findOne().lean() : null;
  const selectedIds = (config?.assignees || []).map(String);

  // `ordered` keeps inactive users too, so the rotation keeps its place when
  // someone is deactivated and picks them up again once they're active.
  let ordered = [];
  let canReceive = isUserActive;

  if (User && selectedIds.length) {
    const found = await User.find({ _id: { $in: selectedIds } }).select("_id status").lean();
    const byId = new Map(found.map((u) => [String(u._id), u]));
    ordered = selectedIds.map((id) => byId.get(id)).filter(Boolean); // drops deleted users
    if (ordered.length && !ordered.some(isUserActive)) canReceive = () => true;
  } else if (User) {
    const users = await User.find({})
      .populate("role", "name")
      .select("_id status role createdAt")
      .sort({ createdAt: 1, _id: 1 })
      .lean();
    ordered = users.filter((u) => roleNameOf(u) === "sales");
  }

  let lastId = config?.[pointerField] ? String(config[pointerField]) : null;
  if (!lastId) {
    // First run after the upgrade: continue from the most recent assigned
    // record, same as the old round robin did.
    const Model = kind === "deal" ? conn.models.Deal : conn.models.Lead;
    const field = kind === "deal" ? "assignedTo" : "assignTo";
    const last = Model
      ? await Model.findOne({ [field]: { $ne: null } }).sort({ createdAt: -1, _id: -1 }).select(field).lean()
      : null;
    lastId = last?.[field] ? String(last[field]) : null;
  }

  let lastIdx = lastId ? ordered.findIndex((u) => String(u._id) === lastId) : -1;
  let picked = null;

  return {
    usesSelection: selectedIds.length > 0,
    next() {
      for (let step = 1; step <= ordered.length; step++) {
        const idx = (lastIdx + step) % ordered.length;
        if (canReceive(ordered[idx])) {
          lastIdx = idx;
          picked = ordered[idx]._id;
          return picked;
        }
      }
      return null;
    },
    async commit() {
      if (picked) await Config.updateOne({}, { $set: { [pointerField]: picked } }, { upsert: true });
    },
  };
};

/** Next assignee for ONE incoming lead (kind "lead") or deal (kind "deal"). */
export const pickNextAssignee = async (connOrModel, kind = "lead") => {
  try {
    const rotator = await createAssignmentRotator(connOrModel, kind);
    const id = rotator.next();
    await rotator.commit();
    return id;
  } catch (err) {
    console.error("Auto-assignment failed — record left unassigned:", err.message);
    return null;
  }
};

// Kept for existing callers (meta.controller.js, contactForm.controller.js).
export const pickNextSalesUser = (User /* , Lead */) => pickNextAssignee(User, "lead");

/**
 * Matches an Excel "Assign To" cell to a user by email, or by full name
 * ("First Last", case/spacing ignored) when that name is unique.
 * Returns the user or null.
 */
export const buildUserMatcher = (users) => {
  const byEmail = new Map();
  const byName = new Map(); // name -> user, or null when ambiguous
  const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  for (const u of users) {
    if (u.email) byEmail.set(norm(u.email), u);
    const name = norm(`${u.firstName || ""} ${u.lastName || ""}`);
    if (name) byName.set(name, byName.has(name) ? null : u);
  }
  return (value) => {
    const key = norm(value);
    if (!key) return null;
    return byEmail.get(key) || byName.get(key) || null;
  };
};
