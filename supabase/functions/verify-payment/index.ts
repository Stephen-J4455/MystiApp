import { createClient, type SupabaseClient, type User } from "npm:@supabase/supabase-js@2";

// ---- PAYSTACK KEY RESOLUTION - INLINED, DUPLICATED ON PURPOSE ----------
// Supabase edge function secrets are PROJECT-WIDE, so `verify-payment` and
// `verify-payment-test` would otherwise read the same PAYSTACK_SECRET_KEY.
// The only per-function signal available at runtime is the request URL, which
// is https://<ref>.supabase.co/functions/v1/<deployed-name>.
//
// Do not import this from a shared module: the dashboard's "Deploy with
// upload file" bundles only the selected function folder and would fail to
// resolve a relative import. See the IDENTITY HELPERS block below.
// ---------------------------------------------------------------------------
function resolvePaystackKeys(req: Request) {
  let deployedName = "";
  try {
    const path = new URL(req.url).pathname;
    deployedName = path.split("/").filter(Boolean).pop() || "";
  } catch {
    deployedName = "";
  }
  const isTest = deployedName.endsWith("-test");
  return {
    isTest,
    keySet: (isTest ? "test" : "production") as "test" | "production",
    secret:
      Deno.env.get(
        isTest ? "TEST_PAYSTACK_SECRET_KEY" : "PAYSTACK_SECRET_KEY",
      ) || null,
    publicKey:
      Deno.env.get(
        isTest ? "TEST_PAYSTACK_PUBLIC_KEY" : "PAYSTACK_PUBLIC_KEY",
      ) || null,
  };
}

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
  authClient: SupabaseClient;
  /** Service-role client. Bypasses RLS - use for trusted reads/writes only. */
  admin: SupabaseClient;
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
const resolveIdentity = async (clients: SupabaseClients, user: User): Promise<Identity> => {
  const email = user.email ?? null;

  // Authoritative read. Uses the service-role client so the caller's own RLS
  // visibility cannot hide their own role from an authorization check.
  const { data: profile } = await clients.admin
    .from("user_profiles")
    .select("id, role, super_agent_id, full_name")
    .eq("id", user.id)
    .maybeSingle();

  const profileMissing = !profile;

  // Fail closed. `sub_agent` is the trigger's default and the least privileged
  // role, so an unknown user can only ever act on themselves.
  //
  // THE PROFILE IS AUTHORITATIVE EVEN WHEN IT SAYS "NOTHING"
  // -------------------------------------------------------
  // `app_metadata` is consulted ONLY when there is no profile row at all.
  //
  // The previous chain used `??` on `profile?.role`, which conflates "the
  // profile does not exist" with "the profile exists and its value is NULL".
  // Those are completely different facts, and treating them the same is what
  // let a demoted account keep its old identity:
  //
  //   admin demotes Enterprise Super Agent -> Sub Agent,
  //   assigning no owner (a legitimate state - migration 20260928_003 exists
  //   precisely because an admin can set a role without picking an owner).
  //
  //   user_profiles.super_agent_id is then NULL. `??` read that as "no value,
  //   consult the next source" and fell through to
  //   `app_metadata.super_agent_id` - which `admin-users.setUserRole` never
  //   clears, so it still held the id from before the promotion.
  //
  //   The order was then stamped and debited against the WRONG super agent's
  //   wallet, and the buyer resolved as a Super Agent rather than the Sub Agent
  //   they now are.
  //
  // A NULL in an EXISTING profile row is an answer, not a gap. It is honoured,
  // and the metadata fallback is reserved for a genuinely absent row.
  const role = profile
    ? (normalizeRole(profile.role) ?? "sub_agent")
    : (normalizeRole(user.app_metadata?.role) ?? "sub_agent");

  // Ownership likewise comes from the profile, and the same NULL-is-an-answer
  // rule applies. `user_metadata.super_agent_id` is user-writable, so reading it
  // would let a sub-agent re-point themselves at another super agent and have
  // their purchase debited from that wallet.
  //
  // An ownerless sub agent resolving to null is the CORRECT outcome, and it is
  // what the wallet branch below acts on: `resolvedWalletOwnerId` is null, and
  // it returns 403 "You are not assigned to a Super Agent" rather than silently
  // spending from a stale owner's wallet.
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

const JEHUCA_PACKAGES_URL =
  "https://backend.jehucale-business.com/api/packages";

/**
 * Looks up the live provider price for a package from the Jehuca catalog.
 *
 * This is deliberately fetched server-side rather than trusted from the client:
 * the API cost snapshot decides what the business is recorded as paying, so a
 * tampered client must not be able to inflate or deflate it.
 *
 * Returns the price in MAJOR units (the provider reports pesewas, e.g. 500 for
 * Ghc 5.00) or null when the catalog is unreachable / the package is missing.
 */
const fetchProviderPrice = async (
  packageId?: string | null,
  provider = "jehuca",
) => {
  const id = String(packageId || "").trim();
  if (!id) return null;

  const normalizedProvider = String(provider || "jehuca").toLowerCase();

  try {
    let response: Response;
    if (normalizedProvider === "bisdel") {
      const apiKey = (Deno.env.get("TELCOGH_API_KEY") ?? "").replace(/\0/g, "").trim() ||
        (Deno.env.get("BISDEL_DB") ?? "").replace(/\0/g, "").trim();
      if (!apiKey) return null;
      response = await fetch("https://telcogh.com/api/v1/products", {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      });
    } else {
      const apiKey = Deno.env.get("JEHUCA_API_KEY");
      if (!apiKey) return null;
      response = await fetch(JEHUCA_PACKAGES_URL, {
        method: "GET",
        headers: { "X-API-Key": apiKey },
      });
    }
    if (!response.ok) return null;
    const payload = await response.json();
    const bisdelProducts = payload?.data?.products ?? payload?.data ?? payload?.products;
    const list = normalizedProvider === "bisdel"
      ? payload?.status !== "error" && Array.isArray(bisdelProducts)
        ? bisdelProducts
        : []
      : Array.isArray(payload?.payload)
        ? payload.payload
        : Array.isArray(payload)
          ? payload
          : [];
    const match = list.find(
      (p: { id?: string | number; product_id?: string | number }) =>
        String(
          normalizedProvider === "bisdel" ? p?.product_id ?? p?.id ?? "" : p?.id ?? "",
        ) === id,
    );
    const raw = Number(
      normalizedProvider === "bisdel" ? match?.api_price ?? match?.price : match?.price,
    );
    if (!Number.isFinite(raw) || raw < 0) return null;
    return Number(
      (normalizedProvider === "bisdel" ? raw : raw / 100).toFixed(2),
    );
  } catch (error) {
    console.warn("[resolve-api-cost] provider catalog lookup failed:", error);
    return null;
  }
};

/**
 * Resolves and snapshots the effective provider cost for an order.
 *
 * Never throws: if the tier lookup fails we return nulls so a paid order is
 * still created and dispatch-order's own guard handles the missing cost.
 */
const resolveOrderApiCost = async (
  client: SupabaseClient,
  {
    audience,
    network,
    type,
    packageId,
    fallback,
    provider,
  }: {
    audience: "super_agent" | "normal_user";
    network: string;
    type: string;
    packageId?: string | null;
    fallback: number | null;
    provider: string;
  },
) => {
  try {
    const liveCost = await fetchProviderPrice(packageId, provider);
    if (liveCost === null && fallback === null) {
      return {
        apiCost: null,
        costSource: "unavailable",
        discount: 0,
      };
    }

    const { data, error } = await client.rpc("resolve_api_cost", {
      p_audience: audience,
      p_network: network,
      p_type: type,
      p_package_id: packageId || null,
      p_live_cost: liveCost,
      p_fallback: fallback,
      p_provider: provider,
    });
    if (error) throw error;

    const cost = Number(data?.[0]?.api_cost);
    return {
      apiCost: Number.isFinite(cost) ? Number(cost.toFixed(2)) : null,
      costSource: String(data?.[0]?.cost_source || "fallback"),
      discount: Number(data?.[0]?.discount || 0),
    };
  } catch (error) {
    console.error("[resolve-api-cost] failed:", error);
    return { apiCost: null, costSource: "fallback", discount: 0 };
  }
};

    /**
     * Resolves the ADMIN-SET base price for a package.
     *
     * WHY THIS EXISTS RATHER THAN TRUSTING `base_price` FROM THE CLIENT
     * ----------------------------------------------------------------
     * The request body carries `base_price`, but that value is NOT the platform's
     * price. The client derives it in `superAgentService.js` from the LIVE PROVIDER
     * CATALOG (Jehuca's price / 100), falling back to the super agent's own tier
     * price, and then computes `tier_extra` as `max(0, tierPrice - basePrice)`.
     *
     * That has two consequences that make the client figure unusable for anything
     * money-affecting:
     *
     *   1. It is attacker-controlled. A sub-agent can POST any `base_price` they
     *      like, so a server that debits a wallet by it is reading the number off
     *      the request. `verify-payment` already distrusts client amounts elsewhere
     *      - it hardcodes `transaction_fee: 0` for wallet orders for exactly this
     *      reason - and the wallet debit is the largest number on the page.
     *
     *   2. It is the wrong number even when honest. The platform's own price lives
     *      in `package_pricing.base_price`, set by an admin. The catalog price
     *      drifts with the provider; the admin price is what the platform has
     *      actually agreed to charge, and what `super_agent_share` and the margin
     *      reporting are denominated in.
     *
     * So this reads the authoritative row and lets the caller fall back only when
     * no pricing row matches - a missing pricing row must not silently become a
     * zero-priced data bundle.
     *
     * MATCHING IS BY `package_id` FIRST, THEN network+type. `package_pricing` has
     * a UNIQUE constraint on (network, type) and `package_id` is nullable, so both
     * are consulted: an offer published against a specific provider package id is
     * the precise match, and the descriptor pair is the fallback for offers that
     * predate that column.
     *
     * `audience` picks the pricing table, mirroring `resolve_api_cost`:
     * 'super_agent' reads `package_pricing` (the admin-set price a super agent
     * pays) and 'normal_user' reads `normal_user_package_pricing`.
     *
     * Returns null when nothing matches, so the caller decides the fallback rather
     * than getting a silent zero.
     */
    const resolveAdminBasePrice = async (
      client: SupabaseClient,
      {
        audience,
        network,
        type,
        packageId,
        provider,
      }: {
        audience: "super_agent" | "normal_user";
        network: string;
        type: string;
        packageId?: string | null;
        provider: string;
      },
    ): Promise<number | null> => {
      const table =
        audience === "super_agent"
          ? "package_pricing"
          : "normal_user_package_pricing";

      const cleanNetwork = String(network || "")
        .trim()
        .toUpperCase();
      // Normalised to upper case and whitespace-collapsed, because the client sends
      // the descriptor with or without the size suffix ("MTN 1GB" vs
      // "MTN - 1GB") and the pricing rows key on `type` exactly as written.
      const cleanType = String(type || "")
        .trim()
        .toUpperCase();
      const cleanPackageId = String(packageId || "").trim();

      try {
        // Exact package id first - unambiguous when present.
        if (cleanPackageId) {
          const { data, error } = await client
            .from(table)
            .select("base_price")
            .eq("package_id", cleanPackageId)
            .eq("provider", provider)
            .eq("is_active", true)
            .maybeSingle();
          if (error) throw error;
          const byId = Number(data?.base_price);
          if (Number.isFinite(byId) && byId >= 0) {
            return Number(byId.toFixed(2));
          }
        }

        // Then the (network, type) pair, which the table's UNIQUE constraint makes
        // a single row.
        const { data, error } = await client
          .from(table)
          .select("base_price")
          .eq("network", cleanNetwork)
          .eq("type", cleanType)
          .eq("provider", provider)
          .eq("is_active", true)
          .maybeSingle();
        if (error) throw error;
        const byType = Number(data?.base_price);
        if (Number.isFinite(byType) && byType >= 0) {
          return Number(byType.toFixed(2));
        }

        return null;
      } catch (error) {
        console.error("[resolve-admin-base-price] lookup failed:", {
          table,
          network: cleanNetwork,
          type: cleanType,
          packageId: cleanPackageId,
          error: error instanceof Error ? error.message : error,
        });
        return null;
      }
    };

Deno.serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return new Response(null, { status: 405 });

  try {
    // Initialize Supabase clients
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const supabaseServiceRoleKey =
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? supabaseAnonKey;

    // Get and validate Authorization header
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      console.error("Missing Authorization header");
      return new Response(
        JSON.stringify({ error: "Missing authorization token" }),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Client for user authentication
    const supabaseAuth = createClient(supabaseUrl, supabaseAnonKey, {
      global: {
        headers: { Authorization: authHeader },
      },
    });

    // Client for admin operations (bypasses RLS)
    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);

    const request = await req.json();
    const internal = authHeader === `Bearer ${supabaseServiceRoleKey}` &&
      supabaseServiceRoleKey !== supabaseAnonKey;
    const staffRecovery = request.for_customer === true;
    const caller = internal ? null : await supabaseAuth.auth.getUser();
    if (staffRecovery && !internal) {
      if (caller?.error || !caller?.data.user) return new Response(null, { status: 401 });
      const { data: profile, error } = await supabaseAdmin.from("user_profiles")
        .select("role").eq("id", caller.data.user.id).maybeSingle();
      if (error) throw error;
      if (normalizeRole(profile?.role) !== "admin") return new Response(null, { status: 403 });
    }
    let payerId: string | undefined;
    if (internal || staffRecovery) {
      if (request.action !== "recover" || typeof request.reference !== "string" ||
          !/^ref_[A-Za-z0-9._=-]{4,96}$/.test(request.reference) || request.wallet_order) {
        return new Response(null, { status: 400 });
      }
      const { data, error } = await supabaseAdmin.from("mysti_payment_recovery").select("user_id")
        .eq("reference", request.reference).eq("kind", "order").eq("is_test", resolvePaystackKeys(req).isTest).maybeSingle();
      if (error) throw error;
      if (!data) return new Response(null, { status: 404 });
      payerId = data.user_id;
    }
    const {
      data: { user },
      error: authError,
    } = payerId ? await supabaseAdmin.auth.admin.getUserById(payerId) : caller!;

    console.log("User authentication result:", {
      userId: user?.id,
      userEmail: user?.email,
      authError: authError?.message,
    });

    if (authError || !user) {
      console.error("User authentication failed:", authError);
      return new Response(
        JSON.stringify({
          error: "Unauthorized",
          details: authError?.message || "User not authenticated",
        }),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Role and super-agent ownership now resolve from `public.user_profiles`
    // via the shared resolver. `user.user_metadata` is writable by the user
    // through `supabase.auth.updateUser`, so the previous reads of
    // `user_metadata.role` and `user_metadata.super_agent_id` were
    // attacker-controlled: a sub-agent could grant themselves a role, or
    // re-point `super_agent_id` at a richer super agent and have their
    // purchase debited from that wallet.
    const identity = await resolveIdentity({
      url: supabaseUrl,
      anonKey: supabaseAnonKey,
      serviceRoleKey: supabaseServiceRoleKey,
      authClient: supabaseAuth,
      admin: supabaseAdmin,
    }, user);

    const reply = (body: Record<string, unknown>, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
    if (identity.profileMissing) return reply({ error: "Account profile required" }, 403);

    const manualVerification = request.action === "verify";
    const action = manualVerification ? "recover" : request.action ?? "purchase";
    const isTest = resolvePaystackKeys(req).isTest;
    const recoverOrder = async (order: { id: number; status: string; jehuca_order_id?: string }, agent: boolean) => {
      if (!["recover", "confirm"].includes(action) || isTest ||
          order.jehuca_order_id || !["pending", "processing"].includes(order.status)) return true;

      const { data: transaction, error } = await supabaseAdmin.from("payment_transactions")
        .select("provider_name,status").eq("payment_reference", request.reference)
        .eq("user_id", user.id).maybeSingle();
      if (error) throw error;
      if (!transaction) return false;
      if (transaction.status !== "success") return true;

      const endpoint = transaction.provider_name === "bisdel" ? "bisdel-order" : "dispatch-order";
      const response = await fetch(
        `${supabaseUrl}/functions/v1/${endpoint}${isTest ? "-test" : ""}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${supabaseServiceRoleKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ order_id: order.id, order_type: agent ? "agent" : "regular" }),
          signal: AbortSignal.timeout(25_000),
        },
      );
      if (!response.ok) console.error("Recovered order dispatch failed", order.id, response.status);
      return response.status < 500;
    };
    const recovery = supabaseAdmin.from("mysti_payment_recovery");
    let payment;
    if (!request.wallet_order) {
      if (!["register", "purchase", "check", "confirm", "recover"].includes(action) ||
          typeof request.reference !== "string" || !/^ref_[A-Za-z0-9._=-]{4,96}$/.test(request.reference)) {
        return reply({ error: "Invalid payment request" }, 400);
      }
      if (["register", "purchase"].includes(action)) {
        const { action: _action, user_id: _user, ...checkout } = request;
        if (JSON.stringify(checkout).length > 4096 || !checkout.offer_id || !checkout.recipient_phone ||
            !Number.isFinite(Number(checkout.amount)) || Number(checkout.amount) <= 0) {
          return reply({ error: "Invalid checkout" }, 400);
        }
        const { error } = await recovery.upsert({
          reference: request.reference, user_id: user.id, is_test: isTest, kind: "order", checkout,
        }, { onConflict: "reference", ignoreDuplicates: true });
        if (error) throw error;
      }
      const { data, error } = await recovery.select("checkout, proof, completed_at, failed_at")
        .eq("reference", request.reference).eq("user_id", user.id).eq("is_test", isTest).eq("kind", "order").maybeSingle();
      if (error) throw error;
      if (!data) return reply({ error: "Payment unavailable" }, 404);
      payment = data;
      if (payment.failed_at) return reply({ failed: true, error: "Payment failed" }, 409);
      if (action === "register") {
        return payment.completed_at || JSON.stringify(payment.checkout) === "{}"
          ? reply({ error: "Checkout reference already used" }, 409) : reply({ success: true });
      }
      if (action === "confirm" && !payment.proof) {
        return reply({ error: "Verify this payment before confirming" }, 409);
      }
    } else if (action !== "purchase") {
      return reply({ error: "Invalid payment request" }, 400);
    }

    const {
      reference,
      offer_id,
      provider_package_id,
      wallet_order,
      package_name,
      package_size,
      package_type,
      provider_type,
      provider_size,
      recipient_phone,
      amount,
      base_price,
      tier_extra,
      transaction_fee,
      network,
      super_agent_id,
      provider_name,
    } = payment?.checkout ?? request;

    console.log("Received request with params:", {
      reference,
      offer_id,
      recipient_phone,
      amount,
      network,
      super_agent_id,
    });

    // -------------------------------------------------------------------------
    // Replay guard
    // -------------------------------------------------------------------------
    // `reference` is client-supplied and every downstream effect is keyed on
    // it, so a repeated call re-runs the same debit and inserts a second
    // order. Two real consequences: the wallet path calls
    // `debit_super_agent_wallet` on every invocation (a replay debits twice
    // for one purchase), and the Paystack path creates a second order row
    // that is independently dispatchable (a replay buys data twice).
    //
    // Migration 20260926_008 adds partial UNIQUE indexes on
    // orders/agent_orders.payment_reference, so the database is the final
    // arbiter and concurrent replays cannot both win. This check is the fast
    // path that returns the ORIGINAL order instead of a raw 500 from a
    // constraint violation - so a double-tap is harmless rather than alarming.
    const normalizedReference = String(reference || "").trim();
    if (normalizedReference) {
      const { data: existing } = await supabaseAdmin
        .from("orders")
        .select("id, status, jehuca_order_id")
        .eq("payment_reference", normalizedReference)
        .eq("user_id", user.id)
        .maybeSingle();

      if (existing) {
        if (!await recoverOrder(existing, false)) return reply({ error: "Order confirmation is still pending. Try again shortly." }, 503);
        return new Response(
          JSON.stringify({
            success: true,
            duplicate: true,
            already_processed: true,
            is_agent_order: false,
            order: existing,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      const { data: existingAgent } = await supabaseAdmin
        .from("agent_orders")
        .select("id, status, jehuca_order_id")
        .eq("payment_reference", normalizedReference)
        .eq("agent_id", user.id)
        .maybeSingle();

      if (existingAgent) {
        if (!await recoverOrder(existingAgent, true)) return reply({ error: "Order confirmation is still pending. Try again shortly." }, 503);
        return new Response(
          JSON.stringify({
            success: true,
            duplicate: true,
            already_processed: true,
            is_agent_order: true,
            held: existingAgent.status === "held",
            order: existingAgent,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
    }

    const { data: providerSettings, error: providerSettingsError } =
      await supabaseAdmin
        .from("data_provider_settings")
        .select("provider")
        .eq("id", true)
        .single();
    if (providerSettingsError) throw providerSettingsError;
    const configuredProvider = String(providerSettings.provider || "").toLowerCase();
    if (configuredProvider !== "jehuca" && configuredProvider !== "bisdel") {
      throw new Error("Configured data provider is invalid");
    }
    const requestedProvider = String(provider_name || configuredProvider)
      .trim()
      .toLowerCase();
    if (requestedProvider !== "jehuca" && requestedProvider !== "bisdel") {
      return new Response(
        JSON.stringify({
          error: "Unsupported data provider",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }
    // A payment may complete after an administrator switches providers. Keep
    // the provider carried with the paid checkout so the order reaches the
    // catalog the customer selected rather than losing an already-paid order.
    const activeProvider = requestedProvider;

    if (wallet_order) {
      // Server-authoritative role from `user_profiles`, not `user_metadata`.
      // The old check read `user.user_metadata?.role` first, and that field is
      // writable by the user via `supabase.auth.updateUser` - so a sub-agent
      // could set role='superagent' in their own metadata and then use the
      // wallet path, which debits a wallet by `p_super_agent_id => user.id`.
      const isSuperAgent = identity.role === "super_agent";
      const isSubAgent = identity.role === "sub_agent";
      const walletAmount = Number(amount);

      // A sub-agent spends from their SUPER AGENT's wallet, not their own.
      //
      // The pre-flight balance check and `debit_super_agent_wallet` both used
      // the caller's own id. A sub-agent has no wallet row of their own, so
      // that read found nothing, `availableBalance` fell to 0, and every
      // wallet purchase was rejected as "Insufficient wallet balance" - and had
      // it got past the check, the debit would have hit a non-existent wallet.
      // `resolvedWalletOwnerId` is the single place the owner is decided, and
      // it is the same precedence `verify-wallet-topup` uses when crediting, so
      // money can only ever be spent from the wallet it was funded into.
      const resolvedWalletOwnerId = isSuperAgent
        ? identity.id
        : identity.superAgentId;

      if (!isSuperAgent && !isSubAgent) {
        return new Response(
          JSON.stringify({ error: "Super Agent role required" }),
          {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
      // A sub-agent with no super agent assigned has no wallet to spend from.
      // Without this, `resolvedWalletOwnerId` is null and the pre-flight read
      // below filters on `super_agent_id = null`, which matches no row - so
      // `availableBalance` is 0 and the order is rejected as "Insufficient
      // wallet balance" rather than the truthful "no wallet". Fail closed here
      // where the reason is still knowable.
      if (!resolvedWalletOwnerId) {
        console.error(
          "[verify-payment] Wallet order from a sub-agent with no assigned super agent:",
          { user_id: identity.id },
        );
        return new Response(
          JSON.stringify({
            error:
              "You are not assigned to a Super Agent, so there is no wallet to purchase from.",
            no_wallet: true,
          }),
          {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
      if (
        !reference ||
        !offer_id ||
        !Number.isFinite(walletAmount) ||
        walletAmount <= 0
      ) {
        return new Response(
          JSON.stringify({ error: "Missing or invalid wallet order fields" }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

            // Resolved once, here, from the request body's own network / type /
            // package id. The provider fields derived further down are the same
            // inputs, so there is no second lookup to disagree with this one.
            const adminBasePriceEarly = await resolveAdminBasePrice(supabaseAdmin, {
              audience: "super_agent",
              network: String(network || "").trim().toUpperCase(),
              type: String(provider_type || package_type || package_name || "")
                .trim()
                .toUpperCase(),
              packageId: String(provider_package_id || "").trim(),
              provider: activeProvider,
            });

            const saleAmount = Number(walletAmount.toFixed(2));
            // What leaves the SUPER AGENT's real wallet. Equals the sale price when
            // the caller is the super agent themselves (one wallet, one price), and
            // when the admin price could not be resolved.
            //
            // `Math.min` guards the degenerate case where the admin price EXCEEDS the
            // sale price - possible if the super agent published an offer below cost,
            // or if pricing was changed between the offer being published and this
            // order. Debiting more than the sub-agent paid would take the super agent's
            // real money for an order that collected less than it cost, so the sale
            // price caps it.
            const superAgentDebitAmount =
              !isSuperAgent &&
              adminBasePriceEarly !== null &&
              adminBasePriceEarly > 0
                ? Math.min(adminBasePriceEarly, saleAmount)
                : saleAmount;
            // What leaves the SUB-AGENT's mirrored wallet. Always the sale price - it
            // is their ceiling and their quote, and it must not shrink just because
            // the platform price moved.
            const subAgentDebitAmount = saleAmount;

      // Pre-flight balance check - WHY THIS IS HERE
      // ------------------------------------------
      // Previously the wallet was debited AFTER the `orders` row was inserted,
      // and a failed debit simply flipped the row to `status='held'`. That
      // produced a held order on EVERY wallet purchase the super agent could
      // not immediately afford - which is a self-inflicted wound: the money
      // never left their balance, yet the order became an abandoned, expiring
      // record that only a "Reorder" tap could rescue.
      //
      // Rejecting up front is strictly better: nothing is created, nothing is
      // held, and the super agent gets an honest "fund your wallet" message
      // instead of an order that looks like it is in flight for 24 hours.
      //
      // This is a CHECK, not the debit. The authoritative `debit_super_agent_wallet`
      // still runs later and still holds the row lock, so a concurrent purchase
      // cannot slip past this read. The only cost of the race is that the
      // authoritative debit can still fail after this passes - which is exactly
      // the case the held path exists for.
      const { data: walletRow, error: walletReadError } = await supabaseAdmin
        .from("super_agent_wallets")
        .select("balance")
        .eq("super_agent_id", resolvedWalletOwnerId)
        .maybeSingle();

      if (walletReadError) {
        // Fail CLOSED. Proceeding on a read error would create the held order
        // this check exists to prevent.
        console.error(
          "[verify-payment] Could not read wallet for pre-flight check:",
          walletReadError,
        );
        return new Response(
          JSON.stringify({
            error: "Could not verify your wallet balance. Please try again.",
          }),
          {
            status: 503,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      const availableBalance = Number(walletRow?.balance || 0);
            // Checked against `superAgentDebitAmount`, NOT `walletAmount`.
            //
            // This is the check that has to move with the split. The super agent's
            // real balance is drawn down by the admin-set base price only, so testing
            // it against the sale price would reject an order the agent can perfectly
            // afford - a sub-agent with a funded mirror buying from a super agent
            // whose real balance covers the base but not the markup would be turned
            // away for money that is never actually spent. It would also report a
            // `shortfall` that over-states what is needed, so the super agent would
            // top up for a purchase that was already covered.
            if (availableBalance < superAgentDebitAmount) {
              console.warn("[verify-payment] Wallet pre-flight rejected order:", {
                user_id: identity.id,
                balance: availableBalance,
                required: superAgentDebitAmount,
              });
              return new Response(
                JSON.stringify({
                  error: "Insufficient wallet balance",
                  insufficient_balance: true,
                  balance: availableBalance,
                  required: superAgentDebitAmount,
                  shortfall: Number(
                    (superAgentDebitAmount - availableBalance).toFixed(2),
                  ),
                }),
                {
                  // 402 Payment Required. Distinct from 400 so the client can tell
                  // "you cannot afford this" from "your request was malformed".
                  status: 402,
                  headers: { ...corsHeaders, "Content-Type": "application/json" },
                },
              );
            }

      // THE MIRROR CHECK - a sub-agent has their OWN balance, and it is a
      // ceiling on what they may spend.
      //
      // The super agent's balance is the real money, but it is not what this
      // particular order is allowed to spend. A sub-agent's spending power is
      // their mirrored balance, credited when they top up and debited when they
      // order. Checking only the super agent's balance would let a sub-agent
      // drain their super agent's entire real balance with orders they were
      // never funded for, leaving every other sub-agent of that agent unable
      // to buy anything.
      //
      // This is a CHECK, like the one above. `debit_super_agent_wallet` remains
      // authoritative and holds the row lock, so a concurrent purchase cannot
      // slip past this read on either side.
      let subAgentBalance: number | null = null;
      if (!isSuperAgent) {
        const { data: subWalletRow, error: subWalletError } =
          await supabaseAdmin
            .from("super_agent_wallets")
            .select("balance")
            .eq("super_agent_id", identity.id)
            .maybeSingle();

        // Fail CLOSED, for the same reason as the read above: an unreadable
        // balance must not be read as zero-but-therefore-fine, nor silently
        // skipped so the order proceeds on the super agent's balance alone.
        if (subWalletError) {
          console.error(
            "[verify-payment] Could not read sub-agent mirrored wallet for pre-flight check:",
            subWalletError,
          );
          return new Response(
            JSON.stringify({
              error: "Could not verify your wallet balance. Please try again.",
            }),
            {
              status: 503,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        }

        subAgentBalance = Number(subWalletRow?.balance || 0);
        if (subAgentBalance < walletAmount) {
          console.warn(
            "[verify-payment] Sub-agent mirrored balance rejected order:",
            {
              user_id: identity.id,
              super_agent_id: resolvedWalletOwnerId,
              sub_agent_balance: subAgentBalance,
              super_agent_balance: availableBalance,
              required: walletAmount,
            },
          );
          return new Response(
            JSON.stringify({
              // The sub-agent is told THEIR balance is the limit, not the
              // super agent's, which is the number they did not cause and
              // cannot act on.
              error: "Insufficient wallet balance",
              insufficient_balance: true,
              balance: subAgentBalance,
              required: walletAmount,
              shortfall: Number((walletAmount - subAgentBalance).toFixed(2)),
            }),
            {
              status: 402,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        }
      }

      const normalizedSize = String(package_size || "").trim();
      const orderNetwork = String(network || "Unknown").toUpperCase();
      const orderTitle = normalizedSize
        ? `${orderNetwork} - ${normalizedSize} Data Bundle`
        : package_name || `${orderNetwork} Data Bundle`;
      const recipientPhone =
        recipient_phone || user.user_metadata?.phone || null;

      // Provider identity for this wallet order.
      //
      // These MUST be persisted: `dispatch-order` rejects any order that is
      // missing a package id, size or type, and it does so BEFORE it contacts
      // the provider. An order without them can never be delivered, yet the
      // wallet has already been debited - so the customer pays for nothing and
      // no error surfaces. The client sends these for the Paystack path; the
      // wallet path was the gap.
      const walletProviderPackageId = String(provider_package_id || "").trim();
      const walletProviderType = String(
        provider_type || package_type || package_name || "",
      )
        .trim()
        .toUpperCase();
      let walletProviderSize = Number(provider_size || 0);
      if (!Number.isFinite(walletProviderSize) || walletProviderSize <= 0) {
        walletProviderSize = Number(
          normalizedSize.match(/(\d+(?:\.\d+)?)/)?.[1] || 0,
        );
      }

            // The debit split (`superAgentDebitAmount` / `subAgentDebitAmount`) was
            // resolved BEFORE the balance pre-flight checks, because those checks have
            // to compare the super agent's real balance against the figure that will
            // actually leave it. It is not recomputed here - two resolutions of one
            // price would be two chances to disagree, and the second would run after
            // the decision to proceed had already been taken on the first.
            console.log("[verify-payment] Wallet debit split applied:", {
              user_id: identity.id,
              is_super_agent_buyer: isSuperAgent,
              sale_amount: saleAmount,
              super_agent_debit: superAgentDebitAmount,
              sub_agent_debit: subAgentDebitAmount,
            });

            const orderData = {
        user_id: user.id,
        user_name:
          user.user_metadata?.full_name ||
          user.email?.split("@")[0] ||
          "Unknown",
        user_email: user.email,
        phone: recipientPhone,
        offer_title: orderTitle,
        amount: walletAmount,
        network: orderNetwork,
        // 'processing', not 'pending'.
        //
        // A wallet order is created, debited and confirmed in one request, so
        // by the time the row exists the purchase is real and there is nothing
        // left to wait for. 'pending' implied "not yet sent", which sent the
        // admin hunting for an order that was never stuck.
        //
        // It is still DOWNGRADED to 'pending' by `dispatch-order` if the
        // provider account is unfunded or the provider rejects the order, so
        // "genuinely waiting on the provider" keeps a distinct status. The
        // holder of the row must therefore never infer health from the
        // creation status alone - `jehuca_order_id` is the real evidence of
        // dispatch.
        status: "processing",
        payment_reference: reference,
        is_self: recipientPhone === (user.user_metadata?.phone || ""),
        data_amount: orderTitle,
        // The BUYER's role, not the money's source. A sub-agent's wallet
        // purchase is debited from their super agent's wallet, which is why
        // this used to be hardcoded to 'super_agent' - but the money's origin
        // is not the buyer's identity, and they are different questions.
        //
        // `cancel_admin_order_refund` keys on this value to decide WHETHER a
        // wallet refund is due, and `orderOrigin.js` in the admin app reads it
        // to label the row. Hardcoding it rendered every sub-agent wallet
        // purchase as "Super Agent Order".
        buyer_type: isSuperAgent ? "super_agent" : "sub_agent",
                // Ownership, for a SUPER AGENT'S benefit.
                //
                // This column is the ONLY way a wallet order can be attributed to an
                // agent at all. A wallet purchase writes to `orders` - the customer
                // table - because the money came from a mirrored balance rather than
                // from a Paystack charge, and `orders` has no other ownership key.
                // Without it a sub agent's wallet purchase is invisible to their super
                // agent's Transactions screen, which reads `agent_orders`.
                //
                // The asymmetry with the Paystack branch is deliberate and load-bearing:
                // that branch writes to `agent_orders`, which already carries
                // `super_agent_id`, so it needs no equivalent. This one does, and the
                // two branches must not disagree about who the owner is - hence
                // `identity.superAgentId`, the same AUTHORITATIVE value stamped on the
                // Paystack path, and not `user.user_metadata`.
                //
                // NULL for a super agent's own wallet purchase: nobody is above them, so
                // there is no owner to record, and leaving it NULL is what keeps the
                // column honest rather than self-referential.
                //
                // `resolvedWalletOwnerId`, NOT the later `resolvedSuperAgentId` used by
                // the Paystack branch: that const is declared ~480 lines below this
                // scope and is in its temporal dead zone here, so referencing it would
                // throw a `ReferenceError` on every wallet purchase. This is the same
                // value for a sub agent (`identity.superAgentId`, derived from the
                // AUTHORITATIVE `user_profiles` row), and the two branches cannot
                // disagree about the owner.
                super_agent_id: isSuperAgent ? null : resolvedWalletOwnerId,
                // Deliberately null: the local offer FK must not be given an unrelated
        // provider package id. The provider identity lives in the three
        // provider_* columns instead.
        offer_id: null,
        provider_package_id: walletProviderPackageId || null,
        provider_type: walletProviderType || null,
        provider_size: walletProviderSize || null,
        provider_name: activeProvider,
        device_token: null,
        country_code: "GH",
      };

      const walletOrderCost = await resolveOrderApiCost(supabaseAdmin, {
        audience: "super_agent",
        network: orderNetwork,
        type: walletProviderType || orderTitle,
        // Use the real provider package id so the live catalog price can be
        // fetched. Falling back to `offer_id` here (a local offer row id) would
        // silently resolve no live price and leave api_cost as the gross sale
        // amount, which under-states nothing but over-states the cost the
        // platform actually owes.
        packageId: walletProviderPackageId || null,
        fallback: isSuperAgent ? walletAmount : null,
        provider: activeProvider,
      });

      const { data: order, error: orderError } = await supabaseAdmin
        .from("orders")
        .insert({
          ...orderData,
          provider_name: activeProvider,
          // A wallet order is a super-agent purchase, so it resolves against
          // the super_agent discount tier. Snapshotted here because this order
          // is created before the Paystack path's cost resolution runs.
          api_cost: walletOrderCost.apiCost,
          cost_source: walletOrderCost.costSource,
        })
        .select()
        .single();
      if (orderError) {
        console.error("Wallet order creation failed:", orderError);
        return new Response(
          JSON.stringify({
            error: "Failed to create wallet order",
            details: orderError,
          }),
          {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      // Debit BOTH sides of the mirror, each by ITS OWN amount.
      //
            // The two figures differ - see the "WHAT EACH SIDE OF THE MIRROR PAYS"
            // block above. They used to be identical, which meant the super agent's
            // real balance paid for the markup their own sub-agent was charging.
            //
            // Side 1 is the super agent's REAL money - the balance the platform
            // actually draws down to fulfil the order, at the admin-set base price.
            // Side 2 is the sub-agent's spending power at the sale price - the
            // ceiling that stops one sub-agent consuming money that was funded for,
            // or is reserved against, another.
            //
            // ORDER MATTERS AND IS NOT INTERCHANGEABLE. The sub-agent's mirrored
            // balance is debited FIRST because it is the tighter constraint and the
            // one the pre-flight check just validated. If it fails here, nothing has
            // moved on the real balance and the order is held with the sub-agent's
            // own shortfall reported - which is actionable. The reverse order would
            // take the super agent's real money and then discover the sub-agent
            // could not spend it, turning a clean rejection into a refund.
            //
            // REFERENCES MUST DIFFER: `super_agent_wallet_ledger.reference` is
            // `text NOT NULL UNIQUE` globally. The mirrored entry is suffixed with
            // the sub-agent's id, so a replay of the same payment reference is
            // idempotent on both rows rather than double-debiting one.
            const debitWallet = async (
              walletId: string,
              referenceSuffix: string,
              reason: string,
              debitAmount: number,
            ) => {
              const result = await supabaseAdmin.rpc("debit_super_agent_wallet", {
                p_super_agent_id: walletId,
                p_amount: debitAmount,
                p_reference: `wallet-order-${reference}${referenceSuffix}`,
                p_order_id: order.id,
                p_reason: reason,
              });
        const payload = result.data as {
          success?: boolean;
          balance?: number;
          reason?: string;
          required?: number;
        } | null;
        return {
          ok: !result.error && Boolean(payload?.success),
          error: result.error,
          data: payload,
        };
      };

      const subAgentDebit = isSuperAgent
        ? { ok: true, error: null, data: null }
        : await debitWallet(
            identity.id,
            `:sub:${identity.id}`,
            "sub_agent_package_purchase",
                  subAgentDebitAmount,
                );

      // Fail the ORDER on the sub-agent side, before the real balance moves.
      if (!subAgentDebit.ok) {
        await supabaseAdmin
          .from("orders")
          .update({ status: "held" })
          .eq("id", order.id);
        console.warn("[verify-payment] Sub-agent mirror debit failed:", {
          user_id: identity.id,
          super_agent_id: resolvedWalletOwnerId,
          order_id: order.id,
          result: subAgentDebit,
        });
        return new Response(
          JSON.stringify({
            success: true,
            held: true,
            reason: subAgentDebit.data?.reason || "wallet_debit_failed",
            // The SUB-AGENT's balance, since that is the limit they hit.
            balance: subAgentDebit.data?.balance ?? subAgentBalance,
            required: subAgentDebit.data?.required || walletAmount,
            order,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      // Side 1: the real money, at the ADMIN-SET BASE price - not the sale price.
      const debitResult = await debitWallet(
        resolvedWalletOwnerId,
        "",
        "super_agent_package_purchase",
              superAgentDebitAmount,
            );
            if (!debitResult.ok) {
              // The sub-agent's mirrored balance has already been debited, so the
              // mirror is now UNDER-spent relative to the real balance. That is the
              // safe direction to be wrong in - the sub-agent has spending power they
              // cannot use, rather than the platform owing money it does not hold -
              // but it must be repaired, not left to accumulate. Crediting the mirror
              // back uses the same idempotent reference, so a retry is safe.
              //
              // Credits `subAgentDebitAmount`, NOT `walletAmount`: the mirror was
              // debited by its own figure, and a rollback that returned a different
              // number would leave the sub-agent permanently off by the difference -
              // minting or burning spending power on a failed purchase.
              const rollback = await supabaseAdmin.rpc("credit_super_agent_wallet", {
                p_super_agent_id: identity.id,
                p_amount: subAgentDebitAmount,
                p_reference: `wallet-order-${reference}:sub-rollback:${identity.id}`,
                p_reason: "sub_agent_mirror_rollback",
                p_metadata: {
                  order_id: order.id,
                  // Why the mirror was given back: the real-balance debit failed.
                  reason: "super_agent_debit_failed",
                },
              });
        console.error(
          "[verify-payment] Super Agent debit failed; sub-agent mirror rolled back:",
          { order_id: order.id, debitResult, rollbackError: rollback.error },
        );

        await supabaseAdmin
          .from("orders")
          .update({ status: "held" })
          .eq("id", order.id);
        return new Response(
          JSON.stringify({
            success: true,
            held: true,
            reason: debitResult.data?.reason || "wallet_debit_failed",
            balance: debitResult.data?.balance,
            required: debitResult.data?.required || walletAmount,
            // The client should refresh the sub-agent's balance: the failed
            // purchase briefly took it, and the rollback has now returned it.
            mirror_rolled_back: !rollback.error,
            order,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      const { error: transactionError } = await supabaseAdmin
        .from("payment_transactions")
        .insert({
          user_id: user.id,
          order_id: order.id,
          order_type: "regular",
          provider_name: activeProvider,
          payment_reference: reference,
          // The BUYER's role, not the money's source. A sub-agent's wallet
          // purchase is debited from their super agent's wallet, which is why
          // this used to be hardcoded to 'super_agent' - but the money's origin
          // is not the buyer's identity, and the two are different questions.
          //
          // `cancel_admin_order_refund` keys on this value to decide WHETHER a
          // wallet refund is due, and `orderOrigin.js` in the admin app reads
          // it to label the row. Hardcoding it made every sub-agent wallet
          // purchase render as "Super Agent Order", which is exactly the
          // mislabelling this change removes.
          //
          // The refund path is unaffected: that function credits whichever
          // `super_agent_id` the LEDGER row carries, per side, so a
          // 'sub_agent' buyer still has both their mirror and their super
          // agent's real wallet returned to them.
          buyer_type: isSuperAgent ? "super_agent" : "sub_agent",
                    // The wallet path's counterpart to `orders.super_agent_id` on the line
                    // above, and needed for the same reason: without it this payment record
                    // is unattributable, so `fetchSubAgentPayments` cannot return it and the
                    // settlement split (fee, shares) is lost even though the row exists.
                    //
                    // Set for BOTH branches rather than only sub-agents, because this table's
                    // `super_agent_id` has always meant "the super agent this payment
                    // settles through" - which for a super agent's own purchase is
                    // themselves. That matches the Paystack branch's treatment at line
                    // 1890 and keeps one meaning per table. The `orders` column differs
                    // deliberately, because `orders` has no settlement of its own and NULL
                    // there means "top of the hierarchy".
                    super_agent_id: resolvedWalletOwnerId,
                              gross_amount: saleAmount,
                    // The admin-set base price, resolved server-side - NOT the request's
                    // `base_price`.
          //
                    // These used to disagree. The wallet is now debited by the admin base
                    // price, so a ledger row carrying the client-supplied figure would
                    // describe a different transaction from the one that moved money, and
                    // margin reporting (gross - base) would be computed off a number the
                    // sub-agent chose. Falls back to the sale price when no pricing row
                    // matched, which is the same figure the debits fell back to.
                    base_amount: superAgentDebitAmount,
                    // Hard zero, not the client-supplied `transaction_fee`.
                    //
                    // A wallet order has no Paystack charge to settle - the money came
                    // from an internal balance that was topped up once, with any Paystack
                    // charge taken at top-up time. Reading the client field here let a
                    // caller write an arbitrary fee onto their own ledger row, which then
                    // flows into revenue reporting. `credit_super_agent_wallet` already
                    // netted the top-up charge, so this must not be charged twice.
                    transaction_fee: 0,
                    // What the platform actually took: the sale price less the base price
                    // the wallet was drawn down by. For a super agent buying for
                    // themselves this is 0, because there is no mirror and no markup -
                    // they are the platform's customer on that purchase.
                    main_account_amount: isSuperAgent
                      ? 0
                      : Number((saleAmount - superAgentDebitAmount).toFixed(2)),
          settlement_status: "settled",
          status: "success",
          network: orderNetwork,
          offer_title: orderTitle,
          recipient_phone: recipientPhone,
        });
      if (transactionError) {
        console.error(
          "Wallet transaction ledger insert failed:",
          transactionError,
        );
        return new Response(
          JSON.stringify({
            error: "Wallet debited but ledger creation failed",
          }),
          {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      return new Response(
        JSON.stringify({
          success: true,
          held: false,
          order,
          // The caller's OWN remaining balance - the one they will see on
          // their wallet screen and spend next.
          //
          // For a super agent that is `debitResult`, unchanged. For a
          // sub-agent it is the MIRROR debit, and returning the super agent's
          // figure here would overwrite the sub-agent's wallet screen with
          // their super agent's money, the same class of bug as writing
          // `new_balance` on a top-up.
          wallet: isSuperAgent
            ? debitResult
            : { ...subAgentDebit, balance: subAgentDebit.data?.balance },
          // The super agent's real balance, echoed for the super agent's own
          // tracking and for server-side reconciliation. Never rendered as the
          // sub-agent's balance.
          super_agent_wallet: {
            super_agent_id: resolvedWalletOwnerId,
            balance: debitResult.data?.balance,
          },
          // Both sides were debited, each by its OWN amount, and the 1.95% was NOT
                    // charged on this order. The figures are echoed rather than left for
                    // the client to derive, because deriving them would mean repeating
                    // the base-price lookup in JavaScript - where it would be reading the
                    // client-supplied `base_price` and could land on a different number
                    // than the one that actually left the wallet.
                    debited_from_both: !isSuperAgent,
                    // What each side actually paid. Equal when the caller is the super
                    // agent (one wallet), and when no admin pricing row matched (the
                    // fallback charges both the sale price).
                    super_agent_debited: superAgentDebitAmount,
                    sub_agent_debited: isSuperAgent ? 0 : subAgentDebitAmount,
                    sale_amount: saleAmount,
                    transaction_fee_charged: 0,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    if (!reference || !offer_id) {
      console.error("Missing required fields:", { reference, offer_id });
      return new Response(
        JSON.stringify({
          error: "Missing required fields: reference and offer_id",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Verify payment with Paystack
    const paystackKeys = resolvePaystackKeys(req);
    const paystackSecret = paystackKeys.secret;
    if (!payment?.proof && !paystackSecret) {
      console.error(
        `Paystack secret not configured (keySet=${paystackKeys.keySet}). Set ${
          paystackKeys.isTest
            ? "TEST_PAYSTACK_SECRET_KEY"
            : "PAYSTACK_SECRET_KEY"
        } in edge function secrets.`,
      );
      return new Response(
        JSON.stringify({ error: "Payment service not configured" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Verify the payment with Paystack
    console.log("Verifying payment with Paystack for reference:", reference);
    const verifyResponse = payment?.proof ? null : await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        method: "GET",
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${paystackSecret}`,
          "Content-Type": "application/json",
        },
      },
    );

    const verifyData = payment?.proof ?? await verifyResponse?.json();
    const transaction = verifyData?.data;
    const referenceNotFound = verifyData?.status === false &&
      (verifyResponse?.status === 404 ||
        (verifyResponse?.status === 400 && /^(transaction|reference)( reference)? not found\.?$/i.test(verifyData.message ?? "")));
    const paymentFailed = verifyResponse?.ok && verifyData.status === true &&
        ["failed", "abandoned", "reversed"].includes(transaction?.status) &&
        transaction.reference === reference &&
        (!transaction.currency || transaction.currency === "GHS") &&
        (!transaction.customer?.email || transaction.customer.email.toLowerCase() === user.email?.toLowerCase());
    if (manualVerification && (paymentFailed || referenceNotFound)) {
      const { data: failed, error } = await supabaseAdmin.rpc("mysti_fail_app_payment", {
        p_reference: reference, p_user: user.id, p_test: isTest, p_kind: "order",
      });
      if (error) throw error;
      if (failed) return reply({ failed: true, error: "Payment failed" }, 409);
      return reply({ error: "Payment status changed. Refresh your order history." }, 409);
    }

    if (
      verifyResponse?.ok === false ||
      verifyData?.status !== true ||
      verifyData.data?.status !== "success" ||
      verifyData.data.reference !== reference ||
      verifyData.data.currency !== "GHS" ||
      !user.email || verifyData.data.customer?.email?.toLowerCase() !== user.email.toLowerCase()
    ) {
      if (action === "check" || action === "recover") return reply({ found: false });
      console.error("Order payment verification did not match", { reference });
      return new Response(
        JSON.stringify({
          error: "Payment verification failed",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Get offer details from the database.
    // Prefer the normal offers table for the current production schema,
    // but support a super-agent offer table if it has been added.
    //
    // IMPORTANT: `orders.offer_id` is a FK to `public.offers(id)`, so a
    // normal-user order may only carry an offer_id that exists in `offers`.
    // Offers found in `super_agent_offers` must NOT be stamped onto `orders`,
    // or the insert violates the foreign key and the verified payment fails
    // to create an order. Track which table the offer came from so we only
    // persist a locally-valid offer_id.
    console.log("Fetching offer with ID:", offer_id);
    let offer = null;
    let offerError = null;
    let offerSource: "offers" | "super_agent_offers" | null = null;

    const offerQueries = [
      { table: "offers", select: "*" },
      { table: "super_agent_offers", select: "*, super_agent_id" },
    ];

    for (const query of offerQueries) {
      try {
        const { data, error } = await supabaseAdmin
          .from(query.table)
          .select(query.select)
          .eq("id", offer_id)
          .single();

        if (!error && data) {
          offer = data;
          offerError = null;
          offerSource = query.table as "offers" | "super_agent_offers";
          break;
        }

        if (error && error.code !== "PGRST116") {
          offerError = error;
        }
      } catch (queryError) {
        console.log(`Query for ${query.table} failed:`, queryError);
      }
    }

    console.log("Offer query result:", { offer, offerError, offerSource });

    if (!offer) {
      console.error("Offer not found:", offerError);
      console.log("Proceeding with frontend-provided data");
    }

    // Check if order already exists for this reference
    const { data: existingOrders } = await supabaseAdmin
      .from("orders")
      .select("id")
      .eq("payment_reference", reference);

    if (existingOrders && existingOrders.length > 0) {
      return new Response(
        JSON.stringify({ error: "Order already exists for this payment" }),
        {
          status: 409,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Create the order with data from both the payment verification and the offer
    const isSelfPurchase =
      !recipient_phone || recipient_phone === (user.user_metadata?.phone || "");

    // Use offer data if available, otherwise use the provided amount and network
    const orderAmount = Number(
      amount || offer?.price || verifyData.data.amount / 100,
    );
    const chargedAmount = Number(verifyData.data.amount || 0) / 100;
    if (Math.abs(chargedAmount - orderAmount) > 0.01) {
      return new Response(
        JSON.stringify({
          error: "Payment amount does not match the order",
          expected: orderAmount,
          received: chargedAmount,
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }
    const orderNetwork = offer?.network || network || "Unknown";
    const normalizedPackageSize = String(package_size || "")
      .trim()
      .replace(/\s+/g, " ");
    // Use the client-sent package_size (what was actually purchased) rather
    // than the offer's title, which may carry a stale or different size.
    const orderTitle = normalizedPackageSize
      ? `${orderNetwork} - ${normalizedPackageSize} Data Bundle`
      : offer?.title || package_name || `${orderNetwork} Data Bundle`;
    // `localOfferId` is the raw offer ID from whichever table it was found in.
    // It is used by `agent_orders`, whose `offer_id` FK points to
    // `agent_offers(id)` - a separate table from `offers`.
    const localOfferId = offer ? Number(offer.id) : null;

    // `orderOfferId` is only stamped on `orders`, whose `offer_id` FK points
    // to `public.offers(id)`. An offer found only in `super_agent_offers`
    // must not be stamped onto `orders`, or the insert violates the foreign
    // key and the verified payment fails to create an order.
    const orderOfferId =
      offer && offerSource === "offers" ? Number(offer.id) : null;

    console.log("Resolved local offer reference:", {
      requestedOfferId: offer_id,
      localOfferId,
      orderOfferId,
      hasLocalOffer: Boolean(offer),
      offerSource,
    });

    // Ownership from the authoritative profile, never from user metadata.
    //
    // The previous chain began with `user.user_metadata.super_agent_id`,
    // which the user can overwrite themselves. That let a sub-agent point
    // themselves at a different super agent, so `debit_super_agent_wallet`
    // would take the money from THAT agent's wallet to fund the sub-agent's
    // own purchase. `user_profiles.super_agent_id` is server-managed and
    // only admins write it.
    const userRole = identity.role;
    const resolvedSuperAgentId = identity.superAgentId;
    const isSubAgentOrder = Boolean(resolvedSuperAgentId);

    // Resolve the Paystack subaccount linked to the super agent (if any)
    // so the order and settlement can be traced back to where the funds were routed.
    let resolvedSubaccountCode: string | null = null;
    if (resolvedSuperAgentId) {
      try {
        const { data: subaccountRow } = await supabaseAdmin
          .from("super_agent_paystack")
          .select("subaccount_code, is_active")
          .eq("super_agent_id", resolvedSuperAgentId)
          .maybeSingle();

        if (subaccountRow?.is_active && subaccountRow.subaccount_code) {
          resolvedSubaccountCode = subaccountRow.subaccount_code;
        }
      } catch (subaccountError) {
        console.warn(
          "Could not resolve super-agent subaccount, continuing without it:",
          subaccountError,
        );
      }
    }

    // Paystack returns the subaccount it charged through on the transaction
    // object. Prefer that as the source of truth, then fall back to our DB record.
    const paystackSubaccountCode =
      verifyData.data?.subaccount?.subaccount_code ||
      verifyData.data?.subaccount_code ||
      resolvedSubaccountCode ||
      null;

    if (isSubAgentOrder && !paystackSubaccountCode) {
      return new Response(
        JSON.stringify({
          error: "Super Agent Paystack subaccount is not available",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const { data: chargeSettings } = await supabaseAdmin
      .from("payment_charge_settings")
      .select("super_agent_percent, normal_user_percent")
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const superAgentChargePercent = Number(
      chargeSettings?.super_agent_percent ?? 1.95,
    );
    const normalUserChargePercent = Number(
      chargeSettings?.normal_user_percent ?? 1.95,
    );

    // Snapshot the admin's configured tier price server-side. The client sends
    // a base_price for checkout arithmetic, but that value is not authoritative
    // and must not become the cost basis in analytics.
    const adminBasePrice = isSubAgentOrder
      ? await resolveAdminBasePrice(supabaseAdmin, {
          audience: "super_agent",
          network: String(orderNetwork || "").trim().toUpperCase(),
          type: String(
            provider_type || package_type || package_name || "",
          ).trim().toUpperCase(),
          packageId: String(provider_package_id || "").trim(),
          provider: activeProvider,
        })
      : null;

    if (isSubAgentOrder && adminBasePrice === null) {
      return new Response(
        JSON.stringify({
          error:
            "The admin base price for this package is unavailable. Please try again later.",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const settlement = (() => {
      const gross = Number(orderAmount || 0);
      const requestedBase = Number(base_price);
      const requestedTierExtra = Number(tier_extra);
      const requestedTransactionFee = Number(transaction_fee);
      const hasPaymentSplit =
        Boolean(resolvedSuperAgentId) &&
        Number.isFinite(requestedBase) &&
        Number.isFinite(requestedTierExtra) &&
        requestedBase >= 0 &&
        requestedTierExtra >= 0 &&
        requestedTransactionFee >= 0 &&
        adminBasePrice !== null &&
        Math.abs(requestedBase - adminBasePrice) <= 0.01 &&
        Math.abs(
          requestedBase + requestedTierExtra + requestedTransactionFee - gross,
        ) <= 0.01 &&
        Math.abs(
          requestedTransactionFee -
            requestedBase * (superAgentChargePercent / 100),
        ) <= 0.01;

      if (hasPaymentSplit) {
        return {
          adminShare: Number(requestedTransactionFee.toFixed(2)),
          superAgentShare: Number(
            (requestedBase + requestedTierExtra).toFixed(2),
          ),
          agentNet: 0,
          baseAmount: Number(adminBasePrice.toFixed(2)),
          agentMarkup: Number(requestedTierExtra.toFixed(2)),
          transactionFee: Number(requestedTransactionFee.toFixed(2)),
        };
      }

      const adminShareRate = 0.3;
      const superAgentShareRate = 0.2;
      const adminShare = Number((gross * adminShareRate).toFixed(2));
      const superAgentShare = Number((gross * superAgentShareRate).toFixed(2));
      const agentNet = Number(
        (gross - adminShare - superAgentShare).toFixed(2),
      );

      return {
        adminShare,
        superAgentShare,
        agentNet,
        baseAmount: Number(gross.toFixed(2)),
        agentMarkup: 0,
        transactionFee: 0,
      };
    })();

    const requestedBase = Number(base_price);
    const requestedTierExtra = Number(tier_extra);
    const requestedTransactionFee = Number(transaction_fee);
    const hasConfiguredSubAgentSplit =
      Boolean(resolvedSuperAgentId) &&
      Number.isFinite(requestedBase) &&
      Number.isFinite(requestedTierExtra) &&
      Number.isFinite(requestedTransactionFee) &&
      requestedBase >= 0 &&
      requestedTierExtra >= 0 &&
      requestedTransactionFee >= 0 &&
      adminBasePrice !== null &&
      Math.abs(requestedBase - adminBasePrice) <= 0.01 &&
      Math.abs(
        requestedBase +
          requestedTierExtra +
          requestedTransactionFee -
          orderAmount,
      ) <= 0.01 &&
      Math.abs(
        requestedTransactionFee -
          requestedBase * (superAgentChargePercent / 100),
      ) <= 0.01;

    if (isSubAgentOrder && !hasConfiguredSubAgentSplit) {
      return new Response(
        JSON.stringify({
          error: "Invalid sub-agent settlement breakdown",
          details: {
            base_price,
            tier_extra,
            transaction_fee,
            amount: orderAmount,
            super_agent_charge_percent: superAgentChargePercent,
          },
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Whether this purchase goes to `agent_orders` (the settlement-split
    // table) rather than `orders`.
    //
    // An earlier version of the second term compared a raw, un-cased
    // `user_metadata.role` against the literal "Agent". That read was both
    // user-writable and case-brittle: it missed "agent"/"sub_agent"/"Agent"
    // spellings depending on how the account was created, so an agent with no
    // assigned super agent could have their order written to the wrong table
    // and silently lose the settlement split. `sub_agent` is the normalized
    // spelling of both "agent" and "sub_agent".
    //
    // The inlined `normalizeRole` USED to collapse "normal_user" and "user"
    // onto "sub_agent" as well, which made this second term unconditionally
    // true and sent EVERY order in the platform - including ordinary
    // customers' - to `agent_orders` with `agent_id` set to the buyer's own id
    // and `buyer_type` = 'sub_agent'. `normalizeRole` now returns
    // "normal_user" for those spellings, so this gate excludes them as
    // intended. The rows the bad signup trigger had already mis-stamped are
    // repaired by migration 20260928_003.
    const isAgentOrder = Boolean(
      resolvedSuperAgentId || identity.role === "sub_agent",
    );
    const normalUserTransactionFee = (() => {
      if (isAgentOrder) return 0;
      const normalBase = Number(base_price);
      const requestedFee = Number(transaction_fee);
      const normalMarkup = Number(tier_extra || 0);
      const expectedFee = Number(
        ((normalBase * normalUserChargePercent) / 100).toFixed(2),
      );
      const validBreakdown =
        Number.isFinite(normalBase) &&
        normalBase >= 0 &&
        Number.isFinite(requestedFee) &&
        requestedFee >= 0 &&
        Number.isFinite(normalMarkup) &&
        normalMarkup === 0 &&
        Math.abs(requestedFee - expectedFee) <= 0.01 &&
        Math.abs(normalBase + requestedFee - orderAmount) <= 0.01;

      return validBreakdown ? expectedFee : null;
    })();
    if (normalUserTransactionFee === null) {
      return new Response(
        JSON.stringify({
          error: "Invalid normal-user Paystack charge breakdown",
          details: {
            base_price,
            transaction_fee,
            amount: orderAmount,
            normal_user_charge_percent: normalUserChargePercent,
          },
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }
    if (!payment?.proof) {
      const paid = verifyData.data;
      const proof = { status: true, data: {
        id: paid.id, status: paid.status, reference: paid.reference, currency: paid.currency, amount: paid.amount,
        paid_at: paid.paid_at, channel: paid.channel, authorization: { bank: paid.authorization?.bank },
        customer: { email: paid.customer?.email }, subaccount: { subaccount_code: paid.subaccount?.subaccount_code },
        subaccount_code: paid.subaccount_code,
      } };
      const { error } = await recovery.update({ proof })
        .eq("reference", reference).eq("user_id", user.id).is("completed_at", null);
      if (error) throw error;
    }
    if (action === "check") return reply({ found: true });

    const rawProviderType = String(
      provider_type || offer?.type || "",
    ).toUpperCase();
    const normalizedProviderType = rawProviderType.includes("BIG TIME")
      ? "BIG TIME"
      : rawProviderType.includes("ISHARE")
        ? "ISHARE"
        : rawProviderType.split(/[(-]/)[0].trim();
    const normalizedProviderSize = Number(
      provider_size ||
        normalizedPackageSize.match(/(\d+(?:\.\d+)?)\s*GB/i)?.[1] ||
        0,
    );

    // Resolve the TRUE provider cost (live Jehuca price minus any admin
    // discount) and snapshot it onto the order.
    //
    // A normal-user order has no settlement split, so `base_amount` is
    // currently set to the customer price. That makes analytics report a gross
    // profit of zero and lets the dispatch balance check under-check the funds
    // we actually need. Snapshotting the real cost fixes both.
    //
    // The audience is chosen by who is buying: a super agent buying on wallet
    // uses the super_agent pricing tier, everyone else the normal_user tier.
    const costAudience = resolvedSuperAgentId ? "super_agent" : "normal_user";
    const orderApiCost = await resolveOrderApiCost(supabaseAdmin, {
      audience: costAudience,
      network: orderNetwork,
      type: normalizedProviderType,
      packageId: provider_package_id || null,
      // Last resort: an agent order's base_amount is already the provider cost,
      // and for a normal-user order the sale price bounds the cost.
      fallback: isAgentOrder ? null : Number(orderAmount || 0),
      provider: activeProvider,
    });
    const apiCostSnapshot = orderApiCost.apiCost;
    const resolvedCostSource = orderApiCost.costSource;
    console.log("[resolve-api-cost] order cost resolved:", {
      audience: costAudience,
      apiCost: apiCostSnapshot,
      costSource: resolvedCostSource,
      discount: orderApiCost.discount,
    });

    const sharedOrderFields = {
      amount: orderAmount,
      network: orderNetwork,
      status: "pending",
      payment_reference: reference,
      paystack_transaction_id: verifyData.data.id.toString(),
      paystack_transaction_status: verifyData.data.status,
      paid_at: new Date(verifyData.data.paid_at).toISOString(),
      channel: verifyData.data.channel || null,
      bank: verifyData.data.authorization?.bank || null,
    };

    let order: any = null;
    let orderError: any = null;

    if (isAgentOrder) {
      // Sub-agent / super-agent path — use agent_orders so the settlement split
      // and super-agent chain survive the order lifecycle.
      const agentOrderData = {
        agent_id: user.id,
        offer_id: localOfferId,
        provider_package_id: String(provider_package_id || ""),
        provider_type: normalizedProviderType,
        provider_size: normalizedProviderSize,
        provider_name: activeProvider,
        offer_title: orderTitle,
        network: orderNetwork,
        amount: orderAmount,
        recipient_phone: recipient_phone || user.user_metadata?.phone || null,
        // Agents buy on behalf of a recipient and no longer collect a name for
        // them, so this stays null rather than borrowing the buyer's own name.
        recipient_name: null,
        // 'processing', not 'pending'. Same reasoning as the customer path: the
        // payment is verified before this insert, and `dispatch-order`
        // downgrades to 'pending' on a genuine provider deferral.
        status: ["confirm", "recover"].includes(action) ? "pending" : "processing",
        transaction_status: verifyData.data.status,
        // Persisted so the replay guard above can find this order, and so the
        // partial unique index from migration 20260926_008 can reject a
        // duplicate. Without this the column stays NULL, the guard's
        // agent_orders branch matches nothing, and a replayed call would debit
        // the super agent's wallet twice for a single purchase.
        payment_reference: reference,
        channel: sharedOrderFields.channel,
        device_token: null,
        buyer_type: "sub_agent",
        super_agent_id: resolvedSuperAgentId,
        admin_share: settlement.adminShare,
        super_agent_share: settlement.superAgentShare,
        agent_net: settlement.agentNet,
        base_amount: settlement.baseAmount,
        api_cost: apiCostSnapshot,
        cost_source: resolvedCostSource,
        agent_markup: settlement.agentMarkup,
        transaction_fee: isAgentOrder
          ? settlement.transactionFee
          : normalUserTransactionFee,
        main_account_amount: settlement.adminShare,
        settlement_status: "pending",
        paystack_subaccount_code: paystackSubaccountCode,
        paystack_transaction_id: sharedOrderFields.paystack_transaction_id,
        paystack_transaction_status:
          sharedOrderFields.paystack_transaction_status,
        paid_at: sharedOrderFields.paid_at,
        bank: sharedOrderFields.bank,
      };

      console.log("Creating agent_order with data:", agentOrderData);

      const { data, error } = await supabaseAdmin
        .from("agent_orders")
        .insert(agentOrderData)
        .select()
        .single();

      order = data;
      orderError = error;
    } else {
      const orderData = {
        user_id: user.id,
        user_name:
          user.user_metadata?.full_name ||
          user.email?.split("@")[0] ||
          "Unknown",
        user_email: user.email,
        phone: recipient_phone || user.user_metadata?.phone || null,
        offer_title: orderTitle,
        amount: orderAmount,
        network: orderNetwork,
        // 'processing', not 'pending'. The payment is verified by the time this
        // row is written, so the order is live. `dispatch-order` downgrades it
        // to 'pending' if the provider is unfunded or rejects it, which is what
        // keeps "waiting on the provider" distinguishable from "in flight".
        status: ["confirm", "recover"].includes(action) ? "pending" : "processing",
        payment_reference: reference,
        is_self: isSelfPurchase,
        data_amount: orderTitle,
        buyer_type: "normal_user",
        // Normal-user package IDs come from Jehuca, not public.offers.
        // Keep this nullable unless a matching local offer was found so the
        // orders foreign key is not given an unrelated provider package ID.
        offer_id: orderOfferId,
        // Persisted so the order can be dispatched to Jehuca later, including
        // from the admin retry action when the provider account was unfunded
        // at purchase time. Without these the provider request is not
        // reconstructable after the fact.
        provider_package_id: provider_package_id
          ? String(provider_package_id)
          : null,
        provider_type: normalizedProviderType || null,
        provider_size: normalizedProviderSize || null,
        provider_name: activeProvider,
        base_amount: orderAmount,
        // The real provider cost, not the price the customer paid. Read back by
        // dispatch-order for its balance check and by analytics for margin.
        api_cost: apiCostSnapshot,
        cost_source: resolvedCostSource,
        paystack_transaction_id: sharedOrderFields.paystack_transaction_id,
        paystack_transaction_status:
          sharedOrderFields.paystack_transaction_status,
        paid_at: sharedOrderFields.paid_at,
        device_token: null,
        country_code: "GH", // Ghana
        channel: sharedOrderFields.channel,
        bank: sharedOrderFields.bank,
      };

      console.log("Creating order with data:", orderData);

      const { data, error } = await supabaseAdmin
        .from("orders")
        .insert(orderData)
        .select()
        .single();

      order = data;
      orderError = error;
    }

    if (orderError) {
      console.error("Order creation failed:", orderError);
      return new Response(
        JSON.stringify({
          error: "Failed to create order",
          details: orderError,
        }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    let walletDebit: any = null;
    if (isSubAgentOrder) {
      const { data: debitResult, error: debitError } = await supabaseAdmin.rpc(
        "debit_super_agent_wallet",
        {
          p_super_agent_id: resolvedSuperAgentId,
          p_amount: settlement.baseAmount,
          p_reference: `agent-order-${order.id}`,
          p_order_id: order.id,
          p_reason: "sub_agent_order",
        },
      );

      walletDebit = debitResult;
      if (debitError || !debitResult?.success) {
        console.warn("Super Agent wallet debit held the order:", {
          debitError: debitError?.message,
          debitResult,
        });
        await supabaseAdmin
          .from("agent_orders")
          .update({
            status: "held",
            transaction_status: "wallet_insufficient",
            settlement_status: "pending",
          })
          .eq("id", order.id);
      }
    }

    // Optional: record settlement against the super-agent chain if the extended tables exist.
    // Only meaningful when the order is in agent_orders (i.e. when isAgentOrder is true).
    try {
      if (isAgentOrder && resolvedSuperAgentId) {
        const settlementInsert: Record<string, unknown> = {
          agent_order_id: order.id,
          agent_id: user.id,
          super_agent_id: resolvedSuperAgentId,
          admin_id: null,
          gross_amount: orderAmount,
          super_agent_share: settlement.superAgentShare,
          admin_share: settlement.adminShare,
          agent_net: settlement.agentNet,
          status: "pending",
        };

        if (paystackSubaccountCode) {
          // If the schema has been extended to record subaccount on the
          // settlement row it will be persisted; otherwise the column simply
          // doesn't exist and the insert succeeds without it.
          settlementInsert.paystack_subaccount_code = paystackSubaccountCode;
        }

        const { error: settlementError } = await supabaseAdmin
          .from("agent_payment_settlements")
          .insert(settlementInsert);

        if (settlementError) {
          // If the only issue is an unknown paystack_subaccount_code column,
          // retry without it so a fresh database without migration 004 still works.
          if (
            settlementError.code === "42703" &&
            /paystack_subaccount_code/.test(settlementError.message || "")
          ) {
            delete settlementInsert.paystack_subaccount_code;
            const { error: retryError } = await supabaseAdmin
              .from("agent_payment_settlements")
              .insert(settlementInsert);
            if (retryError) {
              console.warn(
                "Super-agent settlement insert (without subaccount) failed:",
                retryError.message,
              );
            } else {
              console.log("Settlement row created (without subaccount column)");
            }
          } else {
            console.warn(
              "Super-agent settlement table is unavailable or not migrated yet:",
              settlementError.message,
            );
          }
        } else {
          console.log(
            "Settlement row created successfully for super-agent split",
          );
        }
      }
    } catch (settlementCatchError) {
      console.warn(
        "Settlement creation skipped because extended tables are not available yet:",
        settlementCatchError,
      );
    }

    const { error: transactionError } = await supabaseAdmin
      .from("payment_transactions")
      .insert({
        user_id: user.id,
        order_id: order.id,
        order_type: isAgentOrder ? "agent" : "regular",
        provider_name: activeProvider,
        payment_reference: reference,
        buyer_type: isAgentOrder ? "sub_agent" : "normal_user",
        paystack_transaction_id: sharedOrderFields.paystack_transaction_id,
        paystack_transaction_status:
          sharedOrderFields.paystack_transaction_status,
        gross_amount: orderAmount,
        base_amount: isAgentOrder ? settlement.baseAmount : orderAmount,
        agent_markup: settlement.agentMarkup,
        transaction_fee: isAgentOrder
          ? settlement.transactionFee
          : normalUserTransactionFee,
        main_account_amount: isAgentOrder ? settlement.adminShare : orderAmount,
        super_agent_amount: settlement.superAgentShare,
        agent_net: settlement.agentNet,
        super_agent_id: isAgentOrder ? resolvedSuperAgentId : null,
        settlement_status: isAgentOrder ? "pending" : "settled",
        status: isSubAgentOrder && !walletDebit?.success ? "held" : "success",
        network: orderNetwork,
        offer_title: orderTitle,
        recipient_phone: recipient_phone || user.user_metadata?.phone || null,
        channel: sharedOrderFields.channel,
        bank: sharedOrderFields.bank,
        paystack_subaccount_code: paystackSubaccountCode,
      });

    if (transactionError) {
      console.error(
        "Payment transaction ledger insert failed:",
        transactionError,
      );
      return new Response(
        JSON.stringify({
          error: "Payment recorded but transaction ledger failed",
        }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if ((!isSubAgentOrder || walletDebit?.success) && !await recoverOrder(order, isAgentOrder)) {
      return reply({ error: "Payment recorded. Order dispatch is temporarily unavailable." }, 503);
    }

    // Send notification to the user
    try {
      console.log("Sending push notification to user...");

      await supabaseAuth.functions.invoke("send-notification", {
        body: {
          userId: user.id,
          title: "Data Purchase Successful",
          message: `Your ${orderTitle} data bundle purchase has been confirmed and is being processed.`,
          type: "order",
        },
      });
    } catch (pushError) {
      console.error("Error sending push notification:", pushError);
    }

    // Send push notification to all admins about the new order
    try {
      console.log("Sending new order notification to admins...");

      // Use same method as user notifications (works with proper auth)
      const { data: notifyAdminsResult, error: notifyAdminsError } =
        await supabaseAuth.functions.invoke("send-notification", {
          body: {
            sendToAdmins: true,
            title: "New Order Received",
            message: `Order #${order.id} - ${orderTitle} for GHC ${orderAmount} from ${user.email}`,
            type: "order",
          },
        });

      if (notifyAdminsError) {
        console.error("Failed to notify admins:", notifyAdminsError);
      } else {
        console.log(
          "Admin notification sent successfully:",
          notifyAdminsResult,
        );
      }
    } catch (adminPushError) {
      console.error("Error sending admin notifications:", adminPushError);
      // Don't fail the request if admin notification fails
    }

    return new Response(
      JSON.stringify({
        success: true,
        order: order,
        is_agent_order: isAgentOrder,
        held: isSubAgentOrder && !walletDebit?.success,
        hold_reason:
          isSubAgentOrder && !walletDebit?.success
            ? walletDebit?.reason || "wallet_debit_failed"
            : null,
        super_agent_id: resolvedSuperAgentId,
        paystack_subaccount_code: paystackSubaccountCode,
        message: "Payment verified and order created successfully",
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("Unexpected error:", error);
    return new Response(
      JSON.stringify({
        error: "Internal server error",
        details: error instanceof Error ? error.message : undefined,
      }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
});
