const axios = require("axios");
const { config } = require("../config");
const { escapeHtml } = require("../utils/validators");

async function sendEmail({ to, subject, html }) {
  if (!config.email.brevoApiKey) {
    throw new Error("Email service (BREVO_API_KEY) is not configured.");
  }

  await axios.post(
    "https://api.brevo.com/v3/smtp/email",
    {
      sender: {
        name: config.email.senderName,
        email: config.email.senderEmail,
      },
      to: [{ email: to }],
      subject,
      htmlContent: html,
    },
    {
      timeout: 15000,
      headers: {
        "api-key": config.email.brevoApiKey,
        "Content-Type": "application/json",
      },
    }
  );
}

/** Sends an email without failing the request; returns true/false. */
async function trySendEmail(message) {
  try {
    await sendEmail(message);
    return true;
  } catch (error) {
    console.error(
      `Email "${message.subject}" to ${message.to} failed:`,
      error.response?.data || error.message
    );
    return false;
  }
}

// ------------------------------------------------------------------
// Branded layout shared by every DWJD email
// ------------------------------------------------------------------

const BRAND = "#0f766e";

function layout({ title, preheader = "", body, accent = BRAND }) {
  return `<!DOCTYPE html>
<html>
  <body style="margin:0;padding:0;background:#f1f5f9;font-family:Segoe UI,Arial,sans-serif;color:#0f172a;">
    <span style="display:none;max-height:0;overflow:hidden;">${escapeHtml(preheader)}</span>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:28px 12px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #e2e8f0;">
          <tr>
            <td style="background:linear-gradient(135deg,${accent},#064e3b);padding:28px 32px;color:#ffffff;">
              <div style="font-size:13px;letter-spacing:3px;font-weight:700;opacity:.85;">DWJD</div>
              <div style="font-size:22px;font-weight:800;margin-top:6px;">${escapeHtml(title)}</div>
            </td>
          </tr>
          <tr><td style="padding:30px 32px;font-size:15px;line-height:1.7;color:#334155;">${body}</td></tr>
          <tr>
            <td style="background:#f8fafc;padding:18px 32px;font-size:12px;color:#94a3b8;text-align:center;">
              Don't Waste, Just Donate · This is an automated message from DWJD.
            </td>
          </tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

const otpBlock = (otp) =>
  `<div style="margin:22px 0;padding:18px;text-align:center;background:#f0fdfa;border:1px dashed ${BRAND};border-radius:14px;">
     <div style="font-size:34px;font-weight:800;letter-spacing:10px;color:${BRAND};">${escapeHtml(otp)}</div>
   </div>`;

const button = (href, label, color = BRAND) =>
  `<p style="margin:26px 0;"><a href="${escapeHtml(href)}" style="display:inline-block;background:${color};color:#ffffff;padding:13px 26px;border-radius:10px;text-decoration:none;font-weight:700;">${escapeHtml(label)}</a></p>`;

const infoBox = (rows) =>
  `<table role="presentation" width="100%" style="margin:18px 0;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">
     ${rows
       .map(
         ([label, value]) =>
           `<tr><td style="padding:10px 16px;color:#64748b;font-size:13px;width:40%;">${escapeHtml(label)}</td><td style="padding:10px 16px;font-weight:600;">${escapeHtml(value)}</td></tr>`
       )
       .join("")}
   </table>`;

const templates = {
  signupOtp: (otp) => ({
    subject: "Your DWJD verification code",
    html: layout({
      title: "Verify your email",
      preheader: `Your DWJD code is ${otp}`,
      body: `<p>Use this code to verify your DWJD account. It is valid for <strong>10 minutes</strong>.</p>${otpBlock(otp)}<p style="font-size:13px;color:#64748b;">Never share this code with anyone. DWJD will never ask for it.</p>`,
    }),
  }),

  passwordResetOtp: (name, otp) => ({
    subject: "DWJD password reset code",
    html: layout({
      title: "Reset your password",
      preheader: `Your reset code is ${otp}`,
      body: `<p>Hello ${escapeHtml(name || "there")},</p><p>Use this code to reset your password. It expires in <strong>10 minutes</strong>.</p>${otpBlock(otp)}<p style="font-size:13px;color:#64748b;">If you didn't request this, you can safely ignore this email.</p>`,
    }),
  }),

  donationCreated: (donation, otp) => ({
    subject: "Your DWJD donation request is live",
    html: layout({
      title: "Thank you for donating! 💚",
      preheader: `Pickup code ${otp}`,
      body: `<p>Hello ${escapeHtml(donation.donor_name)},</p>
        <p>Your donation request is live. We are finding a nearby rider for you.</p>
        ${infoBox([
          ["Item", donation.item_name],
          ["Quantity", String(donation.quantity)],
          ["Pickup", donation.pickup_location],
        ])}
        <p>Share this <strong>pickup code</strong> with the rider only when they arrive:</p>
        ${otpBlock(otp)}
        ${button(`${config.frontendUrl}/afterlogin/donate/track/${donation._id}`, "Track live")}`,
    }),
  }),

  donationAccepted: (donation) => ({
    subject: "A rider is on the way 🛵",
    html: layout({
      title: "Rider assigned",
      body: `<p>Good news! <strong>${escapeHtml(donation.rider_name || "A DWJD rider")}</strong> accepted your donation and is heading to your pickup location.</p>
        ${button(`${config.frontendUrl}/afterlogin/donate/track/${donation._id}`, "Track rider live")}`,
    }),
  }),

  donationDelivered: (donation) => ({
    subject: "Your donation was delivered 🎉",
    html: layout({
      title: "Delivered successfully",
      body: `<p>Hello ${escapeHtml(donation.donor_name)},</p><p>Your donation <strong>${escapeHtml(donation.item_name)}</strong> has been delivered${
        donation.delivery_destination?.name
          ? ` to <strong>${escapeHtml(donation.delivery_destination.name)}</strong>`
          : ""
      }. Thank you for making a difference!</p>${
        donation.delivery_proof?.photo_url
          ? `<p><strong>Proof of delivery</strong> (GPS-verified at the destination):</p><p><img src="${escapeHtml(
              donation.delivery_proof.photo_url
            )}" alt="Delivery photo" style="max-width:100%;border-radius:12px" /></p>`
          : ""
      }`,
    }),
  }),

  donationReported: (donation) => ({
    subject: "Your donation pickup was cancelled",
    html: layout({
      title: "Pickup cancelled by the rider",
      body: `<p>Hello ${escapeHtml(donation.donor_name)},</p><p>The rider could not accept <strong>${escapeHtml(
        donation.item_name
      )}</strong> at pickup.</p><p><strong>Reason:</strong> ${escapeHtml(donation.cancel_reason || "Not specified")}</p><p>Please make sure items are fresh, packed and ready before donating again. Riders will see this note on your next donation.</p>`,
    }),
  }),

  riderRequestReceived: (firstName) => ({
    subject: "Your DWJD rider application was received",
    html: layout({
      title: "Application received",
      body: `<p>Hi ${escapeHtml(firstName)},</p><p>Thank you for applying to ride with DWJD. Our team will review your application within <strong>24 hours</strong> and email you the next steps.</p>`,
    }),
  }),

  riderRejected: (name, reason) => ({
    subject: "Update on your DWJD rider application",
    html: layout({
      title: "Application update",
      accent: "#b91c1c",
      body: `<p>Hello ${escapeHtml(name)},</p><p>After reviewing your application, we are unable to approve it at this time.</p>
        <div style="margin:18px 0;padding:16px;background:#fef2f2;border-left:4px solid #dc2626;border-radius:8px;"><strong>Reason:</strong><br/>${escapeHtml(reason)}</div>
        <p>Thank you for your interest in DWJD.</p>`,
    }),
  }),

  riderConverted: (user) => ({
    subject: "Your DWJD account is now a Rider account",
    html: layout({
      title: "Welcome to the rider team 🛵",
      body: `<p>Hello ${escapeHtml(user.first_name)},</p><p>Your rider application was approved and your existing account has been upgraded.</p>
        ${infoBox([["Username", user.username], ["Account type", "Rider"]])}
        <p>Open the <strong>DWJD Rider</strong> app and sign in with your existing password or Google sign-in.
        From now on this account signs in to the DWJD Rider app only.</p>`,
    }),
  }),

  riderCredentials: (rider, password) => ({
    subject: "Welcome to DWJD - your rider account",
    html: layout({
      title: "Your rider account is ready",
      body: `<p>Hello ${escapeHtml(rider.first_name)},</p><p>Your DWJD rider account has been created.</p>
        ${infoBox([["Email", rider.email], ["Temporary password", password]])}
        <p>Open the <strong>DWJD Rider</strong> app and sign in with this email and password. Then choose your own
        password with "Forgot password" on the sign-in screen.</p>`,
    }),
  }),

  adminCredentials: ({ firstName, username, password, role, responsibilities }) => ({
    subject: "Your DWJD admin account",
    html: layout({
      title: "Welcome to DWJD Administration",
      accent: "#6d28d9",
      body: `<p>Hello ${escapeHtml(firstName)},</p><p>An administrator account has been created for you.</p>
        ${infoBox([
          ["Username", username],
          ["Temporary password", password],
          ["Role", role.toUpperCase()],
          ["Responsibilities", responsibilities.join(", ")],
        ])}
        <p>You will be asked to choose a new password on first login.</p>
        <p>Sign in with the <strong>DWJD Organization</strong> desktop app for Windows.${
          config.adminAppDownloadUrl ? "" : " If you don't have it yet, ask your general manager for the installer."
        }</p>
        ${config.adminAppDownloadUrl ? button(config.adminAppDownloadUrl, "Download the desktop app", "#6d28d9") : ""}`,
    }),
  }),

  promotionReceived: (contactPerson, title) => ({
    subject: "DWJD received your promotion request",
    html: layout({
      title: "Promotion request received",
      body: `<p>Hello ${escapeHtml(contactPerson)},</p><p>We received your promotion request for <strong>${escapeHtml(title)}</strong>. Our team will review it within 24 hours and email you about approval and payment.</p><p style="font-size:13px;color:#64748b;">Submission does not mean the campaign is approved or that payment was received.</p>`,
    }),
  }),

  promotionPaymentLink: ({ ownerName, brandName, amount, url }) => ({
    subject: "DWJD promotion approved - payment required",
    html: layout({
      title: "Your promotion was approved",
      body: `<p>Hello ${escapeHtml(ownerName)},</p><p>Your promotion for <strong>${escapeHtml(brandName)}</strong> has been approved.</p>
        ${infoBox([["Approved amount", `₹${Number(amount).toFixed(2)}`]])}
        ${button(url, "Pay securely")}
        <p style="font-size:13px;color:#64748b;">The campaign goes live after payment is verified.</p>`,
    }),
  }),

  wishInvitation: ({ recipientName, occasionType, occasionTitle, scheduledTime, url }) => ({
    subject: "🎁 A special surprise is waiting for you!",
    html: layout({
      title: "A special surprise is waiting",
      accent: "#7c3aed",
      body: `<p style="text-align:center;font-size:44px;margin:0;">🎁</p>
        <p>Hello ${escapeHtml(recipientName)},</p>
        <p>Someone prepared a special surprise for your <strong>${escapeHtml(occasionType)}</strong>.</p>
        <h2 style="color:#7c3aed;">${escapeHtml(occasionTitle)}</h2>
        <p>It unlocks at <strong>${escapeHtml(scheduledTime)} IST</strong>.</p>
        ${button(url, "Open your surprise", "#7c3aed")}`,
    }),
  }),
};

module.exports = { sendEmail, trySendEmail, templates };
