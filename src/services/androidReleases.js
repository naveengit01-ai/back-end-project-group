const { drive } = require("../config/google");

// Android app releases are APK files in Google Drive, uploaded by
// scripts/publish-android-release.js. Each one carries these app properties
// (tag + version), so they're found without any folder setting.
const RELEASE_TAG = "dwjdAndroidRelease";
const CACHE_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const parseVersion = (value) => {
  const match = VERSION.exec(String(value ?? ""));
  return match ? match.slice(1).map(Number) : null;
};
const compareVersions = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// Drive's usual download link (drive.google.com/uc?export=download) stops at a
// "can't scan this file for viruses" page for APKs. This is the address that
// page's "Download anyway" button goes to, so the phone gets the file at once.
const downloadUrl = (fileId) =>
  `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`;

async function fetchLatestRelease() {
  const { data } = await drive.files.list({
    q: `appProperties has { key='${RELEASE_TAG}' and value='1' } and trashed = false`,
    fields: "files(id,size,createdTime,modifiedTime,appProperties)",
    pageSize: 200,
  });

  let latest = null;
  for (const file of data.files || []) {
    const parts = parseVersion(file.appProperties?.version);
    if (parts && (!latest || compareVersions(parts, latest.parts) > 0)) latest = { parts, file };
  }
  if (!latest) return null;

  return {
    version: latest.parts.join("."),
    download_url: downloadUrl(latest.file.id),
    size: Number(latest.file.size) || null,
    published_at: latest.file.modifiedTime || latest.file.createdTime || null,
  };
}

let cached = { until: 0, value: null };
let inFlight = null;

/**
 * The newest published Android release ({ version, download_url, size,
 * published_at }) or null. Cached for a few minutes; if Drive can't be
 * reached, the last good answer is kept and Drive is asked again a minute later.
 */
async function getLatestAndroidRelease() {
  if (Date.now() < cached.until) return cached.value;
  if (!inFlight) {
    inFlight = fetchLatestRelease()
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
  return cached.value;
}

module.exports = { getLatestAndroidRelease, RELEASE_TAG, parseVersion, compareVersions, downloadUrl };
