import mongoose from "mongoose";

const settingsSchema = new mongoose.Schema(
  {
    companyName: { type: String, default: "My Company" },
    logo:        { type: String, default: null }, // light-theme logo
    logoDark:    { type: String, default: null }, // dark-theme logo (falls back to logo)
    favicon:     { type: String, default: null },
    invoiceLogo: { type: String, default: null },

    // Business details shown on invoices — varies by country (address format, tax ID type)
    address:     { type: String, default: "" },
    phone:       { type: String, default: "" },
    email:       { type: String, default: "" },
    taxIdLabel:  { type: String, default: "Tax ID" }, // e.g. "GSTIN", "VAT No.", "EIN"
    taxId:       { type: String, default: "" },
    // Additional label/value pairs shown under the Tax ID (e.g. PAN, CIN)
    extraTaxIds: [
      {
        _id:   false,
        label: { type: String, default: "" },
        value: { type: String, default: "" },
      },
    ],
    // Seller's own state — compared against an invoice's clientState to decide
    // CGST+SGST (same state) vs IGST (different state) for Indian GST invoices
    state:       { type: String, default: "" },
    // Invoice numbering: prefix + running number. The digit count of
    // invoiceStartNumber sets the zero-padding ("0001" -> TZI-0001).
    invoicePrefix:      { type: String, default: "TZI-" },
    invoiceStartNumber: { type: String, default: "0001" },
    // Default HSN/SAC code prefilled on new invoice item rows (still editable per row)
    defaultSacCode: { type: String, default: "" },

    bankDetails: {
      accountName:   { type: String, default: "" },
      accountNumber: { type: String, default: "" },
      bankName:      { type: String, default: "" },
      // Legacy combined field — kept so older saved values still print until
      // the separate IFSC / SWIFT fields below are saved.
      ifscOrSwift:   { type: String, default: "" },
      ifsc:          { type: String, default: "" },
      swift:         { type: String, default: "" },
      branch:        { type: String, default: "" },
    },

    termsAndConditions: { type: String, default: "Payment due within 30 days." },

    // Gmail account connected via OAuth for sending invoices as this tenant.
    // Tokens themselves live in the (global) GmailToken collection, keyed by this email.
    invoiceSenderEmail: { type: String, default: null },
  },
  { timestamps: true }
);

export default settingsSchema;
