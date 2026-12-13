const { getLatestAndroidRelease, parseVersion, compareVersions } = require("../services/androidReleases");

// Turns away app versions that are too old (their grace period after a newer
// release is over), so everyone moves to the current version. The website is
// always current and is never checked.
//
// Which app and version a request comes from:
//   DWJD Organization desktop   User-Agent "DWJD-Organization-Desktop/1.2.0[.0]"
//   DWJD / DWJD Rider 1.2.0+    headers X-DWJD-App (user|rider) and X-DWJD-App-Version
//   DWJD / DWJD Rider <= 1.1.0  only Origin https://localhost (the Android WebView)
//                               and no version: counted as 1.1.0, the last
//                               version without the headers.
// The update check itself (/releases/...) always works, so old apps can still
// find the update.

const NATIVE_ORIGIN = "https://localhost";
const DESKTOP_UA = /DWJD-Organization-Desktop\/(\d+\.\d+\.\d+)/;
const LEGACY_PHONE_VERSION = "1.1.0";

function identify(req) {
  const desktop = DESKTOP_UA.exec(req.get("user-agent") || "");
  if (desktop) return { apps: ["desktop"], version: desktop[1] };

  const app = req.get("x-dwjd-app");
  if (app) return { apps: [app === "rider" ? "rider" : "user"], version: req.get("x-dwjd-app-version") || "0.0.0" };

  if (req.get("origin") === NATIVE_ORIGIN) return { apps: ["user", "rider"], version: LEGACY_PHONE_VERSION };
  return null;
}

async function requireSupportedAppVersion(req, res, next) {
  try {
    if (req.method === "OPTIONS" || req.path.startsWith("/releases/")) return next();
    const source = identify(req);
    if (!source) return next();

    const current = parseVersion(source.version) || [0, 0, 0];
    for (const app of source.apps) {
      const release = await getLatestAndroidRelease(app);
      const required = parseVersion(release?.required_version);
      if (required && compareVersions(current, required) < 0) {
        return res.status(426).json({
          status: "update_required",
          message: `This version of the app is no longer supported. Please update to version ${release.version} to keep using DWJD.`,
          app,
          version: release.version,
          required_version: release.required_version,
          download_url: release.download_url,
        });
      }
    }
    next();
  } catch (error) {
    // Never lock people out because the release list couldn't be read.
    console.error("App version check failed:", error.message);
    next();
  }
}

module.exports = { requireSupportedAppVersion, identify };
