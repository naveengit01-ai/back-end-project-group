const PRIVATE_FIELDS = new Set([
  "username",
  "password",
  "confirm_password",
  "otp",
  "otp_expiry",
  "otp_attempts",
  "otp_last_sent_at",
  "reset_password_otp_hash",
  "reset_password_otp_expiry",
  "reset_password_attempts",
  "reset_password_last_sent_at",
  "failed_login_attempts",
  "locked_until",
  "token_version",
  "google_id",
  "__v",
]);

function cell(value) {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return `"${value.toISOString()}"`;

  if (Array.isArray(value)) {
    value = value
      .map((item) => (typeof item === "object" && item !== null ? JSON.stringify(item) : String(item)))
      .join("; ");
  } else if (typeof value === "object") {
    value = JSON.stringify(value);
  }

  let text = String(value);

  // Prevent spreadsheet formula injection.
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;

  return `"${text.replace(/"/g, '""')}"`;
}

function buildCsv(records) {
  if (!records.length) return "No records found.\r\n";

  const columns = [...new Set(records.flatMap((record) => Object.keys(record)))].filter(
    (field) => !PRIVATE_FIELDS.has(field)
  );

  const rows = records.map((record) => columns.map((column) => cell(record[column])).join(","));
  return [columns.map(cell).join(","), ...rows].join("\r\n") + "\r\n";
}

module.exports = { buildCsv, PRIVATE_FIELDS };
