const express = require("express");
const https = require("https");
const axios = require("axios");
const { config } = require("../config");

/* ============================================================
   DWJD NEARBY CARE FINDER
   Orphanages / old-age homes from OpenStreetMap (Overpass),
   reverse geocoding (Nominatim) and road routing (OSRM).
============================================================ */

const router = express.Router();

const DWJD_MAP_MAX_RADIUS_KM = 25;

const DWJD_OVERPASS_SERVERS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
];

const DWJD_USER_AGENT = config.userAgent;

const DWJD_OVERPASS_TIMEOUT_MS = 12000; // full search, per attempt
const DWJD_OVERPASS_LIGHT_TIMEOUT_MS = 8000; // quick fallback search
// Total time spent on Overpass before switching to Nominatim, so the page
// answers in well under a minute even when every Overpass server is down.
const DWJD_OVERPASS_BUDGET_MS = 22000;
// Public Overpass servers often answer "at capacity" and ask clients to retry
// with exponential backoff. These are the waits between attempts.
const DWJD_OVERPASS_RETRY_DELAYS_MS = [1500, 4000];
// Care homes rarely change, so results are kept for hours, and the last good
// answer for an area is served (up to a week old) when every live source fails.
const DWJD_PLACES_CACHE_MS = 6 * 60 * 60 * 1000; // 6 hours
const DWJD_PLACES_STALE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DWJD_NOMINATIM_GAP_MS = 1100; // Nominatim policy: at most 1 request / second
const DWJD_AREA_CACHE_MS = 24 * 60 * 60 * 1000; // 24 hours
const DWJD_ROUTE_CACHE_MS = 30 * 60 * 1000; // 30 minutes
const DWJD_CACHE_MAX_ENTRIES = 300;

// Force IPv4. Many networks hang on IPv6 to the map servers, which shows up
// as "timeout exceeded" on every server.
const dwjdHttpsAgent = new https.Agent({ family: 4, keepAlive: true });

/* ============================================================
   SMALL TTL CACHE
============================================================ */

class DwjdCache {
  constructor(ttlMs, maxEntries = DWJD_CACHE_MAX_ENTRIES) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.store = new Map();
  }

  get(key) {
    const entry = this.store.get(key);

    if (!entry) return undefined;

    if (Date.now() - entry.time > this.ttlMs) {
      this.store.delete(key);
      return undefined;
    }

    return entry.value;
  }

  set(key, value) {
    if (this.store.size >= this.maxEntries) {
      // Map keeps insertion order, so the first key is the oldest
      this.store.delete(this.store.keys().next().value);
    }

    this.store.set(key, { time: Date.now(), value });
  }
}

const dwjdPlacesCache = new DwjdCache(DWJD_PLACES_CACHE_MS);
const dwjdStalePlaces = new DwjdCache(DWJD_PLACES_STALE_MS);
const dwjdAreaCache = new DwjdCache(DWJD_AREA_CACHE_MS);
const dwjdRouteCache = new DwjdCache(DWJD_ROUTE_CACHE_MS);

// Requests for the same place that are already running share one result
const dwjdInFlight = new Map();

/* ============================================================
   1. VALIDATE INPUT
============================================================ */

function dwjdIsValidCoordinate(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function dwjdReadNumber(value) {
  if (value === undefined || value === null || value === "") {
    return NaN;
  }

  return Number(value);
}

/* ============================================================
   2. DISTANCE AND BOUNDING BOX
============================================================ */

function dwjdGetDistance(lat1, lng1, lat2, lng2) {
  const earthRadius = 6371; // km

  const toRadians = (degrees) => (degrees * Math.PI) / 180;

  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) ** 2;

  return earthRadius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// A bounding box is much cheaper for Overpass than "around"
function dwjdBoundingBox(lat, lng, radiusKm) {
  const dLat = radiusKm / 111;
  const dLng = radiusKm / (111 * Math.cos((lat * Math.PI) / 180));

  const south = (lat - dLat).toFixed(5);
  const west = (lng - dLng).toFixed(5);
  const north = (lat + dLat).toFixed(5);
  const east = (lng + dLng).toFixed(5);

  return `${south},${west},${north},${east}`;
}

/* ============================================================
   3. OVERPASS QUERY
   Full query  = tagged places + name search (most complete, slower)
   Light query = tagged places only (fast, used as a fallback)
============================================================ */

const DWJD_FACILITY_NAMES =
  "orphan|(^| )anath|children.?s home|child ?care|childcare|bal ?sadan|bal ?bhavan|balika|old.?age|oldage|vriddh|vridh|senior citizen|elderly|home for the aged|అనాథ|వృద్ధ";

const DWJD_EXCLUDED_AMENITIES =
  "^(school|college|university|kindergarten|place_of_worship|restaurant|cafe|fuel|bank|hospital|clinic|pharmacy)$";

function dwjdBuildOverpassQuery(lat, lng, radiusKm, { light = false } = {}) {
  const bbox = dwjdBoundingBox(lat, lng, radiusKm);

  const nameSearch = light
    ? ""
    : `nw["name"~"${DWJD_FACILITY_NAMES}",i]["amenity"!~"${DWJD_EXCLUDED_AMENITIES}"](${bbox});`;

  return `
[out:json][timeout:25];
(
  nwr["social_facility"](${bbox});
  nwr["amenity"~"^(nursing_home|orphanage)$"](${bbox});
  ${nameSearch}
);
out center tags;
`;
}

/* ============================================================
   4. FETCH FROM ALL SERVERS AT THE SAME TIME
   The first good answer wins and the other requests are cancelled.
============================================================ */

async function dwjdFetchOverpass(query, timeoutMs = DWJD_OVERPASS_TIMEOUT_MS) {
  const controllers = [];

  const attempts = DWJD_OVERPASS_SERVERS.map(async (server) => {
    const controller = new AbortController();
    controllers.push(controller);

    try {
      const response = await axios.post(
        server,
        new URLSearchParams({ data: query }).toString(),
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": DWJD_USER_AGENT,
          },
          timeout: timeoutMs,
          signal: controller.signal,
          httpsAgent: dwjdHttpsAgent,
        }
      );

      if (!Array.isArray(response.data?.elements)) {
        throw new Error("Invalid OpenStreetMap response.");
      }

      return response.data.elements;
    } catch (error) {
      if (!axios.isCancel(error)) {
        console.error(
          `DWJD Overpass server failed: ${server}`,
          error.response?.status || "",
          error.response?.data
            ? String(error.response.data).slice(0, 200)
            : error.message
        );
      }

      throw error;
    }
  });

  try {
    const elements = await Promise.any(attempts);

    controllers.forEach((controller) => controller.abort());

    return elements;
  } catch {
    throw new Error("All OpenStreetMap servers are unavailable.");
  }
}

const DWJD_ORPHANAGE_SOURCE =
  "orphan|\\banath|children.?s home|child ?care|childcare|bal ?sadan|bal ?bhavan|balika|అనాథ";
const DWJD_OLD_AGE_SOURCE =
  "old.?age|oldage|vriddh|vridh|senior.?citizen|elderly|home for the aged|\\baged\\b|వృద్ధ";

const dwjdSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Overpass with retries and exponential backoff (servers are often "at
 * capacity"), never running past `deadline` (a Date.now() timestamp).
 */
async function dwjdFetchOverpassWithRetry(query, timeoutMs, deadline) {
  let lastError = new Error("Overpass time budget used up.");

  for (let attempt = 0; attempt <= DWJD_OVERPASS_RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) await dwjdSleep(DWJD_OVERPASS_RETRY_DELAYS_MS[attempt - 1]);

    const remaining = deadline - Date.now();
    if (remaining < 2000) break;

    try {
      return await dwjdFetchOverpass(query, Math.min(timeoutMs, remaining));
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError;
}

/* ============================================================
   4b. NOMINATIM FALLBACK
   Used when every Overpass server fails. Fewer results (name and
   type search only) but a different, reliable OpenStreetMap service.
============================================================ */

const DWJD_NOMINATIM_QUERIES = [
  "orphanage",
  "old age home",
  "senior citizen",
  "nursing home",
  "children home",
  "social facility",
];

const DWJD_CARE_TYPES = new Set(["social_facility", "orphanage", "nursing_home"]);
const DWJD_CARE_NAME_PATTERN = new RegExp(
  `${DWJD_ORPHANAGE_SOURCE}|${DWJD_OLD_AGE_SOURCE}|ashram|shelter home|care home|home for`,
  "i"
);

let dwjdNominatimQueue = Promise.resolve();

/** Runs Nominatim requests one at a time, at most one per second, app-wide. */
function dwjdNominatimRequest(params) {
  const run = dwjdNominatimQueue.then(async () => {
    try {
      const response = await axios.get("https://nominatim.openstreetmap.org/search", {
        params: { format: "jsonv2", extratags: 1, addressdetails: 1, ...params },
        headers: { "User-Agent": DWJD_USER_AGENT },
        timeout: 12000,
        httpsAgent: dwjdHttpsAgent,
      });
      return Array.isArray(response.data) ? response.data : [];
    } finally {
      await dwjdSleep(DWJD_NOMINATIM_GAP_MS);
    }
  });

  dwjdNominatimQueue = run.catch(() => {});
  return run;
}

function dwjdNominatimToElement(item) {
  const address = item.address || {};
  const tags = {
    ...(item.extratags || {}),
    name: item.name || item.display_name?.split(",")[0] || "",
    [item.category]: item.type,
    "addr:street": address.road,
    "addr:suburb": address.suburb || address.neighbourhood,
    "addr:city": address.city || address.town || address.village,
    "addr:state": address.state,
    "addr:postcode": address.postcode,
  };

  return {
    type: item.osm_type,
    id: item.osm_id,
    lat: Number(item.lat),
    lon: Number(item.lon),
    tags,
  };
}

async function dwjdFetchNominatimFacilities(lat, lng, radiusKm) {
  const [south, west, north, east] = dwjdBoundingBox(lat, lng, radiusKm).split(",").map(Number);
  const viewbox = `${west},${north},${east},${south}`;
  const elements = [];
  let succeeded = 0;

  for (const q of DWJD_NOMINATIM_QUERIES) {
    try {
      const items = await dwjdNominatimRequest({ q, viewbox, bounded: 1, limit: 50 });
      succeeded += 1;

      items
        .filter((item) => DWJD_CARE_TYPES.has(item.type) || DWJD_CARE_NAME_PATTERN.test(item.name || ""))
        .forEach((item) => elements.push(dwjdNominatimToElement(item)));
    } catch (error) {
      console.error(`DWJD Nominatim search failed for "${q}":`, error.message);
    }
  }

  if (!succeeded) throw new Error("Nominatim is unavailable.");
  return elements;
}

/* ============================================================
   5. CLASSIFY FACILITIES
============================================================ */

const DWJD_ORPHANAGE_PATTERN = new RegExp(DWJD_ORPHANAGE_SOURCE, "i");
const DWJD_OLD_AGE_PATTERN = new RegExp(DWJD_OLD_AGE_SOURCE, "i");

function dwjdClassifyFacility(tags = {}) {
  const name = [
    tags.name || "",
    tags["name:en"] || "",
    tags["name:te"] || "",
  ].join(" ");

  const socialFacility = String(tags.social_facility || "").toLowerCase();
  const socialFor = String(tags["social_facility:for"] || "").toLowerCase();
  const amenity = String(tags.amenity || "").toLowerCase();

  if (DWJD_ORPHANAGE_PATTERN.test(name)) return "orphanage";
  if (DWJD_OLD_AGE_PATTERN.test(name)) return "oldage";

  if (amenity === "orphanage" || /orphan|child|juvenile/.test(socialFor)) {
    return "orphanage";
  }

  if (
    amenity === "nursing_home" ||
    /nursing_home|assisted_living/.test(socialFacility) ||
    /senior|elder|old|aged|retire/.test(socialFor)
  ) {
    return "oldage";
  }

  return "other";
}

/* ============================================================
   6. FORMAT ADDRESS
============================================================ */

function dwjdBuildFacilityAddress(tags = {}) {
  const parts = [
    tags["addr:housename"],
    tags["addr:street"],
    tags["addr:suburb"] || tags["addr:neighbourhood"],
    tags["addr:city"] || tags["addr:town"] || tags["addr:village"],
    tags["addr:district"],
    tags["addr:state"],
    tags["addr:postcode"],
  ].filter(Boolean);

  return parts.length ? [...new Set(parts)].join(", ") : "Address not available";
}

/* ============================================================
   7. FORMAT FACILITIES FOR THE REACT PAGE
============================================================ */

function dwjdFormatFacilities(elements, userLat, userLng, radiusKm) {
  const seen = new Set();
  const facilities = [];

  for (const element of elements) {
    const lat = element.lat ?? element.center?.lat;
    const lng = element.lon ?? element.center?.lon;

    if (!dwjdIsValidCoordinate(lat, lng)) continue;

    const id = `${element.type}-${element.id}`;

    if (seen.has(id)) continue;
    seen.add(id);

    const tags = element.tags || {};
    const type = dwjdClassifyFacility(tags);
    const distance = dwjdGetDistance(userLat, userLng, lat, lng);

    if (distance > radiusKm) continue;

    const defaultName =
      type === "orphanage"
        ? "Orphanage"
        : type === "oldage"
          ? "Old age home"
          : "Social care centre";

    facilities.push({
      id,
      type,
      name: tags.name || tags["name:en"] || tags["name:te"] || defaultName,
      address: dwjdBuildFacilityAddress(tags),
      distance: Number(distance.toFixed(2)),
      lat,
      lon: lng,
      phone: tags.phone || tags["contact:phone"] || tags["contact:mobile"] || "",
      website: tags.website || tags["contact:website"] || "",
      hours: tags.opening_hours || "",
    });
  }

  facilities.sort((a, b) => a.distance - b.distance);

  return facilities;
}

/* ============================================================
   8. LOAD PLACES (cache + duplicate guard + quick fallback)
============================================================ */

function dwjdPlacesKey(lat, lng, radiusKm) {
  return `${lat.toFixed(2)},${lng.toFixed(2)},${radiusKm}`;
}

async function dwjdLoadPlaces(lat, lng, radiusKm) {
  const key = dwjdPlacesKey(lat, lng, radiusKm);

  const cached = dwjdPlacesCache.get(key);

  if (cached) {
    return { ...cached, cached: true };
  }

  if (dwjdInFlight.has(key)) {
    return dwjdInFlight.get(key);
  }

  const job = (async () => {
    let partial = false;
    let source = "overpass";
    let elements;
    const deadline = Date.now() + DWJD_OVERPASS_BUDGET_MS;

    try {
      // 1. Complete search (retried with backoff, within the time budget)
      elements = await dwjdFetchOverpassWithRetry(
        dwjdBuildOverpassQuery(lat, lng, radiusKm),
        DWJD_OVERPASS_TIMEOUT_MS,
        deadline - DWJD_OVERPASS_LIGHT_TIMEOUT_MS
      );
    } catch {
      partial = true;
      try {
        // 2. Quick tag-only search with whatever budget is left
        const remaining = deadline - Date.now();
        if (remaining < 2000) throw new Error("No time left for Overpass.");
        elements = await dwjdFetchOverpass(
          dwjdBuildOverpassQuery(lat, lng, radiusKm, { light: true }),
          Math.min(DWJD_OVERPASS_LIGHT_TIMEOUT_MS, remaining)
        );
      } catch {
        try {
          // 3. A different OpenStreetMap service
          elements = await dwjdFetchNominatimFacilities(lat, lng, radiusKm);
          source = "nominatim";
        } catch (error) {
          // 4. Last good answer for this area, if any
          const stale = dwjdStalePlaces.get(key);
          if (stale) return { ...stale, cached: true, stale: true };
          throw error;
        }
      }
    }

    const value = {
      places: dwjdFormatFacilities(elements, lat, lng, radiusKm),
      partial,
      source,
      cached: false,
    };

    if (!partial) {
      dwjdPlacesCache.set(key, value);
      dwjdStalePlaces.set(key, value);
    } else if (value.places.length && !dwjdStalePlaces.get(key)) {
      dwjdStalePlaces.set(key, value);
    }

    return value;
  })();

  dwjdInFlight.set(key, job);

  try {
    return await job;
  } finally {
    dwjdInFlight.delete(key);
  }
}

/* ============================================================
   ROUTE 1: GET /nearby/facilities
   ?lat=16.18&lng=81.13&radiusKm=25
============================================================ */

router.get("/facilities", async (req, res) => {
  try {
    const lat = dwjdReadNumber(req.query.lat);
    const lng = dwjdReadNumber(req.query.lng);
    const requestedRadius = dwjdReadNumber(req.query.radiusKm ?? 25);

    if (!dwjdIsValidCoordinate(lat, lng)) {
      return res.status(400).json({
        success: false,
        message: "Valid latitude and longitude are required.",
      });
    }

    if (!Number.isFinite(requestedRadius) || requestedRadius <= 0) {
      return res.status(400).json({
        success: false,
        message: "Radius must be a positive number.",
      });
    }

    const radiusKm = Math.min(requestedRadius, DWJD_MAP_MAX_RADIUS_KM);

    const { places, partial, cached, stale } = await dwjdLoadPlaces(lat, lng, radiusKm);

    return res.status(200).json({
      success: true,
      message: stale
        ? "The map service is busy, so these are the last results we found for this area."
        : partial
          ? "The map service is busy, so some places may be missing. Try again later for the full list."
          : "Nearby facilities loaded successfully.",
      partial: Boolean(partial),
      cached: Boolean(cached),
      stale: Boolean(stale),
      count: places.length,
      radiusKm,
      places,
    });
  } catch (error) {
    console.error("DWJD nearby facilities error:", error.message);

    return res.status(502).json({
      success: false,
      message:
        "Unable to load nearby facilities. The map service may be busy. Please try again.",
    });
  }
});

/* ============================================================
   ROUTE 2: GET /nearby/reverse
   ?lat=16.18&lng=81.13
============================================================ */

router.get("/reverse", async (req, res) => {
  try {
    const lat = dwjdReadNumber(req.query.lat);
    const lng = dwjdReadNumber(req.query.lng);

    if (!dwjdIsValidCoordinate(lat, lng)) {
      return res.status(400).json({
        success: false,
        message: "Valid latitude and longitude are required.",
      });
    }

    // Nominatim allows about 1 request per second, so results are cached
    const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
    const cached = dwjdAreaCache.get(key);

    if (cached !== undefined) {
      return res.status(200).json({
        success: true,
        areaName: cached,
        cached: true,
      });
    }

    const response = await axios.get(
      "https://nominatim.openstreetmap.org/reverse",
      {
        params: {
          lat,
          lon: lng,
          format: "jsonv2",
          zoom: 12,
        },
        headers: {
          "User-Agent": DWJD_USER_AGENT,
          "Accept-Language": "en",
        },
        timeout: 12000,
        httpsAgent: dwjdHttpsAgent,
      }
    );

    const address = response.data?.address || {};

    const areaName = [
      address.suburb ||
        address.village ||
        address.town ||
        address.city ||
        address.municipality,
      address.state_district || address.county,
      address.state,
    ]
      .filter(Boolean)
      .slice(0, 2)
      .join(", ");

    dwjdAreaCache.set(key, areaName || "");

    return res.status(200).json({
      success: true,
      areaName: areaName || "",
    });
  } catch (error) {
    console.error("DWJD reverse geocoding error:", error.message);

    return res.status(502).json({
      success: false,
      message: "Unable to identify the current area.",
    });
  }
});

/* ============================================================
   ROUTE 3: GET /nearby/route
   ?fromLat=..&fromLng=..&toLat=..&toLng=..
============================================================ */

router.get("/route", async (req, res) => {
  try {
    const fromLat = dwjdReadNumber(req.query.fromLat);
    const fromLng = dwjdReadNumber(req.query.fromLng);
    const toLat = dwjdReadNumber(req.query.toLat);
    const toLng = dwjdReadNumber(req.query.toLng);

    if (
      !dwjdIsValidCoordinate(fromLat, fromLng) ||
      !dwjdIsValidCoordinate(toLat, toLng)
    ) {
      return res.status(400).json({
        success: false,
        message: "Valid starting and destination coordinates are required.",
      });
    }

    const key = [fromLat, fromLng, toLat, toLng]
      .map((value) => value.toFixed(4))
      .join(",");

    const cached = dwjdRouteCache.get(key);

    if (cached) {
      return res.status(200).json({
        success: true,
        route: cached,
        cached: true,
      });
    }

    const coordinates = `${fromLng},${fromLat};${toLng},${toLat}`;

    const response = await axios.get(
      `https://router.project-osrm.org/route/v1/driving/${coordinates}`,
      {
        params: {
          overview: "full",
          geometries: "geojson",
        },
        headers: { "User-Agent": DWJD_USER_AGENT },
        timeout: 20000,
        httpsAgent: dwjdHttpsAgent,
      }
    );

    const route = response.data?.routes?.[0];

    if (
      response.data?.code !== "Ok" ||
      !route ||
      !Array.isArray(route.geometry?.coordinates)
    ) {
      return res.status(404).json({
        success: false,
        message: "No road route was found.",
      });
    }

    const result = {
      distanceKm: Number((route.distance / 1000).toFixed(2)),
      durationMin: Number((route.duration / 60).toFixed(2)),
      latlngs: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
    };

    dwjdRouteCache.set(key, result);

    return res.status(200).json({
      success: true,
      route: result,
    });
  } catch (error) {
    console.error("DWJD road routing error:", error.message);

    return res.status(502).json({
      success: false,
      message: "Unable to calculate the road route.",
    });
  }
});

/* ============================================================
   ROUTE 4: GET /nearby/health
   Open this in the browser to see which map servers your
   computer or host can reach.
============================================================ */

router.get("/health", async (req, res) => {
  const targets = [
    ...DWJD_OVERPASS_SERVERS.map((url) => ({
      name: url,
      url: url.replace("/interpreter", "/status"),
    })),
    {
      name: "https://nominatim.openstreetmap.org",
      url: "https://nominatim.openstreetmap.org/status.php?format=json",
    },
    {
      name: "https://router.project-osrm.org",
      url: "https://router.project-osrm.org/route/v1/driving/81.13,16.18;81.14,16.19?overview=false",
    },
  ];

  const results = await Promise.all(
    targets.map(async (target) => {
      const started = Date.now();

      try {
        const response = await axios.get(target.url, {
          headers: { "User-Agent": DWJD_USER_AGENT },
          timeout: 10000,
          httpsAgent: dwjdHttpsAgent,
          validateStatus: () => true,
        });

        return {
          server: target.name,
          reachable: true,
          httpStatus: response.status,
          ms: Date.now() - started,
        };
      } catch (error) {
        return {
          server: target.name,
          reachable: false,
          error: error.code || error.message,
          ms: Date.now() - started,
        };
      }
    })
  );

  return res.status(200).json({
    success: true,
    checkedAt: new Date().toISOString(),
    results,
  });
});

module.exports = router;
