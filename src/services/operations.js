const User = require("../models/User");
const Donation = require("../models/Donation");
const BecomeRider = require("../models/BecomeRider");
const Advertisement = require("../models/Advertisement");
const OccasionDonation = require("../models/OccasionDonation");

// Everything happening on DWJD, for the Live operations screen of the
// desktop app: one feed of events and the counts of work waiting for an admin.
// Each event: { id, kind, area, title, detail, at }. area says which screen
// handles it: donations, riders, wishes, promotions or accounts.

const fullName = (p) => `${p?.first_name || ""} ${p?.last_name || ""}`.trim() || "Someone";
const money = (n) => `₹${Number(n || 0).toLocaleString("en-IN")}`;

const donationEvents = (d) => {
  const id = String(d._id);
  const what = `${d.item_name} × ${d.quantity}`;
  const events = [
    { id: `donation:${id}:created`, kind: "donation_created", area: "donations", title: `New donation: ${what}`, detail: `${d.donor_name || "A donor"} · ${d.pickup_location || ""}`, at: d.createdAt },
  ];
  if (d.picked_at) events.push({ id: `donation:${id}:picked`, kind: "donation_picked", area: "donations", title: `Rider accepted: ${what}`, detail: `${d.rider_name || "A rider"} is heading to ${d.donor_name || "the donor"}`, at: d.picked_at });
  if (d.collected_at) events.push({ id: `donation:${id}:collected`, kind: "donation_collected", area: "donations", title: `Collected: ${what}`, detail: `${d.rider_name || "The rider"} has the items`, at: d.collected_at });
  if (d.delivered_at) events.push({ id: `donation:${id}:delivered`, kind: "donation_delivered", area: "donations", title: `Delivered: ${what}`, detail: d.delivery_destination?.name ? `To ${d.delivery_destination.name}` : "Delivered", at: d.delivered_at });
  if (d.cancelled_at) events.push({ id: `donation:${id}:cancelled`, kind: "donation_cancelled", area: "donations", title: `Cancelled: ${what}`, detail: d.cancel_reason || `Cancelled by ${d.cancelled_by || "someone"}`, at: d.cancelled_at });
  return events;
};

const riderApplicationEvent = (r) => ({
  id: `rider_request:${r._id}:${r.status}`,
  kind: "rider_application",
  area: "riders",
  title:
    r.status === "account_created" ? `Rider account created: ${fullName(r)}`
    : r.status === "approved" ? `Rider approved: ${fullName(r)}`
    : r.status === "rejected" ? `Rider rejected: ${fullName(r)}`
    : `New rider application: ${fullName(r)}`,
  detail: [r.email, r.phone].filter(Boolean).join(" · "),
  at: r.updatedAt || r.createdAt,
});

const wishEvent = (w) => ({
  id: `wish:${w._id}:${w.adminStatus}`,
  kind: "wish",
  area: "wishes",
  title:
    w.adminStatus === "pending_review" ? `Wish to review: ${w.occasionType} for ${w.recipientName}`
    : w.adminStatus === "approved" ? `Wish approved: ${w.occasionType} for ${w.recipientName}`
    : `Wish rejected: ${w.occasionType} for ${w.recipientName}`,
  detail: `${w.donorSnapshot?.name || "A donor"} · ${money(w.amount)}`,
  at: w.updatedAt || w.createdAt,
});

const promotionEvent = (a) => ({
  id: `promotion:${a._id}:${a.status}:${a.payment_status}`,
  kind: "promotion",
  area: "promotions",
  title:
    a.status === "pending" ? `New promotion request: ${a.brand_name}`
    : a.payment_status === "paid" ? `Promotion paid: ${a.brand_name}`
    : `Promotion ${a.status}: ${a.brand_name}`,
  detail: [a.title, a.contact_person].filter(Boolean).join(" · "),
  at: a.updatedAt || a.createdAt,
});

const signupEvent = (u) => ({
  id: `account:${u._id}`,
  kind: "signup",
  area: "accounts",
  title: `New ${u.user_type === "rider" ? "rider" : "donor"} account: ${fullName(u)}`,
  detail: u.email || "",
  at: u.createdAt,
});

/** The last day's events across DWJD, newest first. */
async function recentActivity({ hours = 24, limit = 120 } = {}) {
  const since = new Date(Date.now() - hours * 60 * 60 * 1000);
  const changedSince = { $or: [{ createdAt: { $gte: since } }, { updatedAt: { $gte: since } }] };

  const [donations, riders, wishes, promotions, signups] = await Promise.all([
    Donation.find(changedSince)
      .select("item_name quantity donor_name rider_name pickup_location delivery_destination cancel_reason cancelled_by createdAt picked_at collected_at delivered_at cancelled_at")
      .sort({ updatedAt: -1 })
      .limit(200)
      .lean(),
    BecomeRider.find(changedSince).select("first_name last_name email phone status createdAt updatedAt").sort({ updatedAt: -1 }).limit(50).lean(),
    OccasionDonation.find({ ...changedSince, adminStatus: { $in: ["pending_review", "approved", "rejected"] } })
      .select("occasionType recipientName donorSnapshot amount adminStatus createdAt updatedAt")
      .sort({ updatedAt: -1 })
      .limit(50)
      .lean(),
    Advertisement.find(changedSince).select("brand_name title contact_person status payment_status createdAt updatedAt").sort({ updatedAt: -1 }).limit(50).lean(),
    User.find({ createdAt: { $gte: since } }).select("first_name last_name email user_type createdAt").sort({ createdAt: -1 }).limit(50).lean(),
  ]);

  return [
    ...donations.flatMap(donationEvents),
    ...riders.map(riderApplicationEvent),
    ...wishes.map(wishEvent),
    ...promotions.map(promotionEvent),
    ...signups.map(signupEvent),
  ]
    .filter((e) => e.at && new Date(e.at) >= since)
    .sort((a, b) => new Date(b.at) - new Date(a.at))
    .slice(0, limit);
}

/** Work waiting for an admin. */
async function pendingWork() {
  const [riderRequests, wishes, promotions] = await Promise.all([
    BecomeRider.countDocuments({ status: { $in: ["pending", "under_review", "approved"] } }),
    OccasionDonation.countDocuments({ adminStatus: "pending_review" }),
    Advertisement.countDocuments({ status: "pending" }),
  ]);
  return { rider_requests: riderRequests, occasion_donations: wishes, promotions };
}

// Lazy require: the socket module loads models too.
const emitActivity = (event) => {
  try {
    require("../realtime/socket").emitToOps("ops:activity", { activity: { ...event, at: event.at || new Date() } });
  } catch (error) {
    console.error("Live activity emit failed:", error.message);
  }
};

/** The newest event of a donation (for live pushes when it changes). */
const latestDonationEvent = (donation) =>
  donationEvents(donation).sort((a, b) => new Date(b.at) - new Date(a.at))[0];

module.exports = {
  recentActivity,
  latestDonationEvent,
  pendingWork,
  emitActivity,
  activityFor: { riderApplication: riderApplicationEvent, wish: wishEvent, promotion: promotionEvent, signup: signupEvent },
};
