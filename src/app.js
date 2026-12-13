const express = require("express");
const cookieParser = require("cookie-parser");

const { corsMiddleware, helmetMiddleware, sanitizeInput, limits } = require("./middleware/security");
const { notFound, errorHandler } = require("./middleware/errorHandler");
const { requireSupportedAppVersion } = require("./middleware/appVersion");

const authRoutes = require("./routes/auth.routes");
const profileRoutes = require("./routes/profile.routes");
const donationRoutes = require("./routes/donation.routes");
const riderRoutes = require("./routes/rider.routes");
const riderApplicationRoutes = require("./routes/riderApplication.routes");
const adminRoutes = require("./routes/admin.routes");
const adminRiderRoutes = require("./routes/adminRider.routes");
const advertisementRoutes = require("./routes/advertisement.routes");
const paymentRoutes = require("./routes/payment.routes");
const occasionRoutes = require("./routes/occasion.routes");
const nearbyRoutes = require("./routes/nearby.routes");
const aiRoutes = require("./routes/ai.routes");
const releaseRoutes = require("./routes/release.routes");

function createApp() {
  const app = express();

  // Render / Vercel sit behind a proxy; needed for correct client IPs in rate limits.
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(helmetMiddleware);
  app.use(corsMiddleware);
  app.use(cookieParser());

  app.use(
    express.json({
      limit: "8mb",
      // Keep the exact bytes for Razorpay webhook signature verification.
      verify: (req, res, buf) => {
        if (req.originalUrl === "/webhooks/razorpay") req.rawBody = Buffer.from(buf);
      },
    })
  );
  app.use(express.urlencoded({ extended: false, limit: "1mb" }));
  app.use(sanitizeInput);
  app.use(limits.global);

  // Health checks (used by Render and uptime monitors).
  const health = (req, res) =>
    res.json({ status: "ok", service: "dwjd-api", uptime: Math.round(process.uptime()), time: new Date().toISOString() });
  app.get("/", health);
  app.get("/health", health);

  // Outdated app versions must update first (the website is never affected).
  app.use(requireSupportedAppVersion);

  app.use("/ai", limits.ai, aiRoutes);
  app.use("/nearby", nearbyRoutes);

  app.use(authRoutes);
  app.use(profileRoutes);
  app.use(donationRoutes);
  app.use(riderRoutes);
  app.use(riderApplicationRoutes);
  app.use(adminRoutes);
  app.use(adminRiderRoutes);
  app.use(advertisementRoutes);
  app.use(paymentRoutes);
  app.use(occasionRoutes);
  app.use(releaseRoutes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
