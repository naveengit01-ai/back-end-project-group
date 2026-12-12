const mongoose = require("mongoose");

const oauthLoginCodeSchema = new mongoose.Schema(
  {
    code_hash: {
      type: String,
      required: true,
      unique: true,
    },

    user_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    expires_at: {
      type: Date,
      required: true,
    },

    // Set for Android app sign-ins: the code can then only be redeemed with
    // the matching code_verifier (PKCE, S256). Null for website sign-ins.
    code_challenge: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

oauthLoginCodeSchema.index(
  { expires_at: 1 },
  { expireAfterSeconds: 0 }
);

module.exports = mongoose.model(
  "OAuthLoginCode",
  oauthLoginCodeSchema
);