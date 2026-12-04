const WINDOW_MINUTES = 15;
const CACHE_MS = 30_000;
const slugPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });
const env = (key: string) => Deno.env.get(key)?.trim() ?? "";
const slugExpression = "extract(log_attributes['request.pathname'], '^/functions/v1/([^/]+)')";
const statusExpression = "toUInt16OrZero(log_attributes['response.status_code'])";
const durationExpression = "toFloat64OrNull(log_attributes['execution_time_ms'])";

type Row = Record<string, unknown>;
type FunctionInfo = { id: string; slug: string; status: string; version?: number };
type Snapshot = { functions: FunctionInfo[]; summaries: Row[]; collected_at: string; window_minutes: number };
let cached: { expires: number; snapshot: Promise<Snapshot> } | undefined;

class MonitoringError extends Error {
  readonly code: string;
  readonly status: number;
  readonly upstreamStatus?: number;

  constructor(code: string, status: number, upstreamStatus?: number) {
    super(code);
    this.code = code;
    this.status = status;
    this.upstreamStatus = upstreamStatus;
  }
}

const rows = (value: unknown): Row[] => {
  if (!Array.isArray(value)) throw new MonitoringError("invalid_monitoring_response", 502);
  return value.filter((item): item is Row => Boolean(item) && typeof item === "object" && !Array.isArray(item));
};

async function requireAdmin(request: Request, origin: string) {
  const authorization = request.headers.get("authorization") ?? "";
  if (!/^Bearer [\w.-]+$/i.test(authorization)) throw new MonitoringError("unauthorized", 401);
  const anon = env("SUPABASE_ANON_KEY");
  const service = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!anon || !service) throw new MonitoringError("monitoring_unavailable", 503);
  const session = await fetch(`${origin}/auth/v1/user`, {
    headers: { Authorization: authorization, apikey: anon },
    signal: AbortSignal.timeout(7000),
  });
  if (session.status === 400 || session.status === 401 || session.status === 403) {
    throw new MonitoringError("unauthorized", 401);
  }
  if (!session.ok) throw new MonitoringError("monitoring_unavailable", 503);
  const { id } = await session.json();
  if (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
    throw new MonitoringError("unauthorized", 401);
  }
  const profile = await fetch(`${origin}/rest/v1/user_profiles?select=role&id=eq.${id}&limit=1`, {
    headers: { Authorization: `Bearer ${service}`, apikey: service },
    signal: AbortSignal.timeout(7000),
  });
  if (!profile.ok) throw new MonitoringError("monitoring_unavailable", 503);
  const [person] = rows(await profile.json());
  if (String(person?.role ?? "").trim().toLowerCase() !== "admin") {
    throw new MonitoringError("forbidden", 403);
  }
}

async function management(ref: string, token: string, path: string, search?: URLSearchParams) {
  const url = new URL(`https://api.supabase.com/v1/projects/${ref}/${path}`);
  if (search) url.search = search.toString();
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const code = response.status === 401 || response.status === 403 ? "monitoring_permissions_required"
      : response.status === 429 ? "monitoring_rate_limited" : "monitoring_upstream_unavailable";
    throw new MonitoringError(code, response.status === 429 ? 429 : 502, response.status);
  }
  return response.json();
}

async function queryLogs(ref: string, token: string, sql: string, now: number) {
  const result = await management(ref, token, "analytics/endpoints/logs", new URLSearchParams({
    sql,
    iso_timestamp_start: new Date(now - WINDOW_MINUTES * 60_000).toISOString(),
    iso_timestamp_end: new Date(now).toISOString(),
  }));
  return rows(result?.result);
}

const summaryQuery = `
select
  ${slugExpression} as slug,
  log_attributes['function_id'] as function_id,
  count() as requests,
  countIf(${statusExpression} between 500 and 599) as server_errors,
  countIf(${statusExpression} between 400 and 499) as client_errors,
  countIf(${statusExpression} not between 100 and 599) as unknown_requests,
  count(${durationExpression}) as measured,
  sum(${durationExpression}) as total_ms,
  toUnixTimestamp64Milli(toDateTime64(max(timestamp), 3)) as last_seen_ms,
  argMax(${statusExpression}, timestamp) as latest_status
from logs
where source = 'function_edge_logs' and coalesce(log_attributes['request.method'], '') != 'OPTIONS'
group by slug, function_id
limit 1000
`;

function getSnapshot(ref: string, token: string) {
  const now = Date.now();
  if (cached && cached.expires > now) return cached.snapshot;
  const snapshot = Promise.all([
    management(ref, token, "functions"),
    queryLogs(ref, token, summaryQuery, now),
  ]).then(([rawFunctions, summaries]) => {
    const functions: FunctionInfo[] = [];
    for (const fn of rows(rawFunctions)) {
      if (typeof fn.slug !== "string" || !slugPattern.test(fn.slug)) continue;
      functions.push({
        id: typeof fn.id === "string" ? fn.id : "",
        slug: fn.slug,
        status: typeof fn.status === "string" ? fn.status : "UNKNOWN",
        version: typeof fn.version === "number" ? fn.version : undefined,
      });
    }
    return { functions, summaries, collected_at: new Date(now).toISOString(), window_minutes: WINDOW_MINUTES };
  }).catch((error) => {
    if (cached?.snapshot === snapshot) cached = undefined;
    throw error;
  });
  cached = { expires: now + CACHE_MS, snapshot };
  return snapshot;
}

async function getInvocations(ref: string, token: string, slug: string) {
  const query = `
select
  toUnixTimestamp64Milli(toDateTime64(timestamp, 3)) as time_ms,
  log_attributes['request.method'] as method,
  ${statusExpression} as status,
  ${durationExpression} as duration_ms,
  log_attributes['request_id'] as request_id
from logs
where source = 'function_edge_logs' and ${slugExpression} = '${slug}'
  and coalesce(log_attributes['request.method'], '') != 'OPTIONS'
order by timestamp desc
limit 20
`;
  return { invocations: await queryLogs(ref, token, query, Date.now()), window_minutes: WINDOW_MINUTES };
}

async function checkAvailability(origin: string, slug: string) {
  const started = performance.now();
  const signal = AbortSignal.timeout(5000);
  try {
    const response = await fetch(new URL(`/functions/v1/${slug}`, origin), {
      method: "OPTIONS",
      redirect: "manual",
      signal,
    });
    void response.body?.cancel().catch(() => {});
    return { status: response.status, elapsed_ms: Math.round(performance.now() - started) };
  } catch {
    return { status: null, reason: signal.aborted ? "timeout" : "network_error" };
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const origin = new URL(env("SUPABASE_URL")).origin;
    await requireAdmin(request, origin);

    const ref = new URL(origin).hostname.match(/^([a-z0-9]{20})\.supabase\.co$/)?.[1];
    const token = env("MYSTI_EDGE_MONITOR_MANAGEMENT_TOKEN");
    if (!ref || !token) throw new MonitoringError("monitoring_not_configured", 503);
    const body = await request.json().catch(() => null);
    if (body?.action === "snapshot") return json(await getSnapshot(ref, token));
    if (body?.action === "invocations" && typeof body.slug === "string" && slugPattern.test(body.slug)) {
      return json(await getInvocations(ref, token, body.slug));
    }
    if (body?.action === "availability" && typeof body.slug === "string" && slugPattern.test(body.slug)) {
      const { functions } = await getSnapshot(ref, token);
      if (!functions.some((fn) => fn.slug === body.slug && fn.status === "ACTIVE")) {
        return json({ status: null, reason: "inactive" });
      }
      return json(await checkAvailability(origin, body.slug));
    }
    return json({ error: "invalid_monitoring_request" }, 400);
  } catch (error) {
    if (error instanceof MonitoringError) {
      if (error.upstreamStatus) console.warn("Edge monitoring upstream response", error.code, error.upstreamStatus);
      return json({ error: error.code }, error.status);
    }
    console.warn("Edge monitoring request failed", error instanceof Error ? error.name : "unknown");
    return json({ error: "monitoring_unavailable" }, 503);
  }
});
