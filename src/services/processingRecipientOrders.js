import { sanitizeGhanaPhone } from "../lib/ghanaPhone";

async function hasProcessingOrder(supabase, { table, owner, phone }, userId, recipient) {
  const pageSize = 100;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from(table)
      .select(phone)
      .eq(owner, userId)
      .eq("status", "processing")
      .order("id")
      .range(from, from + pageSize - 1);

    if (error) throw error;
    if (data.some((order) => sanitizeGhanaPhone(order[phone]) === recipient)) return true;
    if (data.length < pageSize) return false;
  }
}

export async function hasProcessingRecipientOrder(supabase, userId, phone) {
  const recipient = sanitizeGhanaPhone(phone);
  // Wallet and customer purchases use orders. Agent Paystack purchases use
  // agent_orders, so switching payment methods still checks both histories.
  const matches = await Promise.all([
    hasProcessingOrder(supabase, { table: "orders", owner: "user_id", phone: "phone" }, userId, recipient),
    hasProcessingOrder(supabase, { table: "agent_orders", owner: "agent_id", phone: "recipient_phone" }, userId, recipient),
  ]);
  return matches.some(Boolean);
}
