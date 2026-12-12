const express = require("express");
const { asyncHandler } = require("../utils/httpError");
const { getLatestAndroidRelease } = require("../services/androidReleases");

const router = express.Router();

// Newest Android app version, for the app's "Update available" message.
// Public: it only says which version exists and where to download it.
router.get(
  "/releases/android/latest",
  asyncHandler(async (req, res) => {
    const release = await getLatestAndroidRelease();
    res.set("Cache-Control", "public, max-age=300");
    res.json({ status: "ok", ...(release || { version: null }) });
  })
);

module.exports = router;
