import {
  checkedStatus,
  collectionFailure,
  handle,
  signed,
} from "../functions/telcopay/index.ts";
function assert(ok: unknown) {
  if (!ok) throw Error("Assertion failed");
}
Deno.test("Webhook binds timestamp and exact body and expires after five minutes", async () => {
  const text = new TextEncoder(), raw = '{"event":"collection.successful"}';
  const key = await crypto.subtle.importKey(
    "raw",
    text.encode("fixture"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  for (const age of [0, 301, -301]) {
    const t = Math.floor(Date.now() / 1000) - age;
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      text.encode(t + "." + raw),
    );
    const header = "t=" + t + ", v1=" +
      Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0"))
        .join("");
    assert(await signed(raw, header, "fixture") === (age === 0));
    assert(!await signed(raw + " ", header, "fixture"));
    assert(!await signed(raw, header, "wrong"));
  }
});
Deno.test("Settlement rejects mismatched payment details", () => {
  const t = {
    id: "unused",
    actor: null,
    kind: "store",
    amount: 15050,
    payload: {},
    details: {},
    reference: "COL-example",
    status: "pending",
    sandbox: true,
    created_at: "",
  };
  const valid = {
    reference: t.reference,
    amount: "150.50",
    currency: "GHS",
    status: "successful",
    type: "collection",
  };
  assert(checkedStatus(t, valid) === "successful");
  const sandbox = { ...t, amount: 102 };
  assert(
    checkedStatus(sandbox, { ...valid, amount: 1.04, fee: 0.02 }) ===
      "successful",
  );
  for (
    const status of ["cancelled", "canceled", "declined", "rejected", "expired"]
  ) {
    assert(checkedStatus(t, { ...valid, status, amount: 0 }) === "failed");
  }
  assert(
    collectionFailure({
      status: "failed",
      failure_reason: "CANCELLED_BY_USER",
    }) === "cancelled",
  );
  assert(
    collectionFailure({ status: "failed", reason: "Customer canceled" }) ===
      "cancelled",
  );
  assert(
    collectionFailure({ status: "pending", reason: "cancelled" }) === undefined,
  );
  assert(
    collectionFailure({ status: "failed", reason: "not cancelled" }) ===
      undefined,
  );
  assert(
    checkedStatus(t, { ...valid, status: "pending", amount: 0 }) === "pending",
  );
  assert(
    checkedStatus(t, { ...valid, status: "failed", amount: 0 }) === "failed",
  );
  for (
    const change of [
      { reference: "COL-other" },
      { reference: "COL-other", status: "cancelled" },
      { reference: "COL-other", status: "pending", amount: 0 },
      { currency: "USD", status: "pending" },
      { status: "successful", amount: 0 },
      { reference: "COL-other", status: "failed", amount: 0 },
      { status: "failed", type: "disbursement" },
      { amount: 150 },
      { amount: 150.52, fee: 0.01 },
      { amount: 150.52 },
      { amount: 150.48, fee: 0.02 },
      { currency: "USD" },
      { status: "unknown" },
      { type: "disbursement" },
    ]
  ) {
    let denied = false;
    try {
      checkedStatus(t, { ...valid, ...change });
    } catch {
      denied = true;
    }
    assert(denied);
  }
});
Deno.test("Retries keep the same provider key, sandbox status verifies server-side and payout requires admin", async () => {
  const original = fetch;
  const env = {
    SUPABASE_URL: "https://fixture.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "fixture",
    TEST_TELCOPAY_KEY: "tpk_test_fixture",
    TEST_TELCOPAY_PAYOUTS: "enabled",
    TELCOPAY_STOREFRONT_TOKEN: "fixture-store",
    JEHUCA_API_KEY: "fixture",
  };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  const keys: string[] = [];
  let polls = 0;
  let allow = false, owner = "agent-owner";
  let row: Record<string, unknown> = {}, role = "super_agent", settlements = 0;
  globalThis.fetch = async (url, opts) => {
    const path = String(url);
    const json = Response.json;
    const body = JSON.parse(String(opts?.body ?? "null"));
    if (path.endsWith("/auth/v1/user")) return json({ id: "fixture" });
    if (path.includes("user_profiles?")) {
      return json([{ role, super_agent_id: owner }]);
    }
    if (path.endsWith("rpc/payment_gateways_for")) {
      return json({
        telcopay: allow ||
          (role === "super_agent" && body.p_user === "fixture"),
      });
    }
    if (path.includes("normal_user_package_pricing")) {
      return json([{
        provider: "jehuca",
        package_id: "A",
        network: "MTN",
        base_price: 10,
      }]);
    }
    if (path.includes("data_provider_settings")) {
      return json([{ jehuca_enabled: true }]);
    }
    if (path.endsWith("/packages")) {
      return json({
        payload: [{
          id: "A",
          network: "MTN",
          type: "Data",
          size: 1,
          price: 800,
        }],
      });
    }
    if (path.includes("mysti_store_payment_catalog")) {
      return json([{
        network: "MTN",
        price_pesewas: 1000,
        catalog_key: "jehuca:A",
        bundle: "1GB",
      }]);
    }
    if (path.endsWith("rpc/mysti_store_reserve_charged_payment")) {
      assert(body.p_is_test === true && body.p_expected_charge === 20);
      return json("accepted");
    }
    if (path.includes("payment_charge_settings")) {
      return json([{ wallet_topup_percent: 2 }]);
    }
    if (path.includes("telcopay_intents")) {
      if (opts?.method === "POST") {
        row = { ...body, status: "review", created_at: new Date() };
      }
      if (opts?.method === "PATCH") Object.assign(row, body);
      return json([row]);
    }
    if (path.includes("route=collections")) {
      keys.push(new Headers(opts?.headers).get("idempotency-key")!);
      if (keys.length === 1) throw Error("network timeout");
      return json({ data: { reference: "COL-test" } });
    }
    if (path.includes("route=status")) {
      if (++polls === 1) {
        return json({
          data: {
            reference: "COL-test",
            currency: "GHS",
            type: "collection",
            amount: 0,
            status: "pending",
          },
        });
      }
      return json({
        data: {
          reference: "COL-test",
          amount: 10.2,
          currency: "GHS",
          status: "successful",
        },
      });
    }
    if (path.endsWith("rpc/telcopay_finish")) {
      settlements++;
      row.status = body.p_status;
      return json({ status: body.p_status });
    }
    if (path.includes("route=account-name")) {
      return json({ data: { account_name: "Verified Name" } });
    }
    throw Error("Unexpected URL " + path);
  };
  try {
    const call = (action: string, kind = "wallet", amount = 10) =>
      handle(
        new Request("https://fixture.invalid/functions/v1/telcopay-test", {
          method: "POST",
          headers: { "x-store-token": "fixture-store" },
          body: JSON.stringify({
            kind,
            action,
            id: row.id,
            account: "0244000000",
            network: "mtn",
            amount,
            name: "Fixture User",
            slug: "fixture",
            offer: "11111111-1111-4111-8111-111111111111",
            price: 1000,
            charge: 20,
            email: "fixture@example.org",
            pricing: 1,
            product: "A",
            provider: "jehuca",
            phone: "0244000000",
          }),
        }),
      );
    assert((await call("prepare", "payout")).status === 400);
    assert((await call("prepare", "store")).status === 403);
    for (role of ["normal_user", "sub_agent", "agent", "admin"]) {
      assert((await call("prepare", "wallet")).status === 403);
      assert((await call("prepare", "data")).status === 403);
    }
    role = "super_agent";
    assert((await call("prepare", "wallet", 0.99)).status === 400);
    const minimum = await (await call("prepare", "wallet", 1)).json();
    assert(minimum.status === "review" && minimum.amount === 1.02);
    assert((await call("prepare", "wallet", 5000.01)).status === 400);
    const ticket = await (await call("prepare")).json();
    assert(ticket.sandbox && ticket.amount === 10.2);
    role = "sub_agent";
    assert((await call("confirm")).status === 403);
    assert(Number(keys.length) === 0);
    role = "super_agent";
    assert((await call("confirm")).status === 503);
    assert((await call("confirm")).ok);
    assert(
      keys.length === 2 && keys[0] === keys[1] &&
        keys[0] === ("mysti-" + ticket.id),
    );
    // A demoted payer can still reconcile an already submitted payment.
    role = "sub_agent";
    const pending = await call("status");
    assert(
      pending.status === 200 && (await pending.json()).status === "pending",
    );
    assert(Number(settlements) === 0);
    assert((await (await call("status")).json()).status === "successful");
    await call("status");
    assert(settlements === 1);
    row.status = "pending";
    const mockFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes("route=status")) {
        return Response.json({
          data: {
            reference: "COL-test",
            currency: "GHS",
            type: "collection",
            status: "cancelled",
            amount: 0,
          },
        });
      }
      return mockFetch(url, opts);
    };
    const cancelled = await (await call("status")).json();
    assert(
      cancelled.status === "failed" && cancelled.failureReason === "cancelled",
    );
    assert((await (await call("status")).json()).failureReason === "cancelled");
    assert(Number(settlements) === 2);
    role = "admin";
    assert(
      (await (await call("prepare", "payout")).json()).name === "Verified Name",
    );
    role = "user";
    assert((await call("confirm", "payout")).status === 400);
    globalThis.fetch = mockFetch;
    for (const kind of ["wallet", "data", "store"]) {
      role = kind === "wallet" ? "sub_agent" : "normal_user";
      allow = true;
      const review = await (await call("prepare", kind)).json();
      assert(
        review.status === "review" && review.sandbox && review.amount === 10.2,
      );
      allow = false;
      assert((await call("confirm", kind)).status === 403);
      allow = true;
      if (kind === "wallet") {
        owner = "new-owner";
        assert((await call("confirm", kind)).status === 403);
        owner = "agent-owner";
      }
      assert((await (await call("confirm", kind)).json()).status === "pending");
      allow = false;
      assert(
        (await (await call("status", kind)).json()).status === "successful",
      );
    }
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});
