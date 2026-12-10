// controllers/leads.controller.js
import dayjs from "dayjs";
import sendEmail from "../services/email.js";
import { notifyUser } from "../realtime/socket.js";
import { getTenantModels } from "../models/tenant/index.js";
import {
  deleteNotificationsByEntity,
  deleteAllNotificationsByEntity,
  sendNotification,
  sendNotificationToAdmins,
} from "../services/notificationService.js";
import { notifyLeadOrDealEdited, notifyLeadStatusChangedByAdmin, notifyLeadConvertedByAdmin, notifyLeadOrDealAssigned, notifyRecordManagerAttached, createNotification } from "../services/taskNotificationService.js";
import { handleReassignmentOptions } from "../services/taskReassignmentService.js";

// Legacy fallbacks
import LeadLegacy         from "../models/leads.model.js";
import UserLegacy         from "../models/user.model.js";
import DealLegacy         from "../models/deals.model.js";
import NotificationLegacy from "../models/notification.model.js";
import MassEmailLegacy    from "../models/massEmail.model.js";

// Resolve models from tenant or legacy connection
const getModels = (req) => {
  if (req.tenantDB) return getTenantModels(req.tenantDB);
  return {
    Lead:         LeadLegacy,
    User:         UserLegacy,
    Deal:         DealLegacy,
    Notification: NotificationLegacy,
    MassEmail:    MassEmailLegacy,
    Task:         null, // Task fallback if ever needed without tenantDB
    Target:       null, // Target fallback
    Meeting:      null, // Meeting fallback — tenant-only, same as Task/Target
  };
};

import { createAssignmentRotator, buildUserMatcher, isUserActive } from "../services/leadAssignment.js";
import { isSalesLike } from "../middlewares/auth.middleware.js";
import {
  isManagerRequest,
  scopeFilter,
  restrictFieldToVisible,
  isAssignableTeamMember,
  actorTitle,
  attachPersonRoles,
  resolveRecordManager,
  canActOnRecord,
  removesAnyFile,
  fileDeletionEntries,
} from "../services/team.service.js";

// Same shape as dealDetail.controller.js's activity-log helpers — kept
// local here since Lead's activity log lives in this file rather than a
// separate leadDetail.controller.js (Lead doesn't need the half-dozen
// other detail endpoints Deal has, so a whole extra file would be more
// structure than this one function warrants).
const nameOf = (u) => (u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() || "Unknown" : null);
const asPerson = (u) => (u ? { id: u._id, name: nameOf(u) } : null);

// Who wrote each follow-up note, with their role ("Ravi K · Sales Manager").
const FOLLOWUP_NOTE_AUTHOR = {
  path: "followUpNotes.createdBy",
  select: "firstName lastName role",
  populate: { path: "role", select: "name" },
};

// Standard MDN escape so a raw email/phone value can be dropped into a
// case-insensitive RegExp for the duplicate check below without a stray
// regex special character (e.g. a "+" in a phone number) breaking the
// match or being misinterpreted.
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Reconstructs a plain object matching the attachments/images sub-schema
// shape, whether the source is a freshly-parsed JSON value from the client
// or a raw Mongoose subdocument pulled off the current lead (the fallback
// path when existingAttachments/existingImages isn't sent). Mongoose
// subdocuments aren't plain objects — passing one straight back into a
// findByIdAndUpdate array without normalizing first throws a CastError,
// since the update path re-casts every element from scratch.
const normalizeFile = (f) => {
  if (!f) return null;
  if (typeof f === "string") {
    const cleanPath = f.replace(/^\/+/, "");
    return { name: cleanPath.split("/").pop() || "file", path: cleanPath, type: "application/octet-stream", size: 0, uploadedAt: new Date() };
  }
  const norm = {
    _id: f._id || undefined,
    name: f.name || f.path?.split("/").pop() || "file",
    path: f.path || "",
    type: f.type || "application/octet-stream",
    size: f.size || 0,
    uploadedAt: f.uploadedAt || new Date(),
    uploadedBy: f.uploadedBy || null,
  };
  
  if (f.isDeleted) {
    norm.isDeleted = true;
  }
  
  return norm;
};

// One-time, lazy migration from the old JSON-stringified `notes` field into
// the real notesList subdocument array — runs the first time a lead with
// leftover legacy notes is fetched, then clears the old field so it never
// runs again for that lead.
const migrateLegacyNotes = async (lead) => {
  if ((lead.notesList?.length || 0) > 0 || !lead.notes) return lead;

  let entries = [];
  try {
    const parsed = JSON.parse(lead.notes);
    if (Array.isArray(parsed) && parsed.length > 0) {
      entries = parsed.map((n) => ({
        text: n?.text ?? String(n ?? ""),
        createdAt: n?.createdAt ? new Date(n.createdAt) : lead.createdAt,
        createdBy: null,
      }));
    }
  } catch { /* not JSON — plain legacy text, handled below */ }
  if (entries.length === 0) entries = [{ text: lead.notes, createdAt: lead.createdAt, createdBy: null }];

  lead.notesList = entries;
  lead.notes = null;
  await lead.save();
  return lead;
};

// Self-heals leads whose notesList fell out of newest-first order from the
// updateLead $push-appends-to-end bug (fixed, but already-written data needs
// a one-time re-sort) — a no-op save skip when the order's already correct.
const ensureNotesListSorted = async (lead) => {
  if (!lead.notesList || lead.notesList.length < 2) return lead;
  const sorted = [...lead.notesList].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const alreadySorted = sorted.every((n, i) => String(n._id) === String(lead.notesList[i]._id));
  if (!alreadySorted) {
    lead.notesList = sorted;
    await lead.save();
  }
  return lead;
};

export default {
  createLead: async (req, res) => {
    try {
      const { Lead, User, Notification } = getModels(req);
      const { leadName, companyName, phoneNumber } = req.body;
      if (!leadName || !companyName || !phoneNumber) {
        return res.status(400).json({
          message: "Lead name, company name, and phone number are required",
        });
      }

      const data = { ...req.body };
      if (!data.clientType || data.clientType === "") {
        delete data.clientType;
      }

      // notesList (not the deprecated `notes` string) is the real storage —
      // seed the first entry from whatever plain text the create form sent.
      if (data.notes && data.notes.trim()) {
        data.notesList = [{ text: data.notes.trim(), createdBy: req.user?._id || null, createdAt: new Date() }];
      }
      delete data.notes;

      let existingAttachments = [];
      if (req.body.existingAttachments) {
        try { existingAttachments = JSON.parse(req.body.existingAttachments); } catch {}
      }
      
      let existingImages = [];
      if (req.body.existingImages) {
        try { existingImages = JSON.parse(req.body.existingImages); } catch {}
      }

      if (req.body.customFields) {
        try { data.customFields = JSON.parse(req.body.customFields); } catch { data.customFields = []; }
      }

      let newAttachments = [];
      if (req.files?.attachments?.length > 0) {
        newAttachments = req.files.attachments.map((file) => ({
          name: file.originalname,
          path: `/uploads/leads/${file.filename}`,
          type: file.mimetype,
          size: file.size,
          uploadedAt: new Date(),
        }));
      }

      if (existingAttachments.length > 0 || newAttachments.length > 0) {
        data.attachments = [...existingAttachments, ...newAttachments];
      }
      
      let newImages = [];
      if (req.files?.images?.length > 0) {
        newImages = req.files.images.map((file) => ({
          name: file.originalname,
          path: `/uploads/leads/${file.filename}`,
          type: file.mimetype,
          size: file.size,
          uploadedAt: new Date(),
        }));
      }

      if (existingImages.length > 0 || newImages.length > 0) {
        data.images = [...existingImages, ...newImages];
      }

      // Manual creation never uses the automatic rotation (that's only for
      // incoming / bulk-imported leads — Settings → Lead Assignment). The
      // Admin picks the assignee, and an empty pick means the Admin keeps it;
      // a Sales-type creator's form already sends themselves. An inactive
      // pick also falls back to the creator, so a lead never sits with
      // someone who can't work it.
      if (isManagerRequest(req)) {
        // Team managers have no leads of their own — the lead must go to one
        // of their (active) team members.
        if (!data.assignTo || !(await isAssignableTeamMember(req, data.assignTo))) {
          return res.status(400).json({ message: "Please assign this lead to one of your active team members" });
        }
      } else if (!data.assignTo || data.assignTo === "") {
        data.assignTo = req.user._id;
      } else {
        const assignedUser = await User.findById(data.assignTo).select("status").lean();
        if (assignedUser && String(assignedUser.status || "").trim().toLowerCase() === "inactive") {
          data.assignTo = req.user._id;
        }
      }
      // Lead manager (a team manager attached to just this lead) — Admin only.
      delete data.managerHistory;
      if (req.user?.role?.name === "Admin") {
        const picked = await resolveRecordManager(User, data.manager);
        if (picked.error) return res.status(400).json({ message: picked.error });
        data.manager = picked.value || null;
        if (data.manager) data.managerHistory = [{ manager: data.manager, changedBy: req.user._id, changedAt: new Date() }];
      } else {
        delete data.manager;
      }

      if (!data.followUpDate || data.followUpDate === "") data.followUpDate = new Date();
      if (!data.status) data.status = "New";
      data.lastReminderAt = null;
      data.createdBy = req.user?._id || null;

      const lead      = new Lead(data);
      const savedLead = await lead.save();

      if (savedLead.manager) {
        notifyRecordManagerAttached(getModels(req), { itemType: "lead", item: savedLead, managerId: savedLead.manager, actorId: req.user._id })
          .catch((err) => console.error("Lead manager notification error:", err));
      }

      if (data.assignTo && (req.user?.role?.name === "Admin" || isManagerRequest(req)) && String(data.assignTo) !== String(req.user._id)) {
        const adminName = `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || "Admin";
        const byTitle = actorTitle(req.user);
        Notification.create({
          userId: data.assignTo,
          createdBy: req.user._id,
          type: "task",
          title: `New Lead Assigned by ${byTitle}`,
          message: `${byTitle} assigned you a new lead: "${savedLead.leadName}"`,
          text: `${byTitle} assigned you a new lead: "${savedLead.leadName}"`,
          referenceId: String(savedLead._id),
          meta: { leadAssigned: true, leadId: String(savedLead._id), leadName: savedLead.leadName, adminName },
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          read: false,
          isRead: false,
        }).catch((err) => console.error("New lead assigned notification error:", err));
      }

      res.status(201).json({ message: "Lead created successfully", lead: savedLead });

      // Notify all active admins so dashboard counts update live
      try {
        const { Role } = getModels(req);
        const payload = { leadId: String(savedLead._id), leadName: savedLead.leadName };
        if (Role) {
          const adminRole = await Role.findOne({ name: "Admin" });
          if (adminRole) {
            const admins = await User.find({ role: adminRole._id, status: "Active" }).select("_id");
            admins.forEach(a => notifyUser(String(a._id), "lead_created", payload));
          }
        }
      } catch (_) {}
    } catch (error) {
      console.error("Create lead error:", error);
      res.status(400).json({ message: error.message });
    }
  },

  getLeads: async (req, res) => {
    try {
      const { Lead, User, Task, Target } = getModels(req);
      const { search = "", status, source, assignee, page = 1, limit = 10, followUpStatus, start, end, overallLead = "", hasAttachments } = req.query;
      const isOverallLead = overallLead === "all";
      const query = {};
      const andConditions = [];

      Object.assign(query, await scopeFilter(req, "assignTo"));

      // Trashed leads never show in the main list for anyone.
      query.trash = { $ne: true };

      if (hasAttachments === "true") {
        andConditions.push({ 
          $or: [
            { attachments: { $elemMatch: { isDeleted: { $ne: true } } } },
            { images: { $elemMatch: { isDeleted: { $ne: true } } } }
          ]
        });
      }

      // General Start/End Date filter — plain createdAt range. Either side
      // can be omitted independently; omitting both leaves every record visible.
    if (!isOverallLead && (start || end)) {
  query.createdAt = {};
  if (start) query.createdAt.$gte = new Date(start);
  if (end) query.createdAt.$lte = new Date(end + "T23:59:59.999Z");
}

      if (search?.trim()) {
        const searchRegex = escapeRegex(search.trim());
        andConditions.push({
          $or: [
            { leadName:    { $regex: searchRegex, $options: "i" } },
            { email:       { $regex: searchRegex, $options: "i" } },
            { phoneNumber: { $regex: searchRegex, $options: "i" } },
            { companyName: { $regex: searchRegex, $options: "i" } },
            { source:      { $regex: searchRegex, $options: "i" } },
            { country:     { $regex: searchRegex, $options: "i" } },
            { "attachments.name": { $regex: searchRegex, $options: "i" } },
            { "images.name": { $regex: searchRegex, $options: "i" } },
          ],
        });
      }
      if (status && status !== "") query.status = status;
      if (source && source !== "") query.source = source;
      if (req.query.clientType && req.query.clientType !== "") query.clientType = req.query.clientType;

      if (followUpStatus === "missed") {
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        query.followUpDate = { $lt: startOfToday };
        if (!query.status) query.status = { $nin: ["Converted", "Junk"] };
        andConditions.push({ $or: [{ followUpNotes: { $exists: false } }, { followUpNotes: { $size: 0 } }] });
      } else if (followUpStatus === "completed") {
        andConditions.push({ "followUpNotes.0": { $exists: true } });
      } else if (followUpStatus === "today") {
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const startOfTomorrow = new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000);
        query.followUpDate = { $gte: startOfToday, $lt: startOfTomorrow };
      }

      // Append — a manager's scope (team + leads they're attached to) already
      // lives in query.$and and must not be replaced.
      if (andConditions.length) query.$and = [...(query.$and || []), ...andConditions];

      if (assignee && assignee !== "") {
        if (/^[0-9a-fA-F]{24}$/.test(assignee)) {
          query.assignTo = assignee;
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
            return res.status(200).json({ leads: [], totalLeads: 0, totalPages: 0, currentPage: Number(page) });
          query.assignTo = { $in: userIds };
        }
        // Never widen past what this user may see (own / team).
        if (!(await restrictFieldToVisible(req, query, "assignTo")))
          return res.status(200).json({ leads: [], totalLeads: 0, totalPages: 0, currentPage: Number(page) });
      }

      // Converted leads stay visible here for Admin and Sales (own leads, via the
      // assignTo scoping above) — anyone else with list access doesn't see them.
      // Rejected and Junk leads show in the pipeline/list.
      const canSeeConverted = ["Admin", "Sales"].includes(req.user.role.name) || isManagerRequest(req);
      const hiddenStatuses = canSeeConverted ? [] : ["Converted"];
      query.status = query.status && !hiddenStatuses.includes(query.status) ? query.status : { $nin: hiddenStatuses };

      // Filter by Active Task and Active Target
      if (req.query.activeTask === "true" && Task) {
        const activeTasks = await Task.find({
          status: { $ne: "Completed" },
          archived: { $ne: true }
        }).select('leadRefs leadRef').lean();
        
        const leadIds = new Set();
        activeTasks.forEach(t => {
          if (t.leadRef) leadIds.add(String(t.leadRef));
          if (t.leadRefs && t.leadRefs.length) t.leadRefs.forEach(ref => leadIds.add(String(ref)));
        });
        
        query._id = { $in: Array.from(leadIds) };
      }

      if (req.query.activeTarget === "true" && Target) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const activeTargets = await Target.find({
          endDate: { $gte: today },
          linkedLeads: { $exists: true, $ne: [] }
        }).select('linkedLeads').lean();
        
        const leadIds = new Set();
        activeTargets.forEach(t => {
          if (t.linkedLeads && t.linkedLeads.length) t.linkedLeads.forEach(ref => leadIds.add(String(ref)));
        });

        if (query._id && query._id.$in) {
          // Intersect with existing $in (from activeTask)
          const existingIds = query._id.$in;
          query._id.$in = existingIds.filter(id => leadIds.has(String(id)));
        } else {
          query._id = { ...query._id, $in: Array.from(leadIds) };
        }
      }

      // const skip       = (page - 1) * limit;
      // const totalLeads = await Lead.countDocuments(query);
      // const leads      = await Lead.find(query)
      //   .populate("assignTo", "firstName lastName email role")
      //   .populate("rejectedBy", "firstName lastName")
      //   .populate({ path: "convertedBy", select: "firstName lastName role", populate: { path: "role", select: "name" } })
      //   .sort({ createdAt: -1 })
      //   .skip(skip)
      //   .limit(Number(limit));
      if (req.query.sequenceOnly === "true") {
        const sequence = await Lead.find(query).select("_id leadName").sort({ createdAt: -1 });
        return res.status(200).json({ sequence });
      }

      const totalLeads = await Lead.countDocuments(query);

let leadQuery = Lead.find(query)
  .populate("assignTo", "firstName lastName email role")
  .populate("manager", "firstName lastName email")
  .populate("rejectedBy", "firstName lastName")
  .populate({
    path: "convertedBy",
    select: "firstName lastName role",
    populate: { path: "role", select: "name" }
  })
  .populate(FOLLOWUP_NOTE_AUTHOR)
  .sort({ createdAt: -1 });

if (!isOverallLead) {
  const skip = (Number(page) - 1) * Number(limit);
  leadQuery = leadQuery.skip(skip).limit(Number(limit));
}

const leads = await leadQuery;
      const leadIds = leads.map(l => l._id);

      let allActiveTasks = [];
      if (Task && leadIds.length > 0) {
        allActiveTasks = await Task.find({
          status: { $ne: "Completed" },
          archived: { $ne: true },
          $or: [{ leadRefs: { $in: leadIds } }, { leadRef: { $in: leadIds } }]
        }).select("_id title dueDate leadRef leadRefs").lean();
      }

      let allActiveTargets = [];
      if (Target && leadIds.length > 0) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        allActiveTargets = await Target.find({
          endDate: { $gte: today },
          linkedLeads: { $in: leadIds }
        }).select("_id endDate linkedLeads").lean();
      }

      const leadsWithExtras = leads.map(lead => {
        const leadObj = lead.toObject();
        
        const activeTasks = allActiveTasks.filter(t => 
          (t.leadRef && String(t.leadRef) === String(lead._id)) || 
          (t.leadRefs && t.leadRefs.some(ref => String(ref) === String(lead._id)))
        );

        const activeTargets = allActiveTargets.filter(t => 
          t.linkedLeads && t.linkedLeads.some(ref => String(ref) === String(lead._id))
        );

        return { ...leadObj, activeTasks, activeTargets };
      });

      res.status(200).json({ leads: leadsWithExtras, totalLeads, totalPages: Math.ceil(totalLeads / limit), currentPage: Number(page) });
    } catch (error) {
      console.error("Get leads error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: dedicated list of rejected leads, with reason/who/when — search,
  // filter, and paginate independently of the main Leads list.
  getRejectedLeads: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin" && !isManagerRequest(req)) {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Lead, User } = getModels(req);
      const { search = "", source, clientType, assignee, startDate, endDate, page = 1, limit = 10 } = req.query;
      const query = { status: "Rejected", ...(await scopeFilter(req, "assignTo")) };

      if (search?.trim()) {
        query.$or = [
          { leadName:        { $regex: search, $options: "i" } },
          { email:           { $regex: search, $options: "i" } },
          { phoneNumber:     { $regex: search, $options: "i" } },
          { companyName:     { $regex: search, $options: "i" } },
          { rejectionReason: { $regex: search, $options: "i" } },
          { country:         { $regex: search, $options: "i" } },
        ];
      }
      if (source && source !== "") query.source = source;
      if (clientType && clientType !== "") query.clientType = clientType;

      if (assignee && assignee !== "") {
        if (/^[0-9a-fA-F]{24}$/.test(assignee)) {
          query.assignTo = assignee;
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
            return res.status(200).json({ leads: [], totalLeads: 0, totalPages: 0, currentPage: Number(page) });
          query.assignTo = { $in: userIds };
        }
        if (!(await restrictFieldToVisible(req, query, "assignTo")))
          return res.status(200).json({ leads: [], totalLeads: 0, totalPages: 0, currentPage: Number(page) });
      }

      if (startDate || endDate) {
        query.rejectedAt = {};
        if (startDate) query.rejectedAt.$gte = new Date(startDate);
        if (endDate) query.rejectedAt.$lte = new Date(`${endDate}T23:59:59.999Z`);
      }

      const skip        = (page - 1) * limit;
      const totalLeads  = await Lead.countDocuments(query);
      const leads       = await Lead.find(query)
        .populate("assignTo", "firstName lastName email")
        .populate("rejectedBy", "firstName lastName")
        .sort({ rejectedAt: -1 })
        .skip(skip)
        .limit(Number(limit));

      res.status(200).json({ leads, totalLeads, totalPages: Math.ceil(totalLeads / limit), currentPage: Number(page) });
    } catch (error) {
      console.error("Get rejected leads error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: permanently delete multiple rejected leads at once
  bulkDeleteRejectedLeads: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Lead, Notification } = getModels(req);
      const { ids } = req.body;
      if (!Array.isArray(ids) || !ids.length) {
        return res.status(400).json({ message: "ids array is required" });
      }

      const rejectedIds = await Lead.find({ _id: { $in: ids }, status: "Rejected" }).distinct("_id");
      await Notification.deleteMany({ "meta.leadId": { $in: rejectedIds.map(String) } });
      await Lead.deleteMany({ _id: { $in: rejectedIds } });

      res.status(200).json({ message: "Rejected leads deleted", deletedCount: rejectedIds.length });
    } catch (error) {
      console.error("Bulk delete rejected leads error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  getLeadById: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      let lead = await Lead.findById(req.params.id)
        .populate("assignTo", "firstName lastName email role")
        .populate("manager", "firstName lastName email")
        .populate("notesUpdatedBy", "firstName lastName")
        .populate("followUpNotesHistory.performedBy", "firstName lastName email")
        .populate(FOLLOWUP_NOTE_AUTHOR);
      if (!lead) return res.status(404).json({ message: "Lead not found" });
      lead = await migrateLegacyNotes(lead);
      lead = await ensureNotesListSorted(lead);
      await lead.populate("notesList.createdBy", "firstName lastName");
      res.status(200).json(lead);
    } catch (error) {
      res.status(500).json({ message: error.message });
    }
  },

  updateLead: async (req, res) => {
    try {
      const { Lead, User } = getModels(req);
      const tDB     = req.tenantDB || null;
      const before  = await Lead.findById(req.params.id).populate("assignTo");
      if (!before) return res.status(404).json({ message: "Lead not found" });

      const patch = { ...req.body };

      // Converted / Rejected are final — their status can't be moved (e.g. by
      // dragging the card in the pipeline).
      if (patch.status && patch.status !== before.status && ["Converted", "Rejected"].includes(before.status)) {
        return res.status(400).json({ message: `This lead is ${before.status.toLowerCase()} and its status cannot be changed.` });
      }

      // Check for reassignment action
      const { taskAction, newTaskName, extendedTaskDueDate, extendedTaskDescription, targetAction, extendedTargetEndDate, extendedTargetDescription } = patch;
      delete patch.taskAction;
      delete patch.newTaskName;
      delete patch.extendedTaskDueDate;
      delete patch.extendedTaskDescription;
      delete patch.targetAction;
      delete patch.extendedTargetEndDate;
      delete patch.extendedTargetDescription;

      // Sanitize ObjectId fields — empty string crashes Mongoose cast
      if ("assignTo" in patch && (!patch.assignTo || patch.assignTo === "")) {
        patch.assignTo = null;
      }
      if ("companyId" in patch && (!patch.companyId || patch.companyId === "")) {
        patch.companyId = null;
      }
      if ("clientType" in patch && (!patch.clientType || patch.clientType === "")) {
        patch.clientType = null;
      }

      // Every distinct kind of change gets pushed to its own history array —
      // several can legitimately fire from a single save (e.g. status +
      // assignee changed together), so this accumulates into one $push
      // rather than a pattern that could only ever record one array per
      // request.
      const pushOps = {};

      // The generic edit form's "Notes" box is a quick "add a note" input,
      // not an editor of the existing thread — a non-empty value here
      // prepends a new notesList entry rather than overwriting anything.
      // $position: 0 keeps this consistent with addNote's unshift(), so the
      // list stays newest-first regardless of which endpoint added a note.
      // Individual notes are otherwise managed through the dedicated
      // add/edit/deleteNote endpoints.
      if (patch.notes && patch.notes.trim()) {
        pushOps.notesList = {
          $each: [{ text: patch.notes.trim(), createdBy: req.user._id, createdAt: new Date() }],
          $position: 0,
        };
        pushOps.notesHistory = { changedBy: req.user._id, changedAt: new Date() };
      }
      delete patch.notes;

      // Falls back to the lead's own current attachments/images (not []) when
      // the caller doesn't send this field at all — same pattern updateDeal
      // already uses. Without this, any caller that forgets to resend
      // existingAttachments/existingImages (e.g. a tab that only uploads one
      // of the two) would silently wipe out the other, since both fields are
      // unconditionally rebuilt below on every save.
      let existingAttachments;
      if (req.body.existingAttachments !== undefined) {
        try { existingAttachments = JSON.parse(req.body.existingAttachments); }
        catch { existingAttachments = before.attachments || []; }
      } else {
        existingAttachments = before.attachments || [];
      }
      existingAttachments = existingAttachments.map(normalizeFile).filter(Boolean);

      let existingImages;
      if (req.body.existingImages !== undefined) {
        try { existingImages = JSON.parse(req.body.existingImages); }
        catch { existingImages = before.images || []; }
      } else {
        existingImages = before.images || [];
      }
      existingImages = existingImages.map(normalizeFile).filter(Boolean);

      // Team managers can add files but never delete them (Admin / owner only).
      if (
        isManagerRequest(req) &&
        (removesAnyFile(before.attachments, existingAttachments) || removesAnyFile(before.images, existingImages))
      ) {
        return res.status(403).json({ message: "Only the Admin can delete or trash records" });
      }

      if (req.body.customFields) {
        try { patch.customFields = JSON.parse(req.body.customFields); } catch { delete patch.customFields; }
      }

      let newFiles = [];
      if (req.files?.attachments?.length > 0) {
        newFiles = req.files.attachments.map((file) => ({
          name: file.originalname, path: `/uploads/leads/${file.filename}`,
          type: file.mimetype, size: file.size, uploadedAt: new Date(),
          uploadedBy: req.user._id,
        }));
      }
      patch.attachments = [...existingAttachments, ...newFiles];

      let newImages = [];
      if (req.files?.images?.length > 0) {
        newImages = req.files.images.map((file) => ({
          name: file.originalname, path: `/uploads/leads/${file.filename}`,
          type: file.mimetype, size: file.size, uploadedAt: new Date(),
          uploadedBy: req.user._id,
        }));
      }
      patch.images = [...existingImages, ...newImages];

      // Activity Log: who deleted which attachment / image.
      const deletedFileEntries = fileDeletionEntries(before, { attachments: patch.attachments, images: patch.images }, req.user._id);
      if (deletedFileEntries.length) pushOps.fileHistory = { $each: deletedFileEntries };

      const oldFollowUpDate = before.followUpDate;
      const newFollowUpDate = patch.followUpDate ? new Date(patch.followUpDate) : null;
      // Only a request that actually sends followUpDate can reschedule it (attachment/image/note-only
      // updates must not fire follow-up notifications or bump the counter)
      const followUpChanged = patch.followUpDate !== undefined && (!oldFollowUpDate || !newFollowUpDate ||
        oldFollowUpDate.toISOString() !== newFollowUpDate.toISOString());

      if (followUpChanged) {
        patch.followUpUpdateCount = (before.followUpUpdateCount || 0) + 1;
      }

      // Team managers act like the Admin on their team's leads (the sales
      // person is told about changes they didn't make themselves).
      const isAdminLead = req.user.role?.name === "Admin" || isManagerRequest(req);
      if (isManagerRequest(req) && patch.assignTo && String(patch.assignTo) !== String(before.assignTo?._id || before.assignTo || "")) {
        // A manager the Admin attached to just this lead works on it but
        // can't hand it to someone else — only their own team's leads.
        if (!(await canActOnRecord(req, before.assignTo))) {
          return res.status(403).json({ message: "Only the Admin can reassign this lead" });
        }
        if (!(await isAssignableTeamMember(req, patch.assignTo))) {
          return res.status(400).json({ message: "You can only assign leads to your active team members" });
        }
      }

      // Lead manager (team manager attached to just this lead) — Admin only.
      delete patch.managerHistory;
      let managerChanged = false;
      if ("manager" in patch) {
        if (req.user.role?.name !== "Admin") {
          delete patch.manager;
        } else {
          const picked = await resolveRecordManager(User, patch.manager);
          if (picked.error) return res.status(400).json({ message: picked.error });
          patch.manager = picked.value || null;
          if (String(patch.manager || "") !== String(before.manager || "")) {
            managerChanged = true;
            pushOps.managerHistory = { manager: patch.manager, changedBy: req.user._id, changedAt: new Date() };
          }
        }
      }
      if (isManagerRequest(req) && "assignTo" in patch && !patch.assignTo) {
        return res.status(400).json({ message: "A lead must stay assigned to one of your team members" });
      }

      if (patch.status && patch.status !== before.status) {
        patch.lastReminderAt = null;
        // Always record status moves for full journey tracking (admin + salesperson)
        pushOps.statusHistory = { status: patch.status, changedAt: new Date(), changedBy: req.user._id };

        if (patch.status === "Rejected" || patch.status === "Junk" || (patch.status === "Cold" && patch.rejectionReason)) {
          const creationDate = before.createdAt || new Date();
          const diffTime = Math.abs(new Date() - creationDate);
          patch.leadAgeAtLossDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
          
          // Calculate follow up count by tracking how many times the followUpDate was created/updated
          patch.followUpCountAtLoss = 1 + (patch.followUpUpdateCount || before.followUpUpdateCount || 0);
            
          patch.lossStage = before.status || "Unknown";
        }
      }
      if (patch.followUpDate) patch.lastReminderAt = null;
      if (patch.followUpDate && followUpChanged) {
        pushOps.followUpDateHistory = {
          oldDate: oldFollowUpDate, newDate: newFollowUpDate, changedAt: new Date(), changedBy: req.user._id,
        };
      }

      const oldAssignedToId = before.assignTo?._id?.toString() || before.assignTo?.toString() || null;
      if (patch.assignTo && String(patch.assignTo) !== oldAssignedToId) {
        pushOps.assignmentHistory = { assignedTo: patch.assignTo, assignedBy: req.user._id, assignedAt: new Date() };
        if ((taskAction || targetAction) && oldAssignedToId) {
          await handleReassignmentOptions(
            req, getModels(req), "lead", req.params.id, oldAssignedToId, patch.assignTo,
            {
              taskAction, newTaskName, extendedTaskDueDate, extendedTaskDescription,
              targetAction, extendedTargetEndDate, extendedTargetDescription
            }, req.user._id
          );
        }
      }

      // Generic "lead edited" attribution — only stamped when a plain field
      // actually changes, so it doesn't create a redundant duplicate entry
      // alongside the more specific status/assignment/notes events above
      // when a save only touches one of those.
      const plainEditPairs = [
        [patch.leadName, before.leadName], [patch.phoneNumber, before.phoneNumber], [patch.email, before.email],
        [patch.alternateEmail, before.alternateEmail], [patch.alternatePhoneNumber, before.alternatePhoneNumber],
        [patch.companyName, before.companyName], [patch.source, before.source], [patch.requirement, before.requirement],
        [patch.industry, before.industry], [patch.address, before.address], [patch.city, before.city],
        [patch.state, before.state], [patch.pincode, before.pincode], [patch.country, before.country],
        [patch.clientType, before.clientType], [patch.NumberOfEmployees, before.NumberOfEmployees],
      ];
      const hasPlainEdit = plainEditPairs.some(([next, prev]) => next !== undefined && String(next) !== String(prev ?? ""));
      if (hasPlainEdit) {
        patch.lastUpdatedBy = req.user._id;
        patch.lastUpdatedAt = new Date();
      }

      if (Object.keys(pushOps).length > 0) patch.$push = pushOps;
      const { $push, ...patchWithoutPush } = patch;
      const updateOp = $push ? { ...patchWithoutPush, $push } : patchWithoutPush;
      const updated = await Lead.findByIdAndUpdate(req.params.id, updateOp, { new: true })
        .populate("assignTo", "firstName lastName email profileImage")
        .populate("manager", "firstName lastName email")
        .populate("notesUpdatedBy", "firstName lastName")
        .populate("notesList.createdBy", "firstName lastName");

      if (managerChanged && updated.manager) {
        notifyRecordManagerAttached(getModels(req), { itemType: "lead", item: updated, managerId: updated.manager._id, actorId: req.user._id })
          .catch((err) => console.error("Lead manager notification error:", err));
      }

      if (patch.assignTo && String(patch.assignTo) !== oldAssignedToId) {
        notifyLeadOrDealAssigned(getModels(req), { itemType: "lead", item: updated, actorId: req.user._id, isReassignment: !!oldAssignedToId })
          .catch((err) => console.error("notifyLeadOrDealAssigned error:", err));
      }

      if (followUpChanged) {
        await deleteAllNotificationsByEntity("lead", req.params.id, tDB);
        if (updated.assignTo) {
          await sendNotification(updated.assignTo._id, `Lead follow-up rescheduled: ${updated.leadName}`, "followup",
            { leadId: updated._id, leadName: updated.leadName, profileImage: updated.assignTo?.profileImage },
            { title: "Lead Follow-up", followUpDate: updated.followUpDate }, tDB);
          await sendNotificationToAdmins(`Lead follow-up rescheduled: ${updated.leadName}`, "followup",
            { leadId: updated._id, leadName: updated.leadName, profileImage: updated.assignTo?.profileImage },
            { title: "Lead Follow-up", followUpDate: updated.followUpDate }, [updated.assignTo._id], tDB);
        }
      }

      if (before.status !== "Converted" && updated.status === "Converted") {
        const userId   = updated.assignTo?._id?.toString();
        const fullName = `${updated.assignTo?.firstName || ""} ${updated.assignTo?.lastName || ""}`.trim();
        if (userId) notifyUser(userId, "deal:converted", { leadId: updated._id, leadName: updated.leadName, when: new Date() });
        if (updated.assignTo?.email)
          await sendEmail({ to: updated.assignTo.email, subject: ` Deal Converted: ${updated.leadName}`, text: `Deal converted for lead ${updated.leadName}. Congrats, ${fullName}!` });
      }

      // If admin changed the status, send a single persistent notification to
      // the salesperson (type "task", meta.leadStatusChanged — replaces the
      // old duplicate "target"-typed block that showed the same event twice,
      // once in My Task and once in My Target).
      if (patch.status && patch.status !== before.status && isAdminLead) {
        notifyLeadStatusChangedByAdmin(getModels(req), { lead: updated, status: updated.status, previousStatus: before.status, actorId: req.user._id })
          .catch((err) => console.error("notifyLeadStatusChangedByAdmin error:", err));
      }

      // Admin edited general details (not just status/follow-up) — notify the assignee
      if (isAdminLead) {
        const coreEditPairs = [
          [patch.leadName, before.leadName], [patch.phoneNumber, before.phoneNumber], [patch.email, before.email],
          [patch.companyName, before.companyName], [patch.source, before.source], [patch.requirement, before.requirement],
        ];
        const hasCoreEdit = coreEditPairs.some(([next, prev]) => next !== undefined && String(next) !== String(prev || ""));
        if (hasCoreEdit) {
          notifyLeadOrDealEdited(getModels(req), { itemType: "lead", item: updated, actorId: req.user._id, adminName: actorTitle(req.user) })
            .catch((err) => console.error("notifyLeadOrDealEdited error:", err));
        }
      }

      res.status(200).json({ message: "Lead updated successfully", lead: updated });
    } catch (error) {
      res.status(400).json({ message: error.message });
    }
  },

  deleteLead: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const tDB  = req.tenantDB || null;
      const lead = await Lead.findById(req.params.id).populate("assignTo");
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      await deleteAllNotificationsByEntity("lead", req.params.id, tDB);
      await Lead.findByIdAndDelete(req.params.id);
      res.status(200).json({ message: "Lead and related notifications deleted successfully" });
    } catch (error) {
      res.status(500).json({ message: error.message });
    }
  },

  updateFollowUpDate: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const tDB  = req.tenantDB || null;
      const { followUpDate } = req.body;
      if (!followUpDate) return res.status(400).json({ message: "followUpDate required" });

      const lead = await Lead.findById(req.params.id).populate("assignTo");
      if (!lead) return res.status(404).json({ message: "Lead not found" });
      if (lead.status === "Rejected" || lead.status === "Converted") {
        return res.status(403).json({ message: `This lead is ${lead.status.toLowerCase()} and can no longer be edited.` });
      }
      if (lead.isActive === false && req.user.role?.name !== "Admin" && !isManagerRequest(req)) {
        return res.status(403).json({ message: "This lead is disabled pending admin reassignment." });
      }

      const oldDate   = lead.followUpDate;
      const newDate   = new Date(followUpDate);
      const dateChanged = !oldDate || oldDate.toISOString() !== newDate.toISOString();

      lead.followUpDate   = newDate;
      lead.lastReminderAt = null;
      if (dateChanged) {
        lead.followUpDateHistory = [
          ...(lead.followUpDateHistory || []),
          { oldDate, newDate, changedAt: new Date(), changedBy: req.user._id },
        ];
      }
      await lead.save();

      if (dateChanged) {
        await deleteAllNotificationsByEntity("lead", req.params.id, tDB);
        if (lead.assignTo) {
          await sendNotification(lead.assignTo._id, `Lead follow-up scheduled: ${lead.leadName}`, "followup",
            { leadId: lead._id, leadName: lead.leadName, profileImage: lead.assignTo?.profileImage },
            { title: "Lead Follow-up", followUpDate: lead.followUpDate }, tDB);
          await sendNotificationToAdmins(`Lead follow-up scheduled: ${lead.leadName}`, "followup",
            { leadId: lead._id, leadName: lead.leadName, profileImage: lead.assignTo?.profileImage },
            { title: "Lead Follow-up", followUpDate: lead.followUpDate }, [lead.assignTo._id], tDB);
        }
      }
      return res.status(200).json({ message: "Follow-up date updated", lead });
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }
  },

  convertLeadToDeal: async (req, res) => {
    try {
      const { Lead, Deal, Notification, User, Role } = getModels(req);
      const tDB  = req.tenantDB || null;
      const lead = await Lead.findById(req.params.id).populate("assignTo");
      if (!lead) return res.status(404).json({ message: "Lead not found" });
      if (lead.status === "Converted") return res.status(400).json({ message: "Lead already converted" });
      // Capture full status history before deletion
      const leadStatusHistory = lead.statusHistory || [];

      const { value, notes, currency, stage } = req.body;
      const numericValue    = Number(value || 0);
      const formattedNumber = new Intl.NumberFormat("en-IN").format(numericValue);
      const formattedValue  = `${formattedNumber} ${currency || "INR"}`;

      const finalStage = stage || "Qualification";
      const deal = new Deal({
        leadId:           lead._id,
        dealName:         lead.leadName,
        assignedTo:       lead.assignTo?._id ?? null,
        // The lead's attached manager keeps access to the deal it becomes.
        manager:          lead.manager || null,
        ...(lead.manager && { managerHistory: [{ manager: lead.manager, changedBy: req.user._id, changedAt: new Date() }] }),
        convertedBy:      req.user._id,
        value:            formattedValue,
        currency:         currency || "INR",
        notes:            notes || "",
        stage:            finalStage,
        email:            lead.email || "",
        phoneNumber:      lead.phoneNumber || "",
        alternativeNumber: lead.alternatePhoneNumber || "",
        alternativeEmail: lead.alternateEmail || "",
        source:           lead.source || "",
        companyName:      lead.companyName || "",
        industry:         lead.industry || "",
        requirement:      lead.requirement || "",
        country:          lead.country || "",
        address:          lead.address || "",
        city:             lead.city || "",
        state:            lead.state || "",
        pincode:          lead.pincode || "",
        latitude:         lead.latitude ?? null,
        longitude:        lead.longitude ?? null,
        ...(lead.clientType && { clientType: lead.clientType }),
        attachments:      lead.attachments || [],
        images:           lead.images || [],
        followUpDate:     lead.followUpDate ?? null,
        lastReminderAt:   lead.lastReminderAt ?? null,
        companyId:        lead.companyId || null,
        companySize:      lead.companySize || "Medium",
        customFields:     lead.customFields || [],
        leadStatusHistory: leadStatusHistory,
        leadCreatedAt:    lead.createdAt,
        stageHistory:     [{ stage: finalStage, movedAt: new Date(), movedBy: req.user._id }],
        ...(finalStage === "Closed Won" && { wonAt: new Date(), wonBy: req.user._id }),
        ...(finalStage === "Closed Lost" && { stageLostAt: "Qualification", lostDate: new Date() }),
      });

      await deal.save();

      // The lead always keeps a read-only "Converted" copy — regardless of who
      // performed the conversion — for Admin's record-keeping. It's never deleted.
      // getLeads() hides Rejected/Converted leads from the sales person's own
      // account, so the sales person never sees a copy of their own conversions
      // either, while Admin always sees who converted what.
      const isAdmin = req.user.role?.name === "Admin" || isManagerRequest(req);
      lead.status = "Converted";
      lead.convertedBy = req.user._id;
      lead.statusHistory = [...(lead.statusHistory || []), { status: "Converted", changedAt: new Date(), changedBy: req.user._id }];
      await lead.save();

      // The conversion itself (deal + lead) is done — respond right away instead
      // of making the user wait on notification cleanup, admin lookups, socket
      // pushes, and an outbound email, none of which affect what they see next.
      res.status(200).json({ message: "Lead converted to deal successfully", deal, leadDeleted: false });

      (async () => {
        try {
          // Clean up any stale notifications tied to the lead's pre-conversion
          // state (e.g. follow-up reminders) — no longer relevant once converted.
          if (lead.assignTo) {
            await deleteNotificationsByEntity("lead", req.params.id, lead.assignTo._id, tDB);
          }
          await Notification.deleteMany({ "meta.leadId": req.params.id });

          const userId = lead.assignTo?._id?.toString();
          const convPayload = { dealId: deal._id, dealName: deal.dealName, leadName: lead.leadName, leadId: lead._id };
          if (userId) {
            notifyUser(userId, "deal:created", convPayload);
            notifyUser(userId, "lead_converted", convPayload);
          }
          // If admin performed the conversion, send a single persistent
          // notification to the salesperson (type "task", meta.leadConverted —
          // this is the actual conversion endpoint the frontend calls, so this
          // replaces the old duplicate "target"-typed block that used to fire
          // from here instead of from the — unused — createDealFromLead path).
          if (isAdmin && userId && String(req.user._id) !== userId) {
            notifyLeadConvertedByAdmin(getModels(req), { lead, deal, actorId: req.user._id })
              .catch((err) => console.error("notifyLeadConvertedByAdmin error:", err));
          }
          // Also notify all admins so Target Management live-updates
          const adminRole = await Role.findOne({ name: "Admin" });
          if (adminRole) {
            const admins = await User.find({ role: adminRole._id, status: "Active" }).select("_id");
            admins.forEach(a => notifyUser(String(a._id), "lead_converted", convPayload));
          }

        } catch (bgErr) {
          console.error("convertLeadToDeal background tasks error:", bgErr);
        }
      })();
    } catch (error) {
      console.error("Error converting lead to deal:", error);
      res.status(500).json({ message: error.message, details: error.errors });
    }
  },

  getMissedFollowUps: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const query = {
        followUpDate: { $lt: startOfToday },
        status: { $nin: ["Converted", "Junk", "Rejected"] },
        rejectionReason: "",
        $or: [{ followUpNotes: { $exists: false } }, { followUpNotes: { $size: 0 } }],
        ...(await scopeFilter(req, "assignTo")),
      };

      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.max(1, parseInt(req.query.limit, 10) || 10);
      const skip = (page - 1) * limit;

      const [total, leads] = await Promise.all([
        Lead.countDocuments(query),
        Lead.find(query)
          .select("leadName companyName followUpDate assignTo")
          .populate("assignTo", "firstName lastName")
          .sort({ followUpDate: 1 })
          .skip(skip)
          .limit(limit),
      ]);

      const totalPages = Math.ceil(total / limit) || 1;

      res.status(200).json({
        leads,
        total,
        page,
        totalPages,
        limit,
      });
    } catch (error) {
      res.status(500).json({ message: error.message });
    }
  },

  getRecentLeads: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const query = await scopeFilter(req, "assignTo");
      const leads = await Lead.find(query).sort({ createdAt: -1 }).limit(5)
        .populate("assignTo", "firstName lastName email");
      res.status(200).json(leads);
    } catch (error) {
      res.status(500).json({ message: error.message });
    }
  },

  getPendingLeads: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const query = { status: { $ne: "Converted" }, ...(await scopeFilter(req, "assignTo")) };
      const leads = await Lead.find(query).sort({ createdAt: -1 }).limit(5)
        .populate("assignTo", "firstName lastName email");
      res.status(200).json(leads);
    } catch (error) {
      res.status(500).json({ message: error.message });
    }
  },

  updateLeadStatus: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const { status } = req.body;
      if (!status) return res.status(400).json({ message: "Status required" });

      const lead = await Lead.findById(req.params.id).populate("assignTo");
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      const oldStatus = lead.status;
      lead.status = status;
      if (status !== oldStatus) {
        lead.lastReminderAt = null;
        lead.statusHistory = [...(lead.statusHistory || []), { status, changedAt: new Date(), changedBy: req.user._id }];
      }
      await lead.save();

      if (oldStatus !== "Converted" && status === "Converted") {
        const userId   = lead.assignTo?._id?.toString();
        const fullName = `${lead.assignTo?.firstName || ""} ${lead.assignTo?.lastName || ""}`.trim();
        if (userId) notifyUser(userId, "deal:converted", { leadId: lead._id, leadName: lead.leadName, when: new Date() });
        if (lead.assignTo?.email)
          await sendEmail({ to: lead.assignTo.email, subject: ` Deal Converted: ${lead.leadName}`,
            text: `Deal converted for lead ${lead.leadName}. Congrats, ${fullName}!` });
      }
      res.status(200).json({ message: "Lead status updated successfully", lead });
    } catch (error) {
      res.status(500).json({ message: error.message });
    }
  },

  addFollowUpNote: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const tDB  = req.tenantDB || null;
      const { note } = req.body;
      if (!note || !note.trim()) return res.status(400).json({ message: "Note is required" });

      const lead = await Lead.findById(req.params.id);
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      const newNote = { note: note.trim(), createdBy: req.user._id, createdAt: new Date() };
      if (req.file) {
        newNote.audioPath = `/uploads/leads/${req.file.filename}`;
        newNote.audioName = req.file.originalname;
      }

      lead.followUpNotes.push(newNote);
      lead.followUpNotesHistory.push({ action: "added", note: newNote.note, performedBy: req.user._id, createdAt: newNote.createdAt });
      await lead.save();

      // A logged follow-up note means this lead is no longer "missed" —
      // clear any pending missed-follow-up notifications for it.
      await deleteAllNotificationsByEntity("lead", req.params.id, tDB);

      const updated = await Lead.findById(req.params.id)
        .populate("assignTo", "firstName lastName email role")
        .populate("followUpNotesHistory.performedBy", "firstName lastName email")
        .populate(FOLLOWUP_NOTE_AUTHOR);
      res.status(200).json({ message: "Follow-up note added", lead: updated });
    } catch (error) {
      res.status(400).json({ message: error.message });
    }
  },

  editFollowUpNote: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const { note } = req.body;
      if (!note || !note.trim()) return res.status(400).json({ message: "Note is required" });

      const lead = await Lead.findById(req.params.id);
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      const noteDoc = lead.followUpNotes.id(req.params.noteId);
      if (!noteDoc) return res.status(404).json({ message: "Follow-up note not found" });

      noteDoc.note = note.trim();
      if (req.file) {
        noteDoc.audioPath = `/uploads/leads/${req.file.filename}`;
        noteDoc.audioName = req.file.originalname;
      }

      lead.followUpNotesHistory.push({ action: "edited", note: noteDoc.note, performedBy: req.user._id, createdAt: new Date() });
      await lead.save();

      const updated = await Lead.findById(req.params.id)
        .populate("assignTo", "firstName lastName email role")
        .populate("followUpNotesHistory.performedBy", "firstName lastName email")
        .populate(FOLLOWUP_NOTE_AUTHOR);
      res.status(200).json({ message: "Follow-up note updated", lead: updated });
    } catch (error) {
      res.status(400).json({ message: error.message });
    }
  },

  deleteFollowUpNote: async (req, res) => {
    try {
      const { Lead } = getModels(req);

      const lead = await Lead.findById(req.params.id);
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      const noteDoc = lead.followUpNotes.id(req.params.noteId);
      if (!noteDoc) return res.status(404).json({ message: "Follow-up note not found" });

      const deletedNoteText = noteDoc.note;
      noteDoc.deleteOne();
      lead.followUpNotesHistory.push({ action: "deleted", note: deletedNoteText, performedBy: req.user._id, createdAt: new Date() });
      await lead.save();

      const updated = await Lead.findById(req.params.id)
        .populate("assignTo", "firstName lastName email role")
        .populate("followUpNotesHistory.performedBy", "firstName lastName email")
        .populate(FOLLOWUP_NOTE_AUTHOR);
      res.status(200).json({ message: "Follow-up note deleted", lead: updated });
    } catch (error) {
      res.status(400).json({ message: error.message });
    }
  },

  // Plain Notes tab — a real per-note thread (notesList), not the follow-up
  // reminder notes above. Mirrors the add/edit/delete pattern of
  // addFollowUpNote/editFollowUpNote/deleteFollowUpNote.
  addNote: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const { text } = req.body;
      if (!text || !text.trim()) return res.status(400).json({ message: "Note text is required" });

      let lead = await Lead.findById(req.params.id);
      if (!lead) return res.status(404).json({ message: "Lead not found" });
      lead = await migrateLegacyNotes(lead);

      lead.notesList.unshift({ text: text.trim(), createdBy: req.user._id, createdAt: new Date() });
      lead.notesHistory.push({ changedBy: req.user._id, changedAt: new Date() });
      await lead.save();

      const updated = await Lead.findById(req.params.id)
        .populate("assignTo", "firstName lastName email role")
        .populate("notesList.createdBy", "firstName lastName");
      res.status(200).json({ message: "Note added", lead: updated });
    } catch (error) {
      res.status(400).json({ message: error.message });
    }
  },

  editNote: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const { text } = req.body;
      if (!text || !text.trim()) return res.status(400).json({ message: "Note text is required" });

      const lead = await Lead.findById(req.params.id);
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      const noteDoc = lead.notesList.id(req.params.noteId);
      if (!noteDoc) return res.status(404).json({ message: "Note not found" });

      noteDoc.text      = text.trim();
      noteDoc.updatedAt = new Date();
      lead.notesHistory.push({ changedBy: req.user._id, changedAt: new Date() });
      await lead.save();

      const updated = await Lead.findById(req.params.id)
        .populate("assignTo", "firstName lastName email role")
        .populate("notesList.createdBy", "firstName lastName");
      res.status(200).json({ message: "Note updated", lead: updated });
    } catch (error) {
      res.status(400).json({ message: error.message });
    }
  },

  deleteNote: async (req, res) => {
    try {
      const { Lead } = getModels(req);

      const lead = await Lead.findById(req.params.id);
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      const noteDoc = lead.notesList.id(req.params.noteId);
      if (!noteDoc) return res.status(404).json({ message: "Note not found" });

      noteDoc.deleteOne();
      lead.notesHistory.push({ changedBy: req.user._id, changedAt: new Date() });
      await lead.save();

      const updated = await Lead.findById(req.params.id)
        .populate("assignTo", "firstName lastName email role")
        .populate("notesList.createdBy", "firstName lastName");
      res.status(200).json({ message: "Note deleted", lead: updated });
    } catch (error) {
      res.status(400).json({ message: error.message });
    }
  },

  // Admin: reject a lead with a reason instead of deleting it — the lead stays
  // in the list, status flips to Rejected, and it shows disabled/blurred to everyone.
  rejectLead: async (req, res) => {
    try {
      // Admin, team managers and sales-like roles; the route's adminOrAssigned
      // already limits sales to their own leads and managers to their team.
      if (req.user.role?.name !== "Admin" && !isManagerRequest(req) && !isSalesLike(req.user.role?.name)) {
        return res.status(403).json({ message: "Access denied: you cannot reject leads" });
      }
      const { Lead } = getModels(req);
      const { reason, customReason } = req.body;
      if (!reason?.trim()) return res.status(400).json({ message: "Rejection reason is required" });

      const lead = await Lead.findById(req.params.id).populate("assignTo");
      if (!lead) return res.status(404).json({ message: "Lead not found" });
      if (lead.status === "Converted" || lead.status === "Rejected") {
        return res.status(400).json({ message: `This lead is already ${lead.status.toLowerCase()} and cannot be rejected.` });
      }

      const previousStatus = lead.status;
      lead.status = "Rejected";
      lead.rejectionReason = reason.trim();
      if (customReason) lead.customRejectionReason = customReason.trim();
      lead.rejectedBy = req.user._id;
      lead.rejectedAt = new Date();
      lead.statusHistory = [...(lead.statusHistory || []), { status: "Rejected", changedAt: new Date(), changedBy: req.user._id }];
      
      // Analytics calculations
      const createdAt = new Date(lead.createdAt || Date.now());
      lead.leadAgeAtLossDays = Math.max(0, Math.floor((Date.now() - createdAt.getTime()) / (1000 * 60 * 60 * 24)));
      lead.followUpCountAtLoss = lead.followUpNotes ? lead.followUpNotes.length : 0;
      lead.lossStage = previousStatus || "Unknown";
      
      await lead.save();

      if (lead.assignTo) {
        const adminName = actorTitle(req.user);
        notifyUser(String(lead.assignTo._id), "lead_rejected", { leadId: lead._id, leadName: lead.leadName, reason: reason.trim() });
        await sendNotification(lead.assignTo._id, `Lead "${lead.leadName}" was rejected by ${adminName}. Reason: ${reason.trim()}`, "lead",
          { leadId: lead._id, leadName: lead.leadName }, { title: "Lead Rejected" }, req.tenantDB || null);
      }

      res.status(200).json({ message: "Lead rejected", lead });
    } catch (error) {
      console.error("Error rejecting lead:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin or assigned sales person: soft-hide a lead from the main list without deleting it.
  trashLead: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const lead = await Lead.findById(req.params.id);
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      lead.trash = true;
      lead.trashedAt = new Date();
      await lead.save();

      res.status(200).json({ message: "Lead moved to trash", lead });
    } catch (error) {
      console.error("Error trashing lead:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: restore a single trashed lead back to the main list.
  restoreLead: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Lead } = getModels(req);
      const lead = await Lead.findById(req.params.id);
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      lead.trash = false;
      lead.trashedAt = null;
      await lead.save();

      res.status(200).json({ message: "Lead restored", lead });
    } catch (error) {
      console.error("Error restoring lead:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: dedicated list of trashed leads — search, filter, and paginate
  // independently of the main Leads list. Mirrors getRejectedLeads.
  getTrashLeads: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Lead, User } = getModels(req);
      const { search = "", assignee, page = 1, limit = 10 } = req.query;
      const query = { trash: true };

      if (search?.trim()) {
        const searchRegex = escapeRegex(search.trim());
        query.$or = [
          { leadName:    { $regex: searchRegex, $options: "i" } },
          { email:       { $regex: searchRegex, $options: "i" } },
          { phoneNumber: { $regex: searchRegex, $options: "i" } },
          { companyName: { $regex: searchRegex, $options: "i" } },
        ];
      }

      if (assignee && assignee !== "") {
        if (/^[0-9a-fA-F]{24}$/.test(assignee)) {
          query.assignTo = assignee;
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
            return res.status(200).json({ leads: [], totalLeads: 0, totalPages: 0, currentPage: Number(page) });
          query.assignTo = { $in: userIds };
        }
      }

      const skip       = (page - 1) * limit;
      const totalLeads = await Lead.countDocuments(query);
      const leads      = await Lead.find(query)
        .populate("assignTo", "firstName lastName email")
        .sort({ trashedAt: -1 })
        .skip(skip)
        .limit(Number(limit));

      res.status(200).json({ leads, totalLeads, totalPages: Math.ceil(totalLeads / limit), currentPage: Number(page) });
    } catch (error) {
      console.error("Get trash leads error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: attach (or remove, with manager: null) a team manager on many
  // leads at once — Leads list → select → "Set Manager". The manager only
  // gets these leads, not the sales persons' other leads.
  bulkSetLeadManager: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Lead, User } = getModels(req);
      const { ids, manager } = req.body;
      if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ message: "No lead IDs provided" });

      const picked = await resolveRecordManager(User, manager === undefined ? null : manager);
      if (picked.error) return res.status(400).json({ message: picked.error });
      const newManager = picked.value || null;

      // Only leads whose manager actually changes get a history entry.
      const changing = await Lead.find({ _id: { $in: ids }, manager: { $ne: newManager } }).select("_id leadName");
      if (changing.length) {
        await Lead.updateMany(
          { _id: { $in: changing.map((l) => l._id) } },
          {
            $set: { manager: newManager },
            $push: { managerHistory: { manager: newManager, changedBy: req.user._id, changedAt: new Date() } },
          }
        );
      }

      if (newManager && changing.length) {
        const models = getModels(req);
        if (changing.length === 1) {
          notifyRecordManagerAttached(models, { itemType: "lead", item: changing[0], managerId: newManager, actorId: req.user._id })
            .catch((err) => console.error("Lead manager notification error:", err));
        } else {
          const by = actorTitle(req.user);
          if (models.Notification) {
            createNotification(models.Notification, {
              userId: String(newManager),
              title: "Leads Added for You to Manage",
              message: `${by} added you as the manager of ${changing.length} leads.`,
              type: "task",
              meta: { recordManagerAttached: true, itemType: "lead", count: changing.length },
            }).catch((err) => console.error("Bulk lead manager notification error:", err));
          }
        }
      }

      res.status(200).json({
        message: newManager ? `Manager set on ${changing.length} lead(s)` : `Manager removed from ${changing.length} lead(s)`,
        updatedCount: changing.length,
      });
    } catch (error) {
      console.error("Bulk set lead manager error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: restore multiple trashed leads at once
  bulkRestoreLeads: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Lead } = getModels(req);
      const { ids } = req.body;
      if (!Array.isArray(ids) || !ids.length) {
        return res.status(400).json({ message: "ids array is required" });
      }

      const result = await Lead.updateMany(
        { _id: { $in: ids }, trash: true },
        { $set: { trash: false, trashedAt: null } }
      );

      res.status(200).json({ message: "Leads restored", restoredCount: result.modifiedCount });
    } catch (error) {
      console.error("Bulk restore leads error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  // Admin: permanently delete multiple trashed leads at once
  bulkDeleteTrashLeads: async (req, res) => {
    try {
      if (req.user.role?.name !== "Admin") {
        return res.status(403).json({ message: "Access denied: Admins only" });
      }
      const { Lead, Notification } = getModels(req);
      const { ids } = req.body;
      if (!Array.isArray(ids) || !ids.length) {
        return res.status(400).json({ message: "ids array is required" });
      }

      const trashIds = await Lead.find({ _id: { $in: ids }, trash: true }).distinct("_id");
      await Notification.deleteMany({ "meta.leadId": { $in: trashIds.map(String) } });
      await Lead.deleteMany({ _id: { $in: trashIds } });

      res.status(200).json({ message: "Trashed leads deleted", deletedCount: trashIds.length });
    } catch (error) {
      console.error("Bulk delete trash leads error:", error);
      res.status(500).json({ message: error.message });
    }
  },

  updateLeadFollowUp: async (req, res) => {
    try {
      const { Lead, Notification } = getModels(req);
      const tDB  = req.tenantDB || null;
      const { followUpDate, followUpComment } = req.body;
      if (!followUpDate) return res.status(400).json({ message: "followUpDate required" });

      const lead = await Lead.findById(req.params.id).populate("assignTo");
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      const oldDate     = lead.followUpDate;
      const newDate     = new Date(followUpDate);
      const dateChanged = oldDate?.toDateString() !== newDate?.toDateString();

      lead.followUpDate    = newDate;
      lead.followUpComment = followUpComment || lead.followUpComment;
      lead.lastReminderAt  = null;

      if (dateChanged) {
        lead.followUpHistory = [
          ...(lead.followUpHistory || []),
          { date: new Date(), followUpDate: newDate, followUpComment: followUpComment || "",
            changedBy: req.user._id, action: oldDate ? "Updated" : "Created" },
        ];
      }
      await lead.save();

      if (dateChanged) {
        if (lead.assignTo) await deleteNotificationsByEntity("lead", req.params.id, lead.assignTo._id, tDB);
        await Notification.deleteMany({ "meta.leadId": req.params.id, type: "followup" });
        await deleteAllNotificationsByEntity("lead", req.params.id, tDB);

        if (lead.assignTo) {
          await sendNotification(lead.assignTo._id, `Lead follow-up rescheduled: ${lead.leadName}`, "followup",
            { leadId: lead._id, leadName: lead.leadName, profileImage: lead.assignTo?.profileImage, followUpDate: newDate, oldFollowUpDate: oldDate },
            { title: "Lead Follow-up Updated", followUpDate: newDate }, tDB);
          await sendNotificationToAdmins(`Lead follow-up rescheduled: ${lead.leadName}`, "followup",
            { leadId: lead._id, leadName: lead.leadName, profileImage: lead.assignTo?.profileImage,
              assignedTo: lead.assignTo._id, assignedToName: `${lead.assignTo.firstName} ${lead.assignTo.lastName}`,
              followUpDate: newDate, oldFollowUpDate: oldDate },
            { title: "Lead Follow-up Updated", followUpDate: newDate }, [lead.assignTo._id], tDB);
        }
      }
      return res.status(200).json({ message: "Follow-up updated successfully", lead });
    } catch (error) {
      console.error("Error updating follow-up:", error);
      return res.status(400).json({ message: error.message });
    }
  },

  // Full, unpaginated dataset for the Export-to-Excel button — same
  // visibility rules as getLeads (own leads only for non-admin, rejected
  // leads always excluded) but without the list page's pagination/filters.
  exportLeads: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const query = { ...(await scopeFilter(req, "assignTo")) };

      const hiddenStatuses = req.user.role.name !== "Admin" && !isManagerRequest(req) ? ["Rejected", "Converted"] : ["Rejected"];
      query.status = { $nin: hiddenStatuses };

      // Optional date range filter (by createdAt) — omit either/both to
      // export without that bound; omit both to export everything.
      const { startDate, endDate } = req.query;
      if (startDate || endDate) {
        query.createdAt = {};
        if (startDate) query.createdAt.$gte = new Date(startDate);
        if (endDate) query.createdAt.$lte = new Date(endDate + "T23:59:59.999Z");
      }

      const leads = await Lead.find(query)
        .populate("assignTo", "firstName lastName email")
        .sort({ createdAt: -1 })
        .lean();

      const data = leads.map((lead) => ({
        leadName:     lead.leadName || "",
        companyName:  lead.companyName || "",
        phoneNumber:  lead.phoneNumber || "",
        email:        lead.email || "",
        source:       lead.source || "",
        clientType:   lead.clientType || "",
        industry:     lead.industry || "",
        requirement:  lead.requirement || "",
        assignTo:     lead.assignTo?.email || "",
        address:      lead.address || "",
        country:      lead.country || "",
        status:       lead.status || "",
        notes:        (lead.notesList?.length > 0 ? lead.notesList.map((n) => n.text).join(" | ") : lead.notes) || "",
        followUpDate: lead.followUpDate ? new Date(lead.followUpDate).toISOString().slice(0, 10) : "",
        createdAt:    lead.createdAt ? new Date(lead.createdAt).toISOString().slice(0, 10) : "",
      }));

      res.status(200).json({ success: true, data });
    } catch (error) {
      console.error("Error exporting leads:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  },

  // Bulk-create leads parsed from an uploaded Excel template. Mirrors
  // createLead's defaults (auto-assign, default status/followUpDate) but
  // never fails the whole batch for one bad row — each row succeeds or
  // fails independently and is reported back to the admin.
  bulkImportLeads: async (req, res) => {
    try {
      const { Lead, User } = getModels(req);
      const rows = Array.isArray(req.body.leads) ? req.body.leads : [];
      if (!rows.length) {
        return res.status(400).json({ success: false, message: "No lead rows provided" });
      }

      const allowedStatuses = ["New", "Hot", "Warm", "Cold", "Junk", "Converted", "Rejected"];
      const results = { created: 0, failed: 0, errors: [] };

      // A Sales-type user's own import always lands on their own desk — the
      // "Assign To" column and the rotation only apply to Admin imports.
      const isAdminImporter = req.user.role?.name === "Admin";

      // Admin only: how to assign rows. The frontend asks when the file has
      // assignees in it —
      //   "file"     → use the row's Assign To (email or full name); rows
      //                with no match / an inactive user go to the rotation
      //   "rotation" → ignore the column, everyone goes to the rotation
      // (Settings → Lead Assignment decides who's in the rotation.)
      const assignMode = req.body.assignMode === "rotation" ? "rotation" : "file";

      // Users + rotation are loaded once, up front — not per row.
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
          return res.status(400).json({ success: false, message: "You have no active team members to assign these leads to" });
        }
        if (assignMode === "file") matchUser = buildUserMatcher(activeTeam);
        let idx = -1;
        rotator = { next: () => activeTeam[(idx = (idx + 1) % activeTeam.length)]._id, commit: async () => {} };
      } else if (isAdminImporter) {
        if (assignMode === "file") {
          const users = await User.find({}).select("_id email firstName lastName status").lean();
          matchUser = buildUserMatcher(users);
        }
        rotator = await createAssignmentRotator(User, "lead");
      }
      const assignStats = { fromFile: 0, fromRotation: 0, unassigned: 0 };

      const ops = [];
      const opRowNums = [];

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i] || {};
        const rowNum = i + 2; // +1 for header row, +1 for 1-indexing

        const leadName    = String(row.leadName || "").trim();
        const companyName = String(row.companyName || "").trim();
        const phoneNumber = String(row.phoneNumber || "").trim();

        if (!leadName || !companyName || !phoneNumber) {
          results.failed++;
          results.errors.push(`Row ${rowNum}: leadName, companyName, and phoneNumber are required`);
          continue;
        }

        let assignTo = null;
        if (isAdminImporter || isManagerImporter) {
          if (assignMode === "file") {
            const matched = matchUser(row.assignTo);
            if (matched && isUserActive(matched)) {
              assignTo = matched._id;
              assignStats.fromFile++;
            }
          }
          if (!assignTo) {
            assignTo = rotator.next();
            assignTo ? assignStats.fromRotation++ : assignStats.unassigned++;
          }
        } else {
          assignTo = req.user._id;
        }

        const status = allowedStatuses.includes(row.status) ? row.status : "New";
        const followUpDate = row.followUpDate && !isNaN(new Date(row.followUpDate).getTime())
          ? new Date(row.followUpDate)
          : new Date();
        const clientType = row.clientType === "B2B" || row.clientType === "B2C" ? row.clientType : undefined;

        ops.push({
          insertOne: {
            document: {
              leadName, companyName, phoneNumber,
              email:       String(row.email || "").trim(),
              source:      String(row.source || "").trim(),
              clientType,
              industry:    String(row.industry || "").trim(),
              requirement: String(row.requirement || "").trim(),
              assignTo,
              address:     String(row.address || "").trim(),
              country:     String(row.country || "").trim(),
              status,
              notes:       String(row.notes || "").trim(),
              followUpDate,
              lastReminderAt: null,
              createdBy: req.user?._id || null,
            },
          },
        });
        opRowNums.push(rowNum);
      }

      if (ops.length) {
        try {
          const bulkResult = await Lead.bulkWrite(ops, { ordered: false });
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

      // Save where the rotation stopped so the next incoming lead continues from there.
      if (rotator) await rotator.commit();

      res.status(200).json({ success: true, ...results, ...((isAdminImporter || isManagerImporter) && { assignment: assignStats }) });
    } catch (error) {
      console.error("Error bulk-importing leads:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  },

  // GET /leads/:id/meetings — same shape as getDealMeetings (dealDetail.controller.js).
  getLeadMeetings: async (req, res) => {
    try {
      const { Meeting } = getModels(req);
      if (!Meeting) return res.status(200).json([]);
      const meetings = await Meeting.find({ leadId: req.params.id })
        .populate("createdBy", "firstName lastName")
        .sort({ startDateTime: -1 });
      res.status(200).json(meetings);
    } catch (err) {
      console.error("Get lead meetings error:", err);
      res.status(500).json({ message: err.message });
    }
  },

  // GET /leads/:id/emails — massEmailSchema has no lead link, so this
  // matches on the lead's own contact email against MassEmail.recipients,
  // same approach as getDealEmails (dealDetail.controller.js).
  getLeadEmails: async (req, res) => {
    try {
      const { Lead, MassEmail } = getModels(req);
      const lead = await Lead.findById(req.params.id).select("email");
      if (!lead) return res.status(404).json({ message: "Lead not found" });
      if (!lead.email) return res.status(200).json([]);

      const emails = await MassEmail.find({ recipients: lead.email })
        .populate("createdBy", "firstName lastName")
        .sort({ createdAt: -1 });
      res.status(200).json(emails);
    } catch (err) {
      console.error("Get lead emails error:", err);
      res.status(500).json({ message: err.message });
    }
  },

  // GET /leads/check-duplicate?email=&phoneNumber=&excludeId= — live
  // as-you-type check surfaced on the Create/Edit Lead form. excludeId is
  // the lead's own id in edit mode, so a lead never flags itself as a
  // duplicate of its own unchanged email/phone.
  checkDuplicateLead: async (req, res) => {
    try {
      const { Lead } = getModels(req);
      const { email, phoneNumber, excludeId } = req.query;
      const result = {};

      // Same visibility rule as every other lead-list endpoint (getLeads,
      // exportLeads, bulk import): a Sales user only ever sees their own
      // leads, so flagging a duplicate they have no way to see or act on
      // would just be a confusing, unexplained warning — and would leak
      // the existence of another rep's lead they otherwise can't view.
      const scope = await scopeFilter(req, "assignTo");

      if (email && email.trim()) {
        const query = {
          email: { $regex: `^${escapeRegex(email.trim())}$`, $options: "i" },
          trash: { $ne: true },
          ...scope,
        };
        if (excludeId) query._id = { $ne: excludeId };
        const match = await Lead.findOne(query).select("leadName");
        result.email = match ? { exists: true, leadName: match.leadName } : { exists: false };
      }

      if (phoneNumber && phoneNumber.trim()) {
        const query = { phoneNumber: phoneNumber.trim(), trash: { $ne: true }, ...scope };
        if (excludeId) query._id = { $ne: excludeId };
        const match = await Lead.findOne(query).select("leadName");
        result.phoneNumber = match ? { exists: true, leadName: match.leadName } : { exists: false };
      }

      res.status(200).json(result);
    } catch (err) {
      console.error("Check duplicate lead error:", err);
      res.status(500).json({ message: err.message });
    }
  },

  // GET /leads/:id/activity — unified, always-live feed, same "nothing
  // duplicated/stored" principle as the Deal Activity Log — every event is
  // read straight from its source at request time.
  getLeadActivityLog: async (req, res) => {
    try {
      const { Lead, Deal, Task, Target, Meeting, MassEmail } = getModels(req);
      const leadId = req.params.id;

      const lead = await Lead.findById(leadId)
        .populate("createdBy", "firstName lastName")
        .populate("lastUpdatedBy", "firstName lastName")
        .populate("notesUpdatedBy", "firstName lastName")
        .populate("rejectedBy", "firstName lastName")
        .populate("convertedBy", "firstName lastName")
        .populate("statusHistory.changedBy", "firstName lastName")
        .populate("followUpDateHistory.changedBy", "firstName lastName")
        .populate("assignmentHistory.assignedTo", "firstName lastName")
        .populate("assignmentHistory.assignedBy", "firstName lastName")
        .populate("managerHistory.manager", "firstName lastName")
        .populate("managerHistory.changedBy", "firstName lastName")
        .populate("followUpNotesHistory.performedBy", "firstName lastName")
        .populate("notesHistory.changedBy", "firstName lastName")
        .populate("attachments.uploadedBy", "firstName lastName")
        .populate("images.uploadedBy", "firstName lastName")
        .populate("fileHistory.performedBy", "firstName lastName");
      if (!lead) return res.status(404).json({ message: "Lead not found" });

      const events = [];

      events.push({
        type: "lead_created",
        description: "Lead created",
        performedBy: asPerson(lead.createdBy),
        timestamp: lead.createdAt,
      });

      (lead.statusHistory || []).forEach((h) => {
        events.push({
          type: "status_changed",
          description: `Status changed to "${h.status}"`,
          performedBy: asPerson(h.changedBy),
          timestamp: h.changedAt,
        });
      });

      (lead.followUpDateHistory || []).forEach((h) => {
        const newDateStr = h.newDate ? new Date(h.newDate).toISOString().slice(0, 10) : "";
        events.push({
          type: "followup_rescheduled",
          description: `Follow-up date ${h.oldDate ? "rescheduled" : "set"} to ${newDateStr}`,
          performedBy: asPerson(h.changedBy),
          timestamp: h.changedAt,
        });
      });

      (lead.assignmentHistory || []).forEach((h) => {
        events.push({
          type: "assignee_changed",
          description: `Lead reassigned to ${nameOf(h.assignedTo) || "Unknown"}`,
          performedBy: asPerson(h.assignedBy),
          timestamp: h.assignedAt,
        });
      });

      (lead.managerHistory || []).forEach((h) => {
        events.push({
          type: "manager_changed",
          description: h.manager ? `Manager set to ${nameOf(h.manager)}` : "Manager removed",
          performedBy: asPerson(h.changedBy),
          timestamp: h.changedAt,
        });
      });

      // Generic "plain field edited" catch-all — a single latest-edit
      // snapshot, not a history array, so at most one of these ever shows.
      if (lead.lastUpdatedBy && lead.lastUpdatedAt) {
        events.push({
          type: "lead_edited",
          description: "Lead details updated",
          performedBy: asPerson(lead.lastUpdatedBy),
          timestamp: lead.lastUpdatedAt,
        });
      }

      // One event per change, not just the latest — notesUpdatedBy/At on the
      // lead itself is only ever a single overwritable snapshot, so without
      // this history array, editing notes multiple times would silently
      // collapse down to just the most recent occasion in the timeline.
      (lead.notesHistory || []).forEach((h) => {
        events.push({
          type: "notes_updated",
          description: "Notes updated",
          performedBy: asPerson(h.changedBy),
          timestamp: h.changedAt,
        });
      });

      (lead.followUpNotesHistory || []).forEach((h) => {
        const label = {
          added: "Follow-up note added", edited: "Follow-up note edited", deleted: "Follow-up note deleted",
        }[h.action] || `Follow-up note ${h.action}`;
        events.push({
          type: "followup_note",
          description: h.note ? `${label}: "${h.note.length > 120 ? h.note.slice(0, 120) + "…" : h.note}"` : label,
          performedBy: asPerson(h.performedBy),
          timestamp: h.createdAt,
        });
      });

      // Uploads stay listed even after a delete — the delete is its own event below.
      (lead.attachments || []).forEach((a) => {
        events.push({
          type: "attachment_uploaded",
          description: `Attachment uploaded: ${a.name}`,
          performedBy: asPerson(a.uploadedBy),
          timestamp: a.uploadedAt,
        });
      });
      (lead.images || []).forEach((i) => {
        events.push({
          type: "image_uploaded",
          description: `Image uploaded: ${i.name || "image"}`,
          performedBy: asPerson(i.uploadedBy),
          timestamp: i.uploadedAt,
        });
      });

      // Attachment / image deleted or restored — kept even after a permanent delete.
      (lead.fileHistory || []).forEach((h) => {
        const what = h.kind === "image" ? "Image" : "Attachment";
        events.push({
          type: h.action === "restored" ? "file_restored" : "file_deleted",
          description: `${what} ${h.action}: ${h.name || "file"}`,
          performedBy: asPerson(h.performedBy),
          timestamp: h.at,
        });
      });

      if (lead.rejectedAt) {
        events.push({
          type: "lead_rejected",
          description: `Lead rejected${lead.rejectionReason ? `: ${lead.rejectionReason}` : ""}`,
          performedBy: asPerson(lead.rejectedBy),
          timestamp: lead.rejectedAt,
        });
      }

      // Conversion to Deal — Lead has no convertedAt of its own, so the
      // resulting Deal's own createdAt (created at the exact moment of
      // conversion) is a more precise timestamp than falling back to the
      // lead's updatedAt, which could reflect any later, unrelated edit.
      if (lead.convertedBy) {
        const convertedDeal = Deal ? await Deal.findOne({ leadId: lead._id }).select("dealName createdAt") : null;
        events.push({
          type: "lead_converted",
          description: `Lead converted to Deal${convertedDeal ? `: ${convertedDeal.dealName}` : ""}`,
          performedBy: asPerson(lead.convertedBy),
          dealId: convertedDeal?._id || null,
          timestamp: convertedDeal?.createdAt || lead.updatedAt,
        });
      }

      // Linked Tasks — reuses each task's own already-attributed history[]
      // (created/assigned/status changes/notes/reassignment/completion)
      // rather than re-deriving anything, same "always live" principle.
      if (Task) {
        const tasks = await Task.find({ $or: [{ leadRef: leadId }, { leadRefs: leadId }] })
          .populate("history.by", "firstName lastName")
          .select("title history");
        tasks.forEach((t) => {
          (t.history || []).forEach((h) => {
            events.push({
              type: "task_activity",
              description: `Task "${t.title}": ${h.event}${h.detail ? ` — ${h.detail}` : ""}`,
              performedBy: asPerson(h.by),
              timestamp: h.at,
            });
          });
        });
      }

      // Linked Targets — linkedLeads itself has no per-entry timestamp, so
      // the target's own createdAt/createdBy is used for the "linked" event.
      // That's precise for the common case (lead linked right when the
      // target was created) but can be off for the less common admin
      // reassignment/reactivation flows that re-add a lead to an existing
      // target's linkedLeads later — there's no per-item link timestamp
      // anywhere to be more exact than that.
      if (Target) {
        const targets = await Target.find({ linkedLeads: leadId })
          .populate("createdBy", "firstName lastName")
          .populate("reasonNotes.addedBy", "firstName lastName")
          .select("period reasonNotes createdBy createdAt");
        targets.forEach((tg) => {
          events.push({
            type: "target_linked",
            description: `Linked to ${tg.period} target`,
            performedBy: asPerson(tg.createdBy),
            timestamp: tg.createdAt,
          });
          (tg.reasonNotes || [])
            .filter((n) => n.itemType === "lead" && String(n.itemId) === String(leadId))
            .forEach((n) => {
              events.push({
                type: "target_reason_note",
                description: `Note on ${tg.period} target: "${n.note}"`,
                performedBy: asPerson(n.addedBy),
                timestamp: n.addedAt,
              });
            });
        });
      }

      // Meetings — scheduled + cancelled, same as the Deal Activity Log.
      if (Meeting) {
        const meetings = await Meeting.find({ leadId })
          .populate("createdBy", "firstName lastName")
          .populate("cancelledBy", "firstName lastName")
          .sort({ createdAt: -1 });
        meetings.forEach((m) => {
          events.push({
            type: "meeting_scheduled",
            description: `Meeting "${m.title}" scheduled for ${new Date(m.startDateTime).toLocaleString()}`,
            performedBy: asPerson(m.createdBy),
            timestamp: m.createdAt,
          });
          if (m.status === "cancelled") {
            events.push({
              type: "meeting_cancelled",
              description: `Meeting "${m.title}" cancelled`,
              performedBy: asPerson(m.cancelledBy),
              timestamp: m.cancelledAt || m.updatedAt,
            });
          }
        });
      }

      // Scheduled/sent emails — massEmailSchema has no lead link, so this
      // matches on the lead's own contact email, same as getLeadEmails above.
      if (lead.email) {
        const emails = await MassEmail.find({ recipients: lead.email })
          .populate("createdBy", "firstName lastName")
          .populate("cancelledBy", "firstName lastName")
          .sort({ createdAt: -1 });
        emails.forEach((e) => {
          events.push({
            type: e.status === "sent" ? "email_sent" : "email_scheduled",
            description: `Email "${e.subject}" ${e.status === "sent" ? "sent" : e.status} to ${lead.email}`,
            performedBy: asPerson(e.createdBy),
            timestamp: e.createdAt,
          });
          if (e.status === "cancelled") {
            events.push({
              type: "email_cancelled",
              description: `Email "${e.subject}" cancelled`,
              performedBy: asPerson(e.cancelledBy),
              timestamp: e.cancelledAt || e.updatedAt,
            });
          }
        });
      }

      events.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
      // "Ravi K (Sales Manager)" — role shown next to whoever did each step.
      await attachPersonRoles(getModels(req).User, events);

      res.status(200).json({ leadId, activity: events });
    } catch (err) {
      console.error("Get lead activity log error:", err);
      res.status(500).json({ message: err.message });
    }
  },
};
