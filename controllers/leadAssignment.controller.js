import mongoose from "mongoose";
import UserLegacy from "../models/user.model.js";
import { getAssignmentConfigModel, isUserActive } from "../services/leadAssignment.js";

// Tenant connection, or the legacy default connection (where UserLegacy lives).
const getConn = (req) => req.tenantDB || UserLegacy.db;

const isAdminUser = (u) => String(u.role?.name || "").toLowerCase() === "admin";

const loadCandidates = async (conn) => {
  const users = await conn.models.User.find({})
    .populate("role", "name")
    .select("_id firstName lastName email status role createdAt")
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  // Every role except Admin (Sales today, custom roles like Sales Manager later).
  return users.filter((u) => !isAdminUser(u));
};

export default {
  // GET /settings/lead-assignment — Admin only.
  getLeadAssignment: async (req, res) => {
    try {
      const conn = getConn(req);
      const [config, users] = await Promise.all([
        getAssignmentConfigModel(conn).findOne().lean(),
        loadCandidates(conn),
      ]);
      res.status(200).json({
        success: true,
        assignees: (config?.assignees || []).map(String),
        users: users.map((u) => ({
          _id: String(u._id),
          name: `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.email,
          email: u.email || "",
          role: u.role?.name || "",
          active: isUserActive(u),
        })),
        updatedAt: config?.updatedAt || null,
      });
    } catch (error) {
      console.error("Get Lead Assignment Error:", error);
      res.status(500).json({ message: "Server Error" });
    }
  },

  // PUT /settings/lead-assignment — Admin only. Body: { assignees: [userId, ...] }
  // in rotation order. [] = default round robin over all active Sales users.
  updateLeadAssignment: async (req, res) => {
    try {
      const { assignees } = req.body || {};
      if (!Array.isArray(assignees)) return res.status(400).json({ message: "assignees must be an array" });

      const ids = [...new Set(assignees.map(String))];
      if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
        return res.status(400).json({ message: "Invalid user id in assignees" });
      }

      const conn = getConn(req);
      const candidates = await loadCandidates(conn);
      const allowed = new Set(candidates.map((u) => String(u._id)));
      const invalid = ids.filter((id) => !allowed.has(id));
      if (invalid.length) {
        return res.status(400).json({ message: "Some selected users don't exist or are Admins" });
      }

      const config = await getAssignmentConfigModel(conn).findOneAndUpdate(
        {},
        { $set: { assignees: ids, updatedBy: req.user?._id || null } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).lean();

      res.status(200).json({
        success: true,
        message: ids.length
          ? `Incoming leads will now rotate between ${ids.length} selected user(s)`
          : "Incoming leads will rotate between all active sales users",
        assignees: (config.assignees || []).map(String),
      });
    } catch (error) {
      console.error("Update Lead Assignment Error:", error);
      res.status(500).json({ message: "Server Error" });
    }
  },
};
