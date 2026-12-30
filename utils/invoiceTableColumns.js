// Columns an Admin may show/hide/reorder on the Invoices table (Columns
// button, same as the Leads table). The checkbox, Invoice # and Action
// columns are always rendered by the frontend and are NOT in this list.
//
// Order here = default order; `visible` = shown when nothing is saved yet
// (the table's original fixed layout). The frontend owns the labels and cell
// rendering for each key (InvoiceHead.jsx) — keep the two lists in sync.
export const INVOICE_TABLE_COLUMNS = [
  { key: "deal",             visible: true  },
  { key: "status",           visible: true  },
  { key: "total",            visible: true  },
  { key: "paid",             visible: true  },
  { key: "balance",          visible: true  },
  { key: "preferredValue",   visible: true  },
  { key: "preferredPaid",    visible: true  },
  { key: "preferredBalance", visible: true  },
  { key: "assignTo",         visible: true  },
  { key: "dueDate",          visible: true  },
  { key: "invoiceType",      visible: false },
  { key: "issueDate",        visible: false },
  { key: "createdAt",        visible: false },
  { key: "clientName",       visible: false },
  { key: "clientEmail",      visible: false },
  { key: "clientPhone",      visible: false },
  { key: "companyName",      visible: false },
  { key: "poNumber",         visible: false },
  { key: "clientTaxId",      visible: false },
  { key: "clientState",      visible: false },
  { key: "currency",         visible: false },
  { key: "emailSentAt",      visible: false },
  { key: "paidAt",           visible: false },
  { key: "createdBy",        visible: false },
];

const ALLOWED_KEYS = new Set(INVOICE_TABLE_COLUMNS.map((c) => c.key));

export const defaultInvoiceTableColumns = () =>
  INVOICE_TABLE_COLUMNS.map(({ key, visible }) => ({ key, visible }));

// Keeps the saved order, drops unknown/duplicate keys, and appends any column
// added to the list after the Admin last saved (hidden, so the table doesn't
// change on its own).
export const normalizeInvoiceTableColumns = (saved) => {
  if (!Array.isArray(saved) || saved.length === 0) return defaultInvoiceTableColumns();
  const seen = new Set();
  const result = [];
  for (const col of saved) {
    const key = col?.key;
    if (!ALLOWED_KEYS.has(key) || seen.has(key)) continue;
    seen.add(key);
    result.push({ key, visible: Boolean(col.visible) });
  }
  for (const { key } of INVOICE_TABLE_COLUMNS) {
    if (!seen.has(key)) result.push({ key, visible: false });
  }
  return result;
};

// Returns an error message, or null when the payload is valid.
export const validateInvoiceTableColumns = (columns) => {
  if (!Array.isArray(columns)) return "columns must be an array";
  const seen = new Set();
  for (const col of columns) {
    if (!col || typeof col.key !== "string") return "Each column needs a key";
    if (!ALLOWED_KEYS.has(col.key)) return `Unknown column: ${col.key}`;
    if (seen.has(col.key)) return `Duplicate column: ${col.key}`;
    if (col.visible !== undefined && typeof col.visible !== "boolean") return `visible must be true or false (${col.key})`;
    seen.add(col.key);
  }
  return null;
};
