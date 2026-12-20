// Run in isolation with deno run --allow-env --node-modules-dir=none tests/dispatchJehuca.js
import assert from "node:assert/strict";

const base = "https://example.invalid";
Deno.env.set("SUPABASE_URL", base);
for (const name of ["SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "JEHUCA_API_KEY"]) {
  Deno.env.set(name, "mock");
}
let handler;
Deno.serve = (callback) => { handler = callback; };
await import("../supabase/functions/dispatch-order/index.ts");

for (const order_type of ["regular", "agent"]) {
  for (const [code, body, expected] of [
    [404, { statusCode: 404, error: "Not Found", message: "Insufficient balance and overdraft limit exceeded. Required: GHS19.75" }, "insufficient_api_balance"],
    [400, { status: false }, "provider_rejected"],
    [200, { status: true, payload: { packages: [{ status: "rejected" }] } }, "provider_rejected"],
    [200, { status: true }, "provider_response_missing_order_id"],
    [409, { status: false }, "provider_outcome_unknown"],
    [500, null, "provider_outcome_unknown"],
    [0, null, "provider_outcome_unknown"],
    [200, { status: true, payload: { orderId: "123" } }, null],
  ]) {
    const row = {
      id: 1, status: "pending", provider_name: "jehuca", phone: "0241234567",
      recipient_phone: "0241234567", provider_size: 1, provider_package_id: "abc",
      provider_type: "DATA", network: "MTN", amount: 10,
    };
    let submitted = 0;
    globalThis.fetch = async (url, options) => {
      const path = new URL(url).pathname;
      if (path === "/api/balance") return Response.json({ balance: 100 });
      if (path === "/api/orders") {
        submitted++;
        if (!code) throw new Error("timeout");
        return Response.json(body, { status: code });
      }
      if (path === "/rest/v1/" + (order_type === "agent" ? "agent_orders" : "orders")) {
        if (options.method === "PATCH") Object.assign(row, JSON.parse(options.body));
        return Response.json([row]);
      }
      return Response.json(true);
    };
    const send = async () => (await handler(new Request(base + "/dispatch-order-test", {
      method: "POST", headers: { Authorization: "Bearer mock" },
      body: JSON.stringify({ order_id: row.id, order_type }),
    }))).json();
    const result = await send();
    assert.equal(row.provider_deferred_reason, expected, JSON.stringify(result));
    assert.equal(row.status, expected ? "pending" : "processing");
    assert.equal(result.deferred, Boolean(expected));
    if (result.needs_reconciliation || !expected) await send();
    assert.equal(submitted, 1);
  }
}
console.log("Jehuca dispatch checks passed for regular and agent orders");
