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
const { deliveryProofUpload, verifySignatures } = require("../middleware/upload");
const { uploadPublicFile, toThumbnailUrl } = require("../services/drive");
const { checkGps, checkRiderLocation, checkCaptureTime, checkPhotoWithAI } = require("../services/deliveryVerification");
const { config } = require("../config");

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
    // Every approved rider sees this list: the donor's phone is only shared
    // with the rider who accepts the pickup.
    if (view.donor) view.donor = { name: view.donor.name };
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
    // The donor chose where this goes: that becomes the destination right away.
    const preferred = donation.preferred_destination;
    if (preferred && isValidCoordinate(preferred.lat, preferred.lng) && !donation.delivery_destination?.name) {
      donation.delivery_destination = {
        name: preferred.name,
        address: preferred.address,
        type: preferred.type,
        lat: preferred.lat,
        lng: preferred.lng,
      };
    }
    donation.pushStatus("collected", "Pickup code verified");
    await donation.save();

    broadcastDonation(donation);

    res.json({
      status: "donation_verified_and_picked",
      message: donation.preferred_destination?.name
        ? `Items collected. Deliver to ${donation.preferred_destination.name}, the donor's chosen place.`
        : "Items collected. Choose a destination and deliver.",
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

    const current = await Donation.findOne({ _id: donation_id, ...riderFilter(req.user) })
      .select("preferred_destination")
      .lean();
    if (current?.preferred_destination?.name) {
      throw new HttpError(409, `The donor asked for this to go to ${current.preferred_destination.name}.`, {
        status: "donor_chose_destination",
      });
    }

    const donation = await Donation.findOneAndUpdate(
      {
        _id: donation_id,
        ...riderFilter(req.user),
        donation_status: { $in: ["picked", "collected"] },
        "preferred_destination.name": { $exists: false },
      },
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
  deliveryProofUpload.single("photo"),
  verifySignatures,
  asyncHandler(async (req, res) => {
    const { donation_id } = req.body;
    if (!isObjectId(String(donation_id || ""))) throw new HttpError(400, "Invalid donation ID.");

    const donation = await Donation.findOne({ _id: donation_id, ...riderFilter(req.user) });
    if (!donation || donation.donation_status !== "collected") {
      throw new HttpError(409, "Collect the items (verify the pickup code) before marking delivered.", {
        status: "not_collected",
      });
    }

    const destination = donation.delivery_destination;
    if (!destination || !isValidCoordinate(destination.lat, destination.lng)) {
      throw new HttpError(409, "Choose where you are delivering before marking it delivered.", {
        status: "destination_required",
      });
    }

    if (!req.file) {
      throw new HttpError(400, "Take a photo of the hand-over to complete the delivery.", { status: "photo_required" });
    }

    const coords = readCoords(req.body);
    if (!coords) {
      throw new HttpError(400, "Turn on location so we can confirm you're at the destination.", { status: "gps_required" });
    }

    // 1. Photo location: GPS at the moment the photo was taken
    const photoFix = { ...coords, accuracy: Number(req.body.accuracy) };
    const gps = checkGps(photoFix, destination);
    if (!gps.verified) {
      const km = (gps.distanceM / 1000).toFixed(gps.distanceM < 10000 ? 1 : 0);
      throw new HttpError(422, `You're ${km} km from ${destination.name}. Take the photo at the destination.`, {
        status: "too_far",
        distance_m: gps.distanceM,
        allowed_m: gps.allowedM,
      });
    }

    const capture = checkCaptureTime(req.body.captured_at);
    if (!capture.ok) {
      throw new HttpError(422, "This photo is too old. Take a new photo now.", { status: "photo_stale" });
    }

    // 2. Rider location: fresh GPS when submitting (older app versions don't send it)
    const riderCoords = readCoords({ lat: req.body.rider_lat, lng: req.body.rider_lng });
    const rider = checkRiderLocation(
      riderCoords && { ...riderCoords, accuracy: Number(req.body.rider_accuracy) },
      photoFix,
      destination
    );
    if (rider && !rider.verified) {
      throw new HttpError(
        422,
        rider.atDestination
          ? "Your current location doesn't match where the photo was taken. Take the photo here and submit again."
          : `You're ${(rider.distanceM / 1000).toFixed(1)} km from ${destination.name} now. Submit the delivery at the destination.`,
        { status: "rider_too_far", distance_m: rider.distanceM, gap_to_photo_m: rider.gapToPhotoM }
      );
    }

    // 3. AI: genuine hand-over photo + reads the GPS printed on the photo
    const ai = await checkPhotoWithAI(req.file, donation, photoFix);
    // After a rejection the rider may submit anyway; the GPS checks still had to
    // pass, and the delivery is flagged for admin review instead of AI-verified.
    const reviewRequested = String(req.body.request_review || "") === "true";
    if (ai.checked && !ai.verified && !reviewRequested) {
      throw new HttpError(422, ai.rejectReason || "This photo couldn't be verified. Please take a clearer photo.", {
        status: "photo_rejected",
        ai_summary: ai.summary,
      });
    }

    // 4. Save the photo
    let stored;
    try {
      stored = await uploadPublicFile(req.file, {
        folderId: config.google.folders.deliveryProofs,
        prefix: `delivery_${donation._id}`,
      });
    } catch (error) {
      console.error("Delivery photo upload failed:", error.message);
      throw new HttpError(502, "Couldn't save the photo. Check your connection and try again.", { status: "upload_failed" });
    }

    const now = new Date();
    const proof = {
      photo_url: toThumbnailUrl(stored.url, "w1200"),
      photo_file_id: stored.fileId,
      lat: coords.lat,
      lng: coords.lng,
      accuracy_m: gps.accuracyM,
      captured_at: capture.at,
      distance_to_destination_m: gps.distanceM,
      gps_verified: true,
      rider_lat: rider ? riderCoords.lat : null,
      rider_lng: rider ? riderCoords.lng : null,
      rider_distance_m: rider ? rider.distanceM : null,
      rider_location_verified: rider ? true : null,
      stamp_read: ai.stamp.read,
      stamp_lat: ai.stamp.lat,
      stamp_lng: ai.stamp.lng,
      stamp_matches: ai.stamp.matches,
      ai_checked: ai.checked,
      ai_verified: ai.verified,
      ai_confidence: ai.confidence,
      ai_summary: ai.summary || "",
      ai_model: ai.checked ? ai.model : "",
      needs_review: Boolean(ai.checked && !ai.verified),
      verified: !(ai.checked && !ai.verified),
    };

    const updated = await Donation.findOneAndUpdate(
      { _id: donation._id, ...riderFilter(req.user), donation_status: "collected" },
      {
        $set: { donation_status: "delivered", delivered_at: now, delivery_proof: proof },
        $push: {
          status_history: {
            status: "delivered",
            at: now,
            note: `Delivered with photo proof (photo ${gps.distanceM} m${rider ? `, rider ${rider.distanceM} m` : ""} from destination${ai.checked ? ", AI-checked" : ""})`,
          },
        },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      throw new HttpError(409, "This delivery was already completed or changed.", { status: "not_collected" });
    }

    trySendEmail({ to: updated.donor_email, ...templates.donationDelivered(updated) });
    broadcastDonation(updated);

    res.json({
      status: "delivered_success",
      message: "Delivery verified. Great job! 🎉",
      verification: {
        gps_verified: true,
        distance_m: gps.distanceM,
        rider_location_verified: rider ? true : null,
        rider_distance_m: rider ? rider.distanceM : null,
        stamp_read: ai.stamp.read,
        stamp_matches: ai.stamp.matches,
        ai_checked: ai.checked,
        ai_verified: ai.verified,
        ai_summary: ai.summary,
      },
      donation: donationView(updated, "rider"),
    });
  })
);

// ------------------------------------------------------------------
// Report a problem at pickup (e.g. spoiled food) - cancels the donation.
// The report is shown to riders if the same donor donates again.
// ------------------------------------------------------------------
const REPORT_REASONS = {
  poor_quality: "Food or items were not in good condition",
  spoiled: "Food was spoiled or unsafe",
  wrong_items: "Items did not match the request",
  not_available: "Items were not available at pickup",
  donor_unreachable: "Donor was unreachable at the pickup point",
  other: "Other problem",
};

router.post(
  "/rider/report-pickup",
  riderOnly,
  asyncHandler(async (req, res) => {
    const { donation_id } = req.body;
    if (!isObjectId(String(donation_id || ""))) throw new HttpError(400, "Invalid donation ID.");

    const reason = String(req.body.reason || "");
    if (!REPORT_REASONS[reason]) throw new HttpError(400, "Choose what went wrong.", { status: "invalid_reason" });

    const message = clampString(req.body.message, 300);
    if (reason === "other" && !message) {
      throw new HttpError(400, "Please describe the problem.", { status: "message_required" });
    }

    const now = new Date();
    const note = `Cancelled by rider: ${REPORT_REASONS[reason]}${message ? ` - ${message}` : ""}`;
    const donation = await Donation.findOneAndUpdate(
      { _id: donation_id, ...riderFilter(req.user), donation_status: "picked" },
      {
        $set: {
          donation_status: "cancelled",
          cancelled_at: now,
          cancelled_by: "rider",
          cancel_reason: REPORT_REASONS[reason] + (message ? `: ${message}` : ""),
          rider_report: {
            reason,
            message,
            rider_id: req.user._id,
            rider_name: fullName(req.user),
            reported_at: now,
          },
        },
        $push: { status_history: { status: "cancelled", at: now, note } },
      },
      { returnDocument: "after" }
    );

    if (!donation) {
      throw new HttpError(409, "You can report a problem only on a pickup you accepted and haven't collected yet.", {
        status: "not_reportable",
      });
    }

    trySendEmail({ to: donation.donor_email, ...templates.donationReported(donation) });
    broadcastDonation(donation);

    res.json({ status: "pickup_reported", message: "Thanks for reporting. The donation was cancelled.", donation: donationView(donation, "rider") });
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
