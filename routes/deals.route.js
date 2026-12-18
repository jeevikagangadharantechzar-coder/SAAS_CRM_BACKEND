import express from "express";
import indexControllers from "../controllers/index.controllers.js";
import {
  protect,
  adminOnly,
  adminOrSales,
  adminOrAssignedToDeal,
  requirePermission,
  salesLikeOrPermission,
  adminSalesOrManager,
  blockManagers,
} from "../middlewares/auth.middleware.js";
import upload from "../middlewares/upload.js";
import checkPlanFeature from "../middlewares/checkPlanFeature.js";
// Import / export: not for sales persons or team managers
import { dataToolsOnly } from "../services/dataTools.service.js";

const router = express.Router();

// All routes are protected
router.use(protect);
// Pipeline view is just a different frontend lens on the same deals API, so
// either "deals_all" or "deals_pipeline" being enabled is enough to pass here.
router.use(checkPlanFeature(["deals_all", "deals_pipeline"]));

// Convert lead → deal
router.post(
  "/fromLead/:leadId",
  indexControllers.dealsController.createDealFromLead
);

// Get all deals
router.get(
  "/getAll",
  indexControllers.dealsController.getAllDeals
);

// Import / Export routes — must stay above the generic "/:id" routes below
router.get("/export", dataToolsOnly, indexControllers.dealsController.exportDeals);
router.post("/bulk-import", adminOrSales, dataToolsOnly, indexControllers.dealsController.bulkImportDeals);
router.get("/check-duplicate", indexControllers.dealsController.checkDuplicateDeal);

// Rejected deals — dedicated list + bulk delete + reject action (specific
// routes, must come before the generic "/:id" routes below)
router.get("/rejected", adminSalesOrManager, indexControllers.dealsController.getRejectedDeals);
router.post("/rejected/bulk-delete", adminOnly, indexControllers.dealsController.bulkDeleteRejectedDeals);
router.get("/trash", adminOnly, indexControllers.dealsController.getTrashDeals);
router.post("/trash/bulk-restore", adminOnly, indexControllers.dealsController.bulkRestoreDeals);
router.post("/trash/bulk-delete", adminOnly, indexControllers.dealsController.bulkDeleteTrashDeals);
router.patch("/:id/reject", adminSalesOrManager, adminOrAssignedToDeal, indexControllers.dealsController.rejectDeal);
router.patch("/:id/trash", adminOnly, indexControllers.dealsController.trashDeal);
router.patch("/:id/restore", adminOnly, indexControllers.dealsController.restoreDeal);

// Get deal by ID
router.get(
  "/getAll/:id",
  adminOrAssignedToDeal,
  indexControllers.dealsController.getDealById
);

// Update deal stage
router.patch(
  "/:id/stage",
  adminOrAssignedToDeal,
  indexControllers.dealsController.updateStage
);

// Create manual deal
router.post(
  "/createManual",
  salesLikeOrPermission("create_deal"),
  upload.fields([{ name: "attachments", maxCount: 10 }, { name: "images", maxCount: 10 }]),
  indexControllers.dealsController.createManualDeal
);

//schedule the deal
router.post(
  "/schedule-followup/:id",
  adminOrAssignedToDeal,
  indexControllers.dealsController.scheduleFollowUp
);


// Update deal
router.patch(
  "/update-deal/:id",
  adminOrAssignedToDeal,
  upload.fields([{ name: "attachments", maxCount: 10 }, { name: "images", maxCount: 10 }]),
  indexControllers.dealsController.updateDeal
);

// Edit Follow-up Time
router.patch(
  "/edit-followup-time/:id",
  adminOrAssignedToDeal,
  indexControllers.dealsController.editFollowUpTime
);

// Complete follow-up
router.post(
  "/:id/complete-followup",
  adminOrAssignedToDeal,
  indexControllers.dealsController.completeFollowUp
);

// Delete deal
router.delete(
  "/delete-deal/:id",
  blockManagers,
  adminOrAssignedToDeal,
  indexControllers.dealsController.deleteDeal
);

// Bulk delete deals
router.delete(
  "/bulk-delete",
  protect,
  blockManagers,
  indexControllers.dealsController.bulkDeleteDeals
);

// Add this:
router.get(
  "/:id",
  adminOrAssignedToDeal,
  indexControllers.dealsController.getDealById
);
router.get("/pending", indexControllers.dealsController.pendingDeals);
router.get("/:id", adminOrAssignedToDeal, indexControllers.dealsController.getDealById);

// Deal Details page — one tab per route, each a live read against its own
// module's collection (Proposal/Invoice/Meeting/MassEmail/Task/Target), so
// nothing here can ever fall out of sync with those modules.
router.get("/:id/activity",   adminOrAssignedToDeal, indexControllers.dealDetailController.getActivityLog);
router.get("/:id/notes",      adminOrAssignedToDeal, indexControllers.dealDetailController.getNotes);
router.post("/:id/notes",     adminOrAssignedToDeal, indexControllers.dealDetailController.addNote);
router.get("/:id/highlights", adminOrAssignedToDeal, indexControllers.dealDetailController.getHighlights);
router.get("/:id/proposals",  adminOrAssignedToDeal, requirePermission("proposal"), indexControllers.dealDetailController.getDealProposals);
router.get("/:id/invoices",   adminOrAssignedToDeal, requirePermission("invoices"), indexControllers.dealDetailController.getDealInvoices);
router.get("/:id/meetings",   adminOrAssignedToDeal, requirePermission("meetings"), indexControllers.dealDetailController.getDealMeetings);
router.get("/:id/emails",     adminOrAssignedToDeal, requirePermission("email_campaigns"), indexControllers.dealDetailController.getDealEmails);
router.get("/:id/score",      adminOrAssignedToDeal, indexControllers.dealDetailController.getDealScore);

export default router;
