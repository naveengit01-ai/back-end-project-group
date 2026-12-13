const { Server } = require("socket.io");
const Donation = require("../models/Donation");
const { isAllowedOrigin } = require("../middleware/security");
const { verifyToken } = require("../services/tokens");
const { loadUserFromToken, loadAdminFromToken } = require("../middleware/auth");
const { isObjectId } = require("../utils/validators");

let io = null;

const donationRoom = (id) => `donation:${id}`;
const OPS_ROOM = "ops:live";
const RIDERS_ROOM = "riders:available";

/**
 * Realtime channels:
 *  - donation:<id>   donor, assigned rider and GM watch one donation
 *  - riders:available every approved rider sees new pickup requests instantly
 *  - ops:live         live operations board (every signed-in admin)
 */
function initSocket(httpServer) {
  io = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
      credentials: true,
    },
    pingInterval: 20000,
    pingTimeout: 20000,
  });

  // Authenticate every connection with the same JWT as the REST API.
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error("unauthorized"));

      const decoded = verifyToken(token);

      if (decoded.admin === true) {
        socket.data.admin = await loadAdminFromToken(decoded);
      } else {
        socket.data.user = await loadUserFromToken(decoded);
      }
      next();
    } catch {
      next(new Error("unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    const { user, admin } = socket.data;

    if (user?.user_type === "rider") socket.join(RIDERS_ROOM);
    if (admin && !admin.must_change_password) socket.join(OPS_ROOM);

    // Join a donation's live channel after an ownership check.
    socket.on("donation:watch", async (donationId, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      try {
        if (!isObjectId(String(donationId))) return reply({ ok: false });

        const donation = await Donation.findById(donationId)
          .select("donor_id donor_email rider_id rider_email")
          .lean();
        if (!donation) return reply({ ok: false });

        const allowed =
          (admin && !admin.must_change_password) ||
          (user &&
            (String(donation.donor_id) === String(user._id) ||
              donation.donor_email === user.email ||
              String(donation.rider_id) === String(user._id) ||
              donation.rider_email === user.email));

        if (!allowed) return reply({ ok: false });

        socket.join(donationRoom(donationId));
        reply({ ok: true });
      } catch {
        reply({ ok: false });
      }
    });

    socket.on("donation:unwatch", (donationId) => {
      socket.leave(donationRoom(donationId));
    });

    // Riders can stream GPS over the socket instead of REST.
    socket.on("rider:location", async (payload, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      if (user?.user_type !== "rider") return reply({ ok: false });

      // Same budget as the REST endpoint: drop updates sent faster than 1/second.
      const now = Date.now();
      if (now - (socket.data.lastLocationAt || 0) < 1000) return reply({ ok: true, throttled: true });
      socket.data.lastLocationAt = now;

      try {
        // Lazy require avoids a circular import with the tracking service.
        const { recordRiderLocation } = require("../services/tracking");
        const result = await recordRiderLocation(user, payload);
        reply({ ok: true, donationId: result?.donationId || null });
      } catch (error) {
        reply({ ok: false, message: error.message });
      }
    });
  });

  console.log("🔌 Realtime (Socket.IO) ready");
  return io;
}

const emit = (room, event, payload) => {
  if (io) io.to(room).emit(event, payload);
};

module.exports = {
  initSocket,
  emitToDonation: (donationId, event, payload) => emit(donationRoom(donationId), event, payload),
  emitToOps: (event, payload) => emit(OPS_ROOM, event, payload),
  emitToRiders: (event, payload) => emit(RIDERS_ROOM, event, payload),
};
