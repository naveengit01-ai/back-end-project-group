require("dotenv").config();

const list = (value) =>
  String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

const stripSlash = (value) => String(value || "").replace(/\/+$/, "");

const config = {
  env: process.env.NODE_ENV || "development",
  isProduction: process.env.NODE_ENV === "production",
  port: Number(process.env.PORT) || 5000,

  mongoUri: process.env.MONGO_URI,

  jwt: {
    secret: process.env.JWT_SECRET,
    userExpiresIn: process.env.JWT_EXPIRES || "7d",
    adminExpiresIn: process.env.ADMIN_JWT_EXPIRES || "12h",
  },

  frontendUrl: stripSlash(process.env.FRONTEND_URL || "https://www.dwjd.online"),
  // Admins use the DWJD Organization desktop app (no browser origin, so no CORS entry).
  // Welcome emails link the newest installer / rider APK published to Drive
  // (services/androidReleases.js). These links are used only when Drive has none.
  adminAppDownloadUrl: String(process.env.ADMIN_APP_DOWNLOAD_URL || "").trim(),
  riderAppDownloadUrl: String(process.env.RIDER_APP_DOWNLOAD_URL || "").trim(),
  // Days people may keep an older app version after a newer one is published;
  // then the apps require the update (services/androidReleases.js).
  updateGraceDays: process.env.UPDATE_GRACE_DAYS ?? 7,

  cors: {
    origins: [
      "https://www.dwjd.online",
      "https://dwjd.online",
      "http://localhost:5173",
      // Android app (Capacitor WebView origin)
      "https://localhost",
      ...list(process.env.CORS_ORIGINS),
    ],
    // Vercel preview deployments of the user app.
    previewPattern:
      /^https:\/\/project-group-[a-z0-9-]+-kola-afdd1ad9\.vercel\.app$/,
  },

  email: {
    brevoApiKey: process.env.BREVO_API_KEY,
    senderEmail: process.env.EMAIL_SENDER || "naveengit01@gmail.com",
    senderName: process.env.EMAIL_SENDER_NAME || "DWJD",
  },

  google: {
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    redirectUri: process.env.GOOGLE_OAUTH_REDIRECT_URI,
    refreshToken: process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
    stateSecret: process.env.GOOGLE_OAUTH_STATE_SECRET,
    folders: {
      customers: process.env.GOOGLE_DRIVE_CUSTOMERS_FOLDER_ID,
      riders: process.env.GOOGLE_DRIVE_RIDERS_FOLDER_ID,
      advertisements: process.env.GOOGLE_DRIVE_ADVERTISEMENTS_FOLDER_ID,
      occasionDonations:
        process.env.GOOGLE_DRIVE_OCCASION_DONATIONS_FOLDER_ID,
      // Delivery proof photos; falls back to the riders folder.
      deliveryProofs:
        process.env.GOOGLE_DRIVE_DELIVERY_PROOFS_FOLDER_ID ||
        process.env.GOOGLE_DRIVE_RIDERS_FOLDER_ID,
    },
  },

  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID,
    keySecret: process.env.RAZORPAY_KEY_SECRET,
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
    // "test" (default) refuses live keys so no real money can move.
    // Set RAZORPAY_MODE=live only when you are ready for real payments.
    mode: process.env.RAZORPAY_MODE === "live" ? "live" : "test",
  },

  groq: {
    apiKey: process.env.GROQ_API_KEY,
    model: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
    // Image-capable model used to check delivery proof photos.
    visionModel: process.env.GROQ_VISION_MODEL || "qwen/qwen3.8-27b",
  },

  wishTokenKey: process.env.WISH_TOKEN_ENCRYPTION_KEY,
  userAgent:
    process.env.APP_USER_AGENT ||
    "DWJD-Platform/2.0 (https://www.dwjd.online)",

  jobsEnabled: process.env.ENABLE_JOBS !== "false",
};

function validateConfig() {
  const missing = [];

  if (!config.mongoUri) missing.push("MONGO_URI");
  if (!config.jwt.secret) missing.push("JWT_SECRET");

  if (missing.length) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}`
    );
  }

  if (config.jwt.secret.length < 32) {
    console.warn(
      "⚠️  JWT_SECRET is shorter than 32 characters. Use a long random secret."
    );
  }

  const optional = {
    BREVO_API_KEY: config.email.brevoApiKey,
    GOOGLE_OAUTH_STATE_SECRET: config.google.stateSecret,
    RAZORPAY_KEY_ID: config.razorpay.keyId,
    RAZORPAY_WEBHOOK_SECRET: config.razorpay.webhookSecret,
    WISH_TOKEN_ENCRYPTION_KEY: config.wishTokenKey,
    GOOGLE_DRIVE_OCCASION_DONATIONS_FOLDER_ID:
      config.google.folders.occasionDonations,
  };

  Object.entries(optional).forEach(([name, value]) => {
    if (!value) {
      console.warn(`⚠️  ${name} is not set. Related features will be disabled.`);
    }
  });
}

module.exports = { config, validateConfig };
