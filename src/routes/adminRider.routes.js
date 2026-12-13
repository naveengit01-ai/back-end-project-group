const express = require("express");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const crypto = require("crypto");

const User = require("../models/User");
const BecomeRider = require("../models/BecomeRider");
const { HttpError, asyncHandler } = require("../utils/httpError");
const { isObjectId, clampString } = require("../utils/validators");
const { temporaryPassword } = require("../utils/security");
const { trySendEmail, templates } = require("../services/email");
const { getAppDownloadUrl } = require("../services/androidReleases");
const { emitActivity, activityFor } = require("../services/operations");
const { withResponsibility } = require("../middleware/auth");

const router = express.Router();
const riderManagers = withResponsibility("create_rider");

router.get(
  "/admin/rider-requests",
  ...riderManagers,
  asyncHandler(async (req, res) => {
    const requests = await BecomeRider.find({})
      .populate("reviewed_by", "username first_name last_name")
      .populate("created_user_id", "first_name last_name email user_type")
      .sort({ createdAt: -1 })
      .lean();

    res.json({ status: "success", message: "Rider requests retrieved.", count: requests.length, requests });
  })
);

router.patch(
  "/admin/rider-requests/:requestId/status",
  ...riderManagers,
  asyncHandler(async (req, res) => {
    const { requestId } = req.params;
    const { status } = req.body;
    const reason = clampString(req.body.rejection_reason, 1000);

    if (!isObjectId(requestId)) throw new HttpError(400, "Invalid rider request ID.");
    if (!["approved", "rejected"].includes(status)) throw new HttpError(400, "Status must be approved or rejected.");
    if (status === "rejected" && reason.length < 5) {
      throw new HttpError(400, "Please provide a rejection reason (at least 5 characters).");
    }

    const updated = await BecomeRider.findOneAndUpdate(
      { _id: requestId, status: { $in: ["pending", "under_review"] } },
      {
        $set: {
          status,
          reviewed_by: req.admin.id,
          reviewed_at: new Date(),
          rejection_reason: status === "rejected" ? reason : "",
        },
      },
      { returnDocument: "after", runValidators: true }
    );

    if (!updated) {
      const existing = await BecomeRider.findById(requestId).lean();
      if (!existing) throw new HttpError(404, "Rider request not found.");
      throw new HttpError(409, `This request was already reviewed (status: ${existing.status}).`);
    }

    emitActivity(activityFor.riderApplication(updated));
    let emailSent = null;
    if (status === "rejected") {
      const name = `${updated.first_name || ""} ${updated.last_name || ""}`.trim() || "Applicant";
      emailSent = await trySendEmail({ to: updated.email, ...templates.riderRejected(name, updated.rejection_reason) });
    }

    res.json({
      status: "success",
      message:
        status === "approved"
          ? "Rider request approved. Create the account next."
          : emailSent
            ? "Rider request rejected and the applicant was notified."
            : "Rider request rejected, but the email could not be sent.",
      email_sent: emailSent,
      request: updated,
    });
  })
);

router.post(
  "/admin/rider-requests/:requestId/create-account",
  ...riderManagers,
  asyncHandler(async (req, res) => {
    const { requestId } = req.params;
    if (!isObjectId(requestId)) throw new HttpError(400, "Invalid rider request ID.");

    const request = await BecomeRider.findById(requestId);
    if (!request) throw new HttpError(404, "Rider request not found.");

    if (request.status === "account_created") {
      const rider = await User.findById(request.created_user_id).lean();
      if (!rider) throw new HttpError(409, "The application is marked as created, but the account could not be found.");
      return res.json({
        status: "rider_created",
        message: "Rider account already exists.",
        rider: { id: rider._id, username: rider.username, email: rider.email, first_name: rider.first_name, last_name: rider.last_name, user_type: rider.user_type },
        request: { id: request._id, status: request.status },
        email_sent: null,
      });
    }

    if (request.status !== "approved") {
      throw new HttpError(409, "Approve the rider request before creating an account.");
    }

    const email = request.email.trim().toLowerCase();
    const existingUser = await User.findOne({ email });

    // ---------- Existing account: upgrade it to an approved rider ----------
    // A donor account, or a rider account that was never approved (made by
    // an early Google sign-in, before rider accounts needed an application).
    if (existingUser) {
      const unapprovedRider = existingUser.user_type === "rider" && existingUser.is_rider_approved !== true;
      if (existingUser.user_type !== "user" && !unapprovedRider) {
        throw new HttpError(409, "This account cannot be converted into a rider account.");
      }

      const session = await mongoose.startSession();
      let converted;
      let updatedRequest;

      try {
        await session.withTransaction(async () => {
          converted = await User.findOneAndUpdate(
            { _id: existingUser._id, user_type: existingUser.user_type, is_rider_approved: { $ne: true } },
            {
              $set: { user_type: "rider", is_rider_approved: true, profile_image: existingUser.profile_image || request.profile_image },
              $inc: { token_version: 1 },
            },
            { returnDocument: "after", session }
          );
          if (!converted) throw new HttpError(409, "The account changed. Please refresh and try again.");

          updatedRequest = await BecomeRider.findOneAndUpdate(
            { _id: request._id, status: "approved", created_user_id: null },
            { $set: { status: "account_created", created_user_id: converted._id, account_created_at: new Date() } },
            { returnDocument: "after", session }
          );
          if (!updatedRequest) throw new HttpError(409, "The application changed. Please refresh and try again.");
        });
      } finally {
        await session.endSession();
      }

      emitActivity(activityFor.riderApplication(updatedRequest));
      const emailSent = await trySendEmail({ to: email, ...templates.riderConverted(converted, await getAppDownloadUrl("rider")) });

      return res.json({
        status: emailSent ? "existing_user_converted" : "existing_user_converted_email_failed",
        message: emailSent
          ? "Existing account converted to a rider account. The rider was notified."
          : "Account converted, but the notification email could not be sent.",
        email_sent: emailSent,
        rider: { id: converted._id, username: converted.username, email: converted.email, first_name: converted.first_name, last_name: converted.last_name, user_type: converted.user_type },
        request: { id: updatedRequest._id, status: updatedRequest.status },
      });
    }

    // ---------- New rider account ----------
    const prefix = email.split("@")[0].toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 20) || "rider";
    let username = prefix.length >= 6 ? prefix : `${prefix}_rider`;
    while (await User.exists({ username })) {
      username = `${prefix}${crypto.randomInt(1000, 100000)}`;
    }

    const password = temporaryPassword();
    const rider = await User.create({
      username,
      email,
      password: await bcrypt.hash(password, 12),
      first_name: request.first_name,
      last_name: request.last_name,
      phone: request.phone,
      user_type: "rider",
      profile_image: request.profile_image || "",
      // The applicant's email was proven by the application flow.
      is_verified: true,
      is_rider_approved: true,
      is_active: true,
    });

    const updatedRequest = await BecomeRider.findOneAndUpdate(
      { _id: requestId, status: "approved", created_user_id: null },
      { $set: { status: "account_created", created_user_id: rider._id, account_created_at: new Date() } },
      { returnDocument: "after" }
    );

    if (!updatedRequest) {
      await User.deleteOne({ _id: rider._id });
      throw new HttpError(409, "The request changed during account creation. Refresh and try again.");
    }

    emitActivity(activityFor.riderApplication(updatedRequest));
    const emailSent = await trySendEmail({ to: email, ...templates.riderCredentials(rider, password, await getAppDownloadUrl("rider")) });

    res.status(201).json({
      status: emailSent ? "rider_created" : "rider_created_email_failed",
      message: emailSent
        ? "Rider account created. Login details were emailed."
        : "Rider account created, but the email failed. Ask the rider to use 'Forgot password'.",
      email_sent: emailSent,
      rider: { id: rider._id, username: rider.username, email: rider.email, first_name: rider.first_name, last_name: rider.last_name, user_type: rider.user_type },
      request: { id: updatedRequest._id, status: updatedRequest.status },
    });
  })
);

module.exports = router;
