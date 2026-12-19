// ===========================================================================
// Order status resolution
// ===========================================================================
// One order carries TWO status columns, and they are not the same thing:
//
//   `status`              - OUR internal state. Always written, always one of
//                           ORDER_STATUS_OPTIONS (pending, processing,
//                           completed, delivered, refunded, failed, expired,
//                           cancelled) plus the two lifecycle states the app
//                           owns itself: "held" and "expired".
//   `<provider>_order_status` - the PROVIDER's state, mirrored separately for
//                               Jehuca and Bisdel. It can be blank, and older
//                               rows may contain the provider's success
//                               BOOLEAN instead of an order status.
//
// The bug this module exists to prevent
// --------------------------------------
// Both screens used to resolve the displayed status with a plain `||`:
//
//     provider_order_status || status
//
// `||` only skips a FALSY value, and the string "true" is truthy. So a row
// carrying the corrupt boolean would select "true", fail the real-status test,
// and render "Unknown" - while the perfectly good internal `status` sitting
// in the very next field was never even looked at. The customer saw Unknown
// for an order we knew was completed.
//
// The fix is to select the first status that is actually REAL, not the first
// one that is merely non-empty. `resolveOrderStatus` does that in one place so
// the history card, the receipt, and any future screen cannot drift apart
// again.
//
// Why "Unknown" is still the right last resort: an order whose provider status
// has aged out of the ~10-order retention window, and whose internal status is
// also blank, genuinely has no recoverable status. "Unknown" is honest; a
// boolean is not.

/**
 * True when `value` can be trusted as a status string.
 *
 * Rejects booleans, blank strings, and non-strings. Six `agent_orders` rows
 * were written with the literal string "true" (the provider's success
 * boolean), and this guard is what stops that being persisted or displayed
 * ever again.
 */
export const isRealStatus = (status) => {
  if (typeof status !== "string") return false;
  const trimmed = status.trim();
  if (!trimmed) return false;
  return !/^(true|false)$/i.test(trimmed);
};

export const getProviderOrderStatusColumn = (providerName) =>
  String(providerName || "jehuca").trim().toLowerCase() === "bisdel"
    ? "bisdel_order_status"
    : "jehuca_order_status";

export const getProviderOrderStatus = (order) =>
  order?.[getProviderOrderStatusColumn(order?.provider_name)];

/**
 * Picks the status to show for an order row.
 *
 * Applies the audience's presentation rule to the internal and provider
 * statuses, falling back to the internal lifecycle when the provider has no status.
 *
 * @param {object|null} order an `orders` or `agent_orders` row
 * @returns {string|null} a status string, or null when neither field is real
 */
export const resolveOrderStatus = (order, { rules = {}, audience = "customer" } = {}) => {
  if (order?.orderType === "storefront") return resolveStorefrontOrderStatus(order, rules);
  const providerName = String(order?.provider_name || "jehuca").trim().toLowerCase();
  const source = rules[`${audience}:${providerName}`];
  const internal = isRealStatus(order?.status) ? order.status.trim() : null;
  const provider = getProviderOrderStatus(order);
  const reported = isRealStatus(provider) ? provider.trim() : null;
  if (["held", "refunded", "expired", "cancelled"].includes(internal?.toLowerCase())) return internal;
  // Older orders retained the provider's initial pending value after completion.
  if (reported?.toLowerCase() === "pending" &&
    ["completed", "delivered"].includes(internal?.toLowerCase())) return internal;
  if (source === "provider") return reported ?? internal;
  return internal;
};

export function resolveStorefrontOrderStatus(order, rules = {}) {
  const source = rules[`storefront:${order.provider_name}`];
  if (["awaiting_payment", "test_paid", "queued", "unpaid", "cancelled", "refunded"].includes(order.status)) {
    return order.status;
  }
  if (order.status === "sent_to_provider") {
    if (source === "provider" && isRealStatus(order.provider_status) &&
      order.provider_status.trim().toLowerCase() !== "pending") return order.provider_status;
    if (!isRealStatus(order.admin_status) || order.admin_status === "pending") return "processing";
  }
  if (isRealStatus(order.admin_status)) return order.admin_status;
  if (["dispatching", "provider_review"].includes(order.status) && !order.provider_order_id?.toString().trim()) {
    return order.status === "provider_review" && order.new_number ? "queued" : "pending";
  }
  return order.status;
}

const storefrontStatusLabels = {
  awaiting_payment: "Awaiting payment",
  queued: "Pending · Queued · Not yet sent to provider",
  unpaid: "Unpaid",
  dispatching: "Processing",
  sent_to_provider: "Processing",
  provider_review: "Processing",
  test_paid: "Test order",
};

/**
 * Human-readable label for a status.
 *
 * Mirrors the admin app's `getOrderStatusLabel` so a customer and an admin
 * looking at the same order read the same word.
 */
export const formatOrderStatusLabel = (status) => {
  if (!isRealStatus(status)) return "Unknown";
  const normalized = status.trim();
  if (Object.hasOwn(storefrontStatusLabels, normalized)) return storefrontStatusLabels[normalized];
  return normalized.charAt(0).toUpperCase() + normalized.slice(1).toLowerCase();
};
