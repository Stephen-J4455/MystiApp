import { createClient } from "npm:@supabase/supabase-js@2";
// ===========================================================================
// IDENTITY HELPERS - INLINED, DUPLICATED ON PURPOSE
// ===========================================================================
// WHY THIS BLOCK IS HERE INSTEAD OF IMPORTED
// -------------------------------------------
// These functions are deployed through the Supabase dashboard's "Deploy with
// upload file", which bundles ONLY the selected function folder. A relative
// import of a shared module therefore fails to resolve:
//
//   Failed to bundle the function (reason: Module not found
//   "file:///tmp/user_fn_.../_shared/auth.ts")
//
// (The CLI's `supabase functions deploy` bundles the whole directory and
// would resolve it, but the dashboard is what is used here.) So the helpers
// are inlined into every function that needs them and each function is
// entirely self-contained. There is no _shared directory and no
// cross-function import.
//
// WHAT IS AUTHORITATIVE
// ---------------------
// Role and ownership come from `public.user_profiles`, NOT from
// `user_metadata`. `user_metadata` is writable by the user via
// `supabase.auth.updateUser({ data: { role: 'admin' } })`, so any function
// that trusts it has self-service privilege escalation. `app_metadata` is
// service-role-only and safe. A missing profile row resolves to `sub_agent`,
// so this fails CLOSED.
//
// UPDATING THESE HELPERS
// ----------------------
// There is no single source of truth any more. If the logic changes, update
// the block in ALL 12 functions, then run the drift check to confirm:
//
//   node scripts/check-edge-identity-drift.cjs
//
// It compares the parsed token stream of every copy, so prettier's line
// wrapping does not produce false positives, and a genuinely stale copy is
// reported as DRIFT. Run it after any edit to this block. The functions are:
//   admin-users, afa-registration, bulk-update-orders, cancel-admin-order,
//   dispatch-order, paystack-subaccount, reorder-held-agent-order,
//   super-agent-offers, super-agent-tier-management,
//   super-agent-user-management, verify-payment, verify-wallet-topup
//
// Requires `createClient` to be imported from "npm:@supabase/supabase-js@2".

type CanonicalRole = "admin" | "super_agent" | "sub_agent" | "normal_user";

interface Identity {
  id: string;
  role: CanonicalRole;
  superAgentId: string | null;
  email: string | null;
  /** True when the profile row was missing and the default was assumed. */
  profileMissing: boolean;
  /** Present only for display/audit. Never authorize on this. */
  displayName: string | null;
}

interface SupabaseClients {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
  /** Client bound to the caller's token, used only for auth.getUser(). */
  authClient: ReturnType<typeof createClient>;
  /** Service-role client. Bypasses RLS - use for trusted reads/writes only. */
  admin: ReturnType<typeof createClient>;
}

/**
 * Canonical role vocabulary.
 *
 * The codebase historically mixed `admin`, `Admin`, `superagent`,
 * `super_agent`, `agent` and `sub_agent`, and compared them with `===` against
 * variously-cased values. That produced live authorization bugs in BOTH
 * directions. Everything funnels through here so there is exactly one spelling
 * to reason about.
 *
 * `normal_user` is a member in its own right, NOT an alias of `sub_agent`. It
 * previously WAS collapsed onto `sub_agent` here, which made every
 * `role === "sub_agent"` check unconditionally true for ordinary customers
 * and mis-routed their orders into `agent_orders`. Keep the two distinct.
 */
const normalizeRole = (value: unknown): CanonicalRole | null => {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  switch (normalized) {
    case "admin":
    case "administrator":
    case "superadmin":
    case "super_admin":
      return "admin";
    case "superagent":
    case "super_agent":
      return "super_agent";
    case "agent":
    case "subagent":
    case "sub_agent":
      return "sub_agent";
    case "user":
    case "normal_user":
    case "normaluser":
      return "normal_user";
    default:
      return null;
  }
};

const identityIsAdmin = (identity: Identity) => identity.role === "admin";
const identityIsSuperAgent = (identity: Identity) =>
  identity.role === "super_agent";

/**
 * Creates the anon/auth clients. Kept separate from `resolveIdentity` so a
 * function can fail fast on missing configuration with its own error shape.
 */
const getSupabaseClients = (authorizationHeader: string): SupabaseClients => {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? anonKey;

  return {
    url,
    anonKey,
    serviceRoleKey,
    authClient: createClient(url, anonKey, {
      global: { headers: { Authorization: authorizationHeader } },
    }),
    admin: createClient(url, serviceRoleKey),
  };
};

/**
 * Resolves the caller's identity from the token, then overrides role and
 * ownership from `public.user_profiles`.
 *
 * WHY NOT user_metadata: that field is WRITABLE BY THE USER THEMSELVES via
 * `supabase.auth.updateUser({ data: { role: 'admin' }})`, which persisted the
 * value into `raw_user_meta_data`. Every function used to read role as
 * `user_metadata.role || app_metadata.role`, so the FIRST term was
 * attacker-controlled - self-service privilege escalation. `app_metadata` is
 * service-role-only and safe.
 *
 * Throws only when the token itself is invalid - which callers should turn into
 * a 401. A missing profile row is NOT an error; it resolves to `sub_agent` and
 * sets `profileMissing` so the caller can log the drift.
 */
const resolveIdentity = async (clients: SupabaseClients): Promise<Identity> => {
  const {
    data: { user },
    error,
  } = await clients.authClient.auth.getUser();

  if (error || !user) {
    throw new Error(error?.message || "Not authenticated");
  }

  const email = user.email ?? null;

  // Authoritative read. Uses the service-role client so the caller's own RLS
  // visibility cannot hide their own role from an authorization check.
  const { data: profile } = await clients.admin
    .from("user_profiles")
    .select("id, role, super_agent_id, full_name")
    .eq("id", user.id)
    .maybeSingle<{ role: string; super_agent_id: string | null; full_name: string | null }>();

  const profileMissing = !profile;

  // Fail closed. `sub_agent` is the trigger's default and the least privileged
  // role, so an unknown user can only ever act on themselves.
  //
  // A NULL IN AN EXISTING PROFILE IS AN ANSWER, NOT A GAP
  // ---------------------------------------------------
  // `app_metadata` is consulted ONLY when there is NO profile row at all.
  //
  // The previous chain used `??` on `profile?.role`, which conflates "the
  // profile does not exist" with "the profile exists and this value is NULL".
  // Those are different facts, and conflating them is what let a demoted
  // account keep its old identity:
  //
  //   admin demotes Enterprise Super Agent -> Sub Agent, assigning no owner
  //   (a legitimate state - migration 20260928_003 exists precisely because an
  //   admin can set a role without picking an owner).
  //
  //   `user_profiles.super_agent_id` is then NULL. `??` read that as "no value,
  //   try the next source" and fell through to `app_metadata.super_agent_id`,
  //   which `admin-users.setUserRole` never clears - so it still held the id
  //   from before the promotion.
  //
  //   The purchase was then debited against the WRONG super agent's wallet and
  //   the buyer resolved as a Super Agent rather than the Sub Agent they are.
  //
  // A NULL in a row that EXISTS is authoritative and is honoured. The metadata
  // fallback is reserved for a genuinely absent row, where `profileMissing` is
  // already flagged for the console warning below.
  const role = profile
    ? (normalizeRole(profile.role) ?? "sub_agent")
    : (normalizeRole(user.app_metadata?.role) ?? "sub_agent");

  // Ownership comes from the profile, and the same rule applies.
  // `user_metadata.super_agent_id` is user-writable, so reading it would let a
  // sub-agent re-point themselves at another super agent and have their
  // purchase debited from that wallet.
  //
  // An ownerless sub agent resolving to null is CORRECT, and it is what callers
  // act on: `verify-payment`'s wallet branch returns 403 "You are not assigned
  // to a Super Agent" rather than spending from a stale owner's wallet.
  const superAgentId = profile
    ? ((profile.super_agent_id as string | null | undefined) ?? null)
    : typeof user.app_metadata?.super_agent_id === "string"
      ? user.app_metadata.super_agent_id
      : null;

  return {
    id: user.id,
    role,
    superAgentId,
    email,
    profileMissing,
    displayName:
      (profile?.full_name as string | null | undefined) ??
      user.user_metadata?.full_name ??
      null,
  };
};

/**
 * An order belongs to the caller when it is one of theirs. Admins bypass this.
 * Preserved verbatim from `dispatch-order`'s existing rule so this helper
 * changes only the SOURCE of role/ownership, not the semantics.
 */
const ownsResource = (
  identity: Identity,
  ownerId: string | null | undefined,
): boolean =>
  identityIsAdmin(identity) || (ownerId != null && ownerId === identity.id);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const respond = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const fetchProviderPackages = async (
  providerName: string,
  headers: Record<string, string>,
) => {
  if (providerName === "bisdel") {
    const response = await fetch(
      "https://telcogh.com/api/v1/products",
      { headers },
    );
    const data = await response.json();
    const products = data?.data?.products ?? data?.data ?? data?.products;
    if (!response.ok || data?.status === "error" || !Array.isArray(products)) {
      throw new Error(data?.message || data?.error || "Bisdel package request failed");
    }
    return products.map(
      (product: Record<string, unknown>) => {
        const volume = String(product.package_size ?? product.data_volume ?? product.size ?? "");
        return {
          id: String(product.product_id ?? product.id ?? ""),
          network: String(product.network || "").trim().toUpperCase(),
          type: String(product.name || volume).trim().toUpperCase(),
          size: Number(volume.match(/(\d+(?:\.\d+)?)\s*GB/i)?.[1] || 0),
          price: Math.round(Number(product.api_price ?? product.price) * 100),
        };
      },
    );
  }

  const response = await fetch(
    "https://backend.jehucale-business.com/api/packages",
    { headers },
  );
  const data = await response.json();
  return Array.isArray(data?.payload)
    ? data.payload
    : Array.isArray(data)
      ? data
      : [];
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS")
    return new Response("ok", { headers: corsHeaders });

  try {
    const url = Deno.env.get("SUPABASE_URL") || "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || anonKey;
    const authorization = req.headers.get("Authorization");
    if (!authorization)
      return respond({ error: "Missing authorization token" }, 401);

    // No `authClient` here on purpose. There used to be a local
    // `createClient(url, anonKey, { headers: { Authorization } })` used for a
    // now-removed `auth.getUser()`; `resolveIdentity(getSupabaseClients(...))`
    // builds its own clients, so the local was dead. It was also the fossil
    // that made this handler read as though a `user` binding should still
    // exist, which is how `user.id` survived the refactor and reached the
    // wallet debit as a ReferenceError.
    const admin = createClient(url, serviceKey);

    // Role from `public.user_profiles`, not `user_metadata.role`. The old
    // check read the user-writable `user_metadata` first, so anyone could
    // declare themselves a Super Agent and retry (and be charged for) a held
    // order belonging to a real super agent.
    let identity;
    try {
      identity = await resolveIdentity(getSupabaseClients(authorization));
    } catch {
      return respond({ error: "Unauthorized" }, 401);
    }
    if (identity.profileMissing) {
      console.warn(
        "[Reorder] No user_profiles row; defaulted to sub_agent:",
        identity.id,
      );
    }
    if (identity.profileMissing || !identityIsSuperAgent(identity)) {
      return respond({ error: "Super Agent role required" }, 403);
    }

    // Compatibility alias for the wallet calls further down.
    //
    // These originally read `user.id` from a local
    // `const { data: { user } } = await authClient.auth.getUser()` that was
    // removed when `resolveIdentity` was introduced - `resolveIdentity` calls
    // `auth.getUser()` itself, so the extra call was redundant. The removal was
    // correct; the two `p_super_agent_id: user.id` sites 250 lines below were
    // left behind, and the retry threw
    // `ReferenceError: user is not defined` at the DEBIT.
    //
    // Both fields are TOKEN-DERIVED by `resolveIdentity`, not from writable
    // metadata, so the alias is not spoofable. It is provably the same value
    // the old `user.id` held: the handler has already required
    // `identityIsSuperAgent(identity)` and scoped the order with
    // `.eq("super_agent_id", identity.id)`.
    //
    // Deleting the alias and inlining `identity.id` at both sites would also be
    // correct and is arguably clearer; the alias is kept because it is the
    // pattern already prescribed for this refactor across the other functions,
    // and it makes a future third reference impossible to get wrong.
    const user = { id: identity.id, email: identity.email };

    const { order_id: orderId } = await req.json();
    if (!orderId) return respond({ error: "order_id is required" }, 400);
    console.log("[Reorder] Starting order retry", {
      order_id: orderId,
      user_id: identity.id,
    });

    const { data: order, error: orderError } = await admin
      .from("agent_orders")
      .select("*")
      .eq("id", orderId)
      .eq("super_agent_id", identity.id)
      .eq("status", "held")
      .single();
    if (orderError || !order)
      return respond({ error: "Held order not found" }, 404);
    if (!await knownRecipient(
      String(order.recipient_phone || ""),
    )) return respond({ deferred: true, reason: "new_number" }, 202);

    const providerName = String(order.provider_name || "jehuca").toLowerCase();
    if (providerName !== "jehuca" && providerName !== "bisdel") {
      return respond({ error: "Order has an unsupported data provider" }, 500);
    }
    const apiKey = providerName === "bisdel"
      ? ((Deno.env.get("TELCOGH_API_KEY") ?? "").replace(/\0/g, "").trim() ||
        (Deno.env.get("BISDEL_DB") ?? "").replace(/\0/g, "").trim())
      : Deno.env.get("JEHUCA_API_KEY");
    const providerHeaders: Record<string, string> = providerName === "bisdel"
      ? { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }
      : { "X-API-Key": apiKey || "" };
    if (!apiKey) {
      return respond(
        { error: `${providerName} API credentials are not configured` },
        500,
      );
    }

    let providerPackageId = String(order.provider_package_id || "");
    const title = String(order.offer_title || "").toUpperCase();
    const inferredSize = Number(title.match(/(\d+(?:\.\d+)?)\s*GB/i)?.[1] || 0);
    let providerSize = Number(order.provider_size || inferredSize);
    let providerType = String(order.provider_type || "")
      .trim()
      .toUpperCase();
    let network = String(order.network || "")
      .trim()
      .toUpperCase();
    const baseAmount = Number(order.base_amount || 0);
    const phone = String(order.recipient_phone || "").replace(/\s+/g, "");

    const normalizeProviderType = (value: string) => {
      const normalized = value.trim().toUpperCase();
      if (normalized.includes("BIG TIME")) return "BIG TIME";
      if (normalized.includes("ISHARE")) return "ISHARE";
      return normalized.split(/[(-]/)[0].trim();
    };

    if (order.offer_id !== null && order.offer_id !== undefined) {
      const { data: localOffer, error: localOfferError } = await admin
        .from("super_agent_offers")
        .select("id, network, data_value")
        .eq("id", order.offer_id)
        .maybeSingle();

      if (localOfferError) {
        console.error(
          "[Reorder] Failed to load the original Super Agent offer:",
          localOfferError,
        );
      } else if (localOffer) {
        const descriptor = String(localOffer.data_value || "")
          .trim()
          .toUpperCase();
        const offerNetwork = String(localOffer.network || network)
          .trim()
          .toUpperCase();
        const catalog = await fetchProviderPackages(
          providerName,
          providerHeaders,
        );
        const catalogMatch = catalog.find((item: any) => {
          const itemNetwork = String(item?.network || "")
            .trim()
            .toUpperCase();
          const itemType = String(item?.type || "")
            .trim()
            .toUpperCase();
          const itemSize = Number(item?.size || 0);
          const itemDescriptor = itemSize
            ? `${itemType}${itemType.includes(`${itemSize}GB`) ? "" : ` - ${itemSize}GB`}`
            : itemType;
          return (
            itemNetwork === offerNetwork &&
            (itemDescriptor === descriptor ||
              String(item?.id || "").toUpperCase() === descriptor)
          );
        });

        if (catalogMatch) {
          providerPackageId = String(catalogMatch.id || "");
          providerType = normalizeProviderType(
            String(catalogMatch.type || providerType),
          );
          providerSize = Number(catalogMatch.size || providerSize);
          network = offerNetwork;
        } else {
          // Older orders sometimes stored the local Super Agent offer ID in
          // provider_package_id. Never send that local ID to Jehuca.
          providerPackageId = "";
        }
      }
    }

    if (
      !providerPackageId ||
      !phone ||
      (providerName === "jehuca" && (!providerSize || !providerType))
    ) {
      const { data: pricingRows, error: pricingError } = await admin
        .from("package_pricing")
        .select("package_id, network, type, size, base_price")
        .eq("provider", providerName)
        .eq("is_active", true)
        .ilike("network", network);

      if (pricingError) {
        console.error(
          "[Reorder] Failed to load package pricing:",
          pricingError,
        );
      }

      const pricingMatch = (pricingRows || []).find((row) => {
        const rowSize = Number(
          row.size ||
            String(row.type || "").match(/(\d+(?:\.\d+)?)\s*GB/i)?.[1] ||
            0,
        );
        const sameSize = Math.abs(rowSize - providerSize) <= 0.01;
        const sameBase =
          !Number.isFinite(baseAmount) ||
          baseAmount <= 0 ||
          Math.abs(Number(row.base_price || 0) - baseAmount) <= 0.01;
        return sameSize && sameBase;
      });

      if (pricingMatch) {
        providerPackageId = String(pricingMatch.package_id || "");
        providerSize =
          Number(
            pricingMatch.size ||
              String(pricingMatch.type || "").match(
                /(\d+(?:\.\d+)?)\s*GB/i,
              )?.[1] ||
              providerSize,
          ) || providerSize;
        providerType = normalizeProviderType(
          String(pricingMatch.type || providerType),
        );
      }
    }

    if (!providerPackageId) {
      const catalog = await fetchProviderPackages(
        providerName,
        providerHeaders,
      );
      const catalogMatch = catalog.find((item: any) => {
        const sameNetwork =
          String(item?.network || "")
            .trim()
            .toUpperCase() === network;
        const sameSize =
          Math.abs(Number(item?.size || 0) - providerSize) <= 0.01;
        const catalogBase = Number(item?.price || 0) / 100;
        const sameBase =
          !Number.isFinite(baseAmount) ||
          baseAmount <= 0 ||
          Math.abs(catalogBase - baseAmount) <= 0.01;
        return sameNetwork && sameSize && sameBase;
      });

      if (catalogMatch) {
        providerPackageId = String(catalogMatch.id || "");
        providerType = normalizeProviderType(
          String(catalogMatch.type || providerType),
        );
        providerSize = Number(catalogMatch.size || providerSize);
      }
    }

    if (providerType) providerType = normalizeProviderType(providerType);
    const providerSizeInMilliGb = Math.round(providerSize * 1000);
    console.log("[Reorder] Provider package resolved:", {
      order_id: order.id,
      provider_package_id: providerPackageId,
      provider_type: providerType,
      provider_size_gb: providerSize,
      provider_size_milli_gb: providerSizeInMilliGb,
      network,
      phone,
    });
    if (!providerPackageId || !providerSize || !providerType || !phone) {
      return respond(
        {
          error: "Held order is missing provider package details",
          details: {
            provider_package_id: providerPackageId,
            provider_size: providerSize,
            provider_type: providerType,
            recipient_phone: phone,
          },
        },
        400,
      );
    }

    const debitReference = `agent-order-retry-${order.id}`;
    const walletDebitAmount = Number(order.base_amount || 0);
    if (!Number.isFinite(walletDebitAmount) || walletDebitAmount <= 0) {
      return respond(
        { error: "Held order has no valid wallet debit amount" },
        400,
      );
    }
    console.log("[Reorder] Debiting Super Agent wallet", {
      order_id: order.id,
      amount: Number(order.base_amount || 0),
    });
    const { data: debit, error: debitError } = await admin.rpc(
      "mysti_claim_held_dispatch",
      {
        p_super_agent_id: user.id,
        p_amount: Number(order.base_amount || 0),
        p_reference: debitReference,
        p_order_id: order.id,
        p_reason: "held_agent_order_retry",
      },
    );
    if (debitError || !debit?.success) {
      return respond(
        {
          error: "Insufficient wallet balance",
          reason: debit?.reason,
          balance: debit?.balance,
          required: debit?.required,
        },
        400,
      );
    }

    const queueJehuca = async (reason: string) => {
      // The wallet debit already succeeded. A normal dispatch retry must not charge again.
      const { error } = await admin.from("agent_orders").update({
        status: "pending", provider_deferred_reason: reason,
        provider_deferred_at: new Date().toISOString(),
      }).eq("id", order.id).eq("provider_deferred_reason", "provider_submission_started");
      if (error) throw error;
      return respond({ success: false, deferred: true, status: "pending", reason,
        needs_reconciliation: ["provider_outcome_unknown", "provider_response_missing_order_id"].includes(reason),
        error: "Order queued. Do not pay again." }, 202);
    };
    const providerResponse = providerName === "bisdel"
      ? await fetch("https://telcogh.com/api/v1/data", {
          method: "POST",
          headers: {
            ...providerHeaders,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            network: String(order.network || "").trim().toUpperCase()
              .replace(/^MTN.*$/, "MTN")
              .replace(/^(VODAFONE|VOD)$/, "TELECEL")
              .replace(/^(AT|AIRTEL[ -]?TIGO)$/, "AIRTELTIGO"),
            recipient: phone.replace(/^\+?233(?=\d{9}$)/, "0"),
            package_size: `${providerSize}GB`,
          }),
        }).catch((error) => {
          console.error("[Reorder] Bisdel request outcome unknown:", error);
          return new Response(null, { status: 503 });
        })
      : await fetch("https://backend.jehucale-business.com/api/orders", {
          method: "POST",
          signal: AbortSignal.timeout(15_000),
          headers: {
            ...providerHeaders,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            packages: [
              {
                packageId: providerPackageId,
                size: providerSizeInMilliGb,
                network: String(order.network || "").toUpperCase(),
                type: providerType,
                phone,
              },
            ],
          }),
        }).catch(() => new Response(null, { status: 503 }));
    const providerData = await providerResponse.json().catch(() => null);
    if (providerName === "jehuca") {
      if (jehucaBalanceRejected(providerData)) return await queueJehuca("insufficient_api_balance");
      const payload = Array.isArray(providerData?.payload) ? providerData.payload[0] : providerData?.payload;
      const id = payload?.orderId || payload?.id || providerData?.orderId;
      const rejected = providerData?.status === false ||
        ["rejected", "failed"].includes(String(payload?.packages?.[0]?.status ?? payload?.status ?? providerData?.status).trim().toLowerCase());
      if (rejected || !providerResponse.ok || providerData?.status !== true) {
        return await queueJehuca(rejected && !id && providerResponse.status < 500 &&
          ![408, 409].includes(providerResponse.status) ? "provider_rejected" : "provider_outcome_unknown");
      }
      if (!String(id || "").trim()) return await queueJehuca("provider_response_missing_order_id");
    }
    const accepted =
      providerResponse.ok &&
      (providerName === "bisdel"
        ? providerData?.status === "success"
        : providerData?.status === true);
    console.log("[Reorder] Provider response", {
      order_id: order.id,
      http_status: providerResponse.status,
      accepted,
      provider_status: providerName === "bisdel"
        ? providerData?.data?.status
        : providerData?.status,
      message: providerData?.message,
    });
    const outcomeUnknown = !accepted && (providerResponse.status >= 500 ||
      providerData?.status !== (providerName === "bisdel" ? "error" : false));
    if (outcomeUnknown) return respond({ needs_reconciliation: true, status: "processing" }, 202);
    if (!accepted && !outcomeUnknown) {
      const refund = await admin.rpc("credit_super_agent_wallet", {
        p_super_agent_id: user.id,
        p_amount: Number(order.base_amount || 0),
        p_reference: `wallet-refund-${order.id}`,
        p_reason: "held_agent_order_provider_failed",
        p_metadata: { order_id: order.id },
      });
      if (!refund.error && refund.data?.success) await admin.from("agent_orders")
        .update({ status: "held", provider_deferred_reason: "provider_rejected" }).eq("id", order.id);
      return respond(
        {
          error: providerName === "bisdel"
            ? providerData?.message || "Bisdel order failed"
            : "Provider order failed",
          details: providerData,
        },
        502,
      );
    }

    const providerRecord = providerName === "bisdel"
      ? providerData?.data || {}
      : (Array.isArray(providerData?.payload) ? providerData.payload[0] : providerData?.payload) || {};
    const rawProviderOrderId = providerName === "bisdel"
      ? providerRecord.order_id
      : providerRecord.orderId || providerRecord.id || providerData?.orderId;
    const providerOrderId = providerName === "bisdel"
      ? providerRecord.reference || providerRecord.order_reference || providerData?.reference || null
      : rawProviderOrderId || null;
    const providerStatus = providerName === "bisdel"
      ? String(providerRecord.status || (outcomeUnknown ? "pending" : "accepted"))
      : String(
          providerRecord.packages?.[0]?.status ||
            providerRecord.status ||
            providerData?.status ||
            "accepted",
        );
    const providerStatusColumn = providerName === "bisdel"
      ? "bisdel_order_status"
      : "jehuca_order_status";
    if (providerOrderId && accepted) {
      try {
        const saved = await admin.rpc("mysti_dispatch_receipt", { p_channel: "agent_orders", p_key: String(order.id), p_ref: String(providerOrderId) });
        if (saved.error || !saved.data) console.warn("Dispatch receipt unavailable", order.id);
      } catch {
        console.warn("Dispatch receipt unavailable", String(order.id));
      }
    }
    const { error: orderUpdateError } = await admin
      .from("agent_orders")
      .update({
        // 'processing', matching `dispatch-order` on a successful hand-off.
        //
        // This wrote 'pending' on an order the provider had just ACCEPTED, so a
        // successful reorder landed in the admin's deferral bucket and looked
        // like it still needed sending. 'pending' is reserved for orders the
        // provider has not taken; once `jehuca_order_id` is set the order is in
        // flight and 'processing' is the accurate status.
        status: "processing",
        transaction_status: "success",
        jehuca_order_id: providerOrderId,
        [providerStatusColumn]: providerStatus,
        jehuca_response: providerData,
        provider_name: providerName,
        provider_order_id: rawProviderOrderId == null
          ? null
          : String(rawProviderOrderId),
        provider_deferred_reason: providerOrderId ? null : "provider_response_missing_order_id",
        ...(providerName === "bisdel" && !providerOrderId
          ? {
              provider_deferred_reason: outcomeUnknown
                ? "provider_outcome_unknown"
                : "provider_response_missing_order_id",
              provider_deferred_at: new Date().toISOString(),
            }
          : {}),
        settlement_status: outcomeUnknown ? "pending" : "settled",
      })
      .eq("id", order.id);
    if (orderUpdateError) {
      console.error("[Reorder] agent_orders update failed:", orderUpdateError);
    }

    const { error: ledgerUpdateError } = await admin
      .from("payment_transactions")
      .update({
        status: "success",
        jehuca_order_id: providerOrderId,
        [providerStatusColumn]: providerStatus,
        jehuca_response: providerData,
        provider_name: providerName,
        provider_order_id: rawProviderOrderId == null
          ? null
          : String(rawProviderOrderId),
        settlement_status: outcomeUnknown ? "pending" : "settled",
      })
      .eq("order_id", order.id)
      .eq("order_type", "agent");
    if (ledgerUpdateError) {
      console.error(
        "[Reorder] payment_transactions update failed:",
        ledgerUpdateError,
      );
    }

    return respond({
      success: !outcomeUnknown,
      ...(providerName === "bisdel" && !providerOrderId
        ? { needs_reconciliation: true }
        : {}),
      order_id: order.id,
      provider_order_id: providerOrderId,
      wallet: debit,
    });
  } catch (error) {
    console.error("Held order retry failed:", error);
    return respond(
      {
        error: "Internal server error",
        details: error instanceof Error ? error.message : String(error),
      },
      500,
    );
  }
});

// Kept local for single-folder edge deployments. Fail closed on lookup errors.
function jehucaBalanceRejected(data: Record<string, unknown> | null): boolean {
  return String(data?.statusCode) === "404" &&
    /^Insufficient balance and overdraft limit exceeded\./i.test(String(data?.message)) &&
    Object.keys(data ?? {}).every((field) => ["message", "error", "statusCode"].includes(field));
}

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
