import mongoose from "mongoose";

// One document per tenant: how incoming / bulk-imported leads and deals are
// auto-assigned (Settings → Lead Assignment, Admin only). Manual creation
// never uses this — see services/leadAssignment.js.
const assignmentConfigSchema = new mongoose.Schema(
  {
    // Users the Admin picked to receive leads, in rotation order. Empty =
    // default round robin across every active "Sales" user. Inactive users
    // may stay in the list — the rotation skips them until they're active
    // again (unless every picked user is inactive, then they still get them).
    assignees: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    // Last user the rotation picked — lets the next lead/deal go to the next
    // person even when manual leads/deals were created in between.
    lastLeadAssignee: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    lastDealAssignee: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

export default assignmentConfigSchema;
