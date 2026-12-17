import mongoose from "mongoose";
import { INCENTIVE_MANUAL_STATUSES, PAYMENT_METHODS } from "./incentiveSchema.js";

/**
 * Manager incentive — one record per team manager per month.
 *
 * Each time an invoice of a team member (or of a deal they were set as manager
 * on) becomes fully paid, a line is added to the manager's month (the month the client paid, in India time) with the
 * manager % at that moment. The month can be paid out once it is over.
 *
 * Stages: pending → paid | on_hold | rejected. While the month is still
 * running it stays pending ("Running" on screen) and can't be changed.
 */
const ObjectId = mongoose.Schema.Types.ObjectId;

const lineSchema = new mongoose.Schema(
  {
    invoice: { type: ObjectId, ref: "Invoice", required: true },
    invoiceNumber: { type: String, default: "" },
    deal: { type: ObjectId, ref: "Deal" },
    dealName: { type: String, default: "" },
    member: { type: ObjectId, ref: "User", required: true }, // the team member whose deal it is
    memberName: { type: String, default: "" },               // snapshot
    paidAt: { type: Date },                                  // client paid the invoice
    baseAmount: { type: Number, default: 0 },                // after discount, without tax, tenant currency
    percentage: { type: Number, min: 0, max: 100, required: true },
    amount: { type: Number, default: 0 },
    // The month was already paid out when this invoice stopped being paid
    reversed: { type: Boolean, default: false },
  },
  { _id: false }
);

const historySchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ["invoice_added", "percent_changed", "status_changed", "payment_recorded", "payment_updated", "invoice_removed", "invoice_unpaid", "invoice_repaid"],
      required: true,
    },
    fromStatus: String,
    toStatus: String,
    invoiceNumber: String,
    note: { type: String, default: "" },
    changes: { type: mongoose.Schema.Types.Mixed },
    by: { type: ObjectId, ref: "User" }, // null = system
    byName: { type: String, default: "" },
    at: { type: Date, default: Date.now },
  },
  { _id: true }
);

const managerIncentiveSchema = new mongoose.Schema(
  {
    manager: { type: ObjectId, ref: "User", required: true },
    managerName: { type: String, default: "" }, // snapshot (survives user delete)
    month: { type: String, required: true, match: /^\d{4}-\d{2}$/ }, // "2026-12"
    currency: { type: String, default: "" },    // tenant currency

    lines: [lineSchema],
    // Kept in step with lines on every change
    invoiceCount: { type: Number, default: 0 },
    teamAmount: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },

    status: { type: String, enum: INCENTIVE_MANUAL_STATUSES, default: "pending" },
    statusNote: { type: String, default: "" },
    payment: {
      method: { type: String, enum: PAYMENT_METHODS }, // unset until paid
      otherName: { type: String, default: "" },
      paidOn: { type: Date },
      reference: { type: String, default: "" },
      notes: { type: String, default: "" },
      recordedBy: { type: ObjectId, ref: "User" },
      recordedByName: { type: String, default: "" },
      recordedAt: { type: Date },
    },
    needsReview: { type: Boolean, default: false },
    reviewReason: { type: String, default: "" },
    history: [historySchema],
  },
  // Two people (or two invoices) changing the same month at once can't overwrite each other
  { timestamps: true, optimisticConcurrency: true }
);

managerIncentiveSchema.index({ manager: 1, month: 1 }, { unique: true });
managerIncentiveSchema.index({ month: -1 });
managerIncentiveSchema.index({ "lines.invoice": 1 });

export default managerIncentiveSchema;
