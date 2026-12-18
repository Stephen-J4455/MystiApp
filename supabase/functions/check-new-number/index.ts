// Internal only. Public callers must never be able to enumerate recipients.
Deno.serve(async (request) => {
  // Forward the caller's token so PostgREST verifies the role against the
  // service-only RPC grant, even when the gateway reissues the JWT.
  const authorization = request.headers.get("Authorization");
  const key = Deno.env.get("SUPABASE_ANON_KEY")?.trim();
  if (!key || request.method !== "POST" || !authorization?.startsWith("Bearer ")) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }
  try {
    const { phone } = await request.json();
    if (typeof phone !== "string" || phone.length > 40) return Response.json({}, { status: 400 });
    const response = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/rpc/mysti_known_recipient", {
      method: "POST",
      headers: { apikey: key, Authorization: authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ p_phone: phone }),
      signal: AbortSignal.timeout(4000),
    });
    if ([401, 403].includes(response.status)) return Response.json({ error: "Forbidden" }, { status: 403 });
    if (response.ok) {
      const known = await response.json();
      if (typeof known === "boolean") return Response.json({ newNumber: !known });
    }
  } catch {
    console.warn("Recipient history unavailable");
  }
  return Response.json({ error: "Recipient history unavailable" }, { status: 503 });
});
