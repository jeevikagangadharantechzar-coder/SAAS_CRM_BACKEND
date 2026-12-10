import mongoose from "mongoose";

const dealSchema = new mongoose.Schema({
  leadId:       { type: mongoose.Schema.Types.ObjectId, ref: "Lead" },
  dealTitle:    { type: String },
  dealName:     { type: String, required: true },
  assignedTo:   { type: mongoose.Schema.Types.ObjectId, ref: "User" },
   isActive:     { type: Boolean, default: true },
  value:                 { type: String, required: true },
  currency:              { type: String, default: "INR" },
  preferredCurrency:     { type: String, default: null },
  preferredCurrencyValue:{ type: Number, default: null },
  clientType: {
    type: String,
    enum: ["B2B", "B2C"],
    trim: true,
    // "" (blank select) isn't a valid enum value — treat it as not set
    set: (v) => v || null,
  },
  discountGiven: { type: Number, default: 0, min: 0, max: 100 },
  subtotal: { type: Number, default: 0 },
  tax: { type: Number, default: 0 },
  items: [
    {
      catalogItem: { type: mongoose.Schema.Types.ObjectId, ref: "CatalogItem" },
      name:        { type: String, required: true },
      sku:         { type: String, default: "" },
      type:        { type: String, enum: ["Product", "Service"], default: "Product" },
      category:    { type: mongoose.Schema.Types.ObjectId, ref: "CatalogCategory", default: null },
      categoryName:{ type: String, default: "" },
      description: { type: String, default: "" },
      billingUnit: { type: String, default: "unit" },
      hsnSac:      { type: String, default: "" },
      unitPrice:   { type: Number, required: true, min: 0 },
      quantity:    { type: Number, required: true, min: 0.01, default: 1 },
      taxRate:     { type: Number, default: 0, min: 0 },
      discount:    { type: Number, default: 0, min: 0 },
      lineTotal:   { type: Number, required: true, min: 0 },
    },
  ],
  stage: {
    type: String,
    enum: [
      "Qualification",
      "Proposal Sent-Negotiation",
      "Invoice Sent",
      "Closed Won",
      "Closed Lost",
      "Rejected",
    ],
    default: "Qualification",
  },
  rejectionReason: { type: String, default: "" },
  rejectedBy:       { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  rejectedAt:       { type: Date, default: null },

  // Admin-only soft-hide: trashed deals are excluded from getAllDeals but
  // never deleted, so the record stays intact for anyone querying the DB directly.
  // trashedAt anchors the 30-day auto-purge window (cron/trashCron.js).
  trash:     { type: Boolean, default: false },
  trashedAt: { type: Date, default: null },
  convertedAt:      { type: Date, default: null },
  notes:            { type: String },
  notesUpdatedBy:   { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  notesUpdatedAt:   { type: Date, default: null },
  phoneNumber:      { type: String },
  email:            { type: String },
  alternativeNumber:{ type: String },
  alternativeEmail: { type: String },
  source:           { type: String },
  companyName:      { type: String },
  companyId:        { type: mongoose.Schema.Types.ObjectId, ref: "Company" },
  companySize: {
    type: String,
    enum: ["Small", "Medium", "Large", "Enterprise"],
    default: "Medium",
  },
  industry:         { type: String },
  requirement:      { type: String },
  address:          { type: String },
  city:             { type: String },
  state:            { type: String },
  pincode:          { type: String },
  country:          { type: String },
  latitude:         { type: Number },
  longitude:        { type: Number },
  attachments: [
    {
      name:       { type: String, default: "" },
      path:       { type: String, default: "" },
      type:       { type: String, default: "application/octet-stream" },
      size:       { type: Number, default: 0 },
      uploadedAt: { type: Date, default: Date.now },
      uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      isDeleted:  { type: Boolean, default: false },
    },
  ],
  images: [
    {
      name:       { type: String, default: "" },
      path:       { type: String, default: "" },
      type:       { type: String, default: "application/octet-stream" },
      size:       { type: Number, default: 0 },
      uploadedAt: { type: Date, default: Date.now },
      uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      isDeleted:  { type: Boolean, default: false },
    },
  ],
  lossReason:    { type: String, default: "" },
  lossNotes:     { type: String, default: "" },
  stageLostAt:   { type: String, default: null },
  lostDate:      { type: Date, default: null },
  wonAt:         { type: Date },
  stageHistory: [
    {
      stage:   { type: String },
      movedAt: { type: Date, default: Date.now },
      movedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    },
  ],
  wonBy:         { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  convertedBy:   { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  // Every reassignment, oldest first — same reasoning as stageHistory: who
  // a deal is assigned to today doesn't show who it was reassigned from/to
  // and by whom, which is exactly what an admin auditing another user's
  // work needs to see in the Activity Log.
  assignmentHistory: [
    {
      assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      assignedAt: { type: Date, default: Date.now },
      assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    },
  ],
  // Deal manager — a team manager the Admin attaches to THIS deal only (see
  // leadSchema.manager). Admin-only; one per deal; copied from the lead on
  // conversion.
  manager: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
  managerHistory: [
    {
      manager:   { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }, // null = removed
      changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      changedAt: { type: Date, default: Date.now },
    },
  ],
  // Who deleted / restored which attachment or image, and when (Activity
  // Log). Kept separately so the entry survives a permanent delete.
  fileHistory: [
    {
      action:      { type: String, enum: ["deleted", "restored"], required: true },
      kind:        { type: String, enum: ["attachment", "image"], default: "attachment" },
      fileId:      { type: mongoose.Schema.Types.ObjectId, default: null }, // the attachment/image _id
      name:        { type: String, default: "" },
      performedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      at:          { type: Date, default: Date.now },
    },
  ],
  // Every edit of the deal's details (name, value, contact, address...),
  // oldest first — one entry per save, listing each field that changed, so
  // the Activity Log shows edits and not just stage/assignee moves.
  editHistory: [
    {
      changes: [
        {
          _id: false,
          field: { type: String },
          from:  { type: String, default: "" },
          to:    { type: String, default: "" },
        },
      ],
      editedAt: { type: Date, default: Date.now },
      editedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    },
  ],
  // Hides this deal from the Task Management / Target Management "Admin
  // Completed" activity feeds once Admin dismisses it there — purely a
  // feed-declutter flag, the deal record itself is untouched. Two independent
  // flags so dismissing from one feed never hides the item from the other —
  // a deal can legitimately be linked to both a Task and a Target at once.
  taskAdminActivityDismissed: { type: Boolean, default: false },
  targetAdminActivityDismissed: { type: Boolean, default: false },
  leadStatusHistory: [{ status: { type: String }, changedAt: { type: Date } }],
  leadCreatedAt: { type: Date, default: null },
  clientReviewId:{ type: mongoose.Schema.Types.ObjectId, ref: "ClientReview" },
  followUpDate:  { type: Date, default: null },
  followUpComment: { type: String, default: "" },
  followUpHistory: [
    {
      date:           { type: Date, default: Date.now },
      followUpDate:   { type: Date },
      followUpComment:{ type: String },
      changedBy:      { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      action: {
        type: String,
        enum: ["Created", "Updated", "Completed", "Cancelled", "Rescheduled", "Scheduled"],
      },
      outcome:        { type: String },
      notes:          { type: String },
    },
  ],
  createdAt:     { type: Date, default: Date.now },
  updatedAt:     { type: Date, default: Date.now },
  lastReminderAt:{ type: Date, default: null },

  // User-defined fields added via the "+ Add Field" button on the Create/Edit
  // Deal form. cardTitle ties each field back to the section it was added
  // from (Deal Information, Location, Follow-up, Management) so the form can
  // re-render it in the right card on edit.
  customFields: [
    {
      cardTitle: { type: String, default: "" },
      name:      { type: String, required: true },
      type: {
        type: String,
        enum: ["text", "number", "date", "textarea", "dropdown"],
        default: "text",
      },
      options: [{ type: String }],
      value:   { type: String, default: "" },
    },
  ],
});

dealSchema.pre("save", function (next) {
  this.updatedAt = new Date();
  if (this.isNew && this.stage === "Qualification" && !this.convertedAt) {
    this.convertedAt = new Date();
  }
  next();
});

dealSchema.index({ companyName: 1 });
dealSchema.index({ companyId: 1 });
dealSchema.index({ stage: 1 });
dealSchema.index({ industry: 1 });
dealSchema.index({ followUpDate: 1 });
dealSchema.index({ lastReminderAt: 1 });
dealSchema.index({ wonAt: 1 });
dealSchema.index({ createdAt: -1 });

export default dealSchema;
