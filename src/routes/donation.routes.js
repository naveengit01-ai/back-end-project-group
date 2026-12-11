const express = require("express");
const Donation = require("../models/Donation");
const User = require("../models/User");
const { distanceKm } = require("../utils/geo");
const { HttpError, asyncHandler } = require("../utils/httpError");
const { isObjectId, readCoords, clampString, toNumber } = require("../utils/validators");
const { generateOtp } = require("../utils/security");
const { trySendEmail, templates } = require("../services/email");
const { donationView } = require("../services/serializers");
const {
  donorFilter,
  riderFilter,
  findActiveDonationForDonor,
  broadcastDonation,
} = require("../services/tracking");
const { requireUser } = require("../middleware/auth");
const { limits } = require("../middleware/security");

const router = express.Router();

const ITEM_TYPES = ["food", "clothes", "other"];
const PLACE_TYPES = ["orphanage", "oldage", "other"];
// Riders choose from places within 20-25 km, so the donor gets the same range
// (with a little slack for GPS drift between choosing and submitting).
const PREFERRED_DESTINATION_MAX_KM = 30;

/** The place the donor picked, or undefined for "let the rider choose". */
function readPreferredDestination(raw, pickupCoords) {
  if (!raw || typeof raw !== "object") return undefined;

  const coords = readCoords({ lat: raw.lat, lng: raw.lng ?? raw.lon });
  const name = clampString(raw.name, 200);
  if (!coords || !name) throw new HttpError(400, "Please choose a valid destination, or let the rider choose.");

  if (pickupCoords && distanceKm(pickupCoords.lat, pickupCoords.lng, coords.lat, coords.lng) > PREFERRED_DESTINATION_MAX_KM) {
    throw new HttpError(400, `Choose a place within ${PREFERRED_DESTINATION_MAX_KM - 5} km of the pickup location.`);
  }

  return {
    name,
    address: clampString(raw.address, 500),
    type: PLACE_TYPES.includes(raw.type) ? raw.type : "other",
    ...coords,
  };
}
const DONOR_WARNING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// ------------------------------------------------------------------
// POST /donate  - create an item donation (one active at a time)
// ------------------------------------------------------------------
router.post(
  "/donate",
  requireUser("user"),
  asyncHandler(async (req, res) => {
    const user = req.user;
    const { item_type, item_name, quantity, price_type, price_amount, pickup_location, remarks } = req.body;

    const active = await findActiveDonationForDonor(user);
    if (active) {
      throw new HttpError(
        409,
        "You already have a donation in progress. You can donate again once it is delivered.",
        { status: "active_donation_exists", donation_id: String(active._id) }
      );
    }

    if (!ITEM_TYPES.includes(item_type)) throw new HttpError(400, "Please choose a valid item type.");

    const name = clampString(item_name, 200);
    if (!name) throw new HttpError(400, "Please describe the items you are donating.");

    const qty = toNumber(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 100000) {
      throw new HttpError(400, "Quantity must be a whole number of at least 1.");
    }

    if (!["free", "paid"].includes(price_type)) throw new HttpError(400, "Please choose free or paid.");

    const amount = price_type === "paid" ? toNumber(price_amount) : 0;
    if (price_type === "paid" && (!Number.isFinite(amount) || amount <= 0 || amount > 1000000)) {
      throw new HttpError(400, "Please enter a valid price.");
    }

    const location = clampString(pickup_location, 500);
    if (!location) throw new HttpError(400, "Pickup location is required.");

    const pickupCoords = readCoords(req.body.pickup_coords || req.body) || undefined;
    const preferredDestination = readPreferredDestination(req.body.preferred_destination, pickupCoords);

    // Riders see an orange warning when this donor's recent pickups were refused.
    const since = new Date(Date.now() - DONOR_WARNING_WINDOW_MS);
    const reports = await Donation.find({
      ...donorFilter(user),
      cancelled_by: "rider",
      "rider_report.reported_at": { $gte: since },
    })
      .sort({ "rider_report.reported_at": -1 })
      .limit(10)
      .select("item_name item_type rider_report")
      .lean();
    const lastReport = reports[0];
    const donorWarning = lastReport
      ? {
          reason: lastReport.rider_report.reason,
          message: lastReport.rider_report.message || "",
          reported_at: lastReport.rider_report.reported_at,
          previous_item: lastReport.item_name,
          same_item:
            lastReport.item_type === item_type &&
            String(lastReport.item_name || "").trim().toLowerCase() === name.toLowerCase(),
          reports_count: reports.length,
        }
      : undefined;

    const otp = generateOtp();
    const donation = new Donation({
      donor_id: user._id,
      donor_email: user.email,
      donor_name: `${user.first_name || ""} ${user.last_name || ""}`.trim() || user.username,
      donor_phone: user.phone || "",
      item_type,
      item_name: name,
      quantity: qty,
      price_type,
      price_amount: amount,
      pickup_location: location,
      pickup_coords: pickupCoords,
      preferred_destination: preferredDestination,
      remarks: clampString(remarks, 1000),
      otp,
      otp_attempts: 0,
      donor_warning: donorWarning,
    });
    donation.pushStatus("not_picked", "Donation created");
    await donation.save();

    trySendEmail({ to: user.email, ...templates.donationCreated(donation, otp) });
    broadcastDonation(donation);

    res.status(201).json({
      status: "otp_sent",
      message: "Donation created. We're finding a rider near you.",
      donation_id: String(donation._id),
      donation: donationView(donation, "donor"),
    });
  })
);

// ------------------------------------------------------------------
// Donor history and tracking
// ------------------------------------------------------------------
router.get(
  "/donations/active",
  requireUser("user"),
  asyncHandler(async (req, res) => {
    const donation = await findActiveDonationForDonor(req.user);
    res.json({ status: "success", donation: donation ? donationView(donation, "donor") : null });
  })
);

const listMine = asyncHandler(async (req, res) => {
  const donations = await Donation.find(donorFilter(req.user))
    .select("+otp")
    .sort({ createdAt: -1 })
    .limit(200);
  const requests = donations.map((d) => donationView(d, "donor"));
  res.json({ status: "success", requests, donations: requests });
});

// ------------------------------------------------------------------
// GET /donations/:id/nearby-riders - while waiting for a rider, show the
// donor roughly where online riders are. Anonymous: no names or phones,
// positions rounded to ~100 m, riders seen in the last 10 minutes only.
// ------------------------------------------------------------------
const NEARBY_RIDER_RADIUS_KM = 10;
const NEARBY_RIDER_FRESH_MS = 10 * 60 * 1000;

/** Approved riders seen in the last 10 minutes within 10 km, nearest first, anonymised. */
async function findOnlineRidersNear(point) {
  const online = await User.find({
    user_type: "rider",
    is_rider_approved: true,
    is_active: { $ne: false },
    "rider_location.updated_at": { $gte: new Date(Date.now() - NEARBY_RIDER_FRESH_MS) },
  })
    .select("rider_location")
    .limit(500)
    .lean();

  return online
    .map((r) => ({
      lat: Number(r.rider_location.lat),
      lng: Number(r.rider_location.lng),
    }))
    .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lng))
    .map((r) => ({ ...r, distance_km: distanceKm(point.lat, point.lng, r.lat, r.lng) }))
    .filter((r) => r.distance_km <= NEARBY_RIDER_RADIUS_KM)
    .sort((a, b) => a.distance_km - b.distance_km)
    .slice(0, 20)
    .map((r) => ({
      lat: Math.round(r.lat * 1000) / 1000,
      lng: Math.round(r.lng * 1000) / 1000,
      distance_km: Number(r.distance_km.toFixed(1)),
    }));
}

const ridersReply = (riders) => ({
  status: "success",
  riders,
  count: riders.length,
  nearest_km: riders[0]?.distance_km ?? null,
  radius_km: NEARBY_RIDER_RADIUS_KM,
});

// GET /riders/nearby?lat=&lng= - home page: "riders active near you"
router.get(
  "/riders/nearby",
  requireUser("user"),
  asyncHandler(async (req, res) => {
    const point = readCoords(req.query);
    if (!point) throw new HttpError(400, "Valid latitude and longitude are required.");
    res.json(ridersReply(await findOnlineRidersNear(point)));
  })
);

router.get(
  "/donations/:id/nearby-riders",
  requireUser("user"),
  asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(400, "Invalid donation ID.");

    const donation = await Donation.findOne({ _id: req.params.id, ...donorFilter(req.user) })
      .select("donation_status pickup_coords")
      .lean();
    if (!donation) throw new HttpError(404, "Donation not found.");

    const pickup = donation.pickup_coords;
    if (donation.donation_status !== "not_picked" || pickup?.lat == null) {
      return res.json(ridersReply([]));
    }

    res.json(ridersReply(await findOnlineRidersNear(pickup)));
  })
);

router.get("/donations/mine", requireUser("user"), listMine);
router.post("/my-requests", requireUser("user"), listMine);

router.get(
  "/donations/:id",
  requireUser(),
  asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(400, "Invalid donation ID.");

    const isRider = req.user.user_type === "rider";
    const donation = await Donation.findOne({
      _id: req.params.id,
      ...(isRider ? riderFilter(req.user) : donorFilter(req.user)),
    }).select("+otp");

    if (!donation) throw new HttpError(404, "Donation not found.");
    res.json({ status: "success", donation: donationView(donation, isRider ? "rider" : "donor") });
  })
);

router.post(
  "/donations/:id/cancel",
  requireUser("user"),
  asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(400, "Invalid donation ID.");

    const reason = clampString(req.body.reason, 300) || "Cancelled by donor";
    const donation = await Donation.findOneAndUpdate(
      {
        _id: req.params.id,
        ...donorFilter(req.user),
        donation_status: { $in: ["not_picked", "picked"] },
      },
      {
        $set: { donation_status: "cancelled", cancelled_at: new Date(), cancel_reason: reason, cancelled_by: "donor" },
        $push: { status_history: { status: "cancelled", at: new Date(), note: reason } },
      },
      { returnDocument: "after" }
    );

    if (!donation) {
      throw new HttpError(409, "This donation can no longer be cancelled (the rider already collected it).");
    }

    broadcastDonation(donation);
    res.json({ status: "cancelled", message: "Donation cancelled.", donation: donationView(donation, "donor") });
  })
);

// Resend the pickup code to the donor (old and new route names).
const resendPickupCode = asyncHandler(async (req, res) => {
  const { donation_id } = req.body;
  if (!isObjectId(String(donation_id || ""))) throw new HttpError(400, "Invalid donation ID.", { status: "missing_fields" });

  const donation = await Donation.findOne({
    _id: donation_id,
    ...donorFilter(req.user),
    donation_status: { $in: ["not_picked", "picked"] },
  }).select("+otp +otp_attempts");

  if (!donation) throw new HttpError(404, "Active donation not found.", { status: "not_found" });

  const otp = generateOtp();
  donation.otp = otp;
  donation.otp_attempts = 0;
  await donation.save();

  await trySendEmail({ to: req.user.email, ...templates.donationCreated(donation, otp) });
  res.json({ status: "otp_resent", message: "A new pickup code was sent to your email.", pickup_otp: otp });
});

router.post("/resend-donate-otp", limits.otp, requireUser("user"), resendPickupCode);
router.post("/resend-donation-otp", limits.otp, requireUser("user"), resendPickupCode);

module.exports = router;
