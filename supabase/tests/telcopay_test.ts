import { checkedStatus, handle, signed } from "../functions/telcopay/index.ts";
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
  assert(
    checkedStatus(t, { ...valid, status: "pending", amount: 0 }) === "pending",
  );
  assert(
    checkedStatus(t, { ...valid, status: "failed", amount: 0 }) === "failed",
  );
  for (
    const change of [
      { reference: "COL-other" },
      { reference: "COL-other", status: "pending", amount: 0 },
      { currency: "USD", status: "pending" },
      { status: "successful", amount: 0 },
      { reference: "COL-other", status: "failed", amount: 0 },
      { status: "failed", type: "disbursement" },
      { amount: 150 },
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
  };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  const keys: string[] = [];
  let polls = 0;
  let row: Record<string, unknown> = {}, role = "super_agent", settlements = 0;
  globalThis.fetch = async (url, opts) => {
    const path = String(url);
    const json = Response.json;
    const body = JSON.parse(String(opts?.body ?? "null"));
    if (path.endsWith("/auth/v1/user")) return json({ id: "fixture" });
    if (path.includes("user_profiles?")) return json([{ role }]);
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
          body: JSON.stringify({
            kind,
            action,
            id: row.id,
            account: "0244000000",
            network: "mtn",
            amount,
            name: "Fixture User",
          }),
        }),
      );
    assert((await call("prepare", "payout")).status === 400);
    assert((await call("prepare", "wallet", 0.99)).status === 400);
    const minimum = await (await call("prepare", "wallet", 1)).json();
    assert(minimum.status === "review" && minimum.amount === 1.02);
    assert((await call("prepare", "wallet", 5000.01)).status === 400);
    const ticket = await (await call("prepare")).json();
    assert(ticket.sandbox && ticket.amount === 10.2);
    assert((await call("confirm")).status === 503);
    assert((await call("confirm")).ok);
    assert(
      keys.length === 2 && keys[0] === keys[1] &&
        keys[0] === ("mysti-" + ticket.id),
    );
    const pending = await call("status");
    assert(
      pending.status === 200 && (await pending.json()).status === "pending",
    );
    assert(Number(settlements) === 0);
    assert((await (await call("status")).json()).status === "successful");
    await call("status");
    assert(settlements === 1);
    role = "admin";
    assert(
      (await (await call("prepare", "payout")).json()).name === "Verified Name",
    );
    role = "user";
    assert((await call("confirm", "payout")).status === 400);
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});
