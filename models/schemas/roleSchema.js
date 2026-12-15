import mongoose from "mongoose";

const permissionsSchema = new mongoose.Schema(
  {
    dashboard:           { type: Boolean, default: false },
    leads:               { type: Boolean, default: false },
    create_lead:         { type: Boolean, default: false },
    deals_all:           { type: Boolean, default: false },
    create_deal:         { type: Boolean, default: false },
    deals_pipeline:      { type: Boolean, default: false },
    invoices:            { type: Boolean, default: false },
    // Separate from `invoices` (view/manage) — lets Admin grant invoice
    // creation to any role (Sales, Finance, ...) instead of hardcoding names.
    create_invoice:      { type: Boolean, default: false },
    // See every invoice / every deal (read-only for deals) like Admin does,
    // instead of only the ones assigned to or created by the user — e.g. for
    // a Finance role that manages billing across all reps.
    invoices_view_all:   { type: Boolean, default: false },
    deals_view_all:      { type: Boolean, default: false },
    proposal:            { type: Boolean, default: false },
    // Independent permission for the Document module (deals-document /
    // lead-document pages) — previously had no dedicated key at all and was
    // just implicitly available to anyone with deals_all/deals_pipeline/leads.
    // Defaults true so existing roles (which already had that implicit
    // access) don't silently lose it now that it's a real, separate toggle.
    documents:           { type: Boolean, default: true },
    activities:          { type: Boolean, default: false },
    activities_calendar: { type: Boolean, default: false },
    activities_list:     { type: Boolean, default: false },
    users_roles:         { type: Boolean, default: false },
    admin_access:        { type: Boolean, default: false },
    email_chat:          { type: Boolean, default: false },
    email_campaigns:     { type: Boolean, default: false },
    whatsapp_chat:       { type: Boolean, default: false },
    reports:             { type: Boolean, default: false },
    settings:            { type: Boolean, default: false },
    streak_leaderboard:  { type: Boolean, default: false },
    assigned_tasks:      { type: Boolean, default: true },
    task_management:     { type: Boolean, default: false },
    target_management:   { type: Boolean, default: false },
    my_targets:          { type: Boolean, default: true },
    meetings:            { type: Boolean, default: false },
    schedule_view:       { type: Boolean, default: true },
    deal_analysis:       { type: Boolean, default: true },
    won_analysis:        { type: Boolean, default: true },
    loss_analysis:       { type: Boolean, default: true },
    messages:            { type: Boolean, default: true },
    assets:              { type: Boolean, default: false },
    // Separate from `assets` on purpose — categories are shared, tenant-wide
    // structure (every asset's field layout), not personal data like an
    // individual asset is. A tenant decides per-role whether someone who can
    // use assets can also define/rename/delete the categories everyone
    // shares — not every tenant wants that tied to the literal Admin role.
    assets_manage_categories: { type: Boolean, default: false },
    products_services:        { type: Boolean, default: true },
    manage_catalog_categories:{ type: Boolean, default: false },
    // Team Manager — users with this role supervise the users who "report
    // to" them (userSchema.reportsTo): they see and work on their team's
    // leads/deals instead of having their own. A permission, not a fixed role
    // name, so "Sales Manager", "Finance Manager", ... all work the same way.
    // See services/team.service.js.
    team_manager:             { type: Boolean, default: false },
    // Sales Incentives module — see every incentive + analysis, change stages,
    // record payouts, edit % / amount. Admin always has it; typically given
    // to Finance. Without it, Sales users still see their own (read-only)
    // and team managers their team's (read-only).
    incentives:               { type: Boolean, default: false },
  },
  { _id: false }
);

const roleSchema = new mongoose.Schema(
  {
    name:        { type: String, required: true, unique: true, trim: true },
    description: { type: String, trim: true },
    permissions: { type: permissionsSchema, default: () => ({}) },
  },
  { timestamps: true }
);

export default roleSchema;
