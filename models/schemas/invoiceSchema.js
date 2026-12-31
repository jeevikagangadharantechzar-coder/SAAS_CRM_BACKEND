import mongoose from "mongoose";

const invoiceSchema = new mongoose.Schema(
  {
    invoicenumber: {
      type: String,
      required: true,
      unique: true,
      default: () => `TZI-${Math.floor(Math.random() * 1000000)}`,
    },
    assignTo:  { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    lastUpdatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    issueDate: { type: Date, required: true },
    dueDate:   { type: Date, required: true },
    status:    { type: String, enum: ["paid", "unpaid", "partially_paid"], required: true },
    // Cumulative amount actually collected so far (grows as partial payments come in)
    amountPaid: { type: Number, default: 0 },
    // Every status transition, oldest first — same reasoning as
    // Proposal.statusHistory: status alone only shows the current value, so
    // unpaid → partially_paid → paid would otherwise collapse into just
    // "paid" in the Activity Log, hiding the actual payment journey from
    // whoever (e.g. an admin) is reviewing what another user did.
    statusHistory: [
      {
        status:     { type: String, enum: ["paid", "unpaid", "partially_paid"] },
        amountPaid: { type: Number },
        changedAt:  { type: Date, default: Date.now },
        changedBy:  { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      },
    ],

    items: [
      {
        deal:         { type: mongoose.Schema.Types.ObjectId, ref: "Deal", required: true },
        catalogItem:  { type: mongoose.Schema.Types.ObjectId, ref: "CatalogItem", default: null },
        name:         { type: String, default: "" },
        sku:          { type: String, default: "" },
        type:         { type: String, enum: ["Product", "Service"], default: "Product" },
        categoryName: { type: String, default: "" },
        description:  { type: String, default: "" },
        billingUnit:  { type: String, default: "unit" },
        hsnSac:       { type: String, default: "" },
        price:        { type: Number, required: true },
        quantity:     { type: Number, default: 1 },
        taxRate:      { type: Number, default: 0 },
        discount:     { type: Number, default: 0 },
        amount:       { type: Number, required: true },
      },
    ],

    note: { type: String },

    subtotal:      { type: Number, required: true },
    discount:      { type: Number, default: 0 },
    tax:           { type: Number, default: 0 },
    total:         { type: String, required: true },

    discountValue: { type: Number, default: 0 },
    discountType:  { type: String, enum: ["percentage", "fixed"], default: "percentage" },
    taxValue:      { type: Number, default: 0 },
    taxType:       { type: String, enum: ["percentage", "fixed"], default: "percentage" },

    currency:              { type: String, default: "USD" },
    paidAt:                { type: Date, default: null },
    emailSentAt:           { type: Date, default: null },
    lastReminderAt:        { type: Date, default: null },
    inrAmount:             { type: Number, default: null },
    exchangeRate:          { type: Number, default: null },
    preferredCurrency:     { type: String, default: null },
    // Frozen conversion of amountPaid, refreshed on every payment
    preferredCurrencyValue:{ type: Number, default: null },
    // Frozen conversion of the invoice total, set once at creation/edit —
    // lets the UI show a fixed preferred-currency value instead of
    // re-fetching a live rate (which fluctuates) on every page load
    totalPreferredCurrencyValue: { type: Number, default: null },

    // Document title printed in the PDF header — label only, same format/logic for all.
    // Set on every save according to the status (utils/invoiceType.js);
    // plain "Invoice" is no longer offered and only remains for old records.
    // "Performa Invoice" is the old misspelling: still allowed so records saved
    // with it stay valid, and turned into "Proforma Invoice" whenever it is set.
    invoiceType: {
      type: String,
      enum: ["Invoice", "Proforma Invoice", "Performa Invoice", "Credit Note", "Service Invoice"],
      set: (v) => (v === "Performa Invoice" ? "Proforma Invoice" : v),
      default: "Invoice",
    },

    // Client contact details — autofilled from the selected deal, editable per
    // invoice. Empty falls back to the deal's own values on the PDF.
    clientName:  { type: String, default: "" },
    clientEmail: { type: String, default: "" },
    // CC of the last "Send to Email" — pre-filled the next time it is sent
    ccEmails:    { type: [String], default: [] },
    clientPhone: { type: String, default: "" },

    // Client-side fields that vary by country/client — not always applicable
    billingAddress: { type: String, default: "" },
    clientTaxId:    { type: String, default: "" },
    poNumber:       { type: String, default: "" },
    // Client's state, used to decide CGST+SGST (same state as the seller) vs IGST (different state)
    clientState:    { type: String, default: "" },

    // Optional itemized split of the price (e.g. Frontend 5000 / Backend 2000).
    // Display-only — subtotal, tax and total are still calculated from the
    // single price, so leaving this empty behaves exactly like before.
    breakdown: [
      {
        label:    { type: String, required: true },
        amount:   { type: Number, required: true },
        // GST classification code for this line (HSN for goods, SAC for services)
        hsnSac:   { type: String, default: "" },
        // Hours/days/qty for this line — a label only, never multiplied into the amount
        quantity: { type: Number, default: null },
      },
    ],
    // What the quantity column means on this invoice (shown as its header)
    quantityLabel: { type: String, enum: ["Hours", "Days", "Months", "Qty"], default: "Hours" },

    // Admin-defined ad-hoc fields, since invoice requirements vary by country/client
    // and can't all be anticipated up front
    customFields: [
      {
        label: { type: String, required: true },
        type:  { type: String, enum: ["text", "number", "date"], default: "text" },
        value: { type: String, default: "" },
      },
    ],
  },
  { timestamps: true }
);

invoiceSchema.index({ paidAt: 1 });
invoiceSchema.index({ status: 1 });
invoiceSchema.index({ currency: 1 });

export default invoiceSchema;
