import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    firstName: { type: String, required: true },
    lastName:  { type: String, required: true },

    email: {
      type: String,
      lowercase: true,
      trim: true,
    },

    password: {
      type: String,
      required: true,
      minlength: 6,
    },

    mobileNumber: String,

    role: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Role",
      required: true,
    },

    status: {
      type: String,
      enum: ["Active", "Inactive"],
      default: "Active",
    },

    // The user's manager (a user whose role has the `team_manager`
    // permission). One manager per user, one level only: Admins and managers
    // never report to anyone. Set by the Admin in Users & Roles — see
    // services/team.service.js.
    reportsTo: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },

    gender: {
      type: String,
      enum: ["Male", "Female", "Other"],
      default: "Other",
    },

    loginHistory: {
      type: [
        {
          login:  { type: Date },
          logout: { type: Date },
        },
      ],
      default: [],
    },

    address: String,

    // Optional — not every user wants to share it.
    dateOfBirth: { type: Date, default: null },

    profileImage: String,
    currency:     { type: String, default: "USD", trim: true },

    resetPasswordToken:  String,
    resetPasswordExpire: Date,
    tokenVersion:        { type: Number, default: 0 },

    // Denormalized fast-path flags for the first-login consent gate — the
    // UserAgreement collection (models/schemas/userAgreementSchema.js) is the
    // append-only audit trail; these just avoid an extra query on every login.
    privacyPolicyAcceptedAt: { type: Date, default: null },
    termsAcceptedAt:         { type: Date, default: null },

    googleAuth: {
      accessToken:  { type: String },
      refreshToken: { type: String },
      expiryDate:   { type: Number },
      scope:        { type: String },
      connected:    { type: Boolean, default: false },
      connectedAt:  { type: Date },
    },

    mfaSecret: { type: String },
    isMfaEnabled: { type: Boolean, default: false },
  },
  { timestamps: true }
);


export default userSchema;
