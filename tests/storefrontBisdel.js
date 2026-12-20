// Isolated handler test. Run with deno run --allow-env tests/storefrontBisdel.js
import assert from "node:assert/strict";
let handler;
Deno.serve = (callback) => { handler = callback; };
for (const [name, value] of Object.entries({
  SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "mock",
  TELCOGH_API_KEY: "mock", PAYSTACK_SECRET_KEY: "sk_live_mock",
})) Deno.env.set(name, value);
await import("../supabase/functions/storefront-verify-payment/index.ts");

const reference = "mysti-stf-live-00000000-0000-0000-0000-000000000000";
const paid = { reference, phone: "+233241234567",
  package: { provider: "bisdel", network: "MTN", size: 1, cost: 390 } };
const decline = { status: "error", code: "INSUFFICIENT_FUNDS" };
const success = { status: "success", data: { order_id: "123" } };
for (const [responses, balance, expected] of [
  [[success], null, "sent_to_provider"],
  [[decline, success], 6.5, "sent_to_provider"],
  [[decline, success], "3.90", "sent_to_provider"],
  [[decline, decline], 6.5, "queued"],
  [[decline], 3.89, "queued"],
  [[decline], null, "queued"],
  [[{ ...decline, code: "LOW_FLOAT_PAUSED" }], 6.5, "queued"],
  [[{ ...decline, reference: "existing" }], 6.5, "provider_review"],
  [[null], 6.5, "provider_review"],
  [[decline, null], 6.5, "provider_review"],
]) {
  let claims = 0, requests = 0, receipts = 0;
  globalThis.fetch = async (url, options) => {
    switch (new URL(url).pathname.split("/").pop()) {
      case "mysti_store_retry_queued_payment":
        claims++;
        return Response.json([paid]);
      case "mysti_known_recipient": return Response.json(true);
      case "balance":
        if (balance === null) throw Error("offline");
        return Response.json({ status: "success", currency: "GHS", balance });
      case "data": {
        const reply = responses[requests++];
        assert.deepEqual(JSON.parse(options.body), {
          recipient: "0241234567", network: "MTN", package_size: "1GB",
        });
        if (!reply) throw Error("timeout");
        return Response.json(reply, { status: reply.status === "error" ? 402 : 200 });
      }
      case "mysti_dispatch_receipt":
        receipts++;
        return Response.json(true);
      case "mysti_store_queue_payment": return Response.json("queued");
      case "mysti_store_finish_payment":
        return Response.json(JSON.parse(options.body).p_provider_order_id === "123"
          ? "sent_to_provider" : "provider_review");
      default: throw Error("Unexpected endpoint");
    }
  };
  const result = await handler(new Request("https://example.invalid/storefront-verify-payment", {
    method: "POST", headers: { Authorization: "Bearer mock" },
    body: JSON.stringify({ reference, action: "resend" }),
  }));
  assert.equal((await result.json()).result, expected);
  assert.equal(claims, 1);
  assert.equal(requests, responses.length);
  assert.equal(receipts, Number(expected === "sent_to_provider"));
}
console.log("10 Bisdel storefront scenarios passed");
