/**
 * The only type an invoice may be saved with for its status:
 *   paid                    -> always "Service Invoice"
 *   unpaid / partially_paid -> "Credit Note" if chosen, otherwise "Proforma Invoice"
 * Also replaces the retired "Invoice" type and the old "Performa Invoice"
 * spelling of old records on their next save.
 */
export const resolveInvoiceType = (type, status) => {
  if (status === "paid") return "Service Invoice";
  return type === "Credit Note" ? type : "Proforma Invoice";
};
