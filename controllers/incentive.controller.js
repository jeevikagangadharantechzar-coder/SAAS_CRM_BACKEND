import * as svc from "../services/incentive.service.js";
import * as mgr from "../services/managerIncentive.service.js";

/**
 * Sales Incentives module — thin HTTP layer over services/incentive.service.js.
 * Visibility (all / team / own) and the "incentives" permission are enforced
 * in the service, so every handler is safe for any logged-in user.
 */
const handle = (fn) => async (req, res) => {
  try {
    const data = await fn(req, res);
    if (!res.headersSent) res.json(data);
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ message: err.message });
    console.error("Incentive error:", err);
    res.status(500).json({ message: "Something went wrong with incentives" });
  }
};

export default {
  // Settings (Users & Roles) — Admin only (route guard)
  getSettings: handle((req) => svc.getSettings(req)),
  updateCompanyPercent: handle((req) => svc.updateCompanyPercent(req, req.body || {})),
  updateUserPercent: handle((req) => svc.updateUserPercent(req, req.params.userId, req.body || {})),

  getManagerSettings: handle((req) => mgr.getManagerSettings(req)),
  updateManagerPercent: handle((req) => mgr.updateManagerPercent(req, req.body || {})),
  updateOneManagerPercent: handle((req) => mgr.updateOneManagerPercent(req, req.params.userId, req.body || {})),

  // Manager incentives (monthly) — incentives permission → all, manager → own
  listManagers: handle((req) => mgr.listManagerIncentives(req, req.query)),
  getManagerOne: handle((req) => mgr.getManagerIncentive(req, req.params.id)),
  changeManagerStatus: handle((req) => mgr.changeManagerStatus(req, req.params.id, req.body || {})),
  changeManagerInvoicePercent: handle((req) => mgr.changeInvoicePercent(req, req.params.id, req.params.invoiceId, req.body || {})),
  updateManagerPayment: handle((req) => mgr.updateManagerPayment(req, req.params.id, req.body || {})),

  // Reading — scoped (all / team / own)
  list: handle((req) => svc.listIncentives(req, req.query)),
  exportRows: handle((req) => svc.exportIncentives(req, req.query)),
  potential: handle((req) => svc.getPotential(req)),
  insights: handle((req) => svc.getInsights(req, req.query)),
  analysis: handle((req) => svc.getAnalysis(req, req.query)),
  summary: handle((req) => svc.getSummary(req)),
  invoiceMap: handle((req) => svc.invoiceIncentiveMap(req)),
  byInvoice: handle((req) => svc.incentivesForInvoice(req, req.params.invoiceId)),
  getOne: handle((req) => svc.getIncentive(req, req.params.id)),

  // Managing — "incentives" permission (checked in the service)
  bulkPay: handle((req) => svc.bulkPay(req, req.body || {})),
  changeStatus: handle((req) => svc.changeStatus(req, req.params.id, req.body || {})),
  updatePayment: handle((req) => svc.updatePayment(req, req.params.id, req.body || {})),
  editAmount: handle((req) => svc.editAmount(req, req.params.id, req.body || {})),
};
