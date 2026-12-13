const express = require("express");
const { asyncHandler } = require("../utils/httpError");
const { getLatestAndroidRelease } = require("../services/androidReleases");

const router = express.Router();

// Newest Android app version, for the apps' "Update available" message.
// ?app=rider asks about DWJD Rider; anything else (or nothing, as DWJD 1.0.0
// sends) means DWJD. Public: it only says which version exists and where to
// download it.
router.get(
  "/releases/android/latest",
  asyncHandler(async (req, res) => {
    const app = req.query.app === "rider" ? "rider" : "user";
    const release = await getLatestAndroidRelease(app);
    res.set("Cache-Control", "public, max-age=300");
    res.json({ status: "ok", app, ...(release || { version: null }) });
  })
);

// Newest DWJD Organization (Windows) installer, for the desktop app's
// "Update available" banner. Public, like the Android one.
router.get(
  "/releases/desktop/latest",
  asyncHandler(async (req, res) => {
    const release = await getLatestAndroidRelease("desktop");
    res.set("Cache-Control", "public, max-age=300");
    res.json({ status: "ok", app: "desktop", ...(release || { version: null }) });
  })
);

module.exports = router;
