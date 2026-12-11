const crypto = require("crypto");
const { config } = require("../config");

/** Cryptographically secure 6-digit OTP. */
const generateOtp = () => crypto.randomInt(100000, 1000000).toString();

/** HMAC an OTP so the raw code is never stored. */
const hashOtp = (otp, purpose = "otp") =>
  crypto
    .createHmac("sha256", config.jwt.secret)
    .update(`${purpose}:${otp}`)
    .digest("hex");

const sha256 = (value) =>
  crypto.createHash("sha256").update(String(value)).digest("hex");

/** Constant-time comparison of two hex strings. */
const safeEqualHex = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

/** Constant-time comparison of two UTF-8 strings. */
const safeEqual = (a, b) => {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("hex");

const temporaryPassword = () => crypto.randomBytes(18).toString("base64url");

/** Password rules shared by signup, reset and admin password change. */
const validatePassword = (password) => {
  if (typeof password !== "string") return "Password is required.";
  if (password.length < 8) return "Password must be at least 8 characters.";
  if (password.length > 128) return "Password cannot exceed 128 characters.";
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    return "Password must contain at least one letter and one number.";
  }
  return null;
};

module.exports = {
  generateOtp,
  hashOtp,
  sha256,
  safeEqualHex,
  safeEqual,
  randomToken,
  temporaryPassword,
  validatePassword,
};
