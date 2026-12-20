import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const respond = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return respond({ error: "Method not allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!supabaseUrl || !anonKey || !serviceRoleKey) {
      return respond({ error: "Server is not configured" }, 500);
    }

    const authorization = req.headers.get("Authorization");
    if (!authorization) return respond({ error: "Unauthorized" }, 401);
    const internal = authorization === `Bearer ${serviceRoleKey}`;

    const authClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authorization } },
    });
    const admin = createClient(supabaseUrl, serviceRoleKey);
    let userId: string | undefined;
    let isAdmin = false;
    if (!internal) {
      const { data: { user }, error: authError } = await authClient.auth.getUser();
      if (authError || !user) return respond({ error: "Unauthorized" }, 401);
      userId = user.id;
      const { data: profile, error: profileError } = await admin.from("user_profiles")
        .select("role").eq("id", userId).maybeSingle();
      if (profileError) throw profileError;
      isAdmin = String(profile?.role || "").trim().toLowerCase() === "admin";
    }

    const body = await req.json().catch(() => ({}));
    const orderId = Number(body?.order_id);
    const orderType = String(body?.order_type || "regular").trim().toLowerCase();
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return respond({ error: "A valid order_id is required" }, 400);
    }
    if (!["regular", "agent"].includes(orderType)) {
      return respond({ error: "order_type must be regular or agent" }, 400);
    }

    const table = orderType === "agent" ? "agent_orders" : "orders";
    const { data: order, error: orderError } = await admin
      .from(table)
      .select("*")
      .eq("id", orderId)
      .maybeSingle();
    if (orderError) throw orderError;
    if (!order) return respond({ error: "Order not found" }, 404);

    const ownerId = orderType === "agent" ? order.agent_id : order.user_id;
    if (!internal && !isAdmin && ownerId !== userId) {
      return respond({ error: "This order belongs to another account" }, 403);
    }
    if (String(order.provider_name || "").toLowerCase() !== "bisdel") {
      return respond({ error: "This order is not assigned to Bisdel" }, 409);
    }
    if (order.status === "cancelled") {
      return respond({ error: "This order was cancelled" }, 409);
    }
    if (order.status === "held") return respond({ deferred: true, reason: "order_held" }, 202);
    if (!order.jehuca_order_id && ["completed", "delivered"].includes(order.status)) {
      return respond({ deferred: true, reason: "order_fulfilled" }, 202);
    }
    if (!order.jehuca_order_id && !await knownRecipient(
      String(orderType === "agent" ? order.recipient_phone : order.phone || order.recipient_phone || ""),
    )) return respond({ deferred: true, reason: "new_number" }, 202);
    if (order.provider_deferred_reason === "provider_submission_started") {
      return respond({ deferred: true, reason: "provider_submission_started" }, 202);
    }
    if (
      !order.jehuca_order_id &&
      ["provider_response_missing_order_id", "provider_outcome_unknown"]
        .includes(order.provider_deferred_reason)
    ) {
      return respond({
        success: true,
        already_dispatched: true,
        needs_reconciliation: true,
        provider_name: "bisdel",
        status: order.status,
        bisdel_order_status: order.bisdel_order_status || "pending",
        error: "Bisdel did not return a trackable result. Reconcile the order before retrying.",
      });
    }
    if (order.jehuca_order_id) {
      const previousProviderOrder = order.jehuca_response?.data || {};
      const rawPreviousStatus =
        previousProviderOrder.status ??
        previousProviderOrder.order_status ??
        order.bisdel_order_status;
      const previousProviderStatus =
        typeof rawPreviousStatus === "string" &&
          rawPreviousStatus.trim() &&
          !/^(true|false)$/i.test(rawPreviousStatus.trim())
          ? rawPreviousStatus.trim()
          : null;
      const previouslyAccepted = order.jehuca_response?.success === true;
      const repairedStatus =
        previouslyAccepted &&
          (order.status === "pending" ||
            (previousProviderStatus && order.status === previousProviderStatus))
          ? "processing"
          : order.status;

      if (
        previouslyAccepted &&
        (order.status !== repairedStatus ||
          (previousProviderStatus &&
            order.bisdel_order_status !== previousProviderStatus))
      ) {
        const { error: repairError } = await admin
          .from(table)
          .update({
            status: repairedStatus,
            ...(previousProviderStatus
              ? { bisdel_order_status: previousProviderStatus }
              : {}),
            provider_deferred_at: null,
            provider_deferred_reason: null,
          })
          .eq("id", order.id);
        if (repairError) throw repairError;
      }

      const paymentReference = String(order.payment_reference || "").trim();
      if (previouslyAccepted && paymentReference) {
        const { error: transactionError } = await admin
          .from("payment_transactions")
          .update({
            status: repairedStatus,
            ...(previousProviderStatus
              ? { bisdel_order_status: previousProviderStatus }
              : {}),
          })
          .eq("payment_reference", paymentReference);
        if (transactionError) {
          console.warn(
            "[Bisdel order] Could not repair payment transaction status:",
            transactionError.message,
          );
        }
      }

      return respond({
        success: true,
        already_dispatched: true,
        provider_name: "bisdel",
        provider_order_id: order.provider_order_id || null,
        order_reference: order.jehuca_order_id,
        status: repairedStatus,
        bisdel_order_status: previousProviderStatus,
      });
    }
    if (order.jehuca_response?.success === true) {
      return respond({
        success: false,
        already_dispatched: true,
        error:
          "Bisdel previously accepted this order, but its reference is missing. Do not retry it.",
      }, 409);
    }

    const network = String(order.network || "").trim().toUpperCase()
      .replace(/^MTN.*$/, "MTN")
      .replace(/^(VODAFONE|VOD)$/, "TELECEL")
      .replace(/^(AT|AIRTEL[ -]?TIGO)$/, "AIRTELTIGO");
    const size = Number(order.provider_size) || Number(
      `${order.provider_type || ""} ${order.data_amount || order.offer_title || ""}`
        .match(/(\d+(?:\.\d+)?)\s*GB/i)?.[1],
    );
    const phone = String(
      orderType === "agent"
        ? order.recipient_phone || ""
        : order.phone || order.recipient_phone || "",
    ).replace(/\s+/g, "").replace(/^\+?233(?=\d{9}$)/, "0");
    if (!["MTN", "TELECEL", "AIRTELTIGO"].includes(network) || !(size > 0) || !/^0\d{9}$/.test(phone)) {
      const { error: updateError } = await admin
        .from(table)
        .update({
          status: "pending",
          provider_deferred_at: new Date().toISOString(),
          provider_deferred_reason: "missing_provider_details",
          provider_dispatch_attempts:
            Number(order.provider_dispatch_attempts || 0) + 1,
        })
        .eq("id", order.id);
      if (updateError) throw updateError;
      return respond({
        error: "Bisdel requires a supported network, bundle size, and 10-digit Ghana phone number",
      }, 400);
    }

    const apiKey = (Deno.env.get("TELCOGH_API_KEY") ?? "").replace(/\0/g, "").trim() ||
      (Deno.env.get("BISDEL_DB") ?? "").replace(/\0/g, "").trim();
    if (!apiKey) {
      const { error: updateError } = await admin
        .from(table)
        .update({
          status: "pending",
          provider_deferred_at: new Date().toISOString(),
          provider_deferred_reason: "credentials_not_configured",
          provider_dispatch_attempts:
            Number(order.provider_dispatch_attempts || 0) + 1,
        })
        .eq("id", order.id);
      if (updateError) throw updateError;
      return respond({ error: "Bisdel API credentials are not configured" }, 500);
    }

    const claim = admin.from(table)
      .update({ provider_deferred_reason: "provider_submission_started", provider_deferred_at: new Date().toISOString() })
      .eq("id", order.id).eq("status", order.status).is("jehuca_order_id", null);
    const { data: claimed, error: claimError } = await (order.provider_deferred_reason == null
      ? claim.is("provider_deferred_reason", null)
      : claim.eq("provider_deferred_reason", order.provider_deferred_reason)).select("id").maybeSingle();
    if (claimError) throw claimError;
    if (!claimed) return respond({ deferred: true, reason: "order_changed" }, 202);

    let providerResponse: Response;
    try {
      providerResponse = await fetch(
        "https://telcogh.com/api/v1/data",
        {
          method: "POST",
          signal: AbortSignal.timeout(15_000),
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            network,
            recipient: phone,
            package_size: `${size}GB`,
          }),
        },
      );
    } catch (error) {
      console.error("[Bisdel order] Request failed", {
        order_id: order.id,
        error: error instanceof Error ? error.message : String(error),
      });
      await admin
        .from(table)
        .update({
          status: "pending",
          provider_deferred_at: new Date().toISOString(),
          provider_deferred_reason: "provider_outcome_unknown",
          provider_dispatch_attempts:
            Number(order.provider_dispatch_attempts || 0) + 1,
        })
        .eq("id", order.id);
      return respond({
        success: false,
        deferred: true,
        reason: "provider_outcome_unknown",
        needs_reconciliation: true,
        error: "Bisdel did not confirm the outcome. Reconcile the order before retrying.",
      });
    }

    const providerResponseText = await providerResponse.text();
    let providerData;
    try {
      providerData = JSON.parse(providerResponseText);
    } catch {
      providerData = { raw_response: providerResponseText };
    }
    const providerOrder =
      providerData?.data || providerData?.payload || providerData?.order || {};
    const rawProviderStatus =
      providerOrder.status ??
      providerOrder.order_status;
    const providerStatus =
      typeof rawProviderStatus === "string" &&
        rawProviderStatus.trim() &&
        !/^(true|false)$/i.test(rawProviderStatus.trim())
        ? rawProviderStatus.trim()
        : null;
    const accepted = providerResponse.ok && providerData?.status === "success";
    if (!accepted) {
      const reason = providerData?.code === "LOW_FLOAT_PAUSED"
        ? "insufficient_api_balance"
        : providerResponse.status >= 500 || providerData?.status !== "error"
          ? "provider_outcome_unknown"
          : "provider_rejected";
      const { error: updateError } = await admin
        .from(table)
        .update({
          status: "pending",
          provider_deferred_at: new Date().toISOString(),
          provider_deferred_reason: reason,
          ...(providerStatus
            ? { bisdel_order_status: providerStatus }
            : {}),
          jehuca_response: providerData ?? null,
          provider_dispatch_attempts:
            Number(order.provider_dispatch_attempts || 0) + 1,
        })
        .eq("id", order.id);
      if (updateError) throw updateError;
      console.error("[Bisdel order] Provider rejected order", {
        order_id: order.id,
        http_status: providerResponse.status,
        code: providerData?.code,
        error: providerData?.error || providerData?.message,
      });
      return respond({
        success: false,
        deferred: true,
        reason,
        needs_reconciliation: reason === "provider_outcome_unknown",
        provider_status: providerResponse.status,
        bisdel_order_status: providerStatus,
        details: {
          code: providerData?.code,
          error: providerData?.error || providerData?.message,
        },
        error: providerData?.message || providerData?.error || "Bisdel rejected the order.",
      });
    }

    const providerOrderId =
      providerOrder.order_id ?? providerData?.order_id;
    const orderReference = String(
      providerOrder.order_reference ||
        providerOrder.reference ||
        providerData?.order_reference ||
        providerData?.reference ||
        providerOrderId ||
        "",
    ).trim();
    if (orderReference) {
      try {
        const saved = await admin.rpc("mysti_dispatch_receipt", { p_channel: table, p_key: String(order.id), p_ref: String(orderReference) });
        if (saved.error || !saved.data) console.warn("Dispatch receipt unavailable", order.id);
      } catch {
        console.warn("Dispatch receipt unavailable", String(order.id));
      }
    }
    if (!orderReference) {
      console.error("[Bisdel order] Accepted response is missing its order ID", {
        order_id: order.id,
      });
      const storedProviderStatus = providerStatus || "pending";
      const { error: saveAcceptedResponseError } = await admin
        .from(table)
        .update({
          status: "processing",
          bisdel_order_status: storedProviderStatus,
          jehuca_response: providerData,
          provider_deferred_at: null,
          provider_deferred_reason: "provider_response_missing_order_id",
          provider_dispatch_attempts:
            Number(order.provider_dispatch_attempts || 0) + 1,
        })
        .eq("id", order.id);
      if (saveAcceptedResponseError) {
        console.error(
          "[Bisdel order] Could not save accepted response:",
          saveAcceptedResponseError.message,
        );
        return respond({
          success: false,
          error: "Bisdel accepted the order, but its status could not be saved. Do not retry it.",
        }, 500);
      }
      const paymentReference = String(order.payment_reference || "").trim();
      if (paymentReference) {
        const { error: transactionError } = await admin
          .from("payment_transactions")
          .update({
            status: "processing",
            bisdel_order_status: storedProviderStatus,
            jehuca_response: providerData,
            provider_name: "bisdel",
          })
          .eq("payment_reference", paymentReference);
        if (transactionError) {
          console.warn(
            "[Bisdel order] Could not update payment transaction:",
            transactionError.message,
          );
        }
      }
      return respond({
        success: true,
        deferred: false,
        already_dispatched: true,
        needs_reconciliation: true,
        provider_name: "bisdel",
        provider_order_id: providerOrderId ?? null,
        order_reference: null,
        status: "processing",
        bisdel_order_status: storedProviderStatus,
      });
    }

    const storedProviderStatus = providerStatus || "pending";
    const { error: orderUpdateError } = await admin
      .from(table)
      .update({
        status: "processing",
        bisdel_order_status: storedProviderStatus,
        jehuca_order_id: orderReference,
        jehuca_response: providerData,
        provider_order_id: providerOrderId == null
          ? null
          : String(providerOrderId),
        provider_deferred_at: null,
        provider_deferred_reason: null,
        provider_dispatch_attempts:
          Number(order.provider_dispatch_attempts || 0) + 1,
        ...(orderType === "agent" ? { settlement_status: "settled" } : {}),
      })
      .eq("id", order.id);
    if (orderUpdateError) {
      console.error("[Bisdel order] Provider accepted; order update failed", {
        order_id: order.id,
        order_reference: orderReference,
        error: orderUpdateError.message,
      });
      return respond({
        error: "Bisdel accepted the order, but its reference could not be saved. Do not retry it.",
        order_reference: orderReference,
      }, 500);
    }

    const paymentReference = String(order.payment_reference || "").trim();
    if (paymentReference) {
      const { error: transactionError } = await admin
        .from("payment_transactions")
        .update({
          status: "processing",
          bisdel_order_status: storedProviderStatus,
          jehuca_order_id: orderReference,
          jehuca_response: providerData,
          provider_name: "bisdel",
          provider_order_id: providerOrderId == null
            ? null
            : String(providerOrderId),
          ...(orderType === "agent" ? { settlement_status: "settled" } : {}),
        })
        .eq("payment_reference", paymentReference);
      if (transactionError) {
        console.warn(
          "[Bisdel order] Could not update payment transaction:",
          transactionError.message,
        );
      }
    }

    return respond({
      success: true,
      deferred: false,
      provider_name: "bisdel",
      provider_order_id: providerOrderId ?? null,
      order_reference: orderReference,
      status: "processing",
      bisdel_order_status: storedProviderStatus,
    });
  } catch (error) {
    console.error(
      "[Bisdel order] Unexpected error:",
      error instanceof Error ? error.message : error,
    );
    return respond({
      success: false,
      error: error instanceof Error ? error.message : "Unexpected server error",
    }, 500);
  }
});

// Kept local for single-folder edge deployments. Fail closed on lookup errors.
async function knownRecipient(phone: string): Promise<boolean> {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
  if (!key) throw new Error("Missing service credentials");
  if (typeof phone !== "string" || phone.length > 40) throw new Error("Invalid recipient");
  const url = Deno.env.get("SUPABASE_URL") + "/rest/v1/rpc/mysti_known_recipient";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({ p_phone: phone }),
        signal: AbortSignal.timeout(4000),
      });
      if (response.ok) {
        const known = await response.json();
        if (typeof known === "boolean") return known;
        console.warn("[Recipient] Invalid RPC result");
        break;
      }
      console.warn("[Recipient] RPC status", response.status);
      await response.body?.cancel();
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      console.warn("[Recipient] RPC failed", error instanceof Error ? error.name : "unknown");
    }
  }
  throw new Error("Recipient check unavailable");
}
