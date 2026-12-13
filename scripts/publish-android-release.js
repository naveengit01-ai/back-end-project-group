#!/usr/bin/env node
// Publishes a signed Android APK of DWJD or DWJD Rider to Google Drive. The
// apps' "Update available" message finds it there through
// GET /releases/android/latest (?app=rider for DWJD Rider).
//
//   node scripts/publish-android-release.js <path-to-apk> <version> [user|rider]
//
// The app is "user" (DWJD) unless you say rider. Normally run for you by
// project_group's build: npm run android:release
//
// Uses the Drive account in .env (GOOGLE_OAUTH_CLIENT_ID/SECRET and
// GOOGLE_OAUTH_REFRESH_TOKEN), the same account the server uploads photos
// with. The APK goes into the "DWJD Android releases" folder and anyone with
// the link can download it. Publishing a version of an app again replaces its
// file and keeps the same link.
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env"), quiet: true });

const fs = require("fs");
const { drive } = require("../src/config/google");
const { RELEASE_TAG, APPS, appOf, parseVersion, downloadUrl } = require("../src/services/androidReleases");

const APP_FILE_NAMES = { user: "DWJD", rider: "DWJD-Rider" };

const FOLDER_NAME = "DWJD Android releases";
const FOLDER_TAG = "dwjdAndroidReleases";
const APK_MIME = "application/vnd.android.package-archive";

async function releasesFolder() {
  const { data } = await drive.files.list({
    q: `appProperties has { key='${FOLDER_TAG}' and value='1' } and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: "files(id)",
  });
  if (data.files?.length) return data.files[0].id;

  const created = await drive.files.create({
    requestBody: {
      name: FOLDER_NAME,
      mimeType: "application/vnd.google-apps.folder",
      appProperties: { [FOLDER_TAG]: "1" },
    },
    fields: "id",
  });
  return created.data.id;
}

async function main() {
  const [apkPath, version, app = "user"] = process.argv.slice(2);
  if (!apkPath || !version) {
    throw new Error("Usage: node scripts/publish-android-release.js <path-to-apk> <version> [user|rider]");
  }
  if (!parseVersion(version)) throw new Error(`Version must look like 1.2.3, not "${version}".`);
  if (!APPS.includes(app)) throw new Error(`The app must be user or rider, not "${app}".`);
  if (!fs.existsSync(apkPath)) throw new Error(`No APK at ${apkPath}.`);
  if (!process.env.GOOGLE_OAUTH_REFRESH_TOKEN) {
    throw new Error("No Drive account: GOOGLE_OAUTH_REFRESH_TOKEN is missing from .env.");
  }

  const folderId = await releasesFolder();
  const name = `${APP_FILE_NAMES[app]}-${version}.apk`;
  const appProperties = { [RELEASE_TAG]: "1", version, app };
  const media = () => ({ mimeType: APK_MIME, body: fs.createReadStream(apkPath) });

  const { data: existing } = await drive.files.list({
    q:
      `appProperties has { key='${RELEASE_TAG}' and value='1' } and ` +
      `appProperties has { key='version' and value='${version}' } and trashed = false`,
    fields: "files(id,appProperties)",
  });
  const sameRelease = (existing.files || []).find((file) => appOf(file) === app);

  let fileId;
  if (sameRelease) {
    fileId = sameRelease.id;
    await drive.files.update({ fileId, requestBody: { name, appProperties }, media: media(), fields: "id" });
  } else {
    const { data } = await drive.files.create({
      requestBody: { name, mimeType: APK_MIME, parents: [folderId], appProperties },
      media: media(),
      fields: "id",
    });
    fileId = data.id;
  }

  await drive.permissions.create({ fileId, requestBody: { type: "anyone", role: "reader" } });

  const { data: file } = await drive.files.get({ fileId, fields: "size" });
  if (Number(file.size) !== fs.statSync(apkPath).size) {
    throw new Error(`Drive has ${file.size} bytes for ${name}, but the APK is ${fs.statSync(apkPath).size} bytes.`);
  }

  console.log(`Published ${name} (${sameRelease ? "replaced" : "new"}) in "${FOLDER_NAME}".`);
  console.log(`Download link: ${downloadUrl(fileId)}`);
  console.log(`Drive page: https://drive.google.com/file/d/${fileId}/view`);
}

main().catch((error) => {
  console.error(`Publishing failed: ${error.message}`);
  process.exit(1);
});
