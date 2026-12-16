const crypto = require("crypto");
const { Readable } = require("stream");
const { drive } = require("../config/google");

const EXTENSIONS = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/webm": "weba",
};

const viewUrl = (fileId) =>
  `https://drive.google.com/uc?export=view&id=${fileId}`;

/**
 * Uploads a multer-style file ({ buffer, mimetype, originalname, size })
 * into a Drive folder, makes it publicly readable and returns its details.
 * The file is removed again if it cannot be shared.
 */
async function uploadPublicFile(file, { folderId, prefix = "file" }) {
  if (!folderId) {
    throw new Error("The Google Drive folder for this upload is not configured.");
  }

  const extension = EXTENSIONS[file.mimetype];
  if (!extension) throw new Error("Unsupported file format.");

  const safePrefix = String(prefix).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  const name = `${safePrefix}_${Date.now()}_${crypto.randomBytes(5).toString("hex")}.${extension}`;

  const uploaded = await drive.files.create({
    requestBody: { name, mimeType: file.mimetype, parents: [folderId] },
    media: { mimeType: file.mimetype, body: Readable.from(file.buffer) },
    fields: "id,name",
  });

  const fileId = uploaded.data.id;

  try {
    await drive.permissions.create({
      fileId,
      requestBody: { type: "anyone", role: "reader" },
    });
  } catch (error) {
    await deleteFile(fileId);
    throw error;
  }

  return {
    fileId,
    url: viewUrl(fileId),
    name: file.originalname || name,
    mimeType: file.mimetype,
    size: file.size,
    resourceType: file.mimetype.startsWith("video/") ? "video" : file.mimetype.startsWith("audio/") ? "audio" : "image",
  };
}

/** Best-effort delete; never throws. */
async function deleteFile(fileId) {
  if (!fileId) return;
  try {
    await drive.files.delete({ fileId });
  } catch (error) {
    if (error.code !== 404 && error.response?.status !== 404) {
      console.error("Drive delete failed:", fileId, error.message);
    }
  }
}

/** Deletes a file only if it lives in the given folder. Throws on failure. */
async function deleteFileInFolder(fileId, folderId) {
  if (!fileId) return;
  if (!folderId) throw new Error("Drive folder ID is missing.");

  try {
    const file = await drive.files.get({ fileId, fields: "id,parents,trashed" });
    if (file.data.trashed) return;
    if (!file.data.parents?.includes(folderId)) {
      throw new Error(`File ${fileId} is not in the expected folder.`);
    }
    await drive.files.delete({ fileId });
  } catch (error) {
    if (error.code === 404 || error.response?.status === 404) return;
    throw error;
  }
}

/** Extracts a Drive file ID from the URL formats DWJD stores. */
function extractFileId(url) {
  if (!url || typeof url !== "string") return null;

  try {
    const parsed = new URL(url);
    if (!/(^|\.)google(usercontent)?\.com$/.test(parsed.hostname)) return null;

    const queryId = parsed.searchParams.get("id");
    if (queryId) return queryId;

    const match = parsed.pathname.match(/\/(?:file\/)?d\/([a-zA-Z0-9_-]+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** Converts a stored Drive URL into a thumbnail URL that renders in <img>. */
function toThumbnailUrl(url, size = "w400") {
  const fileId = extractFileId(url);
  return fileId
    ? `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=${size}`
    : url || "";
}

/**
 * Streams a Drive file's bytes (optionally one byte range) for re-serving,
 * e.g. a wish's song to an <audio> element. Resolves to the axios response:
 * { status, headers, data: Readable }.
 */
function streamFile(fileId, range) {
  return drive.files.get(
    { fileId, alt: "media" },
    { responseType: "stream", headers: range ? { Range: range } : {} }
  );
}

module.exports = {
  uploadPublicFile,
  streamFile,
  deleteFile,
  deleteFileInFolder,
  extractFileId,
  toThumbnailUrl,
};
