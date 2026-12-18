import express from "express";
import indexControllers from "../controllers/index.controllers.js";
import { protect, adminOrAssigned, adminOnly, adminCreateOnly, adminOrSales, requirePermission, salesLikeOrPermission, adminSalesOrManager, blockManagers } from "../middlewares/auth.middleware.js";
import leadTableColumnsController from "../controllers/leadTableColumns.controller.js";
import upload from "../middlewares/upload.js";
import checkPlanFeature from "../middlewares/checkPlanFeature.js";
// Import / export: not for sales persons or team managers
import { dataToolsOnly } from "../services/dataTools.service.js";

const router = express.Router();

// Apply protect middleware to all routes
router.use(protect);
router.use(checkPlanFeature("leads"));

//  SPECIFIC ROUTES FIRST (no :id parameters)
router.get("/getAllLead", indexControllers.leadsController.getLeads);
router.get("/recent", indexControllers.leadsController.getRecentLeads);
router.get("/pending", indexControllers.leadsController.getPendingLeads);
router.get("/missed-followups", indexControllers.leadsController.getMissedFollowUps);
router.get("/check-duplicate", indexControllers.leadsController.checkDuplicateLead);
router.get("/rejected", adminSalesOrManager, indexControllers.leadsController.getRejectedLeads);
router.post("/rejected/bulk-delete", adminOnly, indexControllers.leadsController.bulkDeleteRejectedLeads);
router.get("/trash", adminOnly, indexControllers.leadsController.getTrashLeads);
router.post("/trash/bulk-restore", adminOnly, indexControllers.leadsController.bulkRestoreLeads);
router.post("/trash/bulk-delete", adminOnly, indexControllers.leadsController.bulkDeleteTrashLeads);
// Attach / remove a team manager on selected leads (strict Admin only).
router.post("/bulk-manager", adminCreateOnly, indexControllers.leadsController.bulkSetLeadManager);

//  TABLE COLUMN LAYOUT (chosen by Admin on the Leads page, shown to all users)
router.get("/table-columns", leadTableColumnsController.getLeadTableColumns);
router.put("/table-columns", adminCreateOnly, leadTableColumnsController.updateLeadTableColumns);

//  IMPORT / EXPORT ROUTES
router.get("/export", dataToolsOnly, indexControllers.leadsController.exportLeads);
router.post("/bulk-import", adminOrSales, dataToolsOnly, indexControllers.leadsController.bulkImportLeads);

//  CREATE ROUTE
router.post(
  "/create",
  salesLikeOrPermission("create_lead"),
  upload.fields([{ name: "attachments", maxCount: 5 }, { name: "images", maxCount: 5 }]),
  indexControllers.leadsController.createLead
);

//  UPDATE/DELETE ROUTES (with :id but still specific paths)
router.put("/updateLead/:id", upload.fields([{ name: "attachments", maxCount: 5 }, { name: "images", maxCount: 5 }]), adminOrAssigned, indexControllers.leadsController.updateLead);
router.delete("/deleteLead/:id", blockManagers, adminOrAssigned, indexControllers.leadsController.deleteLead);

//  ACTION ROUTES (these have :id but are still specific action paths)(convert, show status, create follow-up)
router.patch("/:id/convert", adminOrAssigned, indexControllers.leadsController.convertLeadToDeal);
router.patch("/:id/status", adminOrAssigned, indexControllers.leadsController.updateLeadStatus);
router.patch("/:id/reject", adminSalesOrManager, adminOrAssigned, indexControllers.leadsController.rejectLead);
router.patch("/:id/trash", blockManagers, adminOrAssigned, indexControllers.leadsController.trashLead);
router.patch("/:id/restore", adminOnly, indexControllers.leadsController.restoreLead);
router.patch("/:id/followup", protect, adminOrAssigned, indexControllers.leadsController.updateFollowUpDate);
router.post("/:id/followup-notes", adminOrAssigned, upload.single("audio"), indexControllers.leadsController.addFollowUpNote);
router.patch("/:id/followup-notes/:noteId", adminOrAssigned, upload.single("audio"), indexControllers.leadsController.editFollowUpNote);
router.delete("/:id/followup-notes/:noteId", adminOrAssigned, indexControllers.leadsController.deleteFollowUpNote);
router.post("/:id/notes", adminOrAssigned, indexControllers.leadsController.addNote);
router.patch("/:id/notes/:noteId", adminOrAssigned, indexControllers.leadsController.editNote);
router.delete("/:id/notes/:noteId", adminOrAssigned, indexControllers.leadsController.deleteNote);
router.get("/:id/activity", adminOrAssigned, indexControllers.leadsController.getLeadActivityLog);
router.get("/:id/meetings", adminOrAssigned, requirePermission("meetings"), indexControllers.leadsController.getLeadMeetings);
router.get("/:id/emails", adminOrAssigned, requirePermission("email_campaigns"), indexControllers.leadsController.getLeadEmails);

//  GENERIC ROUTE WITH :id LAST (catch-all for /:id)
router.get("/getLead/:id", adminOrAssigned, indexControllers.leadsController.getLeadById);

export default router;