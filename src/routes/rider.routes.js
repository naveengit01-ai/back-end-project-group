const express = require("express");
const Donation = require("../models/Donation");
const { HttpError, asyncHandler } = require("../utils/httpError");
const { isObjectId, readCoords, clampString, isValidCoordinate } = require("../utils/validators");
const { safeEqual } = require("../utils/security");
const { distanceKm } = require("../utils/geo");
const { trySendEmail, templates } = require("../services/email");
const { donationView, fullName } = require("../services/serializers");
const {
  riderFilter,
  findActiveRideForRider,
  broadcastDonation,
  recordRiderLocation,
} = require("../services/tracking");
const { requireUser } = require("../middleware/auth");
const { limits } = require("../middleware/security");

const router = express.Router();
const riderOnly = requireUser("rider");

const OTP_MAX_ATTEMPTS = 5;

function readRiderPosition(req) {
  const source = { ...req.query, ...req.body };
  const coords = readCoords(source);
  if (coords) return coords;

  const last = req.user.rider_location;
  return last && isValidCoordinate(last.lat, last.lng) ? { lat: last.lat, lng: last.lng } : null;
}

// ------------------------------------------------------------------
// Available pickups (nearest first when the rider shares a location)
// ------------------------------------------------------------------
const availablePickups = asyncHandler(async (req, res) => {
  const donations = await Donation.find({ donation_status: "not_picked" })
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();

  const position = readRiderPosition(req);

  let list = donations.map((d) => {
    const view = donationView(d, "rider");
    if (position && d.pickup_coords?.lat != null) {
      view.distance_km = Number(
        distanceKm(position.lat, position.lng, d.pickup_coords.lat, d.pickup_coords.lng).toFixed(2)
      );
    }
    return view;
  });

  if (position) {
    list = list.sort((a, b) => (a.distance_km ?? Infinity) - (b.distance_km ?? Infinity));
  }

  const active = await findActiveRideForRider(req.user);

  res.json({
    status: "success",
    donations: list,
    active_ride_id: active ? String(active._id) : null,
  });
});

router.get("/rider/available-pickups", riderOnly, availablePickups);
router.post("/rider/available-pickups", riderOnly, availablePickups);

// ------------------------------------------------------------------
// Accept a pickup (atomic, one active ride per rider)
// ------------------------------------------------------------------
router.post(
  "/rider/pickup",
  riderOnly,
  asyncHandler(async (req, res) => {
    const { donation_id } = req.body;
    if (!isObjectId(String(donation_id || ""))) throw new HttpError(400, "Invalid donation ID.");

    const rider = req.user;
    const active = await findActiveRideForRider(rider);
    if (active && String(active._id) !== String(donation_id)) {
      throw new HttpError(409, "Finish your current ride before accepting another.", {
        status: "active_ride_exists",
        donation_id: String(active._id),
      });
    }
    if (active) {
      return res.json({ status: "pickup_locked", donation: donationView(active, "rider") });
    }

    const now = new Date();
    const position = readRiderPosition(req);

    const donation = await Donation.findOneAndUpdate(
      { _id: donation_id, donation_status: "not_picked" },
      {
        $set: {
          donation_status: "picked",
          rider_id: rider._id,
          rider_email: rider.email,
          rider_name: fullName(rider) || "DWJD Rider",
          rider_phone: rider.phone || "",
          picked_at: now,
          ...(position ? { rider_location: { ...position, updated_at: now } } : {}),
        },
        $push: { status_history: { status: "picked", at: now, note: "Rider accepted" } },
      },
      { returnDocument: "after" }
    );

    if (!donation) {
      throw new HttpError(409, "Another rider already accepted this pickup.", { status: "already_taken" });
    }

    trySendEmail({ to: donation.donor_email, ...templates.donationAccepted(donation) });
    broadcastDonation(donation);

    res.json({ status: "pickup_locked", message: "Pickup accepted. Head to the donor.", donation: donationView(donation, "rider") });
  })
);

// ------------------------------------------------------------------
// Release an accepted pickup back to the pool (before collection)
// ------------------------------------------------------------------
router.post(
  "/rider/reject-pickup",
  riderOnly,
  asyncHandler(async (req, res) => {
    const { donation_id } = req.body;
    if (!isObjectId(String(donation_id || ""))) throw new HttpError(400, "Invalid donation ID.");

    const reason = clampString(req.body.reason, 300) || "Released by rider";

    const donation = await Donation.findOneAndUpdate(
      { _id: donation_id, ...riderFilter(req.user), donation_status: "picked" },
      {
        $set: { donation_status: "not_picked", rider_id: null, rider_email: null, rider_name: "", rider_phone: "" },
        $unset: { rider_location: "", picked_at: "" },
        $push: { status_history: { status: "not_picked", at: new Date(), note: reason } },
      },
      { returnDocument: "after" }
    );

    if (donation) broadcastDonation(donation);

    // Rejecting an unassigned request simply hides it for this rider.
    res.json({ status: "pickup_rejected", message: "Pickup released." });
  })
);

// ------------------------------------------------------------------
// Verify donor's pickup code -> items collected
// ------------------------------------------------------------------
router.post(
  "/verify-donate-otp",
  limits.otp,
  riderOnly,
  asyncHandler(async (req, res) => {
    const { donation_id } = req.body;
    const otp = String(req.body.otp || "").trim();

    if (!isObjectId(String(donation_id || "")) || !/^\d{6}$/.test(otp)) {
      throw new HttpError(400, "Enter the 6-digit pickup code.", { status: "invalid_otp" });
    }

    const donation = await Donation.findOne({
      _id: donation_id,
      ...riderFilter(req.user),
      donation_status: "picked",
    }).select("+otp +otp_attempts");

    if (!donation) throw new HttpError(404, "Accept this pickup before verifying it.", { status: "not_found" });

    if ((donation.otp_attempts || 0) >= OTP_MAX_ATTEMPTS) {
      throw new HttpError(429, "Too many wrong codes. Ask the donor to resend a new code.", { status: "otp_locked" });
    }

    if (!donation.otp || !safeEqual(donation.otp, otp)) {
      donation.otp_attempts = (donation.otp_attempts || 0) + 1;
      await donation.save();
      throw new HttpError(400, `Incorrect code. ${OTP_MAX_ATTEMPTS - donation.otp_attempts} attempt(s) left.`, {
        status: "invalid_otp",
      });
    }

    donation.otp = undefined;
    donation.otp_attempts = 0;
    donation.is_verified = true;
    donation.collected_at = new Date();
    donation.pushStatus("collected", "Pickup code verified");
    await donation.save();

    broadcastDonation(donation);

    res.json({
      status: "donation_verified_and_picked",
      message: "Items collected. Choose a destination and deliver.",
      donation: donationView(donation, "rider"),
    });
  })
);

// ------------------------------------------------------------------
// Set the delivery destination (orphanage, old-age home, etc.)
// ------------------------------------------------------------------
router.post(
  "/rider/destination",
  riderOnly,
  asyncHandler(async (req, res) => {
    const { donation_id } = req.body;
    if (!isObjectId(String(donation_id || ""))) throw new HttpError(400, "Invalid donation ID.");

    const coords = readCoords(req.body);
    if (!coords) throw new HttpError(400, "Destination coordinates are required.");

    const name = clampString(req.body.name, 200);
    if (!name) throw new HttpError(400, "Destination name is required.");

    const donation = await Donation.findOneAndUpdate(
      { _id: donation_id, ...riderFilter(req.user), donation_status: { $in: ["picked", "collected"] } },
      {
        $set: {
          delivery_destination: {
            name,
            address: clampString(req.body.address, 500),
            type: clampString(req.body.type, 40),
            ...coords,
          },
        },
      },
      { returnDocument: "after" }
    );

    if (!donation) throw new HttpError(404, "Active ride not found.");

    broadcastDonation(donation);
    res.json({ status: "success", message: "Destination set.", donation: donationView(donation, "rider") });
  })
);

// ------------------------------------------------------------------
// Mark delivered
// ------------------------------------------------------------------
router.post(
  "/rider/mark-delivered",
  riderOnly,
  asyncHandler(async (req, res) => {
    const { donation_id } = req.body;
    if (!isObjectId(String(donation_id || ""))) throw new HttpError(400, "Invalid donation ID.");

    const now = new Date();
    const donation = await Donation.findOneAndUpdate(
      { _id: donation_id, ...riderFilter(req.user), donation_status: "collected" },
      {
        $set: { donation_status: "delivered", delivered_at: now },
        $push: { status_history: { status: "delivered", at: now, note: "Delivered" } },
      },
      { returnDocument: "after" }
    );

    if (!donation) {
      throw new HttpError(409, "Collect the items (verify the pickup code) before marking delivered.", {
        status: "not_collected",
      });
    }

    trySendEmail({ to: donation.donor_email, ...templates.donationDelivered(donation) });
    broadcastDonation(donation);

    res.json({ status: "delivered_success", message: "Delivery completed. Great job! 🎉", donation: donationView(donation, "rider") });
  })
);

// ------------------------------------------------------------------
// Rider's rides
// ------------------------------------------------------------------
const myRides = asyncHandler(async (req, res) => {
  const rides = await Donation.find(riderFilter(req.user)).sort({ updatedAt: -1 }).limit(200).lean();
  const list = rides.map((d) => donationView(d, "rider"));

  const delivered = list.filter((r) => r.donation_status === "delivered");
  res.json({
    status: "success",
    rides: list,
    stats: {
      total: list.length,
      delivered: delivered.length,
      active: list.filter((r) => ["picked", "collected"].includes(r.donation_status)).length,
      items_delivered: delivered.reduce((sum, r) => sum + (Number(r.quantity) || 0), 0),
    },
  });
});

router.get("/rider/my-rides", riderOnly, myRides);
router.post("/rider/my-rides", riderOnly, myRides);

router.get(
  "/rider/active-ride",
  riderOnly,
  asyncHandler(async (req, res) => {
    const ride = await findActiveRideForRider(req.user);
    res.json({ status: "success", ride: ride ? donationView(ride, "rider") : null });
  })
);

// ------------------------------------------------------------------
// Live GPS (REST fallback for the socket channel)
// ------------------------------------------------------------------
router.post(
  "/rider/location",
  limits.location,
  riderOnly,
  asyncHandler(async (req, res) => {
    const result = await recordRiderLocation(req.user, req.body);
    res.json({ status: "success", donation_id: result?.donationId || null });
  })
);

module.exports = router;
