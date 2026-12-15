import express from "express";
import { protect, adminCreateOnly } from "../middlewares/auth.middleware.js";
import checkPlanFeature from "../middlewares/checkPlanFeature.js";
import incentiveController from "../controllers/incentive.controller.js";

/**
 * Sales Incentives module (/incentives).
 *
 * Built on invoices, so it follows the tenant's "invoices" plan feature.
 * No role permission is needed just to read: the service scopes every read
 * (incentives permission → all, team manager → team, others → own).
 * Changing anything needs the "incentives" permission (checked in the
 * service); the % settings are Admin only.
 */
const router = express.Router();

router.use(checkPlanFeature("invoices"));
router.use(protect);

// % settings (Users & Roles) — Admin only
router.get("/settings", adminCreateOnly, incentiveController.getSettings);
router.put("/settings/company", adminCreateOnly, incentiveController.updateCompanyPercent);
router.put("/settings/users/:userId", adminCreateOnly, incentiveController.updateUserPercent);

// Reading (scoped)
router.get("/", incentiveController.list);
router.get("/export", incentiveController.exportRows);
router.get("/potential", incentiveController.potential);
router.get("/insights", incentiveController.insights);
router.get("/analysis", incentiveController.analysis);
router.get("/summary", incentiveController.summary);
router.get("/invoice-map", incentiveController.invoiceMap);
router.get("/invoice/:invoiceId", incentiveController.byInvoice);
router.get("/:id", incentiveController.getOne);

// Managing (incentives permission)
router.patch("/bulk/pay", incentiveController.bulkPay);
router.patch("/:id/status", incentiveController.changeStatus);
router.patch("/:id/payment", incentiveController.updatePayment);
router.patch("/:id/amount", incentiveController.editAmount);

export default router;
