import { handle } from "../functions/partner-api/index.ts";
import assert from "node:assert/strict";

Deno.test("Partner order access, manual changes, bundle labels and provider refresh", async () => {
  const original = globalThis.fetch;
  const id = "11111111-1111-4111-8111-111111111111";
  const order = {
    order_id: id,
    package_id: id,
    status: "submitted",
    provider_order_id: "REF-123",
    package: { network: "MTN", bundle: "1GB · 1 GB" },
  };
  let role = "super_agent";
  let changed = false;
  let writes = 0;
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
      return json({ status: "success", data: { status: "completed" } });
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
  } finally {
    globalThis.fetch = original;
    if (url === undefined) Deno.env.delete("SUPABASE_URL");
    else Deno.env.set("SUPABASE_URL", url);
    if (key === undefined) Deno.env.delete("TELCOGH_API_KEY");
    else Deno.env.set("TELCOGH_API_KEY", key);
  }
});
