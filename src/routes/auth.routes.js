const express = require("express");
const bcrypt = require("bcrypt");
const crypto = require("crypto");

const User = require("../models/User");
const OAuthLoginCode = require("../models/OAuthLoginCode");
const { config } = require("../config");
const { googleLoginClient } = require("../config/google");
const { HttpError, asyncHandler } = require("../utils/httpError");
const {
  isNonEmptyString,
  normalizeEmail,
  isValidEmail,
  normalizePhone,
  readCoords,
} = require("../utils/validators");
const {
  generateOtp,
  hashOtp,
  safeEqualHex,
  safeEqual,
  sha256,
  validatePassword,
} = require("../utils/security");
const { sendEmail, templates } = require("../services/email");
const { uploadPublicFile, deleteFile } = require("../services/drive");
const { signUserToken } = require("../services/tokens");
const { safeUser } = require("../services/serializers");
const { profileUpload, verifySignatures } = require("../middleware/upload");
const { requireUser } = require("../middleware/auth");
const { limits } = require("../middleware/security");

const router = express.Router();

const OTP_TTL_MS = 10 * 60 * 1000;
// Used to keep login timing equal for unknown emails.
const DUMMY_HASH = bcrypt.hashSync("dwjd-timing-placeholder", 12);
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;

async function issueSignupOtp(user) {
  const otp = generateOtp();
  user.otp = hashOtp(otp, "signup");
  user.otp_expiry = new Date(Date.now() + OTP_TTL_MS);
  user.otp_attempts = 0;
  user.otp_last_sent_at = new Date();
  await user.save();

  const message = templates.signupOtp(otp);
  await sendEmail({ to: user.email, ...message });
}

/** Accepts the new hashed OTP format and legacy plain 6-digit codes. */
function otpMatches(stored, submitted) {
  if (!stored || !/^\d{6}$/.test(submitted)) return false;
  if (/^\d{6}$/.test(stored)) return safeEqual(stored, submitted);
  return safeEqualHex(stored, hashOtp(submitted, "signup"));
}

// ------------------------------------------------------------------
// POST /signup  (multipart: optional profile_image)
// ------------------------------------------------------------------
router.post(
  "/signup",
  limits.auth,
  profileUpload.single("profile_image"),
  verifySignatures,
  asyncHandler(async (req, res) => {
    const {
      username,
      first_name,
      last_name,
      phone,
      email,
      user_type,
      password,
      confirm_password,
    } = req.body;

    if (
      ![username, first_name, last_name, phone, email].every(isNonEmptyString) ||
      !user_type ||
      !password ||
      !confirm_password
    ) {
      throw new HttpError(400, "Please complete all required fields.", { status: "missing_fields" });
    }

    if (!["user", "rider"].includes(user_type)) {
      throw new HttpError(400, "Invalid account type.", { status: "invalid_user_type" });
    }

    if (!/^[a-zA-Z0-9_.]{6,30}$/.test(username.trim())) {
      throw new HttpError(
        400,
        "Username must be 6-30 characters (letters, numbers, dots or underscores).",
        { status: "invalid_username" }
      );
    }

    const normalizedEmail = normalizeEmail(email);
    if (!isValidEmail(normalizedEmail)) {
      throw new HttpError(400, "Please enter a valid email address.", { status: "invalid_email" });
    }

    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) {
      throw new HttpError(400, "Please enter a valid phone number.", { status: "invalid_phone" });
    }

    if (password !== confirm_password) {
      throw new HttpError(400, "Passwords do not match.", { status: "password_mismatch" });
    }

    const passwordError = validatePassword(password);
    if (passwordError) throw new HttpError(400, passwordError, { status: "weak_password" });

    const existing = await User.findOne({ email: normalizedEmail }).select("+otp_last_sent_at");

    if (existing) {
      if (existing.is_verified) {
        throw new HttpError(409, "An account with this email already exists.", { status: "user_exists" });
      }

      // Unverified account: resend a fresh code (with cooldown).
      const lastSent = existing.otp_last_sent_at?.getTime() || 0;
      if (Date.now() - lastSent > OTP_RESEND_COOLDOWN_MS) {
        await issueSignupOtp(existing);
      }
      return res.json({ status: "otp_resent", message: "A verification code was sent to your email." });
    }

    const usernameTaken = await User.exists({ username: username.trim() });
    if (usernameTaken) {
      throw new HttpError(409, "This username is already taken.", { status: "username_taken" });
    }

    let uploaded = null;
    if (req.file) {
      uploaded = await uploadPublicFile(req.file, {
        folderId: user_type === "rider" ? config.google.folders.riders : config.google.folders.customers,
        prefix: "profile",
      });
    }

    const userData = {
      username: username.trim(),
      first_name: first_name.trim(),
      last_name: last_name.trim(),
      phone: normalizedPhone,
      email: normalizedEmail,
      user_type,
      password: await bcrypt.hash(password, 12),
      profile_image: uploaded?.url || "",
      is_verified: false,
    };

    const coords = readCoords(req.body);
    if (user_type === "rider" && coords) {
      userData.rider_location = { ...coords, updated_at: new Date() };
    }

    let user;
    try {
      user = await User.create(userData);
      await issueSignupOtp(user);
    } catch (error) {
      if (user) await User.deleteOne({ _id: user._id, is_verified: false });
      if (uploaded) await deleteFile(uploaded.fileId);

      if (error.code === 11000) {
        throw new HttpError(409, "Email, username or phone number is already registered.", {
          status: "user_exists",
        });
      }
      if (error.isAxiosError || /email/i.test(error.message)) {
        throw new HttpError(502, "We couldn't send your verification email. Please try again.", {
          status: "otp_email_failed",
        });
      }
      throw error;
    }

    res.status(201).json({
      status: "signup_success_otp_sent",
      message: "Account created. Check your email for the verification code.",
      profile_image: user.profile_image,
    });
  })
);

// ------------------------------------------------------------------
// POST /verify-otp
// ------------------------------------------------------------------
router.post(
  "/verify-otp",
  limits.otp,
  asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const otp = String(req.body.otp || "").trim();

    if (!email || !otp) {
      throw new HttpError(400, "Email and code are required.", { status: "missing_fields" });
    }

    const user = await User.findOne({ email }).select("+otp +otp_expiry +otp_attempts");

    if (!user) throw new HttpError(400, "Invalid or expired code.", { status: "invalid_otp" });
    if (user.is_verified) return res.json({ status: "already_verified", message: "Account already verified." });

    if (!user.otp || !user.otp_expiry || user.otp_expiry.getTime() < Date.now()) {
      throw new HttpError(400, "This code has expired. Please request a new one.", { status: "otp_expired" });
    }

    if ((user.otp_attempts || 0) >= OTP_MAX_ATTEMPTS) {
      throw new HttpError(429, "Too many incorrect attempts. Please request a new code.", {
        status: "otp_locked",
      });
    }

    if (!otpMatches(user.otp, otp)) {
      user.otp_attempts = (user.otp_attempts || 0) + 1;
      await user.save();
      const left = OTP_MAX_ATTEMPTS - user.otp_attempts;
      throw new HttpError(400, left > 0 ? `Incorrect code. ${left} attempt(s) left.` : "Too many incorrect attempts. Please request a new code.", {
        status: "invalid_otp",
      });
    }

    user.is_verified = true;
    user.otp = null;
    user.otp_expiry = null;
    user.otp_attempts = 0;
    await user.save();

    res.json({ status: "account_verified", message: "Your account is verified. You can log in now." });
  })
);

// ------------------------------------------------------------------
// POST /resend-otp
// ------------------------------------------------------------------
router.post(
  "/resend-otp",
  limits.otp,
  asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    if (!email) throw new HttpError(400, "Email is required.", { status: "missing_email" });

    const user = await User.findOne({ email }).select("+otp_last_sent_at");

    // Same response whether or not the account exists.
    const generic = { status: "otp_resent", message: "If the account needs verification, a new code was sent." };

    if (!user || user.is_verified) return res.json(generic);

    const lastSent = user.otp_last_sent_at?.getTime() || 0;
    if (Date.now() - lastSent < OTP_RESEND_COOLDOWN_MS) {
      throw new HttpError(429, "Please wait a minute before requesting another code.", {
        status: "otp_cooldown",
      });
    }

    await issueSignupOtp(user);
    res.json(generic);
  })
);

// ------------------------------------------------------------------
// POST /login
// ------------------------------------------------------------------
router.post(
  "/login",
  limits.auth,
  asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const { password, user_type } = req.body;

    if (!email || typeof password !== "string" || !["user", "rider"].includes(user_type)) {
      throw new HttpError(400, "Email, password and account type are required.", { status: "invalid_input" });
    }

    const user = await User.findOne({ email }).select("+password");
    const invalid = new HttpError(401, "Invalid email or password.", { status: "invalid_credentials" });

    if (!user) {
      // Spend similar time as a real check to avoid user enumeration by timing.
      await bcrypt.compare(password, DUMMY_HASH);
      throw invalid;
    }

    if (!user.password) {
      throw new HttpError(401, "This account uses Google sign-in. Please continue with Google.", {
        status: "google_account",
      });
    }

    if (!(await bcrypt.compare(password, user.password))) throw invalid;

    if (!user.is_verified) {
      throw new HttpError(403, "Please verify your email first.", { status: "otp_required", email: user.email });
    }

    if (user.is_active === false) {
      throw new HttpError(403, "Your account is inactive. Please contact support.", { status: "account_inactive" });
    }

    if (user.user_type !== user_type) {
      throw new HttpError(
        403,
        user.user_type === "rider"
          ? "This is a Rider account. Please use Rider Login."
          : "This is a User account. Please use User Login.",
        { status: "account_type_mismatch" }
      );
    }

    if (user_type === "rider" && user.is_rider_approved !== true) {
      throw new HttpError(403, "Your rider account is not approved yet.", { status: "rider_not_approved" });
    }

    user.last_login_at = new Date();
    await user.save();

    res.json({
      status: "login_success",
      message: "Login successful.",
      token: signUserToken(user),
      user: safeUser(user),
    });
  })
);

// ------------------------------------------------------------------
// GET /auth/me  - current session
// ------------------------------------------------------------------
router.get(
  "/auth/me",
  requireUser(),
  asyncHandler(async (req, res) => {
    res.json({ status: "success", user: safeUser(req.user) });
  })
);

// ------------------------------------------------------------------
// POST /forgot-password
// ------------------------------------------------------------------
router.post(
  "/forgot-password",
  limits.otp,
  asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    if (!isValidEmail(email)) {
      throw new HttpError(400, "Please provide a valid email address.");
    }

    const generic = {
      status: "success",
      message: "If an eligible account exists, a reset code has been sent to its email.",
    };

    const user = await User.findOne({ email }).select("+password +reset_password_otp_hash");
    if (!user || !user.is_verified || !user.password) return res.json(generic);

    const lastSent = user.reset_password_last_sent_at?.getTime() || 0;
    if (Date.now() - lastSent < OTP_RESEND_COOLDOWN_MS) return res.json(generic);

    const otp = generateOtp();
    user.reset_password_otp_hash = hashOtp(otp, "reset");
    user.reset_password_otp_expiry = new Date(Date.now() + OTP_TTL_MS);
    user.reset_password_attempts = 0;
    user.reset_password_last_sent_at = new Date();
    await user.save();

    try {
      await sendEmail({ to: email, ...templates.passwordResetOtp(user.first_name, otp) });
    } catch (error) {
      user.reset_password_otp_hash = null;
      user.reset_password_otp_expiry = null;
      user.reset_password_last_sent_at = null;
      await user.save();
      throw new HttpError(502, "Unable to send the reset email. Please try again later.");
    }

    res.json(generic);
  })
);

// ------------------------------------------------------------------
// POST /reset-password
// ------------------------------------------------------------------
router.post(
  "/reset-password",
  limits.otp,
  asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const otp = String(req.body.otp || "").trim();
    const { newPassword } = req.body;

    if (!email || !/^\d{6}$/.test(otp)) {
      throw new HttpError(400, "Email and a 6-digit code are required.");
    }

    const passwordError = validatePassword(newPassword);
    if (passwordError) throw new HttpError(400, passwordError);

    const user = await User.findOne({ email }).select("+password +reset_password_otp_hash");
    const invalid = new HttpError(400, "Invalid or expired reset request.");

    if (!user || !user.is_verified || !user.password) throw invalid;
    if (!user.reset_password_otp_hash || !user.reset_password_otp_expiry) {
      throw new HttpError(400, "No active reset request. Please request a new code.");
    }

    const clearReset = () => {
      user.reset_password_otp_hash = null;
      user.reset_password_otp_expiry = null;
      user.reset_password_attempts = 0;
      user.reset_password_last_sent_at = null;
    };

    if (user.reset_password_otp_expiry.getTime() <= Date.now()) {
      clearReset();
      await user.save();
      throw new HttpError(400, "This code has expired. Please request a new one.");
    }

    // Accept codes created by the previous server version as well.
    const legacyHash = crypto.createHmac("sha256", config.jwt.secret).update(otp).digest("hex");
    const matches =
      safeEqualHex(user.reset_password_otp_hash, hashOtp(otp, "reset")) ||
      safeEqualHex(user.reset_password_otp_hash, legacyHash);

    if (!matches) {
      user.reset_password_attempts = (user.reset_password_attempts || 0) + 1;
      const left = OTP_MAX_ATTEMPTS - user.reset_password_attempts;
      if (left <= 0) clearReset();
      await user.save();
      throw new HttpError(400, left > 0 ? `Incorrect code. ${left} attempt(s) left.` : "Too many attempts. Request a new code.");
    }

    user.password = await bcrypt.hash(newPassword, 12);
    // Log out every existing session.
    user.token_version = (user.token_version || 0) + 1;
    clearReset();
    await user.save();

    res.json({ status: "success", message: "Password reset successfully. Please log in with your new password." });
  })
);

// ------------------------------------------------------------------
// GOOGLE OAUTH
// ------------------------------------------------------------------

// The Android apps can't sign in with Google inside their web views (Google
// blocks that), so they open a browser tab and get the result back on their
// own link, which Android hands to that app. The app says which it is with
// ?client=. Keep in step with the apps (project_group: src/lib/native.js and
// custom_url_scheme in the Android strings.xml of each app).
const APP_RETURN_LINKS = {
  app: "online.dwjd.app://auth/callback", // DWJD (donors)
  "rider-app": "online.dwjd.rider://auth/callback", // DWJD Rider
};
const appClientOf = (client) =>
  typeof client === "string" && Object.prototype.hasOwnProperty.call(APP_RETURN_LINKS, client) ? client : null;
// base64url(SHA-256(code_verifier)), as in RFC 7636 (PKCE, S256).
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

const pkceChallenge = (verifier) => crypto.createHash("sha256").update(verifier).digest("base64url");

function signState(userType, codeChallenge, appClient) {
  const data = {
    user_type: userType,
    nonce: crypto.randomBytes(32).toString("hex"),
    created_at: Date.now(),
  };
  if (codeChallenge) {
    data.code_challenge = codeChallenge;
    data.client = appClient;
  }

  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  const signature = crypto.createHmac("sha256", config.google.stateSecret).update(payload).digest("base64url");
  return { state: `${payload}.${signature}`, nonce: data.nonce };
}

// The state's contents if we signed it, else null. Freshness is checked
// separately so that even an expired app sign-in still returns to the app.
function readState(state) {
  try {
    const [payload, signature] = String(state).split(".");
    if (!payload || !signature) return null;

    const expected = crypto.createHmac("sha256", config.google.stateSecret).update(payload).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;

    return JSON.parse(Buffer.from(payload, "base64url").toString());
  } catch {
    return null;
  }
}

function isFreshState(data) {
  const age = Date.now() - data.created_at;
  return ["user", "rider"].includes(data.user_type) && Boolean(data.nonce) && age >= 0 && age <= 10 * 60 * 1000;
}

const stateCookie = { httpOnly: true, secure: true, sameSite: "lax", path: "/" };

router.get("/auth/google", limits.auth, (req, res, next) => {
  try {
    if (!config.google.stateSecret || !config.google.clientId) {
      throw new HttpError(503, "Google sign-in is not configured.");
    }

    const { user_type, client, code_challenge } = req.query;
    if (!["user", "rider"].includes(user_type)) {
      throw new HttpError(400, "Invalid user type. Use user or rider.");
    }

    // client=app or rider-app: an Android app, which must bind the sign-in to its secret.
    const appClient = appClientOf(client);
    const appChallenge = appClient ? code_challenge : null;
    if (appClient && (typeof appChallenge !== "string" || !CODE_CHALLENGE.test(appChallenge))) {
      throw new HttpError(400, "Invalid code challenge.");
    }

    const { state, nonce } = signState(user_type, appChallenge, appClient);
    res.cookie("dwjd_oauth_state", nonce, { ...stateCookie, maxAge: 10 * 60 * 1000 });

    res.redirect(
      googleLoginClient.generateAuthUrl({
        access_type: "online",
        scope: ["openid", "email", "profile"],
        state,
        prompt: "select_account",
      })
    );
  } catch (error) {
    next(error);
  }
});

const generateGoogleUsername = async (email) => {
  const base = email.split("@")[0].replace(/[^a-zA-Z0-9_]/g, "").slice(0, 15) || "googleuser";
  for (;;) {
    const candidate = `${base}_${crypto.randomInt(100000, 999999)}`;
    if (!(await User.exists({ username: candidate }))) return candidate;
  }
};

router.get("/oauth2callback", async (req, res) => {
  const { code, state, error } = req.query;
  const statePayload = typeof state === "string" ? readState(state) : null;
  // Sign-ins started by an Android app end in that app, the rest on the website.
  // (App sign-ins started before the rider app existed name no client: DWJD.)
  const appChallenge = statePayload?.code_challenge || null;
  const appReturnLink = appChallenge
    ? APP_RETURN_LINKS[appClientOf(statePayload.client) || "app"]
    : null;

  const fail = (reason) => {
    res.clearCookie("dwjd_oauth_state", stateCookie);
    const target = appReturnLink || `${config.frontendUrl}/login`;
    return res.redirect(`${target}?google_error=${encodeURIComponent(reason)}`);
  };

  try {
    if (error) return fail("cancelled");
    if (typeof code !== "string" || typeof state !== "string") return fail("authentication_failed");
    if (!statePayload || !isFreshState(statePayload)) return fail("invalid_state");

    const nonce = req.cookies?.dwjd_oauth_state;
    if (!nonce || !safeEqual(nonce, statePayload.nonce)) return fail("invalid_state");
    res.clearCookie("dwjd_oauth_state", stateCookie);

    const { tokens } = await googleLoginClient.getToken(code);
    if (!tokens.id_token) return fail("verification_failed");

    const ticket = await googleLoginClient.verifyIdToken({
      idToken: tokens.id_token,
      audience: config.google.clientId,
    });
    const profile = ticket.getPayload();

    if (!profile?.email || profile.email_verified !== true || !profile.sub) {
      return fail("verification_failed");
    }

    const requestedType = statePayload.user_type;
    const email = profile.email.toLowerCase().trim();

    let user = await User.findOne({ google_id: profile.sub });

    if (user) {
      if (user.user_type !== requestedType) return fail("account_type_mismatch");
      if (user.email !== email) return fail("account_conflict");
    } else {
      user = await User.findOne({ email });

      if (user) {
        if (user.user_type !== requestedType) return fail("account_type_mismatch");
        if (user.google_id && user.google_id !== profile.sub) return fail("account_conflict");

        user.google_id = profile.sub;
        if (!user.is_verified) {
          // Nobody proved they own this email before, so the password set at
          // signup may be an attacker's (pre-registration takeover). Google has
          // now proved ownership: drop that password and any old sessions.
          user.is_verified = true;
          user.otp = null;
          user.otp_expiry = null;
          user.password = null;
          user.auth_provider = "google";
          user.token_version = (user.token_version || 0) + 1;
        }
        await user.save();
      } else {
        // Rider accounts come only from an approved application ("Apply to
        // ride" in the DWJD Rider app). A first Google sign-in would make an
        // unapproved rider account that could neither sign in nor apply.
        if (requestedType === "rider") return fail("no_rider_account");

        user = await User.create({
          username: await generateGoogleUsername(email),
          first_name: profile.given_name || "Google",
          last_name: profile.family_name || "User",
          email,
          user_type: requestedType,
          auth_provider: "google",
          google_id: profile.sub,
          password: null,
          profile_image: profile.picture || "",
          is_verified: true,
          is_rider_approved: false,
        });
      }
    }

    if (user.is_active === false) return fail("account_inactive");

    const loginCode = crypto.randomBytes(32).toString("hex");
    await OAuthLoginCode.create({
      code_hash: sha256(loginCode),
      user_id: user._id,
      expires_at: new Date(Date.now() + 2 * 60 * 1000),
      code_challenge: appChallenge,
    });

    const target = appReturnLink || `${config.frontendUrl}/auth/callback`;
    return res.redirect(`${target}?code=${encodeURIComponent(loginCode)}`);
  } catch (error) {
    console.error("Google OAuth callback error:", error.message);
    return fail("authentication_failed");
  }
});

router.post(
  "/auth/google/exchange",
  limits.auth,
  asyncHandler(async (req, res) => {
    const { code, code_verifier } = req.body;
    if (typeof code !== "string" || !/^[a-f0-9]{64}$/.test(code)) {
      throw new HttpError(400, "Invalid or missing authentication code.");
    }
    if (code_verifier !== undefined && (typeof code_verifier !== "string" || !CODE_VERIFIER.test(code_verifier))) {
      throw new HttpError(400, "Invalid code verifier.");
    }

    // A code from an app sign-in is redeemed only together with the app's
    // secret, so another app that catches the return link can't use it.
    // Website codes have no challenge and are redeemed without a verifier.
    const loginCode = await OAuthLoginCode.findOneAndDelete({
      code_hash: sha256(code),
      expires_at: { $gt: new Date() },
      code_challenge: code_verifier ? pkceChallenge(code_verifier) : null,
    });
    if (!loginCode) throw new HttpError(401, "Authentication code is invalid, expired, or already used.");

    const user = await User.findById(loginCode.user_id);
    if (!user || !user.is_verified) throw new HttpError(403, "Your account is not verified.");
    if (user.is_active === false) throw new HttpError(403, "Your account is inactive.", { status: "account_inactive" });

    if (user.user_type === "rider" && user.is_rider_approved !== true) {
      throw new HttpError(403, "Your rider account is not approved yet.", { status: "rider_not_approved" });
    }

    user.last_login_at = new Date();
    await user.save();

    res.json({
      status: "login_success",
      message: "Google authentication successful.",
      token: signUserToken(user),
      user: safeUser(user),
    });
  })
);

module.exports = router;
