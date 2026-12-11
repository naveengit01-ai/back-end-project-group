
const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    // ========================================
    // BASIC USER INFORMATION
    // ========================================

    username: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      minlength: 6,
    },

    first_name: {
      type: String,
      required: true,
      trim: true,
    },

    last_name: {
      type: String,
      required: true,
      trim: true,
    },

    phone: {
      type: String,
      default: undefined,
      trim: true,
    },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },

    // ========================================
    // USER ROLE
    // ========================================

    user_type: {
      type: String,
      enum: ["user", "rider"],
      required: true,
    },

    // ========================================
    // AUTHENTICATION PROVIDER
    // ========================================

    auth_provider: {
      type: String,
      enum: ["local", "google"],
      default: "local",
      required: true,
    },

    google_id: {
      type: String,
      default: undefined,
    },

    password: {
      type: String,
      default: null,
      select: false,
      required: function () {
        return this.auth_provider === "local";
      },
    },

    // ========================================
    // PROFILE INFORMATION
    // ========================================

    profile_image: {
      type: String,
      default: "",
    },

    // ========================================
    // EMAIL VERIFICATION
    // ========================================

    is_verified: {
      type: Boolean,
      default: false,
    },

    // Stores an HMAC of the signup OTP, never the raw code.
    otp: {
      type: String,
      default: null,
      select: false,
    },

    otp_expiry: {
      type: Date,
      default: null,
      select: false,
    },

    otp_attempts: {
      type: Number,
      default: 0,
      select: false,
    },

    otp_last_sent_at: {
      type: Date,
      default: null,
      select: false,
    },

    is_active: {
      type: Boolean,
      default: true,
    },

    // Last known rider position (updated during active rides).
    rider_location: {
      lat: { type: Number, default: undefined },
      lng: { type: Number, default: undefined },
      updated_at: { type: Date, default: undefined },
    },

    last_login_at: {
      type: Date,
      default: null,
    },

    // ========================================
    // FORGOT PASSWORD / RESET PASSWORD
    // ========================================

    reset_password_otp_hash: {
      type: String,
      default: null,
      select: false,
    },

    reset_password_otp_expiry: {
      type: Date,
      default: null,
    },

    reset_password_attempts: {
      type: Number,
      default: 0,
      min: 0,
    },

    reset_password_last_sent_at: {
      type: Date,
      default: null,
    },

    // ========================================
    // RIDER APPROVAL
    // ========================================

   is_rider_approved: {
  type: Boolean,
  default: false,
},

// ========================================
// JWT SESSION VERSION
// ========================================

token_version: {
  type: Number,
  default: 0,
  min: 0,
},
  },
  {
    timestamps: true,
  }
);

// ========================================
// DATABASE INDEXES
// ========================================

// username and email are unique via the field definitions above.

// Unique phone, but allow multiple missing values
userSchema.index(
  { phone: 1 },
  {
    unique: true,
    sparse: true,
  }
);

// Unique Google ID only when it is a string
userSchema.index(
  { google_id: 1 },
  {
    unique: true,
    partialFilterExpression: {
      google_id: { $type: "string" },
    },
  }
);

// ========================================
// EXPORT MODEL
// ========================================

module.exports =
  mongoose.models.User ||
  mongoose.model("User", userSchema);