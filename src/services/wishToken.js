const crypto = require("crypto");
const { config } = require("../config");

function getKey() {
  const key = config.wishTokenKey;
  if (!key || !/^[a-f0-9]{64}$/i.test(key)) {
    throw new Error(
      "WISH_TOKEN_ENCRYPTION_KEY must be a 64-character hexadecimal key."
    );
  }
  return Buffer.from(key, "hex");
}

function encryptWishToken(token) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((b) => b.toString("hex")).join(":");
}

function decryptWishToken(value) {
  const [ivHex, tagHex, dataHex] = String(value || "").split(":");
  if (!ivHex || !tagHex || !dataHex) throw new Error("Invalid encrypted wishes token.");

  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]).toString("utf8");
}

module.exports = { encryptWishToken, decryptWishToken };
