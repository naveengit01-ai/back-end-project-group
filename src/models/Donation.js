const mongoose = require("mongoose");

/**
 * Item donation lifecycle (Swiggy-style):
 *
 *   not_picked  -> donor created the request, waiting for a rider
 *   picked      -> a rider accepted the request and is heading to the donor
 *   collected   -> rider verified the donor OTP and has the items
 *   delivered   -> rider handed the items to the destination
 *   cancelled   -> donor cancelled before a rider collected the items
 *
 * "picked" keeps its historical name so existing records and reports work.
 */
const DONATION_STATUSES = [
  "not_picked",
  "picked",
  "collected",
  "delivered",
  "cancelled",
];

const ACTIVE_STATUSES = ["not_picked", "picked", "collected"];
const RIDER_ACTIVE_STATUSES = ["picked", "collected"];

const pointSchema = new mongoose.Schema(
  {
    lat: { type: Number, min: -90, max: 90 },
    lng: { type: Number, min: -180, max: 180 },
  },
  { _id: false }
);

const riderLocationSchema = new mongoose.Schema(
  {
    lat: { type: Number, min: -90, max: 90 },
    lng: { type: Number, min: -180, max: 180 },
    heading: { type: Number, default: null },
    speed: { type: Number, default: null },
    accuracy: { type: Number, default: null },
    updated_at: { type: Date, default: null },
  },
  { _id: false }
);

// Photo + GPS proof captured by the rider at the destination.
const deliveryProofSchema = new mongoose.Schema(
  {
    photo_url: { type: String, trim: true },
    photo_file_id: { type: String, trim: true, select: false },
    lat: { type: Number, min: -90, max: 90 },
    lng: { type: Number, min: -180, max: 180 },
    accuracy_m: { type: Number, default: null },
    captured_at: { type: Date },
    distance_to_destination_m: { type: Number, default: null },
    gps_verified: { type: Boolean, default: false },
    rider_lat: { type: Number, min: -90, max: 90, default: null },
    rider_lng: { type: Number, min: -180, max: 180, default: null },
    rider_distance_m: { type: Number, default: null },
    rider_location_verified: { type: Boolean, default: null },
    stamp_read: { type: Boolean, default: false },
    stamp_lat: { type: Number, default: null },
    stamp_lng: { type: Number, default: null },
    stamp_matches: { type: Boolean, default: null },
    ai_checked: { type: Boolean, default: false },
    ai_verified: { type: Boolean, default: null },
    ai_confidence: { type: Number, default: null },
    ai_summary: { type: String, trim: true, maxlength: 500, default: "" },
    ai_model: { type: String, trim: true, default: "" },
    needs_review: { type: Boolean, default: false },
    verified: { type: Boolean, default: false },
  },
  { _id: false }
);

const destinationSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, maxlength: 200 },
    address: { type: String, trim: true, maxlength: 500 },
    type: { type: String, trim: true, maxlength: 40 },
    lat: { type: Number, min: -90, max: 90 },
    lng: { type: Number, min: -180, max: 180 },
  },
  { _id: false }
);

const donationSchema = new mongoose.Schema(
  {
    // ---------- Donor ----------
    donor_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    donor_email: { type: String, required: true, lowercase: true, trim: true, index: true },
    donor_name: { type: String, required: true, trim: true },
    donor_phone: { type: String, default: "", trim: true },

    // ---------- Items ----------
    item_type: {
      type: String,
      enum: ["food", "clothes", "other"],
      required: true,
    },
    item_name: { type: String, required: true, trim: true, maxlength: 200 },
    quantity: { type: Number, required: true, min: 1, max: 100000 },
    price_type: { type: String, enum: ["free", "paid"], required: true },
    price_amount: { type: Number, default: 0, min: 0 },
    remarks: { type: String, trim: true, maxlength: 1000 },

    // ---------- Pickup ----------
    pickup_location: { type: String, required: true, trim: true, maxlength: 500 },
    pickup_coords: { type: pointSchema, default: undefined },

    // ---------- Rider ----------
    rider_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    rider_email: { type: String, default: null, lowercase: true, trim: true, index: true },
    rider_name: { type: String, default: "" },
    rider_phone: { type: String, default: "" },
    rider_location: { type: riderLocationSchema, default: undefined },

    delivery_destination: { type: destinationSchema, default: undefined },
    // Place the donor asked for (orphanage, old-age home...). When set, it
    // becomes the delivery destination as soon as the rider collects the items.
    preferred_destination: { type: destinationSchema, default: undefined },
    delivery_proof: { type: deliveryProofSchema, default: undefined },

    // ---------- Status ----------
    donation_status: {
      type: String,
      enum: DONATION_STATUSES,
      default: "not_picked",
      index: true,
    },
    status_history: [
      {
        _id: false,
        status: { type: String, enum: DONATION_STATUSES },
        at: { type: Date, default: Date.now },
        note: { type: String, default: "" },
      },
    ],

    picked_at: Date,
    collected_at: Date,
    delivered_at: Date,
    cancelled_at: Date,
    cancel_reason: { type: String, default: "" },
    cancelled_by: { type: String, enum: ["donor", "rider", "admin", ""], default: "" },

    // Rider's report when they refused the items at pickup (e.g. spoiled food).
    rider_report: {
      type: new mongoose.Schema(
        {
          reason: { type: String, trim: true, maxlength: 40 },
          message: { type: String, trim: true, maxlength: 300, default: "" },
          rider_id: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
          rider_name: { type: String, trim: true, default: "" },
          reported_at: { type: Date },
        },
        { _id: false }
      ),
      default: undefined,
    },

    // Copied onto a donor's next donation so riders see the earlier report.
    donor_warning: {
      type: new mongoose.Schema(
        {
          reason: { type: String, trim: true },
          message: { type: String, trim: true, default: "" },
          reported_at: { type: Date },
          previous_item: { type: String, trim: true, default: "" },
          same_item: { type: Boolean, default: false },
          reports_count: { type: Number, default: 1 },
        },
        { _id: false }
      ),
      default: undefined,
    },

    // ---------- Pickup OTP (shown to donor, verified by rider) ----------
    otp: { type: String, select: false },
    otp_expiry: { type: Date, select: false },
    otp_attempts: { type: Number, default: 0, select: false },

    is_verified: { type: Boolean, default: false },
    rejection_reason: String,
  },
  { timestamps: true }
);

donationSchema.index({ donation_status: 1, createdAt: -1 });
donationSchema.index({ rider_id: 1, donation_status: 1 });
donationSchema.index({ donor_id: 1, donation_status: 1 });

donationSchema.methods.pushStatus = function pushStatus(status, note = "") {
  this.donation_status = status;
  this.status_history = this.status_history || [];
  this.status_history.push({ status, at: new Date(), note });
};

const Donation =
  mongoose.models.Donation || mongoose.model("Donation", donationSchema);

module.exports = Donation;
module.exports.DONATION_STATUSES = DONATION_STATUSES;
module.exports.ACTIVE_STATUSES = ACTIVE_STATUSES;
module.exports.RIDER_ACTIVE_STATUSES = RIDER_ACTIVE_STATUSES;
