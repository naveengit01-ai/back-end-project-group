const express = require("express");
const Advertisement = require("../models/Advertisement");
const { config } = require("../config");
const { assertPaymentsEnabled } = require("../config/razorpay");
const { HttpError, asyncHandler } = require("../utils/httpError");
const { isObjectId, normalizeEmail, isValidEmail, clampString, toNumber } = require("../utils/validators");
const { uploadPublicFile, deleteFile } = require("../services/drive");
const { sendEmail, trySendEmail, templates } = require("../services/email");
const { cleanupExpiredPromotionMedia } = require("../jobs/promotionCleanup");
const { withResponsibility } = require("../middleware/auth");
const { promotionUpload, verifySignatures } = require("../middleware/upload");
const { limits } = require("../middleware/security");
const { emitActivity, activityFor } = require("../services/operations");

const router = express.Router();
const promotionManagers = withResponsibility("create_promotion");

const PROMOTION_TYPES = ["banner", "sponsored_post", "video", "product_promotion", "brand_awareness"];
const PLACEMENTS = ["home_page", "donation_page", "pickup_page", "rider_dashboard", "all_pages"];
const COLLABORATIONS = ["paid_promotion", "sponsorship", "brand_partnership"];

const PUBLIC_FIELDS =
  "title brand_name description image_url video_url target_url placement collaboration_type start_date end_date status is_active";

const liveFilter = () => {
  const now = new Date();
  return { status: "approved", payment_status: "paid", is_active: true, start_date: { $lte: now }, end_date: { $gte: now } };
};

const isSafeUrl = (value) => {
  if (!value) return true;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

// ------------------------------------------------------------------
// Public
// ------------------------------------------------------------------
router.get(
  "/advertisements/active",
  asyncHandler(async (req, res) => {
    const placement = PLACEMENTS.includes(req.query.placement) ? req.query.placement : null;
    const filter = liveFilter();
    if (placement) filter.placement = { $in: [placement, "all_pages"] };

    const advertisements = await Advertisement.find(filter).select(PUBLIC_FIELDS).sort({ createdAt: -1 }).limit(20).lean();
    res.set("Cache-Control", "public, max-age=60");
    res.json({ success: true, count: advertisements.length, advertisements });
  })
);

router.get(
  "/advertisements/active/:id",
  asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(400, "Invalid advertisement ID.");
    const advertisement = await Advertisement.findOne({ _id: req.params.id, ...liveFilter() }).select(PUBLIC_FIELDS).lean();
    if (!advertisement) throw new HttpError(404, "Promotion not found or not currently available.");
    res.json({ success: true, advertisement });
  })
);

router.post(
  "/advertisements/request",
  limits.publicForm,
  promotionUpload.fields([
    { name: "banner", maxCount: 1 },
    { name: "video", maxCount: 1 },
  ]),
  verifySignatures,
  asyncHandler(async (req, res) => {
    const b = req.body;
    const required = ["brand_name", "company_name", "contact_person", "contact_email", "contact_phone", "title", "description", "promotion_type", "start_date", "end_date", "amount_paid"];
    const missing = required.filter((key) => !String(b[key] ?? "").trim());
    if (missing.length) throw new HttpError(400, `Missing fields: ${missing.join(", ")}`);

    const email = normalizeEmail(b.contact_email);
    if (!isValidEmail(email)) throw new HttpError(400, "Please enter a valid business email.");
    if (!PROMOTION_TYPES.includes(b.promotion_type)) throw new HttpError(400, "Invalid promotion type.");

    const placement = b.placement || "home_page";
    if (!PLACEMENTS.includes(placement)) throw new HttpError(400, "Invalid placement.");

    const collaboration = b.collaboration_type || "paid_promotion";
    if (!COLLABORATIONS.includes(collaboration)) throw new HttpError(400, "Invalid collaboration type.");

    const budget = toNumber(b.amount_paid);
    if (!Number.isFinite(budget) || budget < 0) throw new HttpError(400, "Budget must be a valid non-negative number.");

    const startDate = new Date(b.start_date);
    const endDate = new Date(b.end_date);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate <= startDate) {
      throw new HttpError(400, "End date must be after the start date.");
    }

    if (!isSafeUrl(b.company_website) || !isSafeUrl(b.target_url)) {
      throw new HttpError(400, "Website links must start with http:// or https://");
    }

    const banner = req.files?.banner?.[0];
    const video = req.files?.video?.[0];
    const uploads = [];

    try {
      const folderId = config.google.folders.advertisements;
      const image = banner ? await uploadPublicFile(banner, { folderId, prefix: b.title }) : null;
      if (image) uploads.push(image.fileId);
      const clip = video ? await uploadPublicFile(video, { folderId, prefix: b.title }) : null;
      if (clip) uploads.push(clip.fileId);

      const advertisement = await Advertisement.create({
        brand_name: clampString(b.brand_name, 120),
        company_name: clampString(b.company_name, 120),
        contact_person: clampString(b.contact_person, 120),
        contact_email: email,
        contact_phone: clampString(b.contact_phone, 20),
        company_website: clampString(b.company_website, 300),
        title: clampString(b.title, 150),
        description: clampString(b.description, 3000),
        promotion_type: b.promotion_type,
        image_url: image?.url || "",
        video_url: clip?.url || "",
        image_drive_file_id: image?.fileId || "",
        video_drive_file_id: clip?.fileId || "",
        target_url: clampString(b.target_url, 500),
        placement,
        start_date: startDate,
        end_date: endDate,
        amount_paid: budget,
        currency: "INR",
        payment_status: "pending",
        collaboration_type: collaboration,
        status: "pending",
        is_active: false,
        media_cleanup_status: "pending",
      });

      emitActivity(activityFor.promotion(advertisement));
      const emailSent = await trySendEmail({ to: email, ...templates.promotionReceived(b.contact_person, b.title) });

      res.status(201).json({
        status: "success",
        message: emailSent
          ? "Promotion request submitted. Check your email for confirmation."
          : "Promotion request saved, but the confirmation email could not be sent.",
        email_sent: emailSent,
        advertisement: {
          _id: advertisement._id,
          title: advertisement.title,
          status: advertisement.status,
          payment_status: advertisement.payment_status,
          createdAt: advertisement.createdAt,
        },
      });
    } catch (error) {
      await Promise.all(uploads.map(deleteFile));
      throw error;
    }
  })
);

// ------------------------------------------------------------------
// Admin (GM or "create_promotion" responsibility)
// ------------------------------------------------------------------
router.get(
  "/admin/advertisements",
  ...promotionManagers,
  asyncHandler(async (req, res) => {
    const advertisements = await Advertisement.find({}).populate("reviewed_by", "username email").sort({ createdAt: -1 }).lean();

    res.json({
      status: "success",
      count: advertisements.length,
      advertisements: advertisements.map((ad) => ({
        ...ad,
        status: ad.status || "pending",
        payment_status: ad.payment_status || "pending",
        approved_amount: ad.approved_amount ?? null,
        currency: ad.currency || "INR",
        is_active: ad.is_active === true,
      })),
    });
  })
);

const loadAd = async (id) => {
  if (!isObjectId(id)) throw new HttpError(400, "Invalid promotion ID.");
  const ad = await Advertisement.findById(id);
  if (!ad) throw new HttpError(404, "Promotion not found.");
  return ad;
};

router.patch(
  "/admin/advertisements/:id/approve",
  ...promotionManagers,
  asyncHandler(async (req, res) => {
    const amount = toNumber(req.body.approved_amount);
    if (!Number.isFinite(amount) || amount < 1) {
      throw new HttpError(400, "Please provide a valid approved amount (at least ₹1).");
    }
    if ((req.body.currency || "INR") !== "INR") throw new HttpError(400, "Promotion payments currently support INR only.");

    const ad = await loadAd(req.params.id);
    if (ad.status === "completed") throw new HttpError(400, "Completed promotions cannot be approved.");
    if (ad.status === "rejected") throw new HttpError(400, "This promotion was rejected and must be resubmitted.");
    if (ad.payment_status === "paid") throw new HttpError(409, "This promotion is already paid; the amount cannot change.");

    Object.assign(ad, {
      status: "approved",
      approved_amount: amount,
      currency: "INR",
      rejection_reason: "",
      reviewed_at: new Date(),
      reviewed_by: req.admin.id,
      is_active: false,
      payment_link_id: "",
      payment_link_url: "",
      payment_link_sent_at: null,
      payment_reference: "",
      payment_paid_at: null,
      payment_status: "pending",
    });
    await ad.save();
    emitActivity(activityFor.promotion(ad));

    res.json({ status: "success", message: "Promotion approved. Generate a payment link next.", advertisement: ad });
  })
);

router.patch(
  "/admin/advertisements/:id/reject",
  ...promotionManagers,
  asyncHandler(async (req, res) => {
    const reason = clampString(req.body.rejection_reason, 1000);
    if (reason.length < 5) throw new HttpError(400, "Please provide a rejection reason of at least 5 characters.");

    const ad = await loadAd(req.params.id);
    if (ad.status === "completed") throw new HttpError(400, "Completed promotions cannot be rejected.");
    if (ad.payment_status === "paid") throw new HttpError(409, "Paid promotions cannot be rejected here. Refund it in Razorpay first.");

    Object.assign(ad, { status: "rejected", rejection_reason: reason, reviewed_at: new Date(), reviewed_by: req.admin.id, is_active: false });
    await ad.save();
    emitActivity(activityFor.promotion(ad));

    res.json({ status: "success", message: "Promotion rejected.", advertisement: ad });
  })
);

router.post(
  "/admin/advertisements/:id/payment-link",
  ...promotionManagers,
  asyncHandler(async (req, res) => {
    const razorpay = assertPaymentsEnabled();
    const ad = await loadAd(req.params.id);

    if (ad.status !== "approved") throw new HttpError(400, "Only approved promotions can receive payment links.");
    const amount = Number(ad.approved_amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, "The promotion has no valid approved amount.");
    if (ad.payment_status === "paid") throw new HttpError(409, "Payment has already been received.");
    if (!isValidEmail(ad.contact_email)) throw new HttpError(400, "The promotion has no valid contact email.");

    if (ad.payment_link_id && ad.payment_link_url) {
      return res.status(409).json({
        status: "error",
        message: "A payment link already exists. Share the existing link.",
        payment_link_url: ad.payment_link_url,
        payment_link_id: ad.payment_link_id,
      });
    }

    const link = await razorpay.paymentLink.create({
      amount: Math.round(amount * 100),
      currency: "INR",
      accept_partial: false,
      description: `DWJD promotion - ${ad.brand_name || ad.title}`.slice(0, 250),
      customer: {
        name: ad.contact_person || ad.brand_name,
        email: ad.contact_email,
        ...(ad.contact_phone ? { contact: String(ad.contact_phone) } : {}),
      },
      reference_id: `ad_${ad._id}`,
      notes: { advertisement_id: String(ad._id), brand_name: String(ad.brand_name || "").slice(0, 200) },
      reminder_enable: true,
    });

    Object.assign(ad, {
      payment_link_id: link.id,
      payment_link_url: link.short_url,
      payment_link_sent_at: new Date(),
      payment_status: "pending",
      is_active: false,
    });
    await ad.save();

    try {
      await sendEmail({
        to: ad.contact_email,
        ...templates.promotionPaymentLink({
          ownerName: ad.contact_person || "Promotion owner",
          brandName: ad.brand_name || ad.title,
          amount,
          url: link.short_url,
        }),
      });
    } catch {
      return res.status(502).json({
        status: "partial_success",
        message: "Payment link created, but the email could not be sent. Share the link manually.",
        payment_link_id: link.id,
        payment_link_url: link.short_url,
        email_sent: false,
      });
    }

    res.status(201).json({
      status: "success",
      message: "Payment link created and emailed to the promotion owner.",
      email_sent: true,
      payment: { payment_link_id: link.id, payment_link_url: link.short_url, amount, currency: "INR", status: link.status },
    });
  })
);

router.post(
  "/admin/advertisements/:id/qr-code",
  ...promotionManagers,
  asyncHandler(async (req, res) => {
    const razorpay = assertPaymentsEnabled();
    const ad = await loadAd(req.params.id);

    if (ad.status !== "approved") throw new HttpError(409, "Only approved promotions can receive a QR code.");
    if (ad.payment_status === "paid") throw new HttpError(409, "This promotion is already paid.");
    const amountPaise = Math.round(Number(ad.approved_amount) * 100);
    if (!Number.isSafeInteger(amountPaise) || amountPaise < 100) throw new HttpError(400, "A valid approved amount is required.");
    if (ad.payment_link_id) throw new HttpError(409, "A payment link already exists for this promotion.");

    if (ad.qr_code_id && ad.qr_code_image_url && ["created", "active"].includes(ad.qr_code_status)) {
      return res.json({ status: "success", message: "QR code already exists.", qr_code: { id: ad.qr_code_id, image_url: ad.qr_code_image_url, status: ad.qr_code_status } });
    }

    const qr = await razorpay.qrCode.create({
      type: "upi_qr",
      name: `DWJD ${ad.brand_name || ad.title}`.slice(0, 40),
      usage: "single_use",
      fixed_amount: true,
      payment_amount: amountPaise,
      description: `DWJD promotion - ${String(ad.brand_name || ad.title).slice(0, 100)}`,
      notes: { advertisement_id: String(ad._id) },
    });

    ad.set({ qr_code_id: qr.id, qr_code_image_url: qr.image_url, qr_code_status: qr.status === "active" ? "active" : "created", qr_code_created_at: new Date() });
    await ad.save();

    res.status(201).json({ status: "success", message: "QR code created.", qr_code: { id: qr.id, image_url: qr.image_url, status: ad.qr_code_status } });
  })
);

router.patch(
  "/admin/advertisements/:id/activate",
  ...promotionManagers,
  asyncHandler(async (req, res) => {
    const ad = await loadAd(req.params.id);
    const now = new Date();

    if (ad.status !== "approved") throw new HttpError(400, "Only approved promotions can be activated.");
    if (ad.payment_status !== "paid") throw new HttpError(400, "Payment has not been completed.");
    if (now < ad.start_date) throw new HttpError(400, "The campaign has not started yet.", { campaign_start_date: ad.start_date });
    if (now > ad.end_date) throw new HttpError(400, "The campaign has already ended.", { campaign_end_date: ad.end_date });

    if (!ad.is_active) {
      ad.is_active = true;
      await ad.save();
    }

    res.json({ success: true, status: "success", message: "Promotion is live.", advertisement: ad });
  })
);

router.patch(
  "/admin/advertisements/:id/deactivate",
  ...promotionManagers,
  asyncHandler(async (req, res) => {
    const ad = await loadAd(req.params.id);
    ad.is_active = false;
    await ad.save();
    res.json({ success: true, status: "success", message: "Promotion paused.", advertisement: ad });
  })
);

const runCleanup = asyncHandler(async (req, res) => {
  const result = await cleanupExpiredPromotionMedia();
  res.json({ success: true, message: "Expired promotions processed.", ...result, data: result });
});

router.patch("/admin/advertisements/deactivate-expired", ...promotionManagers, runCleanup);
router.patch("/admin/advertisements/cleanup-expired", ...promotionManagers, runCleanup);

router.get(
  "/admin/advertisements/cleanup-status",
  ...promotionManagers,
  asyncHandler(async (req, res) => {
    const now = new Date();
    const expired = { end_date: { $lte: now } };
    const count = (status) => Advertisement.countDocuments({ ...expired, media_cleanup_status: status });

    const [total, pending, processing, completed, failed, failedCampaigns] = await Promise.all([
      Advertisement.countDocuments(expired),
      count("pending"),
      count("processing"),
      count("completed"),
      count("failed"),
      Advertisement.find({ ...expired, media_cleanup_status: "failed" })
        .select("_id brand_name title end_date media_cleanup_attempts media_cleanup_last_attempt_at media_cleanup_error")
        .sort({ media_cleanup_last_attempt_at: -1 })
        .limit(100)
        .lean(),
    ]);

    res.json({
      success: true,
      summary: { expired_campaigns: total, pending, processing, completed, failed },
      failed_campaigns: failedCampaigns,
    });
  })
);

module.exports = router;
