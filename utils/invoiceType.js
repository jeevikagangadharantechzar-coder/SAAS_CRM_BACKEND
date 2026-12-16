// Which document an invoice is. "Invoice" is a retired type: it stays readable on
// old records but is replaced by the type matching the status on the next save.
export const defaultInvoiceType = (status) => (status === "paid" ? "Service Invoice" : "Performa Invoice");

const isRetired = (type) => !type || type === "Invoice";

/**
 * Type to save for an invoice moving from `fromStatus` to `toStatus`.
 * A type sent in the request is the user's own choice and always wins. Otherwise
 * becoming paid turns a Performa Invoice into a Service Invoice (and leaving paid
 * turns it back); Credit Notes never change by themselves.
 */
export const resolveInvoiceType = ({ requested, current, fromStatus, toStatus }) => {
  if (!isRetired(requested)) return requested;
  if (isRetired(current)) return defaultInvoiceType(toStatus);
  if (current === "Credit Note") return current;
  const paidChanged = (fromStatus === "paid") !== (toStatus === "paid");
  return paidChanged ? defaultInvoiceType(toStatus) : current;
};
