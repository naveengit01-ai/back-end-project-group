require("dotenv").config();
const mongoose = require("mongoose");
const { google } = require("googleapis");

const OccasionDonation = require("../src/models/OccasionDonation");

// Copy the env names from Mongod.js lines 37-42
const googleOAuthClient = new google.auth.OAuth2(
  process.env.GOOGLE_OAUTH_CLIENT_ID,
  process.env.GOOGLE_OAUTH_CLIENT_SECRET,
  process.env.GOOGLE_OAUTH_REDIRECT_URI
);

googleOAuthClient.setCredentials({
  refresh_token: process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
});

const drive = google.drive({ version: "v3", auth: googleOAuthClient });

async function run() {
  await mongoose.connect(process.env.MONGO_URI); // <- your name from mongoose.connect

  const donations = await OccasionDonation.find({ "media.0": { $exists: true } });

  let shared = 0;
  let failed = 0;

  for (const donation of donations) {
    for (const item of donation.media) {
      if (!item.driveFileId) continue;

      try {
        await drive.permissions.create({
          fileId: item.driveFileId,
          requestBody: { role: "reader", type: "anyone" },
        });
        shared++;
        console.log("Shared", item.driveFileId);
      } catch (err) {
        failed++;
        console.error("Could not share", item.driveFileId, err.message);
      }
    }
  }

  console.log(`Done. Shared: ${shared}, failed: ${failed}`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});