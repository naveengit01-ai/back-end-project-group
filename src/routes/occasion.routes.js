const express = require("express");
const crypto = require("crypto");
const OccasionDonation = require("../models/OccasionDonation");
const { config } = require("../config");
const { assertPaymentsEnabled } = require("../config/razorpay");
const { HttpError, asyncHandler } = require("../utils/httpError");
const { isObjectId, normalizeEmail, isValidEmail, clampString, toNumber } = require("../utils/validators");
const { safeEqual, sha256, randomToken } = require("../utils/security");
const { uploadPublicFile, deleteFile, streamFile } = require("../services/drive");
const { encryptWishToken } = require("../services/wishToken");
const { requireUser, gmOnly } = require("../middleware/auth");
const { emitActivity, activityFor } = require("../services/operations");
const { occasionMediaUpload, MAX_MUSIC_SIZE, verifySignatures } = require("../middleware/upload");

const router = express.Router();
const BASE = "/api/occasion-donations";
const donor = requireUser("user", "rider");

const OCCASIONS = OccasionDonation.schema.path("occasionType").enumValues;
const WISH_MUSIC = OccasionDonation.schema.path("wishMusic").enumValues;

function scheduledAtFrom(date, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(time || "")) return null;
  const value = new Date(`${date}T${time}:00+05:30`);
  return Number.isNaN(value.getTime()) ? null : value;
}

const summary = (d) => ({
  id: String(d._id),
  referenceCode: d.referenceCode,
  amount: d.amount,
  currency: d.currency,
  paymentStatus: d.paymentStatus,
  adminStatus: d.adminStatus,
  media: d.media,
  wishMusic: d.wishMusic,
  wishAudio: d.wishAudio ? { name: d.wishAudio.name, mimeType: d.wishAudio.mimeType, size: d.wishAudio.size } : null,
});

async function loadOwn(req) {
  if (!isObjectId(req.params.id)) throw new HttpError(400, "Invalid donation ID.");
  const donation = await OccasionDonation.findOne({ _id: req.params.id, donor: req.user._id });
  if (!donation) throw new HttpError(404, "Donation request not found.");
  return donation;
}

// ------------------------------------------------------------------
// Donor flow
// ------------------------------------------------------------------
router.post(
  BASE,
  donor,
  asyncHandler(async (req, res) => {
    const user = req.user;
    const b = req.body || {};

    if (!OCCASIONS.includes(b.occasionType)) throw new HttpError(400, "Please select a valid occasion.");

    const recipientName = clampString(b.recipientName, 100);
    if (!recipientName) throw new HttpError(400, "Recipient name is required.");

    const recipientEmail = normalizeEmail(b.recipientEmail || "");
    const recipientPhone = clampString(b.recipientPhone, 20);
    if (!recipientEmail && !recipientPhone) throw new HttpError(400, "Recipient email or phone number is required.");
    if (recipientEmail && !isValidEmail(recipientEmail)) throw new HttpError(400, "Please provide a valid recipient email.");

    const amount = toNumber(b.amount);
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000) {
      throw new HttpError(400, "Donation amount must be between ₹1 and ₹10,00,000.");
    }

    const consent = b.recipientContactConsent === true || b.recipientContactConsent === "true";
    const terms = b.termsAccepted === true || b.termsAccepted === "true";
    if (!consent || !terms) throw new HttpError(400, "Recipient consent and terms acceptance are required.");

    const scheduledAt = scheduledAtFrom(b.occasionDate, b.scheduledWishTime);
    if (!scheduledAt || scheduledAt < new Date(Date.now() + 5 * 60 * 1000)) {
      throw new HttpError(400, "Please schedule the greeting at least 5 minutes in advance.");
    }

    const donation = await OccasionDonation.create({
      donor: user._id,
      donorSnapshot: {
        name: `${user.first_name || ""} ${user.last_name || ""}`.trim() || user.username,
        email: user.email || "",
        phone: user.phone || "",
      },
      occasionType: b.occasionType,
      occasionTitle: clampString(b.occasionTitle, 100),
      occasionDate: new Date(`${b.occasionDate}T00:00:00+05:30`),
      scheduledWishTime: b.scheduledWishTime,
      timeZone: "Asia/Kolkata",
      scheduledAt,
      recipientName,
      recipientEmail,
      recipientPhone,
      recipientContactConsent: true,
      dedicationName: clampString(b.dedicationName, 100),
      donorMessage: clampString(b.donorMessage, 1000),
      // "custom" is set only once the donor's song is actually uploaded.
      wishMusic: WISH_MUSIC.includes(b.wishMusic) && b.wishMusic !== "custom" ? b.wishMusic : "auto",
      amount,
      currency: "INR",
      media: [],
      termsAccepted: true,
      paymentStatus: "created",
      adminStatus: "awaiting_payment",
      greetingStatus: "not_scheduled",
    });

    res.status(201).json({ status: "success", message: "Occasion donation created. Continue to payment.", donation: summary(donation) });
  })
);

router.post(
  `${BASE}/:id/create-order`,
  donor,
  asyncHandler(async (req, res) => {
    const razorpay = assertPaymentsEnabled();
    const donation = await loadOwn(req);

    if (donation.paymentStatus === "paid") throw new HttpError(409, "This donation has already been paid.");
    if (["approved", "rejected"].includes(donation.adminStatus)) throw new HttpError(409, "This donation can no longer be paid.");

    const prefill = {
      name: donation.donorSnapshot.name,
      email: donation.donorSnapshot.email,
      contact: donation.donorSnapshot.phone,
    };

    if (donation.razorpayOrderId) {
      const existing = await razorpay.orders.fetch(donation.razorpayOrderId).catch(() => null);
      if (existing?.status === "created") {
        return res.json({ status: "success", message: "Existing order reused.", order: { id: existing.id, amount: existing.amount, currency: existing.currency }, prefill });
      }
    }

    const order = await razorpay.orders.create({
      amount: donation.amount * 100,
      currency: "INR",
      receipt: donation.referenceCode,
      notes: {
        donation_id: String(donation._id),
        reference_code: donation.referenceCode,
        donation_type: "occasion_money_donation",
      },
    });

    donation.razorpayOrderId = order.id;
    donation.paymentStatus = "pending";
    await donation.save();

    res.status(201).json({ status: "success", message: "Order created.", order: { id: order.id, amount: order.amount, currency: order.currency }, prefill });
  })
);

router.post(
  `${BASE}/:id/verify-payment`,
  donor,
  asyncHandler(async (req, res) => {
    const razorpay = assertPaymentsEnabled();
    const donation = await loadOwn(req);
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};

    if (donation.paymentStatus === "paid" && donation.razorpayPaymentId === razorpay_payment_id) {
      return res.json({ status: "success", message: "Payment already verified.", donation: summary(donation) });
    }

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      throw new HttpError(400, "Payment verification details are missing.");
    }
    if (razorpay_order_id !== donation.razorpayOrderId) throw new HttpError(400, "Order does not match this donation.");

    const expected = crypto
      .createHmac("sha256", config.razorpay.keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");
    if (!safeEqual(expected, razorpay_signature)) throw new HttpError(400, "Invalid payment signature.");

    const payment = await razorpay.payments.fetch(razorpay_payment_id);
    if (
      payment.order_id !== donation.razorpayOrderId ||
      Number(payment.amount) !== donation.amount * 100 ||
      payment.currency !== "INR" ||
      payment.status !== "captured"
    ) {
      throw new HttpError(400, "Payment is not captured or the amount does not match.");
    }

    donation.paymentStatus = "paid";
    donation.adminStatus = "pending_review";
    donation.razorpayPaymentId = payment.id;
    donation.razorpaySignature = razorpay_signature;
    donation.paidAt = payment.created_at ? new Date(payment.created_at * 1000) : new Date();
    await donation.save();
    emitActivity(activityFor.wish(donation));

    res.json({ status: "success", message: "Payment verified. Your request is awaiting review.", donation: summary(donation) });
  })
);

router.post(
  `${BASE}/:id/upload-media`,
  donor,
  occasionMediaUpload.fields([
    { name: "media", maxCount: 5 },
    { name: "music", maxCount: 1 },
  ]),
  verifySignatures,
  asyncHandler(async (req, res) => {
    const donation = await loadOwn(req);

    if (donation.paymentStatus !== "paid" || !donation.razorpayPaymentId) {
      throw new HttpError(403, "Please complete payment before uploading media.", { status: "payment_required" });
    }
    if (donation.media?.length || donation.wishAudio) {
      throw new HttpError(409, "Media has already been uploaded for this donation.", { media: donation.media });
    }

    const files = req.files?.media || [];
    const music = req.files?.music?.[0] || null;
    if (!files.length && !music) throw new HttpError(400, "Please select at least one photo, video or song.");
    if (files.reduce((sum, f) => sum + f.size, 0) > 100 * 1024 * 1024) {
      throw new HttpError(413, "Total media size must not exceed 100 MB.");
    }
    if (music && music.size > MAX_MUSIC_SIZE) {
      throw new HttpError(413, "The song must be 15 MB or smaller.");
    }

    const uploaded = [];
    let song = null;
    try {
      for (const file of files) {
        const media = await uploadPublicFile(file, {
          folderId: config.google.folders.occasionDonations,
          prefix: `occasion_${donation.recipientName}`,
        });
        uploaded.push({ ...media, driveFileId: media.fileId });
      }
      if (music) {
        const stored = await uploadPublicFile(music, {
          folderId: config.google.folders.occasionDonations,
          prefix: `song_${donation.recipientName}`,
        });
        song = { driveFileId: stored.fileId, url: stored.url, name: stored.name, mimeType: stored.mimeType, size: stored.size };
        donation.wishAudio = song;
        donation.wishMusic = "custom";
      }
      donation.media = uploaded;
      await donation.save();
    } catch (error) {
      await Promise.all([...uploaded.map((m) => m.driveFileId), ...(song ? [song.driveFileId] : [])].map((id) => deleteFile(id)));
      throw error;
    }

    res.json({ status: "success", message: "Media uploaded.", donation: summary(donation) });
  })
);

router.get(
  `${BASE}/my-requests`,
  donor,
  asyncHandler(async (req, res) => {
    const donations = await OccasionDonation.find({ donor: req.user._id })
      .select("-razorpaySignature -wishAccessTokenHash")
      .sort({ createdAt: -1 })
      .lean();
    res.json({ status: "success", count: donations.length, donations });
  })
);

// ------------------------------------------------------------------
// Admin review (GM)
// ------------------------------------------------------------------
router.get(
  `${BASE}/admin`,
  ...gmOnly,
  asyncHandler(async (req, res) => {
    const status = req.query.status || "pending_review";
    if (!["pending_review", "approved", "rejected", "all"].includes(status)) throw new HttpError(400, "Invalid status.");

    const filter = { paymentStatus: { $in: ["paid", "refunded", "refund_pending"] } };
    if (status !== "all") filter.adminStatus = status;

    const donations = await OccasionDonation.find(filter).select("-razorpaySignature -wishAccessTokenHash").sort({ createdAt: -1 }).lean();
    res.json({ status: "success", count: donations.length, donations });
  })
);

router.patch(
  `${BASE}/admin/:id/approve`,
  ...gmOnly,
  asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(400, "Invalid donation ID.");
    const now = new Date();

    const existing = await OccasionDonation.findOne({ _id: req.params.id, paymentStatus: "paid", adminStatus: "pending_review" });
    if (!existing) throw new HttpError(409, "Donation not found, already reviewed, or unpaid.");
    if (!existing.recipientEmail) throw new HttpError(400, "A recipient email is required to send the wishes invitation.");
    if (!existing.scheduledAt || existing.scheduledAt <= now) throw new HttpError(409, "The scheduled time has already passed.");

    const rawToken = randomToken(32);
    const twoMinutesBefore = new Date(existing.scheduledAt.getTime() - 2 * 60 * 1000);

    const donation = await OccasionDonation.findOneAndUpdate(
      { _id: existing._id, paymentStatus: "paid", adminStatus: "pending_review", scheduledAt: { $gt: now } },
      {
        $set: {
          adminStatus: "approved",
          greetingStatus: "scheduled",
          reviewedBy: req.admin.id,
          reviewedAt: now,
          rejectionReason: "",
          wishAccessTokenHash: sha256(rawToken),
          wishAccessTokenEncrypted: encryptWishToken(rawToken),
          wishEmailStatus: "pending",
          wishEmailScheduledAt: twoMinutesBefore > now ? twoMinutesBefore : now,
          wishEmailSentAt: null,
          wishEmailAttempts: 0,
          wishEmailLastError: "",
          wishPageStatus: "locked",
          wishPagePublishedAt: null,
        },
      },
      { returnDocument: "after", runValidators: true }
    );
    if (!donation) throw new HttpError(409, "This donation was already reviewed or its time has passed.");
    emitActivity(activityFor.wish(donation));

    res.json({
      status: "success",
      message: "Approved. The recipient invitation email is scheduled.",
      donation: {
        id: String(donation._id),
        referenceCode: donation.referenceCode,
        adminStatus: donation.adminStatus,
        paymentStatus: donation.paymentStatus,
        greetingStatus: donation.greetingStatus,
        wishEmailStatus: donation.wishEmailStatus,
        wishEmailScheduledAt: donation.wishEmailScheduledAt,
        wishPageStatus: donation.wishPageStatus,
      },
    });
  })
);

router.patch(
  `${BASE}/admin/:id/reject`,
  ...gmOnly,
  asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(400, "Invalid donation ID.");
    const reason = clampString(req.body?.reason ?? req.body?.rejectionReason, 1000);
    if (reason.length < 5) throw new HttpError(400, "Rejection reason must be at least 5 characters.");

    const razorpay = assertPaymentsEnabled();
    const donation = await OccasionDonation.findOne({ _id: req.params.id, paymentStatus: "paid", adminStatus: "pending_review" });
    if (!donation) throw new HttpError(404, "Paid donation not found or already reviewed.");
    if (!donation.razorpayPaymentId) throw new HttpError(400, "Payment ID is missing.");
    if (donation.refundId) throw new HttpError(409, "A refund was already initiated.", { refundId: donation.refundId });

    const refund = await razorpay.payments.refund(donation.razorpayPaymentId, {
      amount: donation.amount * 100,
      notes: { donationId: String(donation._id), referenceCode: donation.referenceCode, rejectedBy: req.admin.id },
    });

    Object.assign(donation, {
      refundId: refund.id || "",
      rejectionReason: reason,
      reviewedBy: req.admin.id,
      reviewedAt: new Date(),
      greetingStatus: "cancelled",
      adminStatus: "rejected",
      paymentStatus: refund.status === "processed" ? "refunded" : "refund_pending",
      refundedAt: refund.status === "processed" ? new Date() : null,
      refundError: refund.status === "processed" ? "" : `Refund status: ${refund.status}`,
    });
    await donation.save();
    emitActivity(activityFor.wish(donation));

    res.json({
      status: "success",
      message: refund.status === "processed" ? "Rejected and refunded." : "Rejected. Refund initiated.",
      refund: { id: refund.id, status: refund.status, amount: refund.amount, currency: refund.currency },
      donation: { id: donation._id, referenceCode: donation.referenceCode, adminStatus: donation.adminStatus, paymentStatus: donation.paymentStatus, refundId: donation.refundId },
    });
  })
);

// ------------------------------------------------------------------
// Public wishes page
// ------------------------------------------------------------------
/**
 * Finds the approved, paid, unexpired wish for a public token.
 * Returns { donation } or { error: [httpStatus, body] }.
 */
async function findPublicWish(token) {
  const invalid = [404, { ok: false, status: "error", message: "This wishes link is invalid or unavailable." }];
  if (!/^[a-f0-9]{64}$/i.test(token || "")) return { error: invalid };

  const donation = await OccasionDonation.findOne({ wishAccessTokenHash: sha256(token) }).lean();
  if (!donation || donation.adminStatus !== "approved" || donation.paymentStatus !== "paid") return { error: invalid };

  if (["disabled", "expired"].includes(donation.wishPageStatus) || (donation.wishPageExpiresAt && new Date() >= donation.wishPageExpiresAt)) {
    return { error: [410, { ok: false, status: "expired", message: "This wishes page is no longer available." }] };
  }
  return { donation };
}

router.get(
  `${BASE}/public/wishes/:token`,
  asyncHandler(async (req, res) => {
    const { token } = req.params;
    const { donation, error } = await findPublicWish(token);
    if (error) return res.status(error[0]).json(error[1]);

    const now = new Date();
    const base = {
      recipientName: donation.recipientName,
      occasionType: donation.occasionType,
      occasionTitle: donation.occasionTitle,
      scheduledAt: donation.scheduledAt,
    };

    if (now < donation.scheduledAt) return res.json({ ok: true, status: "locked", wish: base });

    await OccasionDonation.updateOne(
      { _id: donation._id, wishPageStatus: "locked" },
      { $set: { wishPageStatus: "published", wishPagePublishedAt: now } }
    );

    const song = donation.wishMusic === "custom" && donation.wishAudio?.driveFileId ? donation.wishAudio : null;

    res.json({
      ok: true,
      status: "published",
      wish: {
        ...base,
        dedicationName: donation.dedicationName,
        donorMessage: donation.donorMessage,
        // A "custom" wish without a stored song falls back to the occasion's tune.
        wishMusic: donation.wishMusic === "custom" && !song ? "auto" : donation.wishMusic || "auto",
        wishAudio: song
          ? {
              // Served through this API so the page never depends on Drive hot-linking.
              url: `${BASE}/public/wishes/${token}/music`,
              driveFileId: song.driveFileId,
              mimeType: song.mimeType,
            }
          : null,
        media: (donation.media || []).map((m) => ({ url: m.url, name: m.name, mimeType: m.mimeType, resourceType: m.resourceType })),
      },
    });
  })
);

// The donor's own song, streamed from Drive (byte ranges pass through so
// the player can seek and loop).
router.get(
  `${BASE}/public/wishes/:token/music`,
  asyncHandler(async (req, res) => {
    const { donation, error } = await findPublicWish(req.params.token);
    if (error) return res.status(error[0]).json(error[1]);
    if (new Date() < donation.scheduledAt) return res.status(403).json({ ok: false, status: "locked", message: "This wish isn't open yet." });

    const song = donation.wishMusic === "custom" ? donation.wishAudio : null;
    if (!song?.driveFileId) return res.status(404).json({ ok: false, status: "error", message: "This wish has no song." });

    const range = /^bytes=\d*-\d*$/.test(req.headers.range || "") ? req.headers.range : undefined;
    let upstream;
    try {
      upstream = await streamFile(song.driveFileId, range);
    } catch (err) {
      const status = err?.response?.status === 416 ? 416 : 502;
      return res.status(status).json({ ok: false, status: "error", message: "The song could not be loaded." });
    }

    res.status(upstream.status === 206 ? 206 : 200);
    res.set({
      "Content-Type": song.mimeType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=3600",
    });
    // gaxios may hand back a fetch Headers object or a plain object.
    const upstreamHeader = (name) => upstream.headers?.get?.(name) ?? upstream.headers?.[name];
    for (const header of ["content-length", "content-range"]) {
      const value = upstreamHeader(header);
      if (value) res.set(header, value);
    }

    upstream.data.on("error", () => res.destroy());
    req.on("close", () => upstream.data.destroy?.());
    upstream.data.pipe(res);
  })
);

module.exports = router;
