const OccasionDonation = require("../models/OccasionDonation");
const { config } = require("../config");
const { sendEmail, templates } = require("../services/email");
const { decryptWishToken } = require("../services/wishToken");

const MAX_ATTEMPTS = 5;

/** Sends wishes invitations that are due (2 minutes before the occasion). */
async function processOccasionWishEmails() {
  const now = new Date();

  // Recover records stuck in "sending" after a crash or restart.
  await OccasionDonation.updateMany(
    {
      wishEmailStatus: "sending",
      updatedAt: { $lte: new Date(now.getTime() - 10 * 60 * 1000) },
      wishEmailAttempts: { $lt: MAX_ATTEMPTS },
    },
    { $set: { wishEmailStatus: "failed", wishEmailLastError: "Previous attempt did not finish. Retrying." } }
  );

  const due = await OccasionDonation.find({
    adminStatus: "approved",
    paymentStatus: "paid",
    wishEmailStatus: { $in: ["pending", "failed"] },
    wishEmailScheduledAt: { $lte: now },
    wishEmailAttempts: { $lt: MAX_ATTEMPTS },
    recipientEmail: { $ne: "" },
  })
    .select("_id")
    .limit(20)
    .lean();

  for (const { _id } of due) {
    const donation = await OccasionDonation.findOneAndUpdate(
      {
        _id,
        adminStatus: "approved",
        paymentStatus: "paid",
        wishEmailStatus: { $in: ["pending", "failed"] },
        wishEmailAttempts: { $lt: MAX_ATTEMPTS },
      },
      { $set: { wishEmailStatus: "sending", wishEmailLastError: "" }, $inc: { wishEmailAttempts: 1 } },
      { returnDocument: "after" }
    ).select("+wishAccessTokenEncrypted");

    if (!donation) continue;

    try {
      const token = decryptWishToken(donation.wishAccessTokenEncrypted);
      const scheduledTime = new Intl.DateTimeFormat("en-IN", {
        dateStyle: "full",
        timeStyle: "short",
        timeZone: "Asia/Kolkata",
      }).format(donation.scheduledAt);

      await sendEmail({
        to: donation.recipientEmail,
        ...templates.wishInvitation({
          recipientName: donation.recipientName,
          occasionType: donation.occasionType,
          occasionTitle: donation.occasionTitle || donation.occasionType,
          scheduledTime,
          url: `${config.frontendUrl}/wishes/${token}`,
        }),
      });

      await OccasionDonation.updateOne(
        { _id, wishEmailStatus: "sending" },
        { $set: { wishEmailStatus: "sent", wishEmailSentAt: new Date(), greetingStatus: "sent", greetingSentAt: new Date() } }
      );
    } catch (error) {
      console.error("Wishes email failed:", donation.referenceCode, error.message);
      await OccasionDonation.updateOne(
        { _id, wishEmailStatus: "sending" },
        { $set: { wishEmailStatus: "failed", wishEmailLastError: String(error.message).slice(0, 2000) } }
      );
    }
  }
}

module.exports = { processOccasionWishEmails };
