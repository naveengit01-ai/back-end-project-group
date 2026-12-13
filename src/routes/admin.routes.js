const express = require("express");
const bcrypt = require("bcrypt");

const Admin = require("../models/Admin");
const User = require("../models/User");
const Donation = require("../models/Donation");
const BecomeRider = require("../models/BecomeRider");
const Advertisement = require("../models/Advertisement");
const OccasionDonation = require("../models/OccasionDonation");
const { ALLOWED_ADMIN_ROLES, ALLOWED_RESPONSIBILITIES } = Admin;

const { HttpError, asyncHandler } = require("../utils/httpError");
const {
  isNonEmptyString,
  normalizeEmail,
  isValidEmail,
  normalizePhone,
  isObjectId,
  clampString,
} = require("../utils/validators");
const { temporaryPassword, validatePassword } = require("../utils/security");
const { sendEmail, templates } = require("../services/email");
const { getAppDownloadUrl } = require("../services/androidReleases");
const { recentActivity, pendingWork } = require("../services/operations");
const { signAdminToken } = require("../services/tokens");
const { safeAdmin, safeUser, donationView } = require("../services/serializers");
const { buildCsv } = require("../services/csv");
const { requireAdmin, adminOnly, gmOnly, withResponsibility } = require("../middleware/auth");
const { limits } = require("../middleware/security");

const router = express.Router();

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;
const RESPONSIBILITY_NAMES = { create_promotion: "Create Promotion", create_rider: "Create Rider" };

// ------------------------------------------------------------------
// POST /admin/login
// ------------------------------------------------------------------
router.post(
  "/admin/login",
  limits.auth,
  asyncHandler(async (req, res) => {
    const { username, password } = req.body;
    if (!isNonEmptyString(username) || typeof password !== "string" || !password) {
      throw new HttpError(400, "Username and password are required.", { status: "missing_fields" });
    }

    const admin = await Admin.findOne({ username: username.trim() }).select(
      "+password +failed_login_attempts +locked_until"
    );
    const invalid = new HttpError(401, "Invalid username or password.", { status: "invalid_credentials" });
    if (!admin) throw invalid;

    if (admin.locked_until && admin.locked_until.getTime() > Date.now()) {
      const minutes = Math.ceil((admin.locked_until.getTime() - Date.now()) / 60000);
      throw new HttpError(423, `Too many failed attempts. Try again in ${minutes} minute(s).`, {
        status: "account_locked",
      });
    }

    if (typeof admin.password !== "string" || !/^\$2[aby]\$/.test(admin.password)) {
      console.error("Admin password is not a bcrypt hash:", String(admin._id));
      throw new HttpError(500, "Unable to verify admin credentials.");
    }

    if (!(await bcrypt.compare(password, admin.password))) {
      admin.failed_login_attempts = (admin.failed_login_attempts || 0) + 1;
      if (admin.failed_login_attempts >= MAX_FAILED_LOGINS) {
        admin.locked_until = new Date(Date.now() + LOCK_MINUTES * 60 * 1000);
        admin.failed_login_attempts = 0;
      }
      await admin.save({ validateBeforeSave: false });
      throw invalid;
    }

    if (!admin.is_active) throw new HttpError(403, "Admin account is inactive.", { status: "account_inactive" });
    if (!admin.is_verified) throw new HttpError(403, "Admin account is not verified.", { status: "account_unverified" });
    if (admin.user_type !== "admin" || !ALLOWED_ADMIN_ROLES.includes(admin.role)) {
      throw new HttpError(403, "Administrator account configuration is invalid.", { status: "invalid_admin_role" });
    }

    admin.failed_login_attempts = 0;
    admin.locked_until = null;
    admin.last_login_at = new Date();
    await admin.save({ validateBeforeSave: false });

    res.json({
      status: "login_success",
      message: admin.must_change_password ? "Please choose a new password." : "Admin login successful.",
      token: signAdminToken(admin),
      admin: safeAdmin(admin),
    });
  })
);

router.get("/admin/me", requireAdmin, (req, res) => {
  res.json({ status: "success", admin: req.admin });
});

// ------------------------------------------------------------------
// POST /admin/change-password  (allowed with a temporary password)
// ------------------------------------------------------------------
router.post(
  "/admin/change-password",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { current_password, new_password } = req.body;

    const admin = await Admin.findById(req.admin.id).select("+password");
    if (!admin || !(await bcrypt.compare(String(current_password || ""), admin.password))) {
      throw new HttpError(400, "Your current password is incorrect.", { status: "invalid_password" });
    }

    const error = validatePassword(new_password);
    if (error) throw new HttpError(400, error, { status: "weak_password" });

    if (await bcrypt.compare(new_password, admin.password)) {
      throw new HttpError(400, "Choose a password different from the current one.", { status: "same_password" });
    }

    admin.password = await bcrypt.hash(new_password, 12);
    admin.must_change_password = false;
    admin.password_changed_at = new Date();
    admin.token_version = (admin.token_version || 0) + 1;
    await admin.save();

    res.json({
      status: "password_changed",
      message: "Password updated.",
      token: signAdminToken(admin),
      admin: safeAdmin(admin),
    });
  })
);

// ------------------------------------------------------------------
// GM: create and manage administrators
// ------------------------------------------------------------------
router.post(
  "/admin/create-admin",
  ...gmOnly,
  asyncHandler(async (req, res) => {
    const { username, email, first_name, last_name, phone, role, responsibilities = [] } = req.body;

    if (![username, email, first_name, last_name, phone].every(isNonEmptyString)) {
      throw new HttpError(400, "Please provide all required personal information.", { status: "missing_fields" });
    }
    if (!ALLOWED_ADMIN_ROLES.includes(role)) throw new HttpError(400, "Select a valid account role.", { status: "invalid_role" });
    if (!Array.isArray(responsibilities)) throw new HttpError(400, "Responsibilities must be a list.");

    const unique = [...new Set(responsibilities)];
    if (unique.length !== responsibilities.length || unique.some((r) => !ALLOWED_RESPONSIBILITIES.includes(r))) {
      throw new HttpError(400, "One or more responsibilities are invalid.", { status: "invalid_responsibilities" });
    }
    if (role === "gm" && unique.length) throw new HttpError(400, "GM receives all responsibilities automatically.");
    if (role === "admin" && !unique.length) {
      throw new HttpError(400, "Assign at least one responsibility to this admin.", { status: "missing_responsibilities" });
    }

    if (!/^[a-zA-Z0-9_.]{4,30}$/.test(username.trim())) {
      throw new HttpError(400, "Username must be 4-30 letters, numbers, dots or underscores.");
    }

    const normalizedEmail = normalizeEmail(email);
    if (!isValidEmail(normalizedEmail)) throw new HttpError(400, "Please enter a valid email address.", { status: "invalid_email" });

    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) throw new HttpError(400, "Please enter a valid phone number.", { status: "invalid_phone" });

    const existing = await Admin.findOne({
      $or: [{ username: username.trim() }, { email: normalizedEmail }, { phone: normalizedPhone }],
    });
    if (existing) {
      const field =
        existing.username === username.trim() ? "Username" : existing.email === normalizedEmail ? "Email address" : "Phone number";
      throw new HttpError(409, `${field} already exists.`, { status: "admin_exists" });
    }

    const password = temporaryPassword();
    const admin = await Admin.create({
      username: username.trim(),
      email: normalizedEmail,
      first_name: first_name.trim(),
      last_name: last_name.trim(),
      phone: normalizedPhone,
      password: await bcrypt.hash(password, 12),
      user_type: "admin",
      role,
      responsibilities: role === "gm" ? [] : unique,
      must_change_password: true,
      is_verified: true,
      is_active: true,
    });

    try {
      await sendEmail({
        to: normalizedEmail,
        ...templates.adminCredentials({
          firstName: admin.first_name,
          username: admin.username,
          password,
          role,
          responsibilities: role === "gm" ? ["All DWJD responsibilities"] : unique.map((r) => RESPONSIBILITY_NAMES[r]),
          appUrl: await getAppDownloadUrl("desktop"),
        }),
      });
    } catch (error) {
      await Admin.deleteOne({ _id: admin._id });
      throw new HttpError(502, "The credentials email could not be sent, so the account was not created. Please try again.", {
        status: "email_failed",
        email_sent: false,
      });
    }

    res.status(201).json({
      status: "admin_created",
      message: "Admin account created and credentials emailed.",
      email_sent: true,
      admin: safeAdmin(admin),
    });
  })
);

router.get(
  "/admin/admins",
  ...gmOnly,
  asyncHandler(async (req, res) => {
    const admins = await Admin.find({}).sort({ createdAt: -1 }).lean();
    res.json({ status: "success", count: admins.length, admins: admins.map(safeAdmin).map((a) => ({ ...a, _id: a.id })) });
  })
);

router.patch(
  "/admin/admins/:adminId/status",
  ...gmOnly,
  asyncHandler(async (req, res) => {
    const { adminId } = req.params;
    const { is_active } = req.body;

    if (!isObjectId(adminId)) throw new HttpError(400, "Invalid admin ID.");
    if (typeof is_active !== "boolean") throw new HttpError(400, "is_active must be true or false.");
    if (adminId === req.admin.id) throw new HttpError(400, "You cannot change the status of your own account.");

    const update = { is_active };
    // Deactivation immediately signs the admin out everywhere.
    const admin = await Admin.findByIdAndUpdate(
      adminId,
      is_active ? { $set: update } : { $set: update, $inc: { token_version: 1 } },
      { returnDocument: "after" }
    );
    if (!admin) throw new HttpError(404, "Admin not found.");

    res.json({
      status: "success",
      message: `Admin ${is_active ? "activated" : "deactivated"} successfully.`,
      admin: { _id: admin._id, username: admin.username, email: admin.email, is_active: admin.is_active },
    });
  })
);

// GM: activate / deactivate a donor or rider account.
router.patch(
  "/admin/users/:userId/status",
  ...gmOnly,
  asyncHandler(async (req, res) => {
    const { userId } = req.params;
    const { is_active } = req.body;
    if (!isObjectId(userId)) throw new HttpError(400, "Invalid user ID.");
    if (typeof is_active !== "boolean") throw new HttpError(400, "is_active must be true or false.");

    const user = await User.findByIdAndUpdate(
      userId,
      is_active ? { $set: { is_active } } : { $set: { is_active }, $inc: { token_version: 1 } },
      { returnDocument: "after" }
    );
    if (!user) throw new HttpError(404, "User not found.");

    res.json({ status: "success", message: `Account ${is_active ? "activated" : "deactivated"}.`, user: safeUser(user) });
  })
);

// ------------------------------------------------------------------
// Dashboard
// ------------------------------------------------------------------
router.get(
  "/admin/dashboard/directory",
  ...gmOnly,
  asyncHandler(async (req, res) => {
    const [users, admins, riders] = await Promise.all([
      User.find({}).sort({ createdAt: -1 }).limit(2000).lean(),
      Admin.find({}).sort({ createdAt: -1 }).lean(),
      BecomeRider.find({}).sort({ createdAt: -1 }).limit(2000).lean(),
    ]);

    const data = {
      users: users.map(safeUser),
      admins: admins.map(safeAdmin).map((a) => ({ ...a, _id: a.id })),
      riders,
    };

    res.json({
      status: "success",
      message: "Directory fetched successfully.",
      data,
      counts: {
        users: data.users.length,
        admins: data.admins.length,
        riders: data.riders.length,
        total: data.users.length + data.admins.length + data.riders.length,
      },
    });
  })
);

router.get(
  "/admin/dashboard/overview",
  ...adminOnly,
  asyncHandler(async (req, res) => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const [
      totalUsers,
      totalAdmins,
      totalRiders,
      totalDonations,
      totalAdvertisements,
      totalOccasionDonations,
      activeDonations,
      deliveredToday,
      pendingRiderRequests,
      pendingPromotions,
    ] = await Promise.all([
      User.countDocuments({}),
      Admin.countDocuments({}),
      BecomeRider.countDocuments({}),
      Donation.countDocuments({}),
      Advertisement.countDocuments({}),
      OccasionDonation.countDocuments({}),
      Donation.countDocuments({ donation_status: { $in: ["not_picked", "picked", "collected"] } }),
      Donation.countDocuments({ donation_status: "delivered", delivered_at: { $gte: startOfDay } }),
      BecomeRider.countDocuments({ status: { $in: ["pending", "under_review"] } }),
      Advertisement.countDocuments({ status: "pending" }),
    ]);

    res.json({
      status: "success",
      message: "Dashboard statistics fetched successfully.",
      data: {
        totalUsers,
        totalAdmins,
        totalRiders,
        totalDonations,
        totalAdvertisements,
        totalOccasionDonations,
        activeDonations,
        deliveredToday,
        pendingRiderRequests,
        pendingPromotions,
      },
    });
  })
);

// ------------------------------------------------------------------
// GM: live operations (active donations and rider positions)
// ------------------------------------------------------------------
router.get(
  "/admin/operations/live",
  // Every signed-in admin sees the live board: it is where they watch the
  // whole platform while online (GM-only actions stay on their own screens).
  ...adminOnly,
  asyncHandler(async (req, res) => {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const [active, recent, onlineRiders, activity, pending] = await Promise.all([
      Donation.find({ donation_status: { $in: ["not_picked", "picked", "collected"] } })
        .sort({ createdAt: -1 })
        .limit(300)
        .lean(),
      Donation.find({ donation_status: { $in: ["delivered", "cancelled"] }, updatedAt: { $gte: since } })
        .sort({ updatedAt: -1 })
        .limit(50)
        .lean(),
      User.find({
        user_type: "rider",
        "rider_location.updated_at": { $gte: new Date(Date.now() - 15 * 60 * 1000) },
      })
        .select("first_name last_name phone rider_location")
        .lean(),
      recentActivity(),
      pendingWork(),
    ]);

    res.json({
      status: "success",
      active: active.map((d) => donationView(d, "admin")),
      recent: recent.map((d) => donationView(d, "admin")),
      riders: onlineRiders.map((r) => ({
        id: String(r._id),
        name: `${r.first_name || ""} ${r.last_name || ""}`.trim(),
        phone: r.phone || "",
        location: r.rider_location,
      })),
      activity,
      pending,
    });
  })
);

// ------------------------------------------------------------------
// GM: reports
// ------------------------------------------------------------------
const REPORTS = {
  users: { model: User, filename: "dwjd-registered-users.csv", filter: { user_type: "user" } },
  donations: { model: Donation, filename: "dwjd-donations.csv", filter: {} },
  riders: { model: User, filename: "dwjd-riders.csv", filter: { user_type: "rider" } },
  "rider-requests": { model: BecomeRider, filename: "dwjd-rider-requests.csv", filter: {} },
  admins: { model: Admin, filename: "dwjd-administrators.csv", filter: {} },
  "occasion-donations": { model: OccasionDonation, filename: "dwjd-occasion-donations.csv", filter: {} },
};

router.get(
  "/admin/reports/export/:type",
  ...gmOnly,
  asyncHandler(async (req, res) => {
    const report = REPORTS[req.params.type];
    if (!report) throw new HttpError(400, "Unsupported report type.");

    const records = await report.model
      .find(report.filter)
      .select("-password -otp -otp_expiry -razorpaySignature -wishAccessTokenHash")
      .sort({ createdAt: -1 })
      .lean();

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${report.filename}"`);
    res.setHeader("Cache-Control", "no-store, private");
    res.status(200).send("﻿" + buildCsv(records));
  })
);

router.get(
  "/admin/reports/overview",
  ...gmOnly,
  asyncHandler(async (req, res) => {
    const [users, riders, donations, delivered, riderRequests, admins, activeAdmins, occasionPaid] = await Promise.all([
      User.countDocuments({ user_type: "user" }),
      User.countDocuments({ user_type: "rider" }),
      Donation.countDocuments({}),
      Donation.countDocuments({ donation_status: "delivered" }),
      BecomeRider.countDocuments({}),
      Admin.countDocuments({}),
      Admin.countDocuments({ is_active: true }),
      OccasionDonation.aggregate([
        { $match: { paymentStatus: "paid" } },
        { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: "$amount" } } },
      ]),
    ]);

    res.json({
      status: "success",
      message: "Reports overview retrieved successfully.",
      stats: {
        users,
        riders,
        donations,
        deliveredDonations: delivered,
        riderRequests,
        admins,
        activeAdmins,
        occasionDonationsPaid: occasionPaid[0]?.count || 0,
        occasionAmountRaised: occasionPaid[0]?.amount || 0,
      },
    });
  })
);

// ------------------------------------------------------------------
// Responsibility: create a rider directly (no application)
// ------------------------------------------------------------------
router.post(
  "/admin/create-rider",
  ...withResponsibility("create_rider"),
  asyncHandler(async (req, res) => {
    const { username, email, first_name, last_name, phone } = req.body;

    if (![username, email, first_name, last_name, phone].every(isNonEmptyString)) {
      throw new HttpError(400, "Please fill all required fields.", { status: "missing_fields" });
    }

    const normalizedEmail = normalizeEmail(email);
    if (!isValidEmail(normalizedEmail)) throw new HttpError(400, "Please enter a valid email.");
    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) throw new HttpError(400, "Please enter a valid phone number.");

    if (await User.exists({ $or: [{ email: normalizedEmail }, { username: username.trim() }] })) {
      throw new HttpError(409, "A user with this email or username already exists.", { status: "user_exists" });
    }

    const password = temporaryPassword();
    const rider = await User.create({
      username: username.trim(),
      email: normalizedEmail,
      password: await bcrypt.hash(password, 12),
      first_name: clampString(first_name, 60),
      last_name: clampString(last_name, 60),
      phone: normalizedPhone,
      user_type: "rider",
      is_rider_approved: true,
      is_verified: true,
      is_active: true,
    });

    const emailSent = await sendEmail({ to: normalizedEmail, ...templates.riderCredentials(rider, password, await getAppDownloadUrl("rider")) })
      .then(() => true)
      .catch(() => false);

    res.status(201).json({
      status: "rider_created",
      message: emailSent ? "Rider created and credentials emailed." : "Rider created, but the email could not be sent.",
      email_sent: emailSent,
      rider: safeUser(rider),
    });
  })
);

module.exports = router;
