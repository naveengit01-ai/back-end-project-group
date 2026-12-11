const { google } = require("googleapis");
const { config } = require("./index");

// Used for "Sign in with Google".
const googleLoginClient = new google.auth.OAuth2(
  config.google.clientId,
  config.google.clientSecret,
  config.google.redirectUri
);

// Used for Google Drive uploads (account that owns the DWJD folders).
const driveAuthClient = new google.auth.OAuth2(
  config.google.clientId,
  config.google.clientSecret,
  config.google.redirectUri
);

if (config.google.refreshToken) {
  driveAuthClient.setCredentials({
    refresh_token: config.google.refreshToken,
  });
}

const drive = google.drive({ version: "v3", auth: driveAuthClient });

module.exports = { googleLoginClient, drive };
