// Data tools = Import, Export (Excel / CSV / PDF reports) and the invoice PDF
// Download. Sales persons and team managers can't use them; every other role
// (Admin, Finance, Accounts, custom roles) keeps the access it had before.
//
// Not covered here on purpose: attachments, images, Document Hub files, chat /
// email / WhatsApp media and voice notes — those downloads stay open to all.
import { isAdminRole, isManagerRole } from "./team.service.js";

/** True when this user may NOT import / export / download data. */
export const isDataToolsBlocked = (user) => {
  const role = user?.role;
  if (!role || isAdminRole(role)) return false;
  return isManagerRole(role) || String(role.name || "").toLowerCase() === "sales";
};

/** Route guard — must run after protect (needs req.user.role populated). */
export const dataToolsOnly = (req, res, next) => {
  if (!isDataToolsBlocked(req.user)) return next();
  return res.status(403).json({
    code: "DATA_TOOLS_BLOCKED",
    message: "Import, export and download are not available for your role",
  });
};
