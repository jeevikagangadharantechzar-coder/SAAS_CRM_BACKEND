import mongoose from "mongoose";

/**
 * Incentive % settings (one document per tenant) — managed by the Admin in
 * Users & Roles.
 *
 *   companyPercent: the company-wide default.
 *   users[]: per Sales user. `custom: false` → follows companyPercent
 *            (percent is kept in sync); `custom: true` → their own percent.
 *   A Sales user with no row yet simply follows the company %.
 *
 *   managerPercent: what team managers get from their team's paid invoices.
 *   managers[]: only managers with their own % have a row.
 */
const ObjectId = mongoose.Schema.Types.ObjectId;

const userPercentSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: "User", required: true },
    percent: { type: Number, min: 0, max: 100, default: 0 },
    custom: { type: Boolean, default: false },
    updatedBy: { type: ObjectId, ref: "User" },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const managerPercentSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: "User", required: true },
    percent: { type: Number, min: 0, max: 100, default: 0 },
  },
  { _id: false }
);

const settingHistorySchema = new mongoose.Schema(
  {
    action: { type: String, enum: ["company_percent", "user_percent", "user_reset", "manager_percent", "manager_own_percent", "manager_reset"], required: true },
    applyTo: { type: String }, // all | following | selected (company_percent only)
    user: { type: ObjectId, ref: "User" },
    users: [{ type: ObjectId, ref: "User" }],
    from: Number,
    to: Number,
    by: { type: ObjectId, ref: "User" },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const incentiveSettingSchema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    companyPercent: { type: Number, min: 0, max: 100, default: 0 },
    users: [userPercentSchema],
    managerPercent: { type: Number, min: 0, max: 100, default: 0 },
    managers: [managerPercentSchema],
    history: [settingHistorySchema],
    updatedBy: { type: ObjectId, ref: "User" },
  },
  { timestamps: true }
);

export default incentiveSettingSchema;
