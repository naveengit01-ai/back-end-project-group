const express = require("express");
const User = require("../models/User");
const BecomeRider = require("../models/BecomeRider");
const { config } = require("../config");
const { HttpError, asyncHandler } = require("../utils/httpError");
const { normalizeEmail, isValidEmail, normalizePhone, clampString } = require("../utils/validators");
const { uploadPublicFile } = require("../services/drive");
const { trySendEmail, templates } = require("../services/email");
const { emitActivity, activityFor } = require("../services/operations");
const { limits } = require("../middleware/security");

const router = express.Router();
const OPEN_STATUSES = ["pending", "under_review", "approved"];

async function assertEligible(email) {
  // An unapproved rider account (from an early Google sign-in) may still apply.
  if (await User.exists({ email, user_type: "rider", is_rider_approved: true })) {
    throw new HttpError(409, "A rider account already exists for this email.", { status: "rider_already_exists" });
  }
  if (await BecomeRider.exists({ email, status: { $in: OPEN_STATUSES } })) {
    throw new HttpError(409, "An application for this email is already being processed.", {
      status: "request_already_exists",
    });
  }
}

router.post(
  "/rider/verify-email",
  limits.publicForm,
  asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    if (!isValidEmail(email)) {
      throw new HttpError(400, "Please enter a valid email address.", { status: "invalid_email" });
    }
    await assertEligible(email);
    res.json({ status: "email_eligible", message: "You can continue with your rider application." });
  })
);

router.post(
  "/rider/request-account",
  limits.publicForm,
  asyncHandler(async (req, res) => {
    const firstName = clampString(req.body.first_name, 60);
    const lastName = clampString(req.body.last_name, 60);
    const email = normalizeEmail(req.body.email);
    const phone = normalizePhone(req.body.phone);
    const imageData = req.body.profile_image_data;

    if (!firstName || !lastName || !email || !req.body.phone) {
      throw new HttpError(400, "Please fill in all required fields.", { status: "missing_fields" });
    }
    if (!isValidEmail(email)) throw new HttpError(400, "Please enter a valid email address.", { status: "invalid_email" });
    if (!phone) throw new HttpError(400, "Please enter a valid mobile number.", { status: "invalid_phone" });

    const match = typeof imageData === "string" && imageData.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) {
      throw new HttpError(400, "Please capture and confirm a profile photo using your camera.", {
        status: "invalid_profile_image",
      });
    }

    const buffer = Buffer.from(match[1], "base64");
    const isJpeg = buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    if (!isJpeg || buffer.length > 5 * 1024 * 1024) {
      throw new HttpError(400, "The photo must be a valid JPEG under 5 MB.", { status: "invalid_profile_image" });
    }

    await assertEligible(email);

    const uploaded = await uploadPublicFile(
      { buffer, mimetype: "image/jpeg", originalname: "rider-profile.jpg", size: buffer.length },
      { folderId: config.google.folders.riders, prefix: "rider_application" }
    );

    const request = await BecomeRider.create({
      first_name: firstName,
      last_name: lastName,
      email,
      phone,
      profile_image: uploaded.url,
      email_checked: true,
      status: "pending",
    });

    emitActivity(activityFor.riderApplication(request));
    const emailSent = await trySendEmail({ to: email, ...templates.riderRequestReceived(firstName) });

    res.status(201).json({
      status: "request_submitted",
      message: "Your application was submitted. Our team will review it within 24 hours.",
      request_id: request._id,
      email_sent: emailSent,
    });
  })
);

module.exports = router;
