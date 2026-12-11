const mongoose = require("mongoose");

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isNonEmptyString = (value) =>
  typeof value === "string" && value.trim().length > 0;

const normalizeEmail = (value) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

const isValidEmail = (value) =>
  typeof value === "string" && value.length <= 254 && EMAIL_REGEX.test(value);

/** Returns "+919876543210"-style digits, or null when invalid. */
const normalizePhone = (value) => {
  if (typeof value !== "string") return null;
  const digits = value.trim().replace(/[\s()-]/g, "");
  return /^\+?\d{10,15}$/.test(digits) ? digits : null;
};

const isObjectId = (value) =>
  typeof value === "string" && mongoose.Types.ObjectId.isValid(value);

const toNumber = (value) => {
  if (value === undefined || value === null || value === "") return NaN;
  return Number(value);
};

const isValidCoordinate = (lat, lng) =>
  Number.isFinite(lat) &&
  Number.isFinite(lng) &&
  lat >= -90 &&
  lat <= 90 &&
  lng >= -180 &&
  lng <= 180;

/** Reads { lat, lng } from an object; returns null when invalid. */
const readCoords = (source) => {
  if (!source || typeof source !== "object") return null;
  const lat = toNumber(source.lat ?? source.latitude);
  const lng = toNumber(source.lng ?? source.lon ?? source.longitude);
  return isValidCoordinate(lat, lng) ? { lat, lng } : null;
};

const escapeHtml = (value = "") =>
  String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);

const clampString = (value, max) =>
  String(value ?? "").trim().slice(0, max);

module.exports = {
  EMAIL_REGEX,
  isNonEmptyString,
  normalizeEmail,
  isValidEmail,
  normalizePhone,
  isObjectId,
  toNumber,
  isValidCoordinate,
  readCoords,
  escapeHtml,
  clampString,
};
