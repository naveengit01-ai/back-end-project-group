const { toThumbnailUrl } = require("./drive");

function safeUser(user) {
  if (!user) return null;
  return {
    _id: user._id,
    username: user.username,
    first_name: user.first_name,
    last_name: user.last_name,
    email: user.email,
    phone: user.phone || "",
    user_type: user.user_type,
    auth_provider: user.auth_provider,
    profile_image: toThumbnailUrl(user.profile_image),
    is_verified: user.is_verified,
    is_active: user.is_active !== false,
    is_rider_approved: user.is_rider_approved,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function safeAdmin(admin) {
  return {
    id: String(admin._id || admin.id),
    username: admin.username,
    email: admin.email,
    first_name: admin.first_name,
    last_name: admin.last_name,
    phone: admin.phone,
    profile_image: admin.profile_image || "",
    user_type: "admin",
    role: admin.role,
    responsibilities: admin.responsibilities || [],
    must_change_password: admin.must_change_password === true,
    is_verified: admin.is_verified,
    is_active: admin.is_active,
    last_login_at: admin.last_login_at || null,
  };
}

const fullName = (person) =>
  `${person?.first_name || ""} ${person?.last_name || ""}`.trim() || person?.username || "";

/**
 * Shapes a donation for a specific viewer.
 *  - donor sees the pickup OTP (to read out to the rider) and the rider's contact
 *  - rider sees the donor's contact but never the OTP
 *  - admin sees everything except the OTP
 */
function donationView(donation, viewer = "donor") {
  const d = typeof donation.toObject === "function" ? donation.toObject() : { ...donation };

  const view = {
    _id: d._id,
    item_type: d.item_type,
    item_name: d.item_name,
    quantity: d.quantity,
    price_type: d.price_type,
    price_amount: d.price_amount,
    remarks: d.remarks || "",
    pickup_location: d.pickup_location,
    pickup_coords: d.pickup_coords || null,
    donation_status: d.donation_status,
    status_history: d.status_history || [],
    delivery_destination: d.delivery_destination || null,
    preferred_destination: d.preferred_destination || null,
    rider_location: d.rider_location || null,
    picked_at: d.picked_at || null,
    collected_at: d.collected_at || null,
    delivered_at: d.delivered_at || null,
    cancelled_at: d.cancelled_at || null,
    cancel_reason: d.cancel_reason || "",
    cancelled_by: d.cancelled_by || "",
    delivery_proof: d.delivery_proof?.photo_url
      ? {
          photo_url: d.delivery_proof.photo_url,
          captured_at: d.delivery_proof.captured_at,
          distance_to_destination_m: d.delivery_proof.distance_to_destination_m,
          gps_verified: Boolean(d.delivery_proof.gps_verified),
          rider_location_verified: d.delivery_proof.rider_location_verified ?? null,
          rider_distance_m: d.delivery_proof.rider_distance_m ?? null,
          stamp_read: Boolean(d.delivery_proof.stamp_read),
          stamp_matches: d.delivery_proof.stamp_matches ?? null,
          ai_checked: Boolean(d.delivery_proof.ai_checked),
          ai_verified: d.delivery_proof.ai_verified,
          ai_summary: d.delivery_proof.ai_summary || "",
          needs_review: Boolean(d.delivery_proof.needs_review),
          verified: Boolean(d.delivery_proof.verified),
        }
      : null,
    rider_report: d.rider_report
      ? { reason: d.rider_report.reason, message: d.rider_report.message || "", reported_at: d.rider_report.reported_at }
      : null,
    is_verified: d.is_verified,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    rider: d.rider_email
      ? { name: d.rider_name || "DWJD Rider", phone: d.rider_phone || "" }
      : null,
  };

  if (viewer === "donor") {
    view.donor_email = d.donor_email;
    // Only expose the code while it is still needed.
    if (["not_picked", "picked"].includes(d.donation_status) && d.otp) {
      view.pickup_otp = d.otp;
    }
  }

  if (viewer === "rider" || viewer === "admin") {
    view.donor_warning = d.donor_warning || null;
    view.donor = {
      name: d.donor_name,
      phone: d.donor_phone || "",
      ...(viewer === "admin" ? { email: d.donor_email } : {}),
    };
  }

  if (viewer === "admin") {
    view.rider_email = d.rider_email;
    view.donor_email = d.donor_email;
  }

  return view;
}

module.exports = { safeUser, safeAdmin, donationView, fullName };
