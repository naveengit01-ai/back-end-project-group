const express = require("express");
const crypto = require("crypto");
const Advertisement = require("../models/Advertisement");
const OccasionDonation = require("../models/OccasionDonation");
const { config } = require("../config");
const { paymentMode, publicKeyId, assertPaymentsEnabled } = require("../config/razorpay");
const { asyncHandler } = require("../utils/httpError");

const router = express.Router();

router.get("/razorpay/public-key", (req, res, next) => {
  try {
    // Refuses (503) when test mode is on but a live key is configured.
    assertPaymentsEnabled();
    res.json({ status: "success", key: publicKeyId, mode: paymentMode });
  } catch (error) {
    next(error);
  }
});

function verifySignature(req) {
  const secret = config.razorpay.webhookSecret;
  const signature = req.headers["x-razorpay-signature"];
  if (!secret || !req.rawBody || typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) {
    return false;
  }
  const expected = crypto.createHmac("sha256", secret).update(req.rawBody).digest();
  const received = Buffer.from(signature, "hex");
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

const ok = (res, message, extra = {}) => res.status(200).json({ success: true, message, ...extra });

// ---------------- promotion payment link ----------------
async function handlePaymentLinkPaid(body, res) {
  const link = body.payload?.payment_link?.entity;
  const payment = body.payload?.payment?.entity;
  if (!link?.id || !payment?.id) return res.status(400).json({ success: false, message: "Missing payment details." });

  const ad = await Advertisement.findOne({ payment_link_id: link.id });
  if (!ad) return ok(res, "No matching promotion; event logged.");

  const expected = Math.round(Number(ad.approved_amount) * 100);
  const valid =
    link.reference_id === `ad_${ad._id}` &&
    Number(link.amount) === expected &&
    Number(payment.amount) === expected &&
    payment.currency === "INR" &&
    payment.status === "captured" &&
    link.status === "paid";

  if (!valid) {
    console.error("Promotion payment validation failed:", { ad: String(ad._id), payment: payment.id });
    return res.status(400).json({ success: false, message: "Payment validation failed." });
  }

  if (ad.payment_status === "paid") {
    return ad.payment_reference === payment.id
      ? ok(res, "Payment already recorded.")
      : res.status(409).json({ success: false, message: "Promotion is already paid." });
  }

  ad.payment_status = "paid";
  ad.payment_reference = payment.id;
  ad.payment_paid_at = payment.created_at ? new Date(payment.created_at * 1000) : new Date();
  await ad.save();
  return ok(res, "Promotion payment recorded.");
}

// ---------------- promotion UPI QR ----------------
async function handleQrCredited(body, res) {
  const qr = body.payload?.qr_code?.entity;
  const payment = body.payload?.payment?.entity;
  if (!qr?.id || !payment?.id) return res.status(400).json({ success: false, message: "Missing QR details." });

  const ad = await Advertisement.findOne({ qr_code_id: qr.id });
  if (!ad) return ok(res, "No matching promotion; event logged.");

  const expected = Math.round(Number(ad.approved_amount) * 100);
  if (Number(payment.amount) !== expected || payment.currency !== "INR" || payment.status !== "captured") {
    return res.status(400).json({ success: false, message: "QR payment validation failed." });
  }

  if (ad.payment_status === "paid") return ok(res, "QR payment already recorded.");

  Object.assign(ad, {
    payment_status: "paid",
    payment_reference: payment.id,
    qr_payment_reference: payment.id,
    payment_paid_at: new Date((payment.created_at || Date.now() / 1000) * 1000),
    qr_payment_paid_at: new Date(),
    qr_code_status: qr.status === "closed" ? "closed" : ad.qr_code_status || "active",
  });
  await ad.save();
  return ok(res, "QR payment recorded.");
}

// ---------------- occasion donation (safety net) ----------------
// Records a captured payment even if the donor closed the browser
// before the frontend called /verify-payment.
async function handleOccasionCaptured(body, res) {
  const payment = body.payload?.payment?.entity;
  if (payment?.notes?.donation_type !== "occasion_money_donation" || !payment.order_id) {
    return ok(res, "Event ignored.");
  }

  const donation = await OccasionDonation.findOne({ razorpayOrderId: payment.order_id });
  if (!donation) return ok(res, "No matching donation; event logged.");
  if (donation.paymentStatus === "paid") return ok(res, "Already recorded.");

  if (Number(payment.amount) !== donation.amount * 100 || payment.currency !== "INR") {
    console.error("Occasion webhook amount mismatch:", donation.referenceCode);
    return res.status(400).json({ success: false, message: "Amount mismatch." });
  }

  donation.paymentStatus = "paid";
  donation.adminStatus = "pending_review";
  donation.razorpayPaymentId = payment.id;
  donation.paidAt = new Date((payment.created_at || Date.now() / 1000) * 1000);
  await donation.save();
  return ok(res, "Occasion donation payment recorded.");
}

async function handleRefundProcessed(body, res) {
  const refund = body.payload?.refund?.entity;
  if (!refund?.id) return ok(res, "Event ignored.");

  const donation = await OccasionDonation.findOne({ refundId: refund.id });
  if (donation && donation.paymentStatus !== "refunded") {
    donation.paymentStatus = "refunded";
    donation.refundedAt = new Date();
    donation.refundError = "";
    await donation.save();
  }
  return ok(res, "Refund recorded.");
}

router.post(
  "/webhooks/razorpay",
  asyncHandler(async (req, res) => {
    if (!config.razorpay.webhookSecret) {
      return res.status(500).json({ success: false, message: "Webhook is not configured." });
    }
    if (!verifySignature(req)) {
      return res.status(401).json({ success: false, message: "Invalid webhook signature." });
    }

    switch (req.body?.event) {
      case "payment_link.paid":
        return handlePaymentLinkPaid(req.body, res);
      case "qr_code.credited":
        return handleQrCredited(req.body, res);
      case "payment.captured":
        return handleOccasionCaptured(req.body, res);
      case "refund.processed":
        return handleRefundProcessed(req.body, res);
      default:
        return ok(res, "Event ignored.");
    }
  })
);

module.exports = router;
