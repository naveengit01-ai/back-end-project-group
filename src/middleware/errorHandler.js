const multer = require("multer");
const { config } = require("../config");

function notFound(req, res) {
  res.status(404).json({
    status: "not_found",
    message: `Route ${req.method} ${req.originalUrl} was not found.`,
  });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(error, req, res, next) {
  if (res.headersSent) return;

  // Known, client-safe errors.
  if (error.expose && error.statusCode) {
    return res.status(error.statusCode).json({
      status: error.extra?.status || "error",
      message: error.message,
      ...error.extra,
    });
  }

  if (error instanceof multer.MulterError) {
    const tooLarge = error.code === "LIMIT_FILE_SIZE";
    return res.status(tooLarge ? 413 : 400).json({
      status: tooLarge ? "file_too_large" : "upload_error",
      message: tooLarge ? "The uploaded file is too large." : error.message,
    });
  }

  if (error.message === "Not allowed by CORS") {
    return res.status(403).json({ status: "cors_blocked", message: "Origin not allowed." });
  }

  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ status: "invalid_json", message: "Request body is not valid JSON." });
  }

  if (error.type === "entity.too.large") {
    return res.status(413).json({ status: "payload_too_large", message: "Request body is too large." });
  }

  if (error.name === "ValidationError") {
    return res.status(400).json({ status: "validation_error", message: error.message });
  }

  if (error.name === "CastError") {
    return res.status(400).json({ status: "invalid_id", message: "Invalid identifier." });
  }

  if (error.code === 11000) {
    return res.status(409).json({ status: "duplicate", message: "A record with these details already exists." });
  }

  console.error(`Unhandled error on ${req.method} ${req.originalUrl}:`, error);

  return res.status(500).json({
    status: "error",
    message: "Something went wrong. Please try again.",
    ...(config.isProduction ? {} : { detail: error.message }),
  });
}

module.exports = { notFound, errorHandler };
