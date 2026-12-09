const Razorpay = require("razorpay");
const { config } = require("./index");
const { HttpError } = require("../utils/httpError");

const { keyId, keySecret, mode } = config.razorpay;

const keyMode = !keyId
  ? "missing"
  : keyId.startsWith("rzp_test_")
    ? "test"
    : keyId.startsWith("rzp_live_")
      ? "live"
      : "unknown";

const razorpay =
  keyId && keySecret
    ? new Razorpay({ key_id: keyId, key_secret: keySecret })
    : null;

if (!razorpay) {
  console.warn("⚠️  Razorpay keys are not configured. Payments are disabled.");
} else if (mode === "test" && keyMode !== "test") {
  console.warn(
    "⚠️  RAZORPAY_MODE is 'test' but the configured key is not a test key. " +
      "Payments are blocked until you set rzp_test_ keys (or RAZORPAY_MODE=live)."
  );
} else {
  console.log(`💳 Razorpay ready in ${keyMode.toUpperCase()} mode`);
}

/**
 * Throws unless payments can safely be created.
 * In test mode a live key is refused so real money never moves.
 */
function assertPaymentsEnabled() {
  if (!razorpay) {
    throw new HttpError(503, "Payments are not configured on the server.");
  }

  if (mode === "test" && keyMode !== "test") {
    throw new HttpError(
      503,
      "Payments are running in test mode. Configure Razorpay test keys (rzp_test_...) on the server."
    );
  }

  return razorpay;
}

module.exports = {
  razorpay,
  assertPaymentsEnabled,
  paymentMode: mode === "test" ? "test" : keyMode,
  publicKeyId: keyId,
};
