import { sanitizeGhanaPhone } from "../lib/ghanaPhone";
import { resolveOrderStatus } from "../lib/orderStatus";

function buyerAudience(order, table) {
  if (!order.buyer_type) {
    if (table === "agent_orders") return "agent";
    return order.payment_reference?.startsWith("wallet_") ? "super_agent" : "customer";
  }
  const buyer = order.buyer_type.trim().toLowerCase().replace(/[-_]/g, "");
  if (buyer === "superagent") return "super_agent";
  return ["agent", "subagent"].includes(buyer) ? "agent" : "customer";
}

async function hasActiveOrder(supabase, table, userId, recipient, rules) {
  const agent = table === "agent_orders";
  const phone = agent ? "recipient_phone" : "phone";
  const pageSize = 100;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from(table)
      .select(`${phone},buyer_type,payment_reference,status,provider_name,jehuca_order_status,bisdel_order_status`)
      .eq(agent ? "agent_id" : "user_id", userId)
      .or("status.in.(pending,processing),jehuca_order_status.ilike.pending,jehuca_order_status.ilike.processing,jehuca_order_status.ilike.accepted,bisdel_order_status.ilike.pending,bisdel_order_status.ilike.processing,bisdel_order_status.ilike.accepted")
      .order("id")
      .range(from, from + pageSize - 1);
    if (error) throw error;
    if (data.some((order) => {
      if (sanitizeGhanaPhone(order[phone]) !== recipient) return false;
      const status = resolveOrderStatus(order, { rules, audience: buyerAudience(order, table) });
      return ["pending", "processing", "accepted"].includes(status?.toLowerCase());
    })) return true;
    if (data.length < pageSize) return false;
  }
}

export async function hasProcessingRecipientOrder(supabase, userId, phone) {
  const recipient = sanitizeGhanaPhone(phone);
  const { data, error } = await supabase.from("mysti_order_status_display")
    .select("audience,provider,source");
  if (error) throw error;
  const rules = Object.fromEntries(data.map((rule) => [`${rule.audience}:${rule.provider}`, rule.source]));
  const matches = await Promise.all(["orders", "agent_orders"].map((table) =>
    hasActiveOrder(supabase, table, userId, recipient, rules)));
  return matches.some(Boolean);
}
