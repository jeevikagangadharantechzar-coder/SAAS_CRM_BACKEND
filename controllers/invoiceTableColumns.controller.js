import mongoose from "mongoose";
import { getTenantModels } from "../models/tenant/index.js";
import leadTableConfigSchema from "../models/schemas/leadTableConfigSchema.js";
import {
  normalizeInvoiceTableColumns,
  validateInvoiceTableColumns,
} from "../utils/invoiceTableColumns.js";
import { notifyTenant } from "../realtime/socket.js";

// Same document shape as the Leads table layout ({ columns: [{ key, visible }] }),
// stored in its own collection "invoicetableconfigs".
const InvoiceTableConfigLegacy =
  mongoose.models.InvoiceTableConfig || mongoose.model("InvoiceTableConfig", leadTableConfigSchema);
const getModel = (req) => (req.tenantDB ? getTenantModels(req.tenantDB).InvoiceTableConfig : InvoiceTableConfigLegacy);

export default {
  // GET /invoices/table-columns — every user of the Invoices page reads the same layout.
  getInvoiceTableColumns: async (req, res) => {
    try {
      const config = await getModel(req).findOne().select("columns").lean();
      res.status(200).json({ success: true, columns: normalizeInvoiceTableColumns(config?.columns) });
    } catch (error) {
      console.error("Get Invoice Table Columns Error:", error);
      res.status(500).json({ message: "Server Error" });
    }
  },

  // PUT /invoices/table-columns — Admin only.
  // Body: { columns: [{ key, visible }, ...] } in display order, or { reset: true }.
  updateInvoiceTableColumns: async (req, res) => {
    try {
      const { columns, reset } = req.body || {};
      if (!reset) {
        const error = validateInvoiceTableColumns(columns);
        if (error) return res.status(400).json({ message: error });
      }
      const normalized = normalizeInvoiceTableColumns(reset ? [] : columns);

      await getModel(req).findOneAndUpdate(
        {},
        { columns: reset ? [] : normalized, updatedBy: req.user?._id || null },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );

      // Every user of this tenant sees the new layout straight away.
      notifyTenant(req.tenant?.dbName, "invoice_columns_updated", { columns: normalized });

      res.status(200).json({ success: true, message: "Invoice table columns updated", columns: normalized });
    } catch (error) {
      console.error("Update Invoice Table Columns Error:", error);
      res.status(500).json({ message: "Server Error" });
    }
  },
};
