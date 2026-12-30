import mongoose from "mongoose";

/**
 * Invoice activity log — one row per action a person did on an invoice.
 * Rows are never removed, so they outlive the invoice: after a delete the
 * deal's activity still shows what happened to it, and who deleted it.
 *
 * Created / status / payment steps stay in Invoice.statusHistory (old invoices
 * have them too). This log adds what statusHistory doesn't hold:
 *   edited   — changes: [{ field, from, to }] (assignee and type included)
 *   emailed  — meta.to: [addresses]
 *   deleted  — meta: a short copy of the invoice and its whole statusHistory
 */
const ObjectId = mongoose.Schema.Types.ObjectId;

export const INVOICE_LOG_ACTIONS = ["edited", "emailed", "deleted"];

const invoiceLogSchema = new mongoose.Schema(
  {
    invoice: { type: ObjectId, required: true },   // no ref — the invoice may be gone
    invoiceNumber: { type: String, default: "" },
    deals: [{ type: ObjectId }],                    // every deal the invoice was linked to
    action: { type: String, enum: INVOICE_LOG_ACTIONS, required: true },
    changes: [{ _id: false, field: String, from: String, to: String }],
    meta: { type: mongoose.Schema.Types.Mixed },
    by: { type: ObjectId, ref: "User", default: null },
    byName: { type: String, default: "" },          // snapshot, survives a user delete
    at: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

invoiceLogSchema.index({ invoice: 1, at: -1 });
invoiceLogSchema.index({ deals: 1, at: -1 });

export default invoiceLogSchema;
