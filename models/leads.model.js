import mongoose from "mongoose";
import Notification from "./notification.model.js"; 

const leadSchema = new mongoose.Schema(
  {
    leadName: { type: String, required: true },
    phoneNumber: { type: String, required: true },
    email: { type: String },
    source: { type: String },
    companyName: { type: String, required: true },
    clientType: {
      type: String,
      enum: ["B2B", "B2C"],
      default: null,
      // "" (blank select) isn't a valid enum value — treat it as not set
      set: (v) => v || null,
    },
    industry: { type: String },
    requirement: { type: String },

    assignTo: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    // Admin-attached team manager for this one lead (see schemas/leadSchema.js).
    manager: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    managerHistory: [{
      manager:   { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      changedAt: { type: Date, default: Date.now },
    }],
    fileHistory: [{
      action:      { type: String, enum: ["deleted", "restored"], required: true },
      kind:        { type: String, enum: ["attachment", "image"], default: "attachment" },
      fileId:      { type: mongoose.Schema.Types.ObjectId, default: null },
      name:        { type: String, default: "" },
      performedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      at:          { type: Date, default: Date.now },
    }],

    address: { type: String },
    city: { type: String },
    state: { type: String },
    pincode: { type: String },
    country: { type: String },
    latitude: { type: Number },
    longitude: { type: Number },

    status: {
      type: String,
      enum: ["New", "Hot", "Warm", "Cold", "Junk", "Rejected", "Converted"],
      default: "New",
    },

    lossStage: { type: String, enum: ["New", "Hot", "Warm", "Cold", "Follow-up", "Junk", "Unknown", null], default: null },
    rejectionReason: { type: String, default: null },
    customRejectionReason: { type: String, default: null },
    junkReason: { type: String, default: null },
    followUpCountAtLoss: { type: Number, default: 0 },
    leadAgeAtLossDays: { type: Number, default: 0 },

    // Create date same follow up date
    followUpDate: { type: Date, default: Date.now },
    followUpUpdateCount: { type: Number, default: 0 },

    emailSentAt: { type: Date, default: null },
    lastReminderAt: { type: Date, default: null },

    trash:     { type: Boolean, default: false },
    trashedAt: { type: Date, default: null },

    notes: { type: String },
    notesUpdatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    notesUpdatedAt: { type: Date, default: null },
    followUpNotes: [
      {
        note:      { type: String, required: true },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    followUpNotesHistory: [
      {
        action:      { type: String, enum: ["added", "edited", "deleted"], required: true },
        note:        { type: String, default: "" },
        performedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        createdAt:   { type: Date, default: Date.now },
      },
    ],
    attachments: [
      {
        name: { type: String, default: "" },
        path: { type: String, default: "" },
        type: { type: String, default: "application/octet-stream" },
        size: { type: Number, default: 0 },
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          default: null,
        },
      },
    ],
    images: [
      {
        name: { type: String, default: "" },
        path: { type: String, default: "" },
        type: { type: String, default: "application/octet-stream" },
        size: { type: Number, default: 0 },
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          default: null,
        },
      },
    ],
  },
  { timestamps: true }
);

leadSchema.index({ followUpDate: 1 });
leadSchema.index({ status: 1, lastReminderAt: 1 }); // speeds up cron query

// Cascade-delete notifications when a lead is hard-deleted
leadSchema.post("findOneAndDelete", async function (doc) {
  if (!doc) return;

  const deletedNotifications = await Notification.find({
    "meta.leadId": doc._id.toString(),
  }).lean();

  await Notification.deleteMany({ "meta.leadId": doc._id.toString() });

  const map = new Map();
  deletedNotifications.forEach((n) => {
    if (!map.has(n.userId)) map.set(n.userId, []);
    map.get(n.userId).push(n._id.toString());
  });

  for (const [userId, ids] of map.entries()) {
    notifyUser(userId, "notification_deleted", { ids });
  }
});

leadSchema.post("deleteOne", { document: true, query: false }, async function () {
  const leadId = this._id.toString();

  const deletedNotifications = await Notification.find({
    "meta.leadId": leadId,
  }).lean();

  await Notification.deleteMany({ "meta.leadId": leadId });

  const map = new Map();
  deletedNotifications.forEach((n) => {
    if (!map.has(n.userId)) map.set(n.userId, []);
    map.get(n.userId).push(n._id.toString());
  });

  for (const [userId, ids] of map.entries()) {
    notifyUser(userId, "notification_deleted", { ids });
  }
});

const Lead = mongoose.model("Lead", leadSchema);
export default Lead;
