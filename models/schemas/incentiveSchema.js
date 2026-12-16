import mongoose from "mongoose";

/**
 * Sales incentive — one record per paid invoice (invoices carry one deal).
 *
 * Created automatically when an invoice becomes fully paid: the deal's
 * assignee (a "Sales" role user) gets their incentive % of the invoice amount
 * without tax. The amount is frozen in the tenant currency at that moment.
 *
 * Stages: pending → paid | on_hold | rejected.  "cancelled" is set only by the
 * system (invoice no longer paid / deleted before the incentive was paid out).
 */
export const INCENTIVE_STATUSES = ["pending", "paid", "on_hold", "rejected", "cancelled"];
export const INCENTIVE_MANUAL_STATUSES = ["pending", "paid", "on_hold", "rejected"];
export const PAYMENT_METHODS = ["cash", "cheque", "upi", "bank_transfer", "online", "other"];

const ObjectId = mongoose.Schema.Types.ObjectId;

const historySchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: [
        "created",          // invoice paid → incentive created
        "status_changed",   // Admin / Finance moved it to another stage
        "payment_recorded", // marked paid (method, date, ref)
        "payment_updated",  // payment details edited while paid
        "edited",           // % or amount changed
        "cancelled",        // system: invoice no longer paid / deleted
        "reinstated",       // system: invoice paid again after a cancel
        "invoice_unpaid",   // system: invoice un-paid AFTER the incentive was paid out
        "invoice_repaid",   // system: invoice paid again, review flag cleared
      ],
      required: true,
    },
    fromStatus: String,
    toStatus: String,
    note: { type: String, default: "" },
    // e.g. { percentage: [10, 12], amount: [1180, 1416] }
    changes: { type: mongoose.Schema.Types.Mixed },
    by: { type: ObjectId, ref: "User" }, // null = system
    byName: { type: String, default: "" }, // snapshot (survives user delete)
    at: { type: Date, default: Date.now },
  },
  { _id: true }
);

const incentiveSchema = new mongoose.Schema(
  {
    invoice: { type: ObjectId, ref: "Invoice", required: true },
    invoiceNumber: { type: String, default: "" }, // snapshot (survives invoice delete)
    deal: { type: ObjectId, ref: "Deal" },
    dealName: { type: String, default: "" },      // snapshot
    salesPerson: { type: ObjectId, ref: "User", required: true },
    salesPersonName: { type: String, default: "" }, // snapshot (survives user delete)
    // Who the sales person reported to when it was earned — keeps team-wise
    // analysis right when people change teams later. null = no manager.
    manager: { type: ObjectId, ref: "User", default: null },
    managerName: { type: String, default: "" },   // snapshot

    percentage: { type: Number, min: 0, max: 100, required: true },
    // Where the % came from when created: the company % or a custom one
    percentSource: { type: String, enum: ["company", "custom", "manual"], default: "company" },

    // Invoice amount without tax (after discount) in the invoice currency
    baseAmount: { type: Number, default: 0 },
    // false = made before tax was left out: baseAmount is then the total with tax
    taxExcluded: { type: Boolean, default: false },
    amount: { type: Number, default: 0 },          // incentive, invoice currency
    currency: { type: String, default: "" },       // invoice currency
    tenantCurrency: { type: String, default: "" },
    tenantBaseAmount: { type: Number, default: 0 },
    tenantAmount: { type: Number, default: 0 },    // incentive, tenant currency (frozen)

    invoicePaidAt: { type: Date },

    status: { type: String, enum: INCENTIVE_STATUSES, default: "pending" },
    statusNote: { type: String, default: "" },     // reason for on hold / rejected

    payment: {
      method: { type: String, enum: PAYMENT_METHODS }, // unset until paid
      otherName: { type: String, default: "" },       // method "other" only: what it was, e.g. "Gift card" (optional)
      paidOn: { type: Date },
      reference: { type: String, default: "" },
      notes: { type: String, default: "" },
      recordedBy: { type: ObjectId, ref: "User" },
      recordedByName: { type: String, default: "" }, // snapshot
      recordedAt: { type: Date },
    },

    // Paid out, but the invoice later stopped being paid / was deleted —
    // someone with the Incentives permission should look at it.
    needsReview: { type: Boolean, default: false },
    reviewReason: { type: String, default: "" },

    history: [historySchema],
  },
  // optimisticConcurrency: two people changing the same incentive at the same
  // moment can't both succeed (e.g. paying it twice) — the second save fails.
  { timestamps: true, optimisticConcurrency: true }
);

// One incentive per invoice per sales person
incentiveSchema.index({ invoice: 1, salesPerson: 1 }, { unique: true });
incentiveSchema.index({ salesPerson: 1, status: 1 });
incentiveSchema.index({ status: 1, createdAt: -1 });
incentiveSchema.index({ deal: 1 });
incentiveSchema.index({ invoicePaidAt: -1 });
incentiveSchema.index({ status: 1, "payment.paidOn": -1 });

export default incentiveSchema;
