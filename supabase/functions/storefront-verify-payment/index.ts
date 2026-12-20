type Package = { provider: "jehuca" | "bisdel"; id: string; network: string; type: string; size: number; cost: number };
type Payment = {
  reference: string; amount: number; email: string; phone: string; slug: string;
  is_test: boolean; status: string; updated_at: string; package: Package;
  paystack_fee: number | null; checkout_charge_pesewas: number;
};

const readSecret = (name: string) => (Deno.env.get(name) ?? "").replace(/\0/g, "").trim();
const referencePattern = /^mysti-stf-(test|live)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const json = (result: string, status = 200, slug?: string) => Response.json(
  { result, ...(slug ? { slug } : {}) }, { status, headers: { "Cache-Control": "no-store" } },
);

async function database<T>(path: string, input?: Record<string, unknown>): Promise<T> {
  const key = readSecret("SUPABASE_SERVICE_ROLE_KEY");
  const response = await fetch(`${readSecret("SUPABASE_URL")}/rest/v1/${path}`, {
    method: input ? "POST" : "GET",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: input ? JSON.stringify(input) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Database request failed (${response.status})`);
  return response.json();
}

async function signedWebhook(bytes: ArrayBuffer, signature: string, secret: string) {
  if (!/^[0-9a-f]{128}$/i.test(signature)) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["verify"],
  );
  const expected = Uint8Array.from(signature.match(/../g)!, (part) => parseInt(part, 16));
  return crypto.subtle.verify("HMAC", key, expected, bytes);
}

function asDisplayed(payment: Payment) {
  return payment.status === "dispatching" && Date.now() - Date.parse(payment.updated_at) > 120_000
    ? "provider_review" : payment.status;
}

async function recoverAppPayment(reference: string, suffix: string) {
  const topup = /^wt_[A-Za-z0-9._=-]{5,97}$/.test(reference);
  if (!topup && !/^ref_[A-Za-z0-9._=-]{4,96}$/.test(reference)) return json("ignored");
  const endpoint = topup ? "verify-wallet-topup" : "verify-payment";
  const response = await fetch(`${readSecret("SUPABASE_URL")}/functions/v1/${endpoint}${suffix}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${readSecret("SUPABASE_SERVICE_ROLE_KEY")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ reference, action: "recover" }),
    signal: AbortSignal.timeout(48_000),
  });
  if (response.status === 404) return json("ignored");
  const result = await response.json().catch(() => null);
  if (result?.failed === true) return json("failed");
  return response.ok && result?.success === true
    ? json("confirmed")
    : json("payment_unavailable", 503);
}

async function withReceipt(response: Response, reference: string) {
  const outcome = await response.json();
  if (!["dispatching", "sent_to_provider", "provider_review", "queued", "test_paid"].includes(outcome.result)) {
    return Response.json(outcome, { status: response.status, headers: response.headers });
  }
  const orderId = reference.slice(-36);
  const [[order], [payment]] = await Promise.all([
    database<{ id: string; bundle: string; network: string; phone: string; price_pesewas: number }[]>(
      `mysti_store_orders?select=id,bundle,network,phone,price_pesewas&id=eq.${orderId}`,
    ),
    database<{ checkout_charge_pesewas: number }[]>(
      `mysti_store_payments?select=checkout_charge_pesewas&reference=eq.${reference}`,
    ),
  ]);
  return Response.json({
    ...outcome,
    ...(order && payment ? { order: { ...order, charge_pesewas: payment.checkout_charge_pesewas } } : {}),
  }, { status: response.status, headers: response.headers });
}

type DispatchOutcome = { orderId?: string; queued?: boolean };

async function dispatchBisdel(payment: Payment, key: string): Promise<DispatchOutcome> {
  const pkg = payment.package;
  const network = pkg.network.trim().toUpperCase().replace(/^MTN.*$/, "MTN")
    .replace(/^(VODAFONE|VOD)$/, "TELECEL").replace(/^(AT|AIRTEL[ -]?TIGO)$/, "AIRTELTIGO");
  const recipient = payment.phone.replace(/\s+/g, "").replace(/^\+?233(?=\d{9}$)/, "0");
  const headers = { Authorization: `Bearer ${key}`, Accept: "application/json" };
  const body = JSON.stringify({ network, recipient, package_size: `${pkg.size}GB` });

  // Keep both attempts inside the original payment claim. Never replay a timeout.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const response = await fetch("https://telcogh.com/api/v1/data", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body, signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => null);
    const ref = [data?.data, data?.payload, data?.order, data]
      .flatMap((entry) => [entry?.order_id, entry?.reference, entry?.order_reference])
      .find((value) => (typeof value === "string" && value.trim()) || typeof value === "number");
    if (response.ok && data?.status === "success") {
      const accepted = data.data?.order_id ?? data.data?.reference ?? data.data?.order_reference;
      return typeof accepted === "number" || (typeof accepted === "string" && accepted.trim())
        ? { orderId: String(accepted).trim() } : {};
    }

    const code = String(data?.code ?? "").slice(0, 64);
    console.warn("Storefront Bisdel response", {
      reference: payment.reference, attempt, http: response.status, code,
      message: String(data?.message ?? "").replace(/\d{9,}/g, "[redacted]").slice(0, 180),
    });
    if (ref != null || data?.success === true || data?.data?.success === true ||
      response.status >= 500 || [408, 409].includes(response.status)) return {};
    if (code === "LOW_FLOAT_PAUSED") return { queued: true };
    if (data?.status !== "error") return {};
    if (attempt === 2 || response.status !== 402 || code !== "INSUFFICIENT_FUNDS") {
      return { queued: true };
    }

    const wallet = await fetch("https://telcogh.com/api/v1/balance", {
      headers, cache: "no-store", signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    const info = wallet?.ok ? await wallet.json().catch(() => null) : null;
    const balance = Number(info?.data?.wallet_balance ?? info?.balance);
    const available = Math.round(balance * 100);
    if (info?.status !== "success" || (info.currency && info.currency !== "GHS") ||
      !Number.isSafeInteger(available) || !Number.isSafeInteger(pkg.cost) ||
      pkg.cost <= 0 || available < pkg.cost) return { queued: true };
    console.info("Bisdel balance covers declined storefront order. Retrying once.", payment.reference);
  }
  return { queued: true };
}

async function dispatch(payment: Payment): Promise<DispatchOutcome> {
  const pkg = payment.package;
  const bisdel = pkg.provider === "bisdel";
  const key = bisdel ? readSecret("TELCOGH_API_KEY") || readSecret("BISDEL_DB") : readSecret("JEHUCA_API_KEY");
  if (!key) return { queued: true };

  if (bisdel) return dispatchBisdel(payment, key);
  {
    const response = await fetch("https://backend.jehucale-business.com/api/balance", {
      headers: { "X-API-Key": key, Accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    }).catch(() => null);
    const data = response?.ok ? await response.json().catch(() => null) : null;
    const candidates = [data?.balance, data?.available_balance, data?.wallet_balance, data?.data?.balance,
      data?.data?.wallet_balance, data?.data?.data?.balance, data?.data?.data?.wallet_balance, data?.payload?.balance];
    const balance = candidates.filter((value) => typeof value === "number" ||
      (typeof value === "string" && value.trim())).map(Number).find(Number.isFinite);
    if (balance === undefined || balance < pkg.cost / 100) return { queued: true };
  }

  const normalized = pkg.type.trim().toUpperCase();
  const type = normalized.includes("BIG TIME") ? "BIG TIME"
    : normalized.includes("ISHARE") ? "ISHARE"
      : normalized.split(/[(-]/)[0].trim();
  const body = { packages: [{
    packageId: pkg.id, size: Math.round(pkg.size * 1000), network: pkg.network, type, phone: payment.phone,
  }] };

  const response = await fetch("https://backend.jehucale-business.com/api/orders", {
    method: "POST",
    headers: {
      "X-API-Key": key,
      "Content-Type": "application/json", Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => null);
  const jehucaOrder = Array.isArray(data?.payload) ? data.payload[0] : data?.payload;
  const orderId = jehucaOrder?.orderId ?? data?.orderId ?? jehucaOrder?.id;
  if (jehucaBalanceRejected(data)) return { queued: true };
  const declined = ["failed", "rejected"].includes(
    String(jehucaOrder?.packages?.[0]?.status ?? jehucaOrder?.status ?? data?.status).trim().toLowerCase());
  if (declined || !response.ok || data?.status !== true) {
    console.warn("Storefront provider did not confirm acceptance:", payment.reference, pkg.provider, response.status);
    // A missing acknowledgement alone cannot rule out an accepted purchase.
    const rejected = declined || data?.status === false;
    return { queued: rejected && response.status < 500 && ![408, 409].includes(response.status)
      && !String(orderId ?? "").trim() };
  }

  return typeof orderId === "number" || (typeof orderId === "string" && orderId.trim())
    ? { orderId: String(orderId) } : {};
}

async function submitClaimed(payment: Payment) {
  let outcome: Awaited<ReturnType<typeof dispatch>> = {};
  try {
    const known = await knownRecipient(payment.phone).catch(() => null);
    if (known === null) {
      outcome = { queued: true };
    } else if (known) {
      outcome = await dispatch(payment);
    } else {
      await database("rpc/mysti_hold_new_recipient", {
        p_channel: "mysti_store_payments", p_key: payment.reference,
      });
    }
  } catch (error) {
    console.error("Storefront provider outcome unknown:", payment.reference, error instanceof Error ? error.message : "Unknown error");
  }
  try {
    if (outcome.orderId) {
      try {
        await database("rpc/mysti_dispatch_receipt", { p_channel: "mysti_store_payments", p_key: payment.reference, p_ref: String(outcome.orderId) });
      } catch {
        console.warn("Dispatch receipt unavailable", payment.reference);
      }
    }
    const result = outcome.queued
      ? await database<string>("rpc/mysti_store_queue_payment", { p_reference: payment.reference })
      : await database<string>("rpc/mysti_store_finish_payment", {
        p_reference: payment.reference, p_provider_order_id: outcome.orderId ?? null,
      });
    return json(result, 200, payment.slug);
  } catch (error) {
    console.error("Storefront order requires reconciliation:", payment.reference, outcome.orderId, error);
    return json("provider_review", 200, payment.slug);
  }
}

async function verify(reference: string, secret: string, isTest: boolean, webhook: boolean) {
  const [payment] = await database<Payment[]>(
    `mysti_store_payments?select=reference,amount,email,slug,is_test,status,updated_at,paystack_fee,checkout_charge_pesewas&reference=eq.${reference}`,
  );
  if (!payment || payment.is_test !== isTest) return webhook ? json("ignored") : json("not_found", 404);
  const needsFee = !payment.is_test && payment.paystack_fee === null &&
    ["dispatching", "sent_to_provider", "provider_review"].includes(payment.status);
  if (payment.status !== "awaiting_payment" && !needsFee) {
    return json(asDisplayed(payment), 200, payment.slug);
  }

  const response = await fetch(`https://api.paystack.co/transaction/verify/${reference}`, {
    headers: { Authorization: `Bearer ${secret}` },
    signal: AbortSignal.timeout(10_000),
  });
  const verification = await response.json().catch(() => null);
  if (response.status === 404 || (response.status === 400 && verification?.status === false)) {
    return json(asDisplayed(payment), webhook ? 503 : 200, payment.slug);
  }
  if (!response.ok || verification?.status !== true) throw new Error("Paystack verification unavailable");
  const transaction = verification.data;
  if (["failed", "abandoned"].includes(transaction?.status) &&
      transaction.reference === reference && transaction.currency === "GHS" &&
      transaction.domain === (isTest ? "test" : "live") &&
      transaction.customer?.email?.toLowerCase() === payment.email) {
    const result = await database<string>("rpc/mysti_store_fail_payment", { p_reference: reference });
    return json(result, 200, payment.slug);
  }
  if (transaction?.status !== "success") return json(asDisplayed(payment), webhook ? 503 : 200, payment.slug);
  const transactionId = String(transaction.id ?? "");
  const chargeTotal = payment.amount + payment.checkout_charge_pesewas;
  if (transaction.reference !== reference || transaction.amount !== chargeTotal ||
      transaction.currency !== "GHS" || transaction.domain !== (isTest ? "test" : "live") ||
      transaction.customer?.email?.toLowerCase() !== payment.email || !/^\d+$/.test(transactionId)) {
    console.error("Storefront payment verification did not match", reference);
    return json("payment_mismatch", 409, payment.slug);
  }

  const reportedFee = transaction.fees;
  const fee = typeof reportedFee === "string" && /^\d+$/.test(reportedFee)
    ? Number(reportedFee) : reportedFee;
  const verifiedFee = Number.isSafeInteger(fee) && fee >= 0 && fee <= chargeTotal ? fee : null;
  if (needsFee && verifiedFee === null) {
    return json(asDisplayed(payment), 200, payment.slug);
  }
  const [claimed] = await database<Payment[]>("rpc/mysti_store_claim_payment", {
    p_reference: reference, p_transaction_id: transactionId,
    p_paystack_fee: verifiedFee,
  });
  if (!claimed) {
    const [current] = await database<Payment[]>(
      `mysti_store_payments?select=status,updated_at&reference=eq.${reference}`,
    );
    return json(current ? asDisplayed(current) : "dispatching", 200, payment.slug);
  }
  if (claimed.is_test) return json("test_paid", 200, payment.slug);

  return submitClaimed(claimed);
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return json("invalid", 405);
  const endpoint = new URL(request.url).pathname.split("/").filter(Boolean).at(-1);
  const isTest = endpoint?.endsWith("-test") === true;
  const secret = readSecret(isTest ? "TEST_PAYSTACK_SECRET_KEY" : "PAYSTACK_SECRET_KEY");
  if (!secret.startsWith(isTest ? "sk_test_" : "sk_live_")) return json("payment_unavailable", 503);

  try {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 65_536) return json("invalid", 413);
    const signature = request.headers.get("x-paystack-signature");
    if (signature !== null && !await signedWebhook(bytes, signature, secret)) return json("invalid_signature", 401);
    let input;
    try { input = JSON.parse(new TextDecoder().decode(bytes)); } catch { return json("invalid", 400); }
    const webhook = signature !== null;
    if (webhook && input?.event !== "charge.success") return json("ignored");
    const reference = webhook ? input?.data?.reference : input?.reference;
    if (webhook && typeof reference === "string" && /^(wt_|ref_)/.test(reference)) {
      return await recoverAppPayment(reference, isTest ? "-test" : "");
    }
    if (typeof reference !== "string" || !referencePattern.test(reference) ||
        !reference.startsWith(`mysti-stf-${isTest ? "test" : "live"}-`)) {
      return webhook ? json("ignored") : json("invalid", 400);
    }
    if (!webhook && input?.action === "resend") {
      const serviceKey = readSecret("SUPABASE_SERVICE_ROLE_KEY");
      if (!serviceKey || request.headers.get("Authorization") !== `Bearer ${serviceKey}`) return json("forbidden", 403);
      const [claimed] = await database<Payment[]>("rpc/mysti_store_retry_queued_payment", { p_reference: reference });
      return claimed ? submitClaimed(claimed) : json("order_changed", 409);
    }
    const response = await verify(reference, secret, isTest, webhook);
    const authorizedReceipt = !webhook && typeof input.receipt === "string" &&
      await signedWebhook(new TextEncoder().encode(`storefront-receipt:${reference}`).buffer, input.receipt, secret);
    if (authorizedReceipt) return await withReceipt(response, reference);
    return response;
  } catch (error) {
    console.error("Storefront payment confirmation failed:", error instanceof Error ? error.message : "Unknown error");
    return json("payment_unavailable", 503);
  }
});

// Kept local for single-folder edge deployments. Fail closed on lookup errors.
function jehucaBalanceRejected(data: Record<string, unknown> | null): boolean {
  return String(data?.statusCode) === "404" &&
    /^Insufficient balance and overdraft limit exceeded\./i.test(String(data?.message)) &&
    Object.keys(data ?? {}).every((field) => ["message", "error", "statusCode"].includes(field));
}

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
