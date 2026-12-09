const Advertisement = require("../models/Advertisement");
const { config } = require("../config");
const { deleteFileInFolder, extractFileId } = require("../services/drive");

const BATCH_SIZE = 50;
const LOCK_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Deactivates expired campaigns and deletes their Drive media.
 * MongoDB history is kept; only media references are cleared.
 */
async function cleanupExpiredPromotionMedia() {
  const now = new Date();
  const staleLock = new Date(now.getTime() - LOCK_TIMEOUT_MS);
  const result = { checked: 0, deactivated: 0, cleaned: 0, failed: 0, skipped: 0 };

  const deactivated = await Advertisement.updateMany(
    { is_active: true, end_date: { $lte: now } },
    { $set: { is_active: false } }
  );
  result.deactivated = deactivated.modifiedCount || 0;

  const hasMedia = {
    $or: [
      { image_drive_file_id: { $nin: ["", null] } },
      { video_drive_file_id: { $nin: ["", null] } },
      { image_url: { $nin: ["", null] } },
      { video_url: { $nin: ["", null] } },
    ],
  };
  const retryable = {
    $or: [
      { media_cleanup_status: { $in: ["pending", "failed"] } },
      { media_cleanup_status: { $exists: false } },
      { media_cleanup_status: "processing", media_cleanup_last_attempt_at: { $lte: staleLock } },
      { media_cleanup_status: "processing", media_cleanup_last_attempt_at: null },
    ],
  };
  const filter = { end_date: { $lte: now }, media_cleanup_attempts: { $lt: 10 }, $and: [hasMedia, retryable] };

  const candidates = await Advertisement.find(filter).select("_id").limit(BATCH_SIZE).lean();
  result.checked = candidates.length;

  for (const { _id } of candidates) {
    const ad = await Advertisement.findOneAndUpdate(
      { _id, ...filter },
      {
        $set: { media_cleanup_status: "processing", media_cleanup_last_attempt_at: now, media_cleanup_error: "" },
        $inc: { media_cleanup_attempts: 1 },
      },
      { returnDocument: "after" }
    );

    if (!ad) {
      result.skipped++;
      continue;
    }

    try {
      const imageId = ad.image_drive_file_id || extractFileId(ad.image_url);
      const videoId = ad.video_drive_file_id || extractFileId(ad.video_url);
      if (ad.image_url && !imageId) throw new Error("Could not identify the image Drive file.");
      if (ad.video_url && !videoId) throw new Error("Could not identify the video Drive file.");

      for (const fileId of new Set([imageId, videoId].filter(Boolean))) {
        await deleteFileInFolder(fileId, config.google.folders.advertisements);
      }

      await Advertisement.updateOne(
        { _id, media_cleanup_status: "processing" },
        {
          $set: {
            image_url: "",
            video_url: "",
            image_drive_file_id: "",
            video_drive_file_id: "",
            media_cleanup_status: "completed",
            media_cleaned_at: new Date(),
            is_active: false,
          },
        }
      );
      result.cleaned++;
    } catch (error) {
      result.failed++;
      await Advertisement.updateOne(
        { _id, media_cleanup_status: "processing" },
        { $set: { media_cleanup_status: "failed", media_cleanup_error: String(error.message).slice(0, 500), is_active: false } }
      );
    }
  }

  return result;
}

module.exports = { cleanupExpiredPromotionMedia };
