import { handle } from "../functions/partner-api/index.ts";
import assert from "node:assert/strict";

Deno.test("Open recipient dispatch conflicts reach the gateway as 409", async () => {
  const original = globalThis.fetch;
  const secret = Deno.env.get("MYSTI_API_GATEWAY_SECRET");
  const url = Deno.env.get("SUPABASE_URL");
  const id = "11111111-1111-4111-8111-111111111111";
  const key = "a".repeat(64);
  Deno.env.set("MYSTI_API_GATEWAY_SECRET", key);
  Deno.env.set("SUPABASE_URL", "https://fixture.invalid");
  globalThis.fetch = async (request) => {
    const path = new URL(String(request)).pathname;
    if (path.endsWith("mysti_partner_authorize")) return Response.json([{ owner_id: id }]);
    if (path.endsWith("mysti_partner_orders")) return Response.json([]);
    if (path.endsWith("mysti_partner_packages")) return Response.json([{ price_pesewas: 500 }]);
    if (path.endsWith("mysti_partner_request_events")) return Response.json({});
    if (path.endsWith("mysti_partner_purchase_with_cost")) {
      return Response.json({ code: "23505", message: 'duplicate key value violates unique constraint "dispatch_number"' }, { status: 409 });
    }
    throw Error(path);
  };
  try {
    const result = await handle(new Request("https://fixture.invalid/functions/v1/partner-api-test/v1/orders", {
      method: "POST",
      headers: { "x-mysti-gateway": key, "x-mysti-api-key": "mysti_test_" + key, "idempotency-key": id },
      body: JSON.stringify({ recipient: "0200000000", package_id: id, price_pesewas: 500 }),
    }));
    assert.equal(result.status, 409);
    assert.deepEqual(await result.json(), { error: "recipient_under_review" });
  } finally {
    globalThis.fetch = original;
    if (secret === undefined) Deno.env.delete("MYSTI_API_GATEWAY_SECRET");
    else Deno.env.set("MYSTI_API_GATEWAY_SECRET", secret);
    if (url === undefined) Deno.env.delete("SUPABASE_URL");
    else Deno.env.set("SUPABASE_URL", url);
  }
});

Deno.test("Partner order access, manual changes, bundle labels and provider refresh", async () => {
  const original = globalThis.fetch;
  const id = "11111111-1111-4111-8111-111111111111";
  const order = {
    order_id: id,
    package_id: id,
    status: "submitted",
    provider_order_id: "REF-123" as string | null,
    package: { provider: "bisdel", network: "MTN", bundle: "1GB · 1 GB" },
  };
  let role = "super_agent";
  let changed = false;
  let writes = 0;
  let outcome = "completed";
  const refunds: string[] = [];
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("TELCOGH_API_KEY");
  Deno.env.set("SUPABASE_URL", "https://fixture.invalid");
  Deno.env.set("TELCOGH_API_KEY", "fixture");
  globalThis.fetch = async (request, init) => {
    const u = new URL(String(request));
    const path = u.pathname;
    const json = Response.json;
    if (path.endsWith("/user")) return json({ id });
    if (path.endsWith("user_profiles")) return json([{ role }]);
    if (path.endsWith("mysti_partner_request_events")) return json({});
    if (path.endsWith("mysti_partner_admin_orders")) return json([order]);
    if (path.endsWith("mysti_partner_status_provider")) return json("bisdel");
    if (path.endsWith("/status")) {
      assert.equal(u.searchParams.get("reference"), "REF-123");
      if (outcome === "timeout") throw new Error("timeout");
      return json({ status: "success", data: { status: outcome } });
    }
    if (path.endsWith("mysti_partner_cancel_refund")) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.p_actor, id);
      assert.equal(body.p_test, false);
      refunds.push(body.p_outcome);
      return json(true);
    }
    if (path.endsWith("mysti_partner_orders")) {
      assert.equal(init?.method, "PATCH");
      assert.equal(u.searchParams.get("order_id"), "eq." + id);
      const body = JSON.parse(String(init?.body));
      if ("admin_status" in body) {
        assert.equal(u.searchParams.get("select"), "order_id,status,created_at");
        assert.match(u.searchParams.get("or") ?? "", /status.eq.dispatching,created_at.lt\./);
        assert.equal(u.searchParams.get("is_test"), "is.true");
        assert.equal(u.searchParams.get("admin_status"), "is.null");
        assert.deepEqual(body, { admin_status: "processing" });
        if (changed) return json([]);
        changed = true;
      } else if ("provider_status_checked_at" in body) {
        assert.equal(u.searchParams.get("provider_status_checked_at"), "is.null");
        assert.equal(u.searchParams.get("admin_status"), "is.null");
        assert.equal(u.searchParams.has("or"), false);
      } else if ("provider_status" in body) {
        assert.equal(body.provider_status, "completed");
        assert.equal(u.searchParams.get("admin_status"), "is.null");
      }
      writes++;
      return json([order]);
    }
    throw Error(path);
  };
  try {
    const call = (body: object, sandbox = true) =>
      handle(
        new Request(
          "https://fixture.invalid/functions/v1/partner-api" +
            (sandbox ? "-test" : "") + "/v1/admin",
          {
            method: "POST",
            headers: { authorization: "Bearer fixture" },
            body: JSON.stringify(body),
          },
        ),
      );
    const edit = {
      action: "set_status",
      order_id: id,
      previous: null,
      status: "processing",
    };
    assert.equal((await call(edit)).status, 403);
    role = "admin";
    assert.equal((await call({ ...edit, status: "refunded" })).status, 400);
    assert.equal(writes, 0);
    assert.equal((await call(edit)).status, 200);
    assert.equal((await call(edit)).status, 409);
    const list = await (await call({ action: "orders" })).json();
    assert.equal(list.rows[0].package.bundle, "1GB");
    const refresh = { action: "refreshStatuses" };
    assert.deepEqual(await (await call(refresh)).json(), { statuses: {} });
    assert.deepEqual(await (await call(refresh, false)).json(), {
      statuses: { [id]: "completed" },
    });
    assert.equal(writes, 3);
    const cancel = { action: "cancel_refund", order_id: id, previous: null, reference: "REF-123" };
    assert.equal((await call({ ...edit, status: "cancelled" }, false)).status, 409);
    assert.equal((await call({ ...cancel, action: "resolve", status: "refunded" }, false)).status, 400);
    for (outcome of ["completed", "processing", "timeout", "unknown"]) {
      assert.equal((await call({ ...cancel, confirmed_absent: true }, false)).status, 409);
    }
    assert.deepEqual(refunds, []);
    outcome = "failed";
    assert.equal((await call(cancel, false)).status, 200);
    order.provider_order_id = null;
    order.status = "provider_review";
    assert.equal((await call(cancel, false)).status, 409);
    assert.equal((await call({ ...cancel, reference: null }, false)).status, 409);
    const absent = { ...cancel, reference: null, confirmed_absent: true };
    assert.equal((await call(absent, false)).status, 200);
    role = "super_agent";
    assert.equal((await call(absent, false)).status, 403);
    assert.deepEqual(refunds, ["failed", "absent"]);
  } finally {
    globalThis.fetch = original;
    if (url === undefined) Deno.env.delete("SUPABASE_URL");
    else Deno.env.set("SUPABASE_URL", url);
    if (key === undefined) Deno.env.delete("TELCOGH_API_KEY");
    else Deno.env.set("TELCOGH_API_KEY", key);
  }
});
