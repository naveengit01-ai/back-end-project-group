const { drive } = require("../config/google");
const { config } = require("../config");

// Android app releases are APK files in Google Drive, uploaded by
// scripts/publish-android-release.js. Each one carries app properties: the
// release tag, its version and which app it is ("user" for DWJD, "rider" for
// DWJD Rider, "desktop" for the DWJD Organization Windows installer). They're
// found by these tags, so no folder setting is needed.
// Files published before the rider app existed have no app: they're DWJD.
const RELEASE_TAG = "dwjdAndroidRelease";
const APPS = ["user", "rider", "desktop"];
const CACHE_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const parseVersion = (value) => {
  const match = VERSION.exec(String(value ?? ""));
  return match ? match.slice(1).map(Number) : null;
};
const compareVersions = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const appOf = (file) => file.appProperties?.app || "user";

// Drive's usual download link (drive.google.com/uc?export=download) stops at a
// "can't scan this file for viruses" page for APKs. This is the address that
// page's "Download anyway" button goes to, so the phone gets the file at once.
const downloadUrl = (fileId) =>
  `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`;

// How long people may keep using an older version once a newer one is
// published. After that the apps block themselves until they're updated
// ("Update required"). A release published as required (appProperty
// required=1, publish script --required) is required at once.
const graceDays = () => {
  const days = Number(config.updateGraceDays);
  return Number.isFinite(days) && days >= 0 ? days : 7;
};

// Every release of each app, newest first: { user: [...], rider: [...], desktop: [...] }.
async function fetchReleases() {
  const { data } = await drive.files.list({
    q: `appProperties has { key='${RELEASE_TAG}' and value='1' } and trashed = false`,
    fields: "files(id,size,createdTime,modifiedTime,appProperties)",
    pageSize: 500,
  });

  const releases = {};
  for (const file of data.files || []) {
    const app = appOf(file);
    const parts = parseVersion(file.appProperties?.version);
    if (!APPS.includes(app) || !parts) continue;
    (releases[app] ||= []).push({
      parts,
      version: parts.join("."),
      download_url: downloadUrl(file.id),
      size: Number(file.size) || null,
      // The first upload of a version starts its grace period; re-uploading
      // the same version (a fixed build) doesn't restart it.
      created_at: file.createdTime || file.modifiedTime || null,
      published_at: file.modifiedTime || file.createdTime || null,
      required_now: file.appProperties?.required === "1",
    });
  }
  for (const list of Object.values(releases)) list.sort((a, b) => compareVersions(b.parts, a.parts));
  return releases;
}

const requiredAfter = (release) =>
  release.required_now || !release.created_at
    ? new Date(release.created_at || 0)
    : new Date(new Date(release.created_at).getTime() + graceDays() * 24 * 60 * 60 * 1000);

// What an app needs to know: the newest release, when it becomes required,
// and the oldest version still allowed today (required_version: the newest
// release whose grace period is over; older apps must update to use DWJD).
function describe(list) {
  if (!list?.length) return null;
  const [latest] = list;
  const now = Date.now();
  const required = list.find((r) => requiredAfter(r).getTime() <= now);
  return {
    version: latest.version,
    download_url: latest.download_url,
    size: latest.size,
    published_at: latest.published_at,
    required_after: requiredAfter(latest).toISOString(),
    required_version: required ? required.version : null,
    grace_days: latest.required_now ? 0 : graceDays(),
  };
}

let cached = { until: 0, value: {} };
let inFlight = null;

/**
 * The newest published release of an app ("user", "rider" or "desktop"):
 * { version, download_url, size, published_at, required_after,
 * required_version, grace_days }, or null. Cached for a few minutes; if
 * Drive can't be reached, the last good answer is kept and Drive is asked
 * again a minute later.
 */
async function getLatestAndroidRelease(app = "user") {
  if (Date.now() >= cached.until) {
    if (!inFlight) {
      inFlight = fetchReleases()
        .then((value) => {
          cached = { until: Date.now() + CACHE_MS, value };
        })
        .catch((error) => {
          console.error("Android release lookup failed:", error.message);
          cached = { until: Date.now() + RETRY_MS, value: cached.value };
        })
        .finally(() => {
          inFlight = null;
        });
    }
    await inFlight;
  }
  return describe(cached.value[app]);
}

// Where a welcome email sends people for their app: the newest release on
// Drive, or the fallback link in the environment, or "" if there is neither.
const FALLBACK_URLS = {
  rider: () => config.riderAppDownloadUrl,
  desktop: () => config.adminAppDownloadUrl,
  user: () => "",
};

async function getAppDownloadUrl(app) {
  try {
    const release = await getLatestAndroidRelease(app);
    if (release?.download_url) return release.download_url;
  } catch (error) {
    console.error(`Download link for ${app} failed:`, error.message);
  }
  return FALLBACK_URLS[app]?.() || "";
}

module.exports = { getLatestAndroidRelease, getAppDownloadUrl, describeReleases: describe, RELEASE_TAG, APPS, appOf, parseVersion, compareVersions, downloadUrl };
