const express = require("express");
const Donation = require("../models/Donation");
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
      pickup_coords: readCoords(req.body.pickup_coords || req.body) || undefined,
      remarks: clampString(remarks, 1000),
      otp,
      otp_attempts: 0,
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
        $set: { donation_status: "cancelled", cancelled_at: new Date(), cancel_reason: reason },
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
