const jwt = require("jsonwebtoken");
const { config } = require("../config");

const ISSUER = "dwjd-api";

function signUserToken(user) {
  return jwt.sign(
    {
      id: String(user._id),
      role: user.user_type,
      token_version: user.token_version ?? 0,
      typ: "user",
    },
    config.jwt.secret,
    { expiresIn: config.jwt.userExpiresIn, issuer: ISSUER }
  );
}

function signAdminToken(admin) {
  return jwt.sign(
    {
      id: String(admin._id),
      admin: true,
      user_type: "admin",
      role: admin.role,
      responsibilities: admin.responsibilities || [],
      token_version: admin.token_version ?? 0,
      typ: "admin",
    },
    config.jwt.secret,
    { expiresIn: config.jwt.adminExpiresIn, issuer: ISSUER }
  );
}

/**
 * Verifies a token. Tokens issued before the issuer claim existed are
 * still accepted so existing sessions keep working after deployment.
 */
function verifyToken(token) {
  const decoded = jwt.verify(token, config.jwt.secret, { algorithms: ["HS256"] });
  if (decoded.iss && decoded.iss !== ISSUER) {
    throw new jwt.JsonWebTokenError("Invalid token issuer.");
  }
  return decoded;
}

function readBearer(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

module.exports = { signUserToken, signAdminToken, verifyToken, readBearer };
