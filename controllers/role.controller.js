import { getTenantModels } from "../models/tenant/index.js";
import RoleLegacy from "../models/role.model.js";
import UserLegacy from "../models/user.model.js";
import { isAdminRole, isManagerRole, releaseTeams } from "../services/team.service.js";

const getRole = (req) =>
  req.tenantDB ? getTenantModels(req.tenantDB).Role : RoleLegacy;
const getUser = (req) =>
  req.tenantDB ? getTenantModels(req.tenantDB).User : UserLegacy;

const roleController = {
  createRole: async (req, res) => {
    try {
      const Role = getRole(req);
      const { name, description, permissions } = req.body;

      const existingRole = await Role.findOne({ name: name.trim() });
      if (existingRole) return res.status(400).json({ message: "Role already exists" });

      const normalizedPermissions = {};
      if (permissions) {
        Object.keys(permissions).forEach((key) => {
          normalizedPermissions[key] = permissions[key] === true || permissions[key] === "true";
        });
      }

      const role = await Role.create({ name: name.trim(), description, permissions: normalizedPermissions });
      res.status(201).json(role);
    } catch (err) {
      console.error("Error creating role:", err);
      res.status(500).json({ message: "Error creating role", error: err.message });
    }
  },

  getRoles: async (req, res) => {
    try {
      const Role = getRole(req);
      const roles = await Role.find().sort({ createdAt: -1 });

      res.status(200).json({
        success: true,
        total: roles.length,
        roles,
      });
    } catch (err) {
      console.error("Error fetching roles:", err);

      res.status(500).json({
        success: false,
        message: "Error fetching roles",
        error: err.message,
      });
    }
  },

  updateRole: async (req, res) => {
    try {
      const Role = getRole(req);
      const { id } = req.params;
      const { name, description, permissions } = req.body;

      const role = await Role.findById(id);
      if (!role) return res.status(404).json({ message: "Role not found" });

      const wasManager = isManagerRole(role);

      if (name) role.name = name.trim();
      if (description) role.description = description;
      if (permissions) role.permissions = { ...role.permissions.toObject(), ...permissions };
      // The Admin role is never a "team manager" — Admin already sees everything.
      if (isAdminRole(role) && role.permissions?.team_manager) role.permissions.team_manager = false;

      const updatedRole = await role.save();

      // Keep teams consistent when the Team Manager switch flips:
      //   ON  → this role's users become managers, who never report to anyone
      //   OFF → their team members are released (no manager)
      const isManager = isManagerRole(updatedRole);
      if (isManager !== wasManager) {
        const User = getUser(req);
        if (isManager) {
          await User.updateMany({ role: updatedRole._id, reportsTo: { $ne: null } }, { $set: { reportsTo: null } });
        } else {
          const ids = (await User.find({ role: updatedRole._id }).select("_id").lean()).map((u) => u._id);
          await releaseTeams(User, ids);
        }
      }

      res.status(200).json(updatedRole);
    } catch (err) {
      console.error("Error updating role:", err);
      res.status(500).json({ message: "Error updating role", error: err.message });
    }
  },

  deleteRole: async (req, res) => {
    try {
      const Role = getRole(req);
      const { id } = req.params;
      const deletedRole = await Role.findByIdAndDelete(id);
      if (!deletedRole) return res.status(404).json({ message: "Role not found" });
      res.status(200).json({ message: "Role deleted successfully" });
    } catch (err) {
      console.error("Error deleting role:", err);
      res.status(500).json({ message: "Error deleting role", error: err.message });
    }
  },
};

export default roleController;
