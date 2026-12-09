const cron = require("node-cron");
const { config } = require("../config");
const { cleanupExpiredPromotionMedia } = require("./promotionCleanup");
const { processOccasionWishEmails } = require("./wishEmails");

/** Wraps a job so overlapping runs are skipped and errors are logged. */
function guarded(name, fn) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } catch (error) {
      console.error(`Job "${name}" failed:`, error.message);
    } finally {
      running = false;
    }
  };
}

function startJobs() {
  if (!config.jobsEnabled) {
    console.log("⏸️  Background jobs disabled (ENABLE_JOBS=false)");
    return;
  }

  cron.schedule("*/5 * * * *", guarded("promotion-cleanup", cleanupExpiredPromotionMedia));
  cron.schedule("* * * * *", guarded("wish-emails", processOccasionWishEmails));
  console.log("⏱️  Background jobs scheduled");
}

module.exports = { startJobs };
