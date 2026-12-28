import { timingSafeEqual } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

type Data = Record<string, unknown>;
type Quote = {
  id: string; network: string; bundle: string; price_pesewas: number;
  provider: Provider; product_id: string; provider_network: string;
};
type Provider = "jehuca" | "bisdel";
type Product = { id: string; network: string; type: string; size: number; cost: number };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const api = "https://backend.jehucale-business.com/api";
const readSecret = (name: string) => (Deno.env.get(name) ?? "").replace(/\0/g, "").trim();
const catalogCache = new Map<Provider, { until: number; products: Promise<Product[]> }>();
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-mysti-api-key, idempotency-key",
  "Access-Control-Expose-Headers": "x-request-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { ...cors, "Cache-Control": "no-store", ...headers } });
const failure = (error: string, status: number) => json({ error }, status);
const digest = async (value: string) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  (byte) => byte.toString(16).padStart(2, "0"),
).join("");
const idempotencyPattern = /^[A-Za-z0-9._-]{1,100}$/;
const agentRoles = ["agent", "subagent", "superagent"];
const methods = ["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD", "OPTIONS"];
const publicOperations = ["packages", "wallet", "orders", "orders/status", "topups", "topups/verify", "unknown"];
const sessionOperations = [
  "overview", "issue", "revoke", "ledger", "list", "orders", "monitor", "resolve",
  "package_status", "provider_products", "save_package", "refreshStatuses", "set_status", "cancel_refund",
];
type Event = {
  service: string; operation: string; method: string; status: number;
  duration_ms: number; started_at: string; error_code?: string;
};
type RequestTrace = {
  id: string; isTest: boolean; operation: string; owner?: string; events: Event[];
};
const requestTrace = new AsyncLocalStorage<RequestTrace>();
const methodLabel = (method: string) => methods.includes(method) ? method : "OTHER";

function gatewayAuthorized(request: Request) {
  const secret = readSecret("MYSTI_API_GATEWAY_SECRET");
  const header = request.headers.get("x-mysti-gateway") ?? "";
  if (!/^[a-f0-9]{64}$/.test(secret) || !/^[a-f0-9]{64}$/.test(header)) return false;
  const encoder = new TextEncoder();
  return timingSafeEqual(encoder.encode(secret), encoder.encode(header));
}

async function serviceFetch(service: string, operation: string, url: string, options: RequestInit) {
  const trace = requestTrace.getStore();
  if (trace?.isTest && ["orders", "orders/status"].includes(trace.operation) &&
      (service === "jehuca" || service === "bisdel")) {
    throw new Error("Sandbox orders cannot contact telecom providers");
  }
  const start = performance.now();
  const startedAt = new Date().toISOString();
  let status = 503;
  let errorCode: string | undefined;
  try {
    const response = await fetch(url, options);
    status = response.status;
    return response;
  } catch (error) {
    errorCode = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)
      ? "upstream_timeout" : "upstream_unreachable";
    throw error;
  } finally {
    trace?.events.push({
      service, operation, method: methodLabel(options.method ?? "GET"), status,
      duration_ms: Math.round(performance.now() - start), started_at: startedAt, error_code: errorCode,
    });
  }
}

async function recordEvents(trace: RequestTrace) {
  const rows = trace.events.map((event) => ({
    ...event, request_id: trace.id, is_test: trace.isTest,
    owner_id: trace.owner ?? null, error_code: event.error_code ?? null,
  }));
  try {
    const key = readSecret("SUPABASE_SERVICE_ROLE_KEY");
    const response = await fetch(`${readSecret("SUPABASE_URL")}/rest/v1/mysti_partner_request_events`, {
      method: "POST",
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(rows),
      signal: AbortSignal.timeout(4000),
    });
    if (response.ok) return true;
  } catch {
    // Keep request processing independent of the monitoring database.
  }
  console.warn(JSON.stringify({ event: "partner_api_trace_fallback", events: rows }));
  return false;
}

async function recordGatewayEvent(request: Request, isTest: boolean) {
  if (request.method !== "POST" || !gatewayAuthorized(request)) return failure("gateway_required", 403);
  const id = request.headers.get("x-request-id") ?? "";
  const body = await input(request);
  const operation = body?.operation;
  const method = body?.method;
  const status = body?.status;
  const duration = body?.duration_ms;
  const startedAt = body?.started_at;
  const errorCode = body?.error_code;
  if (!uuid.test(id) || typeof operation !== "string" || !publicOperations.includes(operation) ||
      typeof method !== "string" || ![...methods, "OTHER"].includes(method) ||
      typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599 ||
      typeof duration !== "number" || !Number.isInteger(duration) || duration < 0 || duration > 86400000 ||
      !isUtcTimestamp(startedAt) ||
      (errorCode !== undefined && (typeof errorCode !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(errorCode)))) {
    return failure("invalid_telemetry", 400);
  }
  const stored = await recordEvents({
    id, isTest, operation, events: [{
      service: "gateway", operation, method, status, duration_ms: duration, started_at: startedAt,
      error_code: errorCode as string | undefined,
    }],
  });
  return stored ? new Response(null, { status: 204 }) : failure("telemetry_unavailable", 503);
}

class RecipientUnderReview extends Error {}
class DatabaseRequestError extends Error {
  constructor(path: string, status: number, readonly code?: string) {
    super(`Database request failed for ${path.split("?")[0]} (${status}${code ? `, ${code}` : ""})`);
  }
}

async function database<T>(path: string, options: RequestInit = {}): Promise<T> {
  const key = readSecret("SUPABASE_SERVICE_ROLE_KEY");
  const response = await serviceFetch("database", path.split("?")[0], `${readSecret("SUPABASE_URL")}/rest/v1/${path}`, {
    ...options,
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...options.headers },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (path === "rpc/mysti_partner_purchase_with_cost" && body?.code === "23505" &&
        String(body.message).includes('"dispatch_number"')) throw new RecipientUnderReview();
    const code = typeof body?.code === "string" && /^[A-Z0-9]{5,8}$/.test(body.code) ? body.code : undefined;
    throw new DatabaseRequestError(path, response.status, code);
  }
  return response.status === 204 || !response.headers.get("content-type") ? undefined as T : response.json();
}

function networkKey(value: string) {
  const normalized = value.toUpperCase().replace(/[^A-Z]/g, "");
  if (normalized.startsWith("MTN")) return "MTN";
  if (["VODAFONE", "VOD", "TELECEL"].includes(normalized)) return "Telecel";
  if (["AT", "AIRTELTIGO", "AIRTEL"].includes(normalized)) return "AT";
  return normalized;
}

async function fetchProducts(provider: Provider): Promise<Product[]> {
  const bisdel = provider === "bisdel";
  const key = bisdel ? readSecret("TELCOGH_API_KEY") || readSecret("BISDEL_DB") : readSecret("JEHUCA_API_KEY");
  if (!key) throw new Error("Provider configuration missing");
  const response = await serviceFetch(provider, "catalog", bisdel ? "https://telcogh.com/api/v1/products" : `${api}/packages`, {
    headers: bisdel ? { Authorization: `Bearer ${key}` } : { "X-API-Key": key },
    signal: AbortSignal.timeout(10_000),
  });
  const data = await response.json();
  const products = bisdel ? data?.data?.products ?? data?.data ?? data?.products : data?.payload;
  if (!response.ok || !Array.isArray(products)) throw new Error("Provider catalog could not be read");
  return products.map((row: Data) => {
    const volume = String(row.package_size ?? row.data_volume ?? row.size ?? "");
    return {
      id: String(row.product_id ?? row.id ?? ""),
      network: String(row.network ?? "").trim().toUpperCase(),
      type: String(bisdel ? row.name || volume : row.type ?? "").trim(),
      size: bisdel ? Number(volume.match(/(\d+(?:\.\d+)?)\s*GB/i)?.[1] ?? 0) : Number(row.size),
      cost: bisdel ? Math.round(Number(row.api_price ?? row.price) * 100) : Number(row.price),
    };
  }).filter((row: Product) => row.id && row.type && Number.isFinite(row.size) && row.size > 0 &&
    Number.isFinite(row.cost) && row.cost > 0);
}

function providerProducts(provider: Provider) {
  const cached = catalogCache.get(provider);
  if (cached && cached.until > Date.now()) return cached.products;
  const products = fetchProducts(provider).catch((error) => {
    catalogCache.delete(provider);
    throw error;
  });
  catalogCache.set(provider, { until: Date.now() + 30_000, products });
  return products;
}

async function resolvePackage(quote: Quote) {
  const { provider } = quote;
  const [settings] = await database<{ jehuca_enabled: boolean; bisdel_enabled: boolean }[]>(
    "data_provider_settings?select=jehuca_enabled,bisdel_enabled&id=eq.true",
  );
  if (!(provider === "jehuca" ? settings?.jehuca_enabled : settings?.bisdel_enabled)) return null;

  const matches = (await providerProducts(provider)).filter((product) =>
    product.id === quote.product_id && product.network === quote.provider_network
  );
  if (matches.length !== 1) return null;
  return { provider, ...matches[0] };
}

async function dispatch(phone: string, reference: string, pkg: NonNullable<Awaited<ReturnType<typeof resolvePackage>>>): Promise<string | null> {
  const bisdel = pkg.provider === "bisdel";
  const key = bisdel ? readSecret("TELCOGH_API_KEY") || readSecret("BISDEL_DB") : readSecret("JEHUCA_API_KEY");
  if (!key) return null;

  let body;
  if (bisdel) {
    const network = pkg.network.replace(/^MTN.*$/, "MTN")
      .replace(/^(VODAFONE|VOD)$/, "TELECEL").replace(/^(AT|AIRTEL[ -]?TIGO)$/, "AIRTELTIGO");
    body = { network, recipient: phone, package_size: `${pkg.size}GB` };
  } else {
    const normalized = pkg.type.trim().toUpperCase();
    const type = normalized.includes("BIG TIME") ? "BIG TIME"
      : normalized.includes("ISHARE") ? "ISHARE"
        : normalized.split(/[(-]/)[0].trim();
    body = { packages: [{
      packageId: pkg.id, size: Math.round(pkg.size * 1000), network: pkg.network, type, phone: phone,
    }] };
  }

  const response = await serviceFetch(pkg.provider, "dispatch", bisdel ? "https://telcogh.com/api/v1/data" : "https://backend.jehucale-business.com/api/orders", {
    method: "POST",
    headers: {
      ...(bisdel ? { Authorization: `Bearer ${key}` } : { "X-API-Key": key }),
      "Content-Type": "application/json", Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || (bisdel ? data?.status !== "success" : data?.status !== true)) {
    console.warn("Partner API provider did not confirm acceptance:", reference, pkg.provider, response.status);
    return null;
  }

  const jehucaOrder = Array.isArray(data.payload) ? data.payload[0] : data.payload;
  if (!bisdel && ["failed", "rejected"].includes(
    String(jehucaOrder?.packages?.[0]?.status ?? jehucaOrder?.status).trim().toLowerCase())) return null;
  const orderId = bisdel
    ? data.data?.order_reference || data.data?.reference || data.order_reference || data.reference ||
      data.data?.order_id || data.order_id
    : jehucaOrder?.orderId ?? data.orderId ?? jehucaOrder?.id;
  return typeof orderId === "number" || (typeof orderId === "string" && orderId.trim()) ? String(orderId) : null;
}

type Partner = { owner_id: string; rate_limited: boolean };
type Order = {
  order_id: string; owner_id: string; package_id: string; phone: string;
  status: string; price_pesewas: number; created_at: string; payload_digest?: string;
  provider_order_id?: string;
  admin_status?: string | null;
  provider_status?: string | null;
  provider_status_checked_at?: string | null;
};
type TopUp = {
  id: string; amount_pesewas: number; email: string;
  checkout_url: string | null; credited_at: string | null;
};

const displayedStatus = (order: Order) =>
  order.status === "dispatching" && Date.now() - Date.parse(order.created_at) > 120_000
    ? "provider_review" : order.status;

const orderResponse = (order: Order, status = 200, orderStatus = displayedStatus(order)) => json({
  id: order.order_id, package_id: order.package_id, recipient: order.phone,
  status: orderStatus, amount_pesewas: order.price_pesewas,
  currency: "GHS", created_at: order.created_at,
}, status);

async function readProviderStatus(provider: Provider, reference: string) {
  const bisdel = provider === "bisdel";
  const key = bisdel ? readSecret("TELCOGH_API_KEY") || readSecret("BISDEL_DB") : readSecret("JEHUCA_API_KEY");
  if (!key) return null;
  const url = bisdel
    ? `https://telcogh.com/api/v1/status?reference=${encodeURIComponent(reference)}`
    : `https://backend.jehucale-business.com/api/orders/${encodeURIComponent(reference)}`;
  const response = await serviceFetch(provider, "order-status", url, {
    headers: { ...(bisdel ? { Authorization: `Bearer ${key}` } : { "X-API-Key": key }), Accept: "application/json" },
    signal: AbortSignal.timeout(3500),
  });
  if (!response.ok) return null;
  const data = await response.json();
  if (bisdel ? data?.status !== "success" : data?.status === false || data?.success === false) return null;
  const entry = bisdel ? data?.data : Array.isArray(data?.payload) ? data.payload[0] : data?.payload;
  const statuses = {
    pending: "processing", accepted: "processing", queued: "processing", in_progress: "processing", processing: "processing",
    success: "completed", successful: "completed", complete: "completed", completed: "completed",
    fulfilled: "delivered", delivered: "delivered",
    failure: "failed", failed: "failed", rejected: "failed",
    canceled: "cancelled", cancelled: "cancelled", refunded: "refunded",
  } as const;
  for (const raw of [entry?.status, entry?.order_status, entry?.packages?.[0]?.status]) {
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (Object.hasOwn(statuses, normalized)) return statuses[normalized as keyof typeof statuses];
  }
  return null;
}

async function partnerOrderStatus(order: Order, isTest: boolean, scope: string) {
  const internal = displayedStatus(order);
  if (internal === "refunded" || internal === "delivered") return internal;
  if (order.admin_status) return order.admin_status;
  if (isTest || !order.provider_order_id) return internal;
  let reported: string | null = null;
  try {
    const provider = await database<Provider | null>("rpc/mysti_partner_status_provider", {
      method: "POST", body: JSON.stringify({ p_package: order.package_id }),
    });
    if (provider !== "jehuca" && provider !== "bisdel") return internal;
    reported = order.provider_status ?? null;
    const query = `mysti_partner_orders?${scope}&order_id=eq.${order.order_id}`;
    const now = Date.now();
    if (!order.provider_status_checked_at || Date.parse(order.provider_status_checked_at) < now - 60_000) {
      // Claim only the stale timestamp we read. A concurrent refresh wins if it changed.
      const previousCheck = order.provider_status_checked_at
        ? "eq." + encodeURIComponent(order.provider_status_checked_at)
        : "is.null";
      const claimedAt = new Date(now).toISOString();
      const claimed = await database<Array<{ order_id: string }>>(
        `${query}&status=not.in.(delivered,refunded)&admin_status=is.null&provider_status_checked_at=${previousCheck}&select=order_id`,
        { method: "PATCH", headers: { Prefer: "return=representation" },
          body: JSON.stringify({ provider_status_checked_at: claimedAt }) },
      );
      if (claimed.length) {
        const fresh = await readProviderStatus(provider, order.provider_order_id);
        if (fresh && !(reported === "completed" && fresh === "processing")) {
          const updated = await database<Array<{ order_id: string }>>(
            `${query}&status=not.in.(delivered,refunded)&admin_status=is.null&provider_status_checked_at=eq.${encodeURIComponent(claimedAt)}&select=order_id`,
            { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ provider_status: fresh }) },
          );
          if (updated.length) reported = fresh;
          else {
            const [latest] = await database<Order[]>(query);
            if (latest?.status === "refunded" || latest?.status === "delivered") return latest.status;
            if (latest?.admin_status) return latest.admin_status;
            reported = latest?.provider_status ?? reported;
          }
        }
      }
    }
  } catch (error) {
    if (!(error instanceof DatabaseRequestError && error.code === "PGRST202")) {
      console.warn("Partner provider status unavailable:", error instanceof Error ? error.message : "Unknown error");
    }
  }
  // A provider refund has no effect on the partner wallet until staff resolves it.
  return reported === "refunded" ? "failed" : reported ?? internal;
}

async function input(request: Request): Promise<Data | null> {
  const raw = await request.text();
  if (raw.length > 4096) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function wallet(owner: string, isTest: boolean) {
  const balance = await database<number>("rpc/mysti_partner_balance", {
    method: "POST", body: JSON.stringify({ p_owner: owner, p_test: isTest }),
  });
  return { balance_pesewas: balance, currency: "GHS" };
}

function pageFor(body: Data) {
  const offset = body.offset ?? 0;
  const limit = body.limit ?? 25;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) return null;
  return { offset, limit, query: `offset=${offset}&limit=${limit + 1}` };
}

function isUtcTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

async function ledger(body: Data, scope: string, admin = false) {
  const page = pageFor(body);
  if (!page) return failure("invalid_page", 400);
  const profiles = admin ? ",user_profiles(full_name,business_name)" : "";
  const rows = await database<Data[]>(`mysti_partner_ledger?select=entry_type,reference_id,owner_id,amount_pesewas,occurred_at,recorded_at${profiles}&${scope}&order=recorded_at.desc,reference_id.desc,entry_type&${page.query}`);
  return json({ rows: rows.slice(0, page.limit), has_more: rows.length > page.limit });
}

function bundleLabel(bundle: string) {
  const parts = bundle.split("·").map((part) => part.trim()).filter(Boolean);
  const seen = new Set<string>();
  return parts.filter((part) => {
    const key = part.toLowerCase().replace(/\s+/g, "");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join(" · ");
}

async function adminOrders(body: Data, scope: string) {
  const page = pageFor(body);
  if (!page) return failure("invalid_page", 400);
  const status = body.status ?? "all";
  const filters = {
    all: "", processing: "&display_status=eq.processing", pending: "&display_status=eq.pending",
    complete: "&display_status=in.(completed,delivered)", cancelled: "&display_status=eq.cancelled",
    failed: "&display_status=eq.failed", refunded: "&display_status=eq.refunded",
  };
  if (typeof status !== "string" || !Object.hasOwn(filters, status)) return failure("invalid_status", 400);
  const rows = await database<Array<Order & { package: Quote | null }>>(
    `mysti_partner_admin_orders?${scope}${filters[status as keyof typeof filters]}&order=created_at.desc,order_id.desc&${page.query}`,
  );
  return json({
    rows: rows.slice(0, page.limit).map((row) => ({
      ...row, status: displayedStatus(row),
      package: row.package && { ...row.package, bundle: bundleLabel(row.package.bundle) },
    })),
    has_more: rows.length > page.limit,
  });
}

async function cancelPartnerOrder(body: Data, isTest: boolean, actor: string) {
  if (typeof body.order_id !== "string" || !uuid.test(body.order_id)) return failure("invalid_order", 400);
  const [order] = await database<Array<Order & { package: Quote | null }>>(
    `mysti_partner_admin_orders?is_test=is.${isTest}&order_id=eq.${body.order_id}`,
  );
  if (!order || !["submitted", "provider_review"].includes(displayedStatus(order)) ||
      body.previous !== (order.admin_status ?? null) || body.reference !== (order.provider_order_id ?? null)) {
    return failure("order_changed_refresh_and_try_again", 409);
  }
  const provider = order.package?.provider;
  let outcome = "sandbox";
  if (!isTest && order.provider_order_id) {
    if (provider !== "bisdel" && provider !== "jehuca") return failure("provider_unverified", 409);
    const current = await readProviderStatus(provider, order.provider_order_id).catch(() => null);
    if (!current || !["failed", "cancelled", "refunded"].includes(current)) {
      return failure("provider_unverified", 409);
    }
    outcome = current;
  } else if (!isTest) {
    if (body.confirmed_absent !== true) return failure("confirm_provider_absence", 409);
    outcome = "absent";
  }
  const updated = await database<boolean>("rpc/mysti_partner_cancel_refund", {
    method: "POST", body: JSON.stringify({
      p_id: order.order_id, p_test: isTest, p_actor: actor, p_previous: body.previous,
      p_ref: body.reference, p_provider: provider ?? null, p_outcome: outcome,
    }),
  });
  return updated === true ? json({ updated, status: "refunded" }) : failure("refund_blocked", 409);
}

async function setPartnerStatus(body: Data, environment: string) {
  if (body.status === "cancelled") return failure("use_cancel_refund", 409);
  const allowed = ["pending", "processing", "completed", "delivered", "failed", "cancelled"];
  const valid = (value: unknown) => value === null || (typeof value === "string" && allowed.includes(value));
  if (typeof body.order_id !== "string" || !uuid.test(body.order_id) ||
      !valid(body.status) || !valid(body.previous)) return failure("invalid_status", 400);
  const previous = body.previous === null ? "is.null" : "eq." + body.previous;
  // Match the two-minute dispatch grace period used by displayedStatus and resolution.
  const cutoff = encodeURIComponent(new Date(Date.now() - 120_000).toISOString());
  const editable = `or=(status.in.(submitted,provider_review),and(status.eq.dispatching,created_at.lt.${cutoff}))`;
  // PostgREST also evaluates the OR on the returned rows, so project both filter columns.
  const changed = await database<Order[]>(
    `mysti_partner_orders?${environment}&order_id=eq.${body.order_id}&admin_status=${previous}&${editable}&select=order_id,status,created_at`,
    { method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ admin_status: body.status }) },
  );
  if (!changed.length) return failure("order_changed_refresh_and_try_again", 409);
  return json({ updated: true });
}

async function monitor(body: Data, scope: string) {
  const page = pageFor(body);
  if (!page) return failure("invalid_page", 400);
  const id = body.request_id;
  if (id !== undefined && (typeof id !== "string" || !uuid.test(id))) return failure("invalid_request_id", 400);
  const service = body.service;
  const snapshot = body.snapshot ?? new Date().toISOString();
  if (!isUtcTimestamp(snapshot)) return failure("invalid_snapshot", 400);
  if (service !== undefined && (typeof service !== "string" ||
      !["gateway", "edge", "database", "auth", "paystack", "jehuca", "bisdel"].includes(service))) {
    return failure("invalid_service", 400);
  }
  const filters = [
    id ? `&request_id=eq.${id}` : "",
    service ? `&service=eq.${service}` : "",
    body.failures_only === true ? "&status=gte.400" : "",
  ].join("");
  const order = id ? "started_at,id" : "created_at.desc,id.desc";
  const rows = await database<Data[]>(
    `mysti_partner_request_events?${scope}${filters}&created_at=lte.${encodeURIComponent(snapshot)}&order=${order}&${page.query}`,
  );
  return json({ rows: rows.slice(0, page.limit), has_more: rows.length > page.limit, snapshot });
}

async function orders(request: Request, partner: Partner, isTest: boolean, scope: string, id?: string) {
  if (request.method === "GET" && id && uuid.test(id)) {
    const [order] = await database<Order[]>(`mysti_partner_orders?${scope}&order_id=eq.${id}`);
    return order ? orderResponse(order, 200, await partnerOrderStatus(order, isTest, scope)) : failure("order_not_found", 404);
  }
  if (request.method !== "POST" || id) return failure("route_not_found", 404);
  const body = await input(request);
  const key = request.headers.get("idempotency-key") ?? "";
  const phone = typeof body?.recipient === "string"
    ? body.recipient.trim().replace(/[\s()+-]/g, "").replace(/^233/, "0") : "";
  const packageId = typeof body?.package_id === "string" ? body.package_id.toLowerCase() : "";
  const price = body?.price_pesewas;
  if (!idempotencyPattern.test(key) || !uuid.test(packageId) || !/^0[235]\d{8}$/.test(phone) ||
      typeof price !== "number" || !Number.isSafeInteger(price) || price < 1 || price > 10_000_000) {
    return failure("invalid_order", 400);
  }
  const hash = await digest(JSON.stringify([packageId, phone, price]));
  const [previous] = await database<Order[]>(`mysti_partner_orders?${scope}&idempotency_key=eq.${key}`);
  if (previous) return previous.payload_digest === hash
    ? orderResponse(previous, 200, await partnerOrderStatus(previous, isTest, scope)) : failure("idempotency_conflict", 409);

  const [quote] = await database<Quote[]>(
    `mysti_partner_packages?is_test=is.${isTest}&active=is.true&id=eq.${packageId}`,
  );
  if (!quote) return failure("package_not_found", 404);
  if (quote.price_pesewas !== price) return failure("price_changed", 409);
  const pkg = isTest ? null : await resolvePackage(quote);
  if (!isTest && (!pkg || pkg.cost > price)) return failure("package_unavailable", 409);

  const purchase = await database<{ result: string; order_id?: string }>("rpc/mysti_partner_purchase_with_cost", {
    method: "POST", body: JSON.stringify({
      p_owner: partner.owner_id, p_test: isTest, p_key: key, p_digest: hash,
      p_package: packageId, p_phone: phone, p_price: price,
      p_provider_cost: pkg ? Math.round(pkg.cost) : null,
    }),
  });
  if (!purchase.order_id) return failure(purchase.result, purchase.result === "insufficient_balance" ? 402 : 409);
  const query = `mysti_partner_orders?${scope}&order_id=eq.${purchase.order_id}`;
  if (!isTest && purchase.result === "created" && pkg) {
    let providerOrderId: string | null = null;
    try {
      if (await knownRecipient(phone)) {
        providerOrderId = await dispatch(phone, purchase.order_id, pkg);
      } else {
        await database("rpc/mysti_hold_new_recipient", {
          method: "POST", body: JSON.stringify({ p_channel: "mysti_partner_orders", p_key: purchase.order_id }),
        });
      }
    } catch {
      console.warn("Partner order requires provider reconciliation", purchase.order_id);
    }
    if (providerOrderId) {
      try {
        await database("rpc/mysti_dispatch_receipt", { method: "POST", body: JSON.stringify({ p_channel: "mysti_partner_orders", p_key: purchase.order_id, p_ref: String(providerOrderId) }) });
      } catch {
        console.warn("Dispatch receipt unavailable", purchase.order_id);
      }
    }
    await database(`${query}&status=eq.dispatching`, {
      method: "PATCH", body: JSON.stringify({
        status: providerOrderId ? "submitted" : "provider_review", provider_order_id: providerOrderId,
      }),
    });
  }
  const [order] = await database<Order[]>(query);
  return order
    ? orderResponse(order, purchase.result === "created" ? 201 : 200, await partnerOrderStatus(order, isTest, scope))
    : failure("order_unavailable", 503);
}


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
async function paystack(secret: string, path: string, body?: Data) {
  const response = await serviceFetch("paystack", body ? "initialize" : "verify", `https://api.paystack.co/transaction/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json().catch(() => null);
  return { response, result };
}

async function topups(request: Request, partner: Partner, isTest: boolean, scope: string, id?: string, action?: string) {
  if (request.method !== "POST" || (id && (!uuid.test(id) || action !== "verify"))) {
    return failure("route_not_found", 404);
  }
  const secret = readSecret(isTest ? "TEST_PAYSTACK_SECRET_KEY" : "PAYSTACK_SECRET_KEY");
  if (!secret.startsWith(isTest ? "sk_test_" : "sk_live_")) return failure("payment_unavailable", 503);
  const base = `mysti_partner_topups?${scope}`;
  if (id) {
    const [topup] = await database<TopUp[]>(`${base}&id=eq.${id}`);
    if (!topup) return failure("topup_not_found", 404);
    if (!topup.credited_at) {
      const reference = `mysti-api-${isTest ? "test" : "live"}-${topup.id}`;
      const { response, result } = await paystack(secret, `verify/${reference}`);
      if (response.status === 404 ||
          (response.ok && result?.status === true && result.data?.status !== "success")) {
        return json({ id: topup.id, status: "awaiting_payment" });
      }
      if (!response.ok || result?.status !== true) return failure("payment_unavailable", 503);
      const payment = result.data;
      const transactionId = String(payment.id ?? "");
      if (payment.reference !== reference || payment.amount !== topup.amount_pesewas ||
          payment.currency !== "GHS" || payment.domain !== (isTest ? "test" : "live") ||
          payment.customer?.email?.toLowerCase() !== topup.email || !/^\d+$/.test(transactionId)) {
        return failure("payment_mismatch", 409);
      }
      await database("rpc/mysti_partner_credit", {
        method: "POST", body: JSON.stringify({
          p_id: topup.id, p_owner: partner.owner_id, p_test: isTest, p_transaction: transactionId,
        }),
      });
    }
    return json({ id: topup.id, status: "credited", ...await wallet(partner.owner_id, isTest) });
  }

  const body = await input(request);
  const amount = body?.amount_pesewas;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const key = request.headers.get("idempotency-key") ?? "";
  if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 100 || amount > 1_000_000 ||
      email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !idempotencyPattern.test(key)) {
    return failure("invalid_topup", 400);
  }
  const methods = await database<{paystack:boolean}>("rpc/payment_gateways_for", {
    method: "POST", body: JSON.stringify({p_user: partner.owner_id}),
  });
  if (!methods.paystack) return failure("payment_unavailable", 403);
  if (!isTest) {
    const backing = await database<string | null>("rpc/mysti_partner_wallet_backing", {
      method: "POST", body: JSON.stringify({ p_owner: partner.owner_id }),
    });
    if (!backing) return failure("wallet_unavailable", 409);
  }
  await database("mysti_partner_topups?on_conflict=owner_id,is_test,idempotency_key", {
    method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
    body: JSON.stringify({
      owner_id: partner.owner_id, is_test: isTest, amount_pesewas: amount, email, idempotency_key: key,
    }),
  });
  const [topup] = await database<TopUp[]>(`${base}&idempotency_key=eq.${key}`);
  if (!topup) return failure("payment_unavailable", 503);
  if (topup.amount_pesewas !== amount || topup.email !== email) return failure("idempotency_conflict", 409);
  if (topup.credited_at) return json({ id: topup.id, status: "credited", ...await wallet(partner.owner_id, isTest) });

  let checkoutUrl = topup.checkout_url;
  if (!checkoutUrl) {
    const reference = `mysti-api-${isTest ? "test" : "live"}-${topup.id}`;
    const { response, result } = await paystack(secret, "initialize", { email, amount, currency: "GHS", reference });
    const url = result?.data?.authorization_url;
    if (!response.ok || result?.status !== true || result.data.reference !== reference ||
        typeof url !== "string" || new URL(url).origin !== "https://checkout.paystack.com") {
      const [saved] = await database<TopUp[]>(`${base}&id=eq.${topup.id}`);
      checkoutUrl = saved?.checkout_url ?? null;
      if (!checkoutUrl) return json({ error: "payment_unavailable", id: topup.id }, 503);
    } else {
      checkoutUrl = url;
      await database(`${base}&id=eq.${topup.id}`, {
        method: "PATCH", body: JSON.stringify({ checkout_url: checkoutUrl }),
      });
    }
  }
  return json({ id: topup.id, status: "awaiting_payment", checkout_url: checkoutUrl });
}

async function sessionAction(request: Request, isTest: boolean, resource: "account" | "admin") {
  if (request.method !== "POST") return failure("route_not_found", 404);
  const authorization = request.headers.get("authorization") ?? "";
  if (!/^Bearer [\w.-]+$/i.test(authorization)) return failure("unauthorized", 401);
  const auth = await serviceFetch("auth", "get_user", `${readSecret("SUPABASE_URL")}/auth/v1/user`, {
    headers: { Authorization: authorization, apikey: readSecret("SUPABASE_ANON_KEY") },
    signal: AbortSignal.timeout(10_000),
  });
  if (!auth.ok) return failure("unauthorized", 401);
  const { id } = await auth.json();
  if (typeof id !== "string" || !uuid.test(id)) return failure("unauthorized", 401);
  const [profile] = await database<{ role: string }[]>(`user_profiles?select=role&id=eq.${id}`);
  const role = profile?.role?.trim().toLowerCase().replace(/[_ ]/g, "");
  if (!role || (resource === "admin" ? role !== "admin" : !agentRoles.includes(role))) {
    return failure("forbidden", 403);
  }
  const body = await input(request);
  const trace = requestTrace.getStore();
  if (trace && typeof body?.action === "string" && sessionOperations.includes(body.action)) {
    trace.operation = `${resource}/${body.action}`;
    trace.owner = id;
  }
  const environment = `is_test=is.${isTest}`;
  if (resource === "account") {
    const scope = `owner_id=eq.${id}&${environment}`;
    if (body?.action === "overview") {
      const [[key], balance] = await Promise.all([
        database<Data[]>(`mysti_partner_keys?select=key_hint,issued_at,revoked_at&${scope}`),
        wallet(id, isTest),
      ]);
      return json({ key: key ?? null, ...balance });
    }
    if (body?.action === "issue") {
      const apiKey = `mysti_${isTest ? "test" : "live"}_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
      await database("mysti_partner_keys?on_conflict=owner_id,is_test", {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({
          owner_id: id, is_test: isTest, key_digest: await digest(apiKey),
          key_hint: apiKey.slice(-8), issued_at: new Date().toISOString(), revoked_at: null,
        }),
      });
      return json({ api_key: apiKey }, 201);
    }
    if (body?.action === "revoke") return await revokeKey(scope);
    if (body?.action === "ledger") return await ledger(body, scope);
    return failure("invalid_action", 400);
  }

  if (body?.action === "orders") return await adminOrders(body, environment);
  if (body?.action === "cancel_refund") return await cancelPartnerOrder(body, isTest, id);
  if (body?.action === "set_status") return await setPartnerStatus(body, environment);
  if (body?.action === "refreshStatuses") {
    if (isTest) return json({ statuses: {} });
    const cutoff = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const rows = await database<Order[]>(
      `mysti_partner_admin_orders?${environment}&auto_enabled=is.true&admin_status=is.null&status=in.(submitted,provider_review)&provider_order_id=not.is.null&or=(provider_status.is.null,provider_status.neq.delivered)&created_at=gte.${encodeURIComponent(cutoff)}&order=provider_status_checked_at.asc.nullsfirst,created_at.desc&limit=12`,
    );
    const statuses = Object.fromEntries(await Promise.all(rows.map(async (order) =>
      [order.order_id, await partnerOrderStatus(order, isTest, environment)] as const)));
    for (const id in statuses) {
      if (["submitted", "provider_review"].includes(statuses[id])) statuses[id] = "processing";
    }
    return json({ statuses });
  }
  if (body?.action === "ledger") return await ledger(body, environment, true);
  if (body?.action === "monitor") return await monitor(body, environment);

  if (body?.action === "list") {
    const [keys, recent, packages] = await Promise.all([
      database(`mysti_partner_keys?select=owner_id,key_hint,issued_at,revoked_at,user_profiles(full_name,business_name)&${environment}&order=issued_at.desc&limit=100`),
      database<Order[]>(`mysti_partner_orders?select=order_id,price_pesewas,created_at,status,provider_order_id&${environment}&status=in.(dispatching,provider_review,submitted)&order=created_at.desc&limit=50`),
      database<Quote[]>(`mysti_partner_packages?select=id,provider,product_id,provider_network,network,bundle,price_pesewas,active&${environment}&order=network,price_pesewas,id`),
    ]);
    return json({ keys, packages: packages.map((pkg) => ({ ...pkg, bundle: bundleLabel(pkg.bundle) })),
      orders: recent.map((order) => ({ ...order, status: displayedStatus(order) })) });
  }
  if (body?.action === "resolve" && typeof body.order_id === "string" && uuid.test(body.order_id) &&
      body.status === "delivered") {
    const updated = await database<boolean>("rpc/mysti_partner_resolve", {
      method: "POST", body: JSON.stringify({ p_id: body.order_id, p_test: isTest, p_status: body.status }),
    });
    return updated ? json({ updated }) : failure("order_already_resolved_or_dispatching", 409);
  }
  if (body?.action === "revoke" && typeof body.owner_id === "string" && uuid.test(body.owner_id)) {
    return await revokeKey(`owner_id=eq.${body.owner_id}&${environment}`);
  }
  if (body?.action === "package_status" && typeof body.id === "string" && uuid.test(body.id) &&
      typeof body.active === "boolean") {
    const changed = await database<Data[]>(`mysti_partner_packages?id=eq.${body.id}&${environment}`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ active: body.active }),
    });
    return changed.length ? json({ updated: true }) : failure("package_not_found", 404);
  }
  const provider = body?.provider;
  if (provider === "jehuca" || provider === "bisdel") {
    if (body?.action === "provider_products") {
      return json({ products: (await providerProducts(provider)).filter((product) =>
        ["MTN", "Telecel", "AT"].includes(networkKey(product.network))
      ) });
    }
    const price = body?.price_pesewas;
    if (body?.action === "save_package" && typeof price === "number" &&
        Number.isInteger(price) && price > 0 && price <= 10_000_000) {
      const matches = (await providerProducts(provider)).filter((product) =>
        product.id === body.product_id && product.network === body.provider_network
      );
      const [product] = matches;
      if (matches.length !== 1 || !["MTN", "Telecel", "AT"].includes(networkKey(product.network))) {
        return failure("package_not_found", 404);
      }
      if (price < product.cost) return failure("below_provider_cost", 409);
      await database("mysti_partner_packages?on_conflict=is_test,provider,provider_network,product_id", {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({
          is_test: isTest, provider, product_id: product.id, provider_network: product.network,
          network: networkKey(product.network), bundle: bundleLabel(`${product.size}GB · ${product.type}`),
          price_pesewas: price, active: true,
        }),
      });
      return json({ updated: true });
    }
  }
  return failure("invalid_action", 400);
}

async function revokeKey(scope: string) {
  await database(`mysti_partner_keys?${scope}&revoked_at=is.null`, {
    method: "PATCH", body: JSON.stringify({ revoked_at: new Date().toISOString() }),
  });
  return json({ revoked: true });
}

async function handleRequest(request: Request, isTest: boolean, resource?: string, id?: string, action?: string) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  try {
    if ((resource === "admin" || resource === "account") && !id) {
      return await sessionAction(request, isTest, resource);
    }
    if (!/^[a-f0-9]{64}$/.test(readSecret("MYSTI_API_GATEWAY_SECRET"))) return failure("service_unavailable", 503);
    if (!gatewayAuthorized(request)) return failure("gateway_required", 403);
    const key = request.headers.get("x-mysti-api-key") ?? "";
    const prefix = isTest ? "mysti_test_" : "mysti_live_";
    if (!key.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(key.slice(prefix.length))) {
      return failure("invalid_api_key", 401);
    }
    const [partner] = await database<Partner[]>("rpc/mysti_partner_authorize", {
      method: "POST", body: JSON.stringify({ p_digest: await digest(key), p_test: isTest }),
    });
    if (!partner) return failure("invalid_api_key", 401);
    const trace = requestTrace.getStore();
    if (trace) trace.owner = partner.owner_id;
    if (partner.rate_limited) return json({ error: "rate_limited" }, 429, { "Retry-After": "60" });
    const scope = `owner_id=eq.${partner.owner_id}&is_test=is.${isTest}`;
    if (resource === "wallet" && !id && request.method === "GET") return json(await wallet(partner.owner_id, isTest));
    if (resource === "packages" && !id && request.method === "GET") {
      const packages = await database<Quote[]>(
        `mysti_partner_packages?select=id,network,bundle,price_pesewas&is_test=is.${isTest}&active=is.true&order=network,price_pesewas,id`,
      );
      return json({ packages: packages.map((pkg) => ({ ...pkg, bundle: bundleLabel(pkg.bundle) })), currency: "GHS" });
    }
    if (resource === "orders" && !action) return await orders(request, partner, isTest, scope, id);
    if (resource === "topups") return await topups(request, partner, isTest, scope, id, action);
    return failure("route_not_found", 404);
  } catch (error) {
    if (error instanceof RecipientUnderReview) return failure("recipient_under_review", 409);
    console.error("Partner API request failed:", error instanceof Error ? error.message : "Unknown error");
    if (resource === "admin" && error instanceof DatabaseRequestError &&
        ["42P01", "42703", "PGRST200", "PGRST205"].includes(error.code ?? "")) {
      return failure("partner_api_schema_unavailable", 503);
    }
    return failure("service_unavailable", 503);
  }
}

export async function handle(request: Request) {
  const start = performance.now();
  const startedAt = new Date().toISOString();
  const segments = new URL(request.url).pathname.split("/").filter(Boolean);
  const endpoint = segments.findIndex((segment) => segment === "partner-api" || segment === "partner-api-test");
  const isTest = segments[endpoint] === "partner-api-test";
  const [version, resource, id, action, extra] = segments.slice(endpoint + 1);
  const valid = endpoint >= 0 && version === "v1" && !extra;
  if (valid && resource === "telemetry" && !id) return await recordGatewayEvent(request, isTest);

  let operation = "unknown";
  if (valid && ["packages", "wallet", "orders", "topups", "admin", "account"].includes(resource)) {
    operation = resource === "orders" && id ? "orders/status"
      : resource === "topups" && action === "verify" ? "topups/verify" : resource;
  }
  const forwardedId = request.headers.get("x-request-id") ?? "";
  const trace: RequestTrace = {
    id: uuid.test(forwardedId) && gatewayAuthorized(request) ? forwardedId : crypto.randomUUID(),
    isTest, operation, events: [],
  };
  const response = await requestTrace.run(trace, () =>
    valid ? handleRequest(request, isTest, resource, id, action) : Promise.resolve(failure("route_not_found", 404)));
  const error = response.status >= 400 ? await response.clone().json().catch(() => null) : null;
  trace.events.push({
    service: "edge", operation: trace.operation, method: methodLabel(request.method),
    status: response.status, duration_ms: Math.round(performance.now() - start), started_at: startedAt,
    error_code: typeof error?.error === "string" && /^[A-Za-z0-9_]{1,64}$/.test(error.error) ? error.error : undefined,
  });
  const recording = recordEvents(trace);
  const runtime = (globalThis as typeof globalThis & { EdgeRuntime?: { waitUntil(task: Promise<unknown>): void } }).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(recording);
  else await recording;
  response.headers.set("X-Request-Id", trace.id);
  return response;
}

if (import.meta.main) Deno.serve(handle);

