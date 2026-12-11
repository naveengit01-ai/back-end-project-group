const axios = require("axios");
const { config } = require("../config");
const { distanceKm } = require("../utils/geo");

/*
 * Delivery proof checks.
 *
 * 1. Photo location: the GPS fix taken with the photo (also printed on the
 *    photo) must be close to the destination the rider chose.
 * 2. Rider location: a fresh GPS fix taken when the rider submits must also be
 *    at the destination and agree with the photo's location.
 * 3. AI (Groq vision): the photo must be a real camera photo of a hand-over,
 *    and the model reads the GPS printed on the photo so it can be compared
 *    with the submitted coordinates (catches edited or reused photos).
 *    If the AI is unavailable, the GPS checks decide alone.
 */

const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const BASE_RADIUS_M = 500; // map pins for care homes are often off by a few hundred metres
const MAX_ACCURACY_ALLOWANCE_M = 300;
const MAX_PHOTO_AGE_MS = 15 * 60 * 1000;
// "confidence" is how genuine the model thinks the delivery photo is (0..1).
const AI_MIN_GENUINE = 0.5;
const AI_MAX_BYTES = 3.5 * 1024 * 1024; // Groq limit for base64 images is 4 MB
// Photo stamp vs submitted GPS: the stamp has 5 decimals (~1 m), so anything
// beyond this means the photo was edited or taken somewhere else.
const STAMP_MATCH_M = 150;
// Photo fix vs rider's fix at submit: allow for walking a little and GPS noise.
const RIDER_PHOTO_MAX_GAP_M = 400;

function checkGps({ lat, lng, accuracy }, destination) {
  const accuracyM = Number.isFinite(accuracy) ? Math.max(0, accuracy) : null;
  const allowedM = BASE_RADIUS_M + Math.min(accuracyM ?? 0, MAX_ACCURACY_ALLOWANCE_M);
  const distanceM = Math.round(distanceKm(lat, lng, destination.lat, destination.lng) * 1000);

  return { distanceM, allowedM, accuracyM, verified: distanceM <= allowedM };
}

/**
 * The rider's position when they submit: must be at the destination and agree
 * with where the photo was taken. Returns null when no fix was sent.
 */
function checkRiderLocation(rider, photoFix, destination) {
  if (!rider) return null;
  const atDestination = checkGps(rider, destination);
  const gapM = Math.round(distanceKm(rider.lat, rider.lng, photoFix.lat, photoFix.lng) * 1000);
  const gapAllowedM = RIDER_PHOTO_MAX_GAP_M + Math.min(atDestination.accuracyM ?? 0, MAX_ACCURACY_ALLOWANCE_M);
  return {
    distanceM: atDestination.distanceM,
    accuracyM: atDestination.accuracyM,
    gapToPhotoM: gapM,
    verified: atDestination.verified && gapM <= gapAllowedM,
    atDestination: atDestination.verified,
  };
}

function checkCaptureTime(capturedAt, now = Date.now()) {
  const t = new Date(capturedAt || now).getTime();
  if (!Number.isFinite(t)) return { ok: false, at: new Date(now) };
  // Allow a little clock skew into the future.
  return { ok: t <= now + 2 * 60 * 1000 && now - t <= MAX_PHOTO_AGE_MS, at: new Date(Math.min(t, now)) };
}

/** Compares the coordinates the AI read off the photo with the submitted GPS fix. */
function readStamp(reply, photoFix) {
  const lat = Number(reply.stamp_latitude);
  const lng = Number(reply.stamp_longitude);
  const read =
    reply.stamp_latitude != null &&
    reply.stamp_longitude != null &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0);
  if (!read || !photoFix) return { read: false, lat: null, lng: null, distanceM: null, matches: null };
  const distanceM = Math.round(distanceKm(lat, lng, photoFix.lat, photoFix.lng) * 1000);
  return { read: true, lat, lng, distanceM, matches: distanceM <= STAMP_MATCH_M };
}

function parseJsonReply(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const match = String(text).match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

/**
 * Asks the Groq vision model about the photo.
 * Returns { checked, verified, confidence, summary, model }.
 * checked=false means the AI could not be used (no key, error, timeout).
 */
async function checkPhotoWithAI(file, donation, photoFix) {
  const model = config.groq.visionModel;
  const unavailable = (summary) => ({
    checked: false,
    verified: null,
    confidence: null,
    summary,
    model,
    stamp: { read: false, lat: null, lng: null, distanceM: null, matches: null },
  });

  if (!config.groq.apiKey) return unavailable("AI check not configured.");
  if (file.buffer.length > AI_MAX_BYTES) return unavailable("Photo too large for the AI check.");

  const dataUrl = `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;
  const destination = donation.delivery_destination?.name || "a care home";

  const prompt = `You are checking a delivery proof photo for a charity donation app.
A rider says they delivered "${donation.item_name}" (${donation.item_type}, quantity ${donation.quantity}) to ${destination}.

The photo should have a dark bar at the bottom printed by the app with the date/time and the GPS
coordinates as "latitude, longitude" (decimal degrees). Read those two numbers exactly as printed.

Look at the photo and answer ONLY with JSON:
{
  "stamp_latitude": number | null,   // latitude printed on the photo, null if there is no readable stamp
  "stamp_longitude": number | null,  // longitude printed on the photo, null if there is no readable stamp
  "is_real_camera_photo": boolean,   // false for screenshots, screens photographed, drawings, memes, stock/watermarked images
  "is_blank_or_unusable": boolean,   // fully dark, blurred beyond recognition, finger over lens
  "shows_delivery_context": boolean, // items, packages, food, clothes, people receiving, a building entrance or care home setting
  "matches_items": boolean,          // visible items plausibly match the donation type
  "confidence": number,              // 0..1, how sure you are this is a genuine delivery photo
  "summary": string                  // one short sentence describing what the photo shows
}`;

  try {
    const response = await axios.post(
      GROQ_API_URL,
      {
        model,
        temperature: 0,
        max_completion_tokens: 400,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
      },
      {
        headers: { Authorization: `Bearer ${config.groq.apiKey}`, "Content-Type": "application/json" },
        timeout: 20000,
      }
    );

    const reply = parseJsonReply(response.data?.choices?.[0]?.message?.content);
    if (!reply) return unavailable("AI returned an unreadable answer.");

    const confidence = Math.max(0, Math.min(1, Number(reply.confidence) || 0));
    const fake = reply.is_real_camera_photo === false || reply.is_blank_or_unusable === true;
    const plausible = reply.shows_delivery_context !== false;
    const stamp = readStamp(reply, photoFix);
    const stampMismatch = stamp.read && stamp.matches === false;
    const photoOk = !((fake || !plausible) && confidence < AI_MIN_GENUINE);

    return {
      checked: true,
      // Reject when the printed location disagrees with the GPS, or when the
      // model flags a problem AND rates the photo as not genuine.
      verified: photoOk && !stampMismatch,
      rejectReason: stampMismatch
        ? "The location printed on the photo doesn't match your GPS. Take a new photo here."
        : fake
          ? "This doesn't look like a real camera photo. Please take a clear photo of the hand-over."
          : !plausible
            ? "The photo doesn't show the delivery. Include the items or the hand-over in the photo."
            : null,
      stamp,
      confidence,
      summary: String(reply.summary || "").slice(0, 300),
      model,
    };
  } catch (error) {
    console.error("Groq delivery photo check failed:", error.response?.status || "", error.message);
    return unavailable("AI check unavailable right now.");
  }
}

module.exports = { checkGps, checkRiderLocation, checkCaptureTime, checkPhotoWithAI };
