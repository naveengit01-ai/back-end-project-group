const User = require("../models/User");
const Admin = require("../models/Admin");
const { HttpError } = require("../utils/httpError");
const { verifyToken, readBearer } = require("../services/tokens");

const TOKEN_ERRORS = new Set(["TokenExpiredError", "JsonWebTokenError", "NotBeforeError"]);

function decodeOrThrow(req, missingMessage) {
  const token = readBearer(req);
  if (!token) throw new HttpError(401, missingMessage, { status: "unauthorized" });

  try {
    return verifyToken(token);
  } catch (error) {
    if (TOKEN_ERRORS.has(error.name)) {
      throw new HttpError(401, "Your session has expired. Please log in again.", {
        status: "session_expired",
      });
    }
    throw error;
  }
}

/**
 * Resolves a user/rider from a decoded token and enforces account state.
 * Shared by HTTP middleware and the Socket.IO handshake.
 */
async function loadUserFromToken(decoded, roles = ["user", "rider"]) {
  if (!decoded?.id || decoded.admin === true) {
    throw new HttpError(403, "A user account is required.", { status: "forbidden" });
  }

  const user = await User.findById(decoded.id);
  if (!user) throw new HttpError(401, "Account not found.", { status: "unauthorized" });

  if (Number(decoded.token_version ?? 0) !== Number(user.token_version ?? 0)) {
    throw new HttpError(401, "Your session has expired. Please log in again.", {
      status: "session_expired",
    });
  }

  if (decoded.role !== user.user_type) {
    throw new HttpError(401, "Your account type changed. Please log in again.", {
      status: "role_changed",
    });
  }

  if (!user.is_verified) {
    throw new HttpError(403, "Please verify your account first.", { status: "account_unverified" });
  }

  if (user.is_active === false) {
    throw new HttpError(403, "Your account is inactive.", { status: "account_inactive" });
  }

  if (user.user_type === "rider" && user.is_rider_approved !== true) {
    throw new HttpError(403, "Your rider account is not approved yet.", {
      status: "rider_not_approved",
    });
  }

  if (!roles.includes(user.user_type)) {
    throw new HttpError(
      403,
      user.user_type === "rider"
        ? "This action is only available to donor accounts."
        : "This action is only available to rider accounts.",
      { status: "forbidden" }
    );
  }

  return user;
}

async function loadAdminFromToken(decoded) {
  if (!decoded?.id || decoded.admin !== true) {
    throw new HttpError(403, "Administrator access is required.", { status: "forbidden" });
  }

  const admin = await Admin.findById(decoded.id).lean();
  if (!admin) throw new HttpError(401, "Administrator account not found.", { status: "unauthorized" });

  if (Number(decoded.token_version ?? 0) !== Number(admin.token_version ?? 0)) {
    throw new HttpError(401, "Your session has expired. Please log in again.", {
      status: "session_expired",
    });
  }

  if (!admin.is_active) {
    throw new HttpError(403, "Your administrator account is inactive.", { status: "account_inactive" });
  }

  if (!admin.is_verified) {
    throw new HttpError(403, "Your administrator account is not verified.", {
      status: "account_unverified",
    });
  }

  return {
    id: String(admin._id),
    _id: admin._id,
    username: admin.username,
    email: admin.email,
    first_name: admin.first_name,
    last_name: admin.last_name,
    role: admin.role,
    responsibilities: Array.isArray(admin.responsibilities) ? admin.responsibilities : [],
    must_change_password: admin.must_change_password === true,
    isGM: admin.role === "gm",
  };
}

/** Requires a logged-in donor and/or rider. */
const requireUser = (...roles) => async (req, res, next) => {
  try {
    const decoded = decodeOrThrow(req, "Please log in to continue.");
    req.user = await loadUserFromToken(decoded, roles.length ? roles : ["user", "rider"]);
    next();
  } catch (error) {
    next(error);
  }
};

/** Requires any active administrator (GM or admin). */
const requireAdmin = async (req, res, next) => {
  try {
    const decoded = decodeOrThrow(req, "Please log in as an administrator.");
    req.admin = await loadAdminFromToken(decoded);
    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Blocks admins who still have a temporary password from everything
 * except changing it.
 */
const requirePasswordChanged = (req, res, next) => {
  if (req.admin?.must_change_password) {
    return next(
      new HttpError(403, "Please change your temporary password first.", {
        status: "password_change_required",
      })
    );
  }
  next();
};

/** Requires the General Manager. Use after requireAdmin. */
const requireGM = (req, res, next) => {
  if (!req.admin?.isGM) {
    return next(
      new HttpError(403, "Only the General Manager can perform this action.", {
        status: "permission_denied",
      })
    );
  }
  next();
};

/** GM, or an admin who was assigned the responsibility. Use after requireAdmin. */
const requireResponsibility = (responsibility) => (req, res, next) => {
  if (req.admin?.isGM || req.admin?.responsibilities.includes(responsibility)) {
    return next();
  }
  next(
    new HttpError(403, "This responsibility has not been assigned to your account.", {
      status: "permission_denied",
    })
  );
};

/** Admin stack helpers. */
const adminOnly = [requireAdmin, requirePasswordChanged];
const gmOnly = [requireAdmin, requirePasswordChanged, requireGM];
const withResponsibility = (name) => [requireAdmin, requirePasswordChanged, requireResponsibility(name)];

module.exports = {
  requireUser,
  requireAdmin,
  requireGM,
  requireResponsibility,
  requirePasswordChanged,
  adminOnly,
  gmOnly,
  withResponsibility,
  loadUserFromToken,
  loadAdminFromToken,
};
