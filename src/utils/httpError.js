class HttpError extends Error {
  /**
   * @param {number} statusCode HTTP status code.
   * @param {string} message Message safe to show to the client.
   * @param {object} [extra] Extra JSON fields (e.g. { status: "otp_required" }).
   */
  constructor(statusCode, message, extra = {}) {
    super(message);
    this.statusCode = statusCode;
    this.extra = extra;
    this.expose = true;
  }
}

/** Wraps an async route so rejected promises reach the error handler. */
const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

module.exports = { HttpError, asyncHandler };
