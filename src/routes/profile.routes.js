const express = require("express");
const User = require("../models/User");
const { config } = require("../config");
const { HttpError, asyncHandler } = require("../utils/httpError");
const { normalizePhone, clampString } = require("../utils/validators");
const { uploadPublicFile, deleteFile, extractFileId } = require("../services/drive");
const { safeUser } = require("../services/serializers");
const { requireUser } = require("../middleware/auth");
const { profileUpload, verifySignatures } = require("../middleware/upload");

const router = express.Router();

const sendProfile = (req, res) =>
  res.json({ status: "success", message: "Profile loaded.", user: safeUser(req.user) });

// Current profile. The body/email is ignored: you can only read your own.
router.get("/me", requireUser(), sendProfile);
router.post("/get-user-by-email", requireUser(), sendProfile);

router.put(
  "/update-profile",
  requireUser(),
  asyncHandler(async (req, res) => {
    const user = req.user;
    const { first_name, last_name, phone } = req.body;

    if (first_name !== undefined) {
      const value = clampString(first_name, 60);
      if (!value) throw new HttpError(400, "First name cannot be empty.", { status: "invalid_first_name" });
      user.first_name = value;
    }

    if (last_name !== undefined) {
      const value = clampString(last_name, 60);
      if (!value) throw new HttpError(400, "Last name cannot be empty.", { status: "invalid_last_name" });
      user.last_name = value;
    }

    if (phone !== undefined) {
      const value = normalizePhone(phone);
      if (!value) throw new HttpError(400, "Please enter a valid phone number.", { status: "invalid_phone" });

      const taken = await User.exists({ phone: value, _id: { $ne: user._id } });
      if (taken) throw new HttpError(409, "This phone number is already in use.", { status: "phone_taken" });
      user.phone = value;
    }

    await user.save();

    res.json({
      status: "updated_successfully",
      message: "Profile updated successfully.",
      user: safeUser(user),
    });
  })
);

router.post(
  "/upload-profile-photo",
  requireUser(),
  profileUpload.single("photo"),
  verifySignatures,
  asyncHandler(async (req, res) => {
    if (!req.file) throw new HttpError(400, "Please select a profile photo.", { status: "missing_photo" });

    const user = req.user;
    const oldImage = user.profile_image;

    const uploaded = await uploadPublicFile(req.file, {
      folderId: user.user_type === "rider" ? config.google.folders.riders : config.google.folders.customers,
      prefix: "profile",
    });

    try {
      user.profile_image = uploaded.url;
      await user.save();
    } catch (error) {
      await deleteFile(uploaded.fileId);
      throw error;
    }

    const oldId = extractFileId(oldImage);
    // Only delete our own Drive uploads (never Google account pictures).
    if (oldId && oldId !== uploaded.fileId && /drive\.google\.com/.test(oldImage)) {
      await deleteFile(oldId);
    }

    res.json({
      status: "photo_uploaded",
      message: "Profile photo updated.",
      user: safeUser(user),
    });
  })
);

module.exports = router;
