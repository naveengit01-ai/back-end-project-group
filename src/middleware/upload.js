const multer = require("multer");
const { HttpError } = require("../utils/httpError");

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const VIDEO_TYPES = ["video/mp4", "video/webm", "video/quicktime"];

/** Checks real file signatures so a renamed file can't pass as an image. */
function hasValidSignature(file) {
  const b = file.buffer;
  if (!b || b.length < 12) return false;

  switch (file.mimetype) {
    case "image/jpeg":
      return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case "image/png":
      return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
    case "image/webp":
      return b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP";
    case "video/mp4":
    case "video/quicktime":
      return b.toString("ascii", 4, 8) === "ftyp";
    case "video/webm":
      return b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    default:
      return false;
  }
}

const filterByTypes = (types, message) => (req, file, callback) => {
  if (!types.includes(file.mimetype)) {
    return callback(new HttpError(400, message, { status: "invalid_file" }));
  }
  callback(null, true);
};

const profileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 20 },
  fileFilter: filterByTypes(IMAGE_TYPES, "Only JPEG, PNG and WEBP images are allowed."),
});

const deliveryProofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 20 },
  fileFilter: filterByTypes(IMAGE_TYPES, "The delivery photo must be a JPEG, PNG or WEBP image."),
});

const promotionUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 2, fields: 30, fieldSize: 1024 * 1024 },
  fileFilter: (req, file, callback) => {
    const allowed = { banner: IMAGE_TYPES, video: VIDEO_TYPES }[file.fieldname];
    if (!allowed) return callback(new HttpError(400, "Unexpected upload field."));
    if (!allowed.includes(file.mimetype)) {
      return callback(
        new HttpError(
          400,
          file.fieldname === "banner" ? "Banner must be JPG, PNG or WEBP." : "Video must be MP4, WEBM or MOV."
        )
      );
    }
    callback(null, true);
  },
});

const occasionMediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 5, fields: 30, fieldSize: 1024 * 1024 },
  fileFilter: filterByTypes(
    [...IMAGE_TYPES, ...VIDEO_TYPES],
    "Only JPG, PNG, WEBP, MP4, WEBM and MOV files are allowed."
  ),
});

/** Rejects any uploaded file whose bytes don't match its declared type. */
function verifySignatures(req, res, next) {
  const files = [
    ...(req.file ? [req.file] : []),
    ...(Array.isArray(req.files) ? req.files : Object.values(req.files || {}).flat()),
  ];

  const bad = files.find((file) => !hasValidSignature(file));
  if (bad) {
    return next(new HttpError(400, `"${bad.originalname}" is not a valid ${bad.mimetype} file.`, { status: "invalid_file" }));
  }
  next();
}

module.exports = {
  profileUpload,
  deliveryProofUpload,
  promotionUpload,
  occasionMediaUpload,
  verifySignatures,
  hasValidSignature,
};
