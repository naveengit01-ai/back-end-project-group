const helmet = require("helmet");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const { config } = require("../config");

function isAllowedOrigin(origin) {
  return (
    !origin ||
    config.cors.origins.includes(origin) ||
    config.cors.previewPattern.test(origin)
  );
}

const corsMiddleware = cors({
  origin: (origin, callback) => {
    if (isAllowedOrigin(origin)) return callback(null, true);
    const error = new Error("Not allowed by CORS");
    error.statusCode = 403;
    return callback(error);
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  // X-DWJD-App(-Version): which Android app and version sent the request (middleware/appVersion.js).
  allowedHeaders: ["Content-Type", "Authorization", "Accept", "X-DWJD-App", "X-DWJD-App-Version"],
  credentials: true,
  maxAge: 600,
});

const helmetMiddleware = helmet({
  // The API serves JSON only; the OAuth flow redirects to the frontend.
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" },
});

/**
 * Removes MongoDB operator keys ($gt, $where, "a.b") from user input
 * so request bodies can never become query operators.
 */
function stripOperators(value, depth = 0) {
  if (depth > 10 || value === null || typeof value !== "object") return value;

  if (Array.isArray(value)) {
    return value.map((item) => stripOperators(item, depth + 1));
  }

  for (const key of Object.keys(value)) {
    if (key.startsWith("$") || key.includes(".")) {
      delete value[key];
    } else {
      value[key] = stripOperators(value[key], depth + 1);
    }
  }
  return value;
}

function sanitizeInput(req, res, next) {
  if (req.body) stripOperators(req.body);
  if (req.params) stripOperators(req.params);
  if (req.query) {
    for (const key of Object.keys(req.query)) {
      if (key.startsWith("$") || key.includes(".")) delete req.query[key];
      else if (typeof req.query[key] === "object") stripOperators(req.query[key]);
    }
  }
  next();
}

const limiter = (windowMinutes, max, message) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit: max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { status: "rate_limited", message },
  });

const limits = {
  global: limiter(15, 1500, "Too many requests. Please slow down."),
  auth: limiter(15, 30, "Too many login attempts. Please try again in a few minutes."),
  otp: limiter(15, 10, "Too many code requests. Please try again later."),
  publicForm: limiter(60, 15, "Too many submissions. Please try again later."),
  ai: limiter(1, 15, "You're sending messages too fast. Please wait a moment."),
  location: limiter(1, 120, "Location updates are too frequent."),
};

module.exports = {
  corsMiddleware,
  helmetMiddleware,
  sanitizeInput,
  limits,
  isAllowedOrigin,
};
