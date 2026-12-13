const Donation = require("../models/Donation");
const User = require("../models/User");
const { RIDER_ACTIVE_STATUSES, ACTIVE_STATUSES } = Donation;
const { HttpError } = require("../utils/httpError");
const { readCoords, toNumber } = require("../utils/validators");
const { emitToDonation, emitToOps, emitToRiders } = require("../realtime/socket");
const { donationView } = require("./serializers");

/** Query matching donations owned by this donor (new and legacy records). */
const donorFilter = (user) => ({
  $or: [{ donor_id: user._id }, { donor_id: null, donor_email: user.email }],
});

/** Query matching donations assigned to this rider (new and legacy records). */
const riderFilter = (user) => ({
  $or: [{ rider_id: user._id }, { rider_id: null, rider_email: user.email }],
});

const findActiveDonationForDonor = (user) =>
  Donation.findOne({ ...donorFilter(user), donation_status: { $in: ACTIVE_STATUSES } })
    .select("+otp")
    .sort({ createdAt: -1 });

const findActiveRideForRider = (user) =>
  Donation.findOne({ ...riderFilter(user), donation_status: { $in: RIDER_ACTIVE_STATUSES } }).sort({
    updatedAt: -1,
  });

/** Broadcasts a donation change to everyone watching it. */
function broadcastDonation(donation, event = "donation:update") {
  const id = String(donation._id);
  // Watchers (donor + rider) get the shared view; each client refetches its own
  // role-specific copy (OTP, contacts) over REST when it needs it.
  emitToDonation(id, event, { donation: donationView(donation, "public") });
  emitToOps("ops:donation", { donation: donationView(donation, "admin") });
  // Lazy require: operations.js loads the socket module.
  const activity = require("./operations").latestDonationEvent(donation);
  if (activity) emitToOps("ops:activity", { activity });

  // Keep riders' available-pickup lists live.
  if (donation.donation_status === "not_picked") {
    emitToRiders("pickups:new", { id });
  } else {
    emitToRiders("pickups:removed", { id });
  }
}

const MIN_WRITE_INTERVAL_MS = 2000;

/**
 * Stores and broadcasts a rider's GPS position for their active ride.
 * Returns { donationId } or null when the rider has no active ride.
 */
async function recordRiderLocation(rider, payload = {}) {
  const coords = readCoords(payload);
  if (!coords) throw new HttpError(400, "Valid latitude and longitude are required.");

  const now = new Date();
  const location = {
    lat: coords.lat,
    lng: coords.lng,
    heading: Number.isFinite(toNumber(payload.heading)) ? toNumber(payload.heading) : null,
    speed: Number.isFinite(toNumber(payload.speed)) ? toNumber(payload.speed) : null,
    accuracy: Number.isFinite(toNumber(payload.accuracy)) ? toNumber(payload.accuracy) : null,
    updated_at: now,
  };

  const ride = await findActiveRideForRider(rider);

  // Always remember the rider's last position (used for nearby pickups).
  const last = rider.rider_location?.updated_at?.getTime?.() || 0;
  if (now.getTime() - last > MIN_WRITE_INTERVAL_MS) {
    await User.updateOne(
      { _id: rider._id },
      { $set: { rider_location: { lat: coords.lat, lng: coords.lng, updated_at: now } } }
    );
    // Socket connections keep this user object for their whole life: update it
    // too, or the throttle above compares against a stale time and never applies.
    rider.rider_location = { lat: coords.lat, lng: coords.lng, updated_at: now };
  }

  if (!ride) return null;

  const lastRide = ride.rider_location?.updated_at?.getTime?.() || 0;
  if (now.getTime() - lastRide > MIN_WRITE_INTERVAL_MS) {
    await Donation.updateOne({ _id: ride._id }, { $set: { rider_location: location } });
  }

  const message = { donationId: String(ride._id), location, status: ride.donation_status };
  emitToDonation(String(ride._id), "rider:location", message);
  emitToOps("ops:location", message);

  return { donationId: String(ride._id) };
}

module.exports = {
  donorFilter,
  riderFilter,
  findActiveDonationForDonor,
  findActiveRideForRider,
  broadcastDonation,
  recordRiderLocation,
};
