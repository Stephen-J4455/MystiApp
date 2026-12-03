import { getEdgeFunctionName } from "../lib/env";
import { supabase } from "../lib/supabase";

export async function refreshStorefrontOrderStatuses(orders) {
  const storefrontOrderIds = orders
    .filter((order) => order.status === "sent_to_provider" && order.provider_order_id &&
      (!order.provider_status || order.provider_status === "processing"))
    .map((order) => order.id);
  if (!storefrontOrderIds.length) return {};

  const { data, error } = await supabase.functions.invoke(
    getEdgeFunctionName("check-order-status"),
    { body: { storefrontOrderIds } },
  );
  if (error) throw error;
  return data?.storefrontStatuses ?? {};
}
