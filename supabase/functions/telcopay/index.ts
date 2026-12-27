type Data = Record<string, unknown>;
type Quote = {
  id: string;
  network: string;
  bundle: string;
  price_pesewas: number;
  catalog_key: string | null;
  provider: string | null;
  data_value: string | null;
};
type Provider = "jehuca" | "bisdel";
type Product = {
  id: string;
  network: string;
  type: string;
  size: number;
  cost: number;
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const slug = /^(?=.{3,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const api = "https://backend.jehucale-business.com/api";
const readSecret = (name: string) =>
  (Deno.env.get(name) ?? "").replace(/\0/g, "").trim();
const catalogCache = new Map<
  Provider,
  { until: number; products: Promise<Product[]> }
>();

function networkKey(value: string) {
  const normalized = value.toUpperCase().replace(/[^A-Z]/g, "");
  if (normalized.startsWith("MTN")) return "MTN";
  if (["VODAFONE", "VOD", "TELECEL"].includes(normalized)) return "Telecel";
  if (["AT", "AIRTELTIGO", "AIRTEL"].includes(normalized)) return "AT";
  return normalized;
}

function normalize(value: string) {
  return value.toUpperCase().replace(/[^A-Z0-9.]/g, "");
}

async function fetchProducts(provider: Provider): Promise<Product[]> {
  const bisdel = provider === "bisdel";
  const key = bisdel
    ? readSecret("TELCOGH_API_KEY") || readSecret("BISDEL_DB")
    : readSecret("JEHUCA_API_KEY");
  if (!key) throw new Error("Provider configuration missing");
  const response = await fetch(
    bisdel ? "https://telcogh.com/api/v1/products" : `${api}/packages`,
    {
      headers: bisdel
        ? { Authorization: `Bearer ${key}` }
        : { "X-API-Key": key },
      signal: AbortSignal.timeout(10_000),
    },
  );
  const data = await response.json();
  const products = bisdel
    ? data?.data?.products ?? data?.data ?? data?.products
    : data?.payload;
  if (!response.ok || !Array.isArray(products)) {
    throw new Error("Provider catalog could not be read");
  }
  return products.map((row: Data) => {
    const volume = String(
      row.package_size ?? row.data_volume ?? row.size ?? "",
    );
    return {
      id: String(row.product_id ?? row.id ?? ""),
      network: String(row.network ?? "").trim().toUpperCase(),
      type: String(bisdel ? row.name || volume : row.type ?? "").trim(),
      size: bisdel
        ? Number(volume.match(/(\d+(?:\.\d+)?)\s*GB/i)?.[1] ?? 0)
        : Number(row.size),
      cost: bisdel
        ? Math.round(Number(row.api_price ?? row.price) * 100)
        : Number(row.price),
    };
  }).filter((row: Product) =>
    row.id && row.type && Number.isFinite(row.size) && row.size > 0 &&
    Number.isFinite(row.cost) && row.cost > 0
  );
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
  const separator = quote.catalog_key?.indexOf(":") ?? -1;
  const provider = separator > 0
    ? quote.catalog_key!.slice(0, separator)
    : quote.provider;
  if (provider !== "jehuca" && provider !== "bisdel") return null;
  const [settings] = await database<
    { jehuca_enabled: boolean; bisdel_enabled: boolean }[]
  >(
    "data_provider_settings?select=jehuca_enabled,bisdel_enabled&id=eq.true",
  );
  if (
    !(provider === "jehuca"
      ? settings?.jehuca_enabled
      : settings?.bisdel_enabled)
  ) return null;

  const products = (await providerProducts(provider)).filter((row) =>
    networkKey(row.network) === quote.network
  );
  const key = quote.catalog_key?.slice(separator + 1);
  const descriptor = normalize(quote.data_value ?? "");
  const matches = products.filter((product) => {
    if (separator > 0) return product.id === key;
    const size = `${product.size}GB`;
    return descriptor === normalize(product.id) ||
      descriptor === normalize(product.type) ||
      descriptor === normalize(`${product.type}-${size}`) ||
      (provider === "bisdel" && descriptor === size);
  });
  if (matches.length !== 1) return null;
  return { provider, ...matches[0] };
}

type DispatchOutcome = { orderId?: string; queued?: boolean };

async function dispatchBisdel(
  payment: Payment,
  key: string,
): Promise<DispatchOutcome> {
  const pkg = payment.package;
  const network = pkg.network.trim().toUpperCase().replace(/^MTN.*$/, "MTN")
    .replace(/^(VODAFONE|VOD)$/, "TELECEL").replace(
      /^(AT|AIRTEL[ -]?TIGO)$/,
      "AIRTELTIGO",
    );
  const recipient = payment.phone.replace(/\s+/g, "").replace(
    /^\+?233(?=\d{9}$)/,
    "0",
  );
  const headers = {
    Authorization: `Bearer ${key}`,
    Accept: "application/json",
  };
  const body = JSON.stringify({
    network,
    recipient,
    package_size: `${pkg.size}GB`,
  });

  // Keep both attempts inside the original payment claim. Never replay a timeout.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const response = await fetch("https://telcogh.com/api/v1/data", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => null);
    const ref = [data?.data, data?.payload, data?.order, data]
      .flatMap((
        entry,
      ) => [entry?.order_id, entry?.reference, entry?.order_reference])
      .find((value) =>
        (typeof value === "string" && value.trim()) || typeof value === "number"
      );
    if (response.ok && data?.status === "success") {
      const accepted = data.data?.order_id ?? data.data?.reference ??
        data.data?.order_reference;
      return typeof accepted === "number" ||
          (typeof accepted === "string" && accepted.trim())
        ? { orderId: String(accepted).trim() }
        : {};
    }

    const code = String(data?.code ?? "").slice(0, 64);
    console.warn("Storefront Bisdel response", {
      reference: payment.reference,
      attempt,
      http: response.status,
      code,
      message: String(data?.message ?? "").replace(/\d{9,}/g, "[redacted]")
        .slice(0, 180),
    });
    if (
      ref != null || data?.success === true || data?.data?.success === true ||
      response.status >= 500 || [408, 409].includes(response.status)
    ) return {};
    if (code === "LOW_FLOAT_PAUSED") return { queued: true };
    if (data?.status !== "error") return {};
    if (
      attempt === 2 || response.status !== 402 || code !== "INSUFFICIENT_FUNDS"
    ) {
      return { queued: true };
    }

    const wallet = await fetch("https://telcogh.com/api/v1/balance", {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    const info = wallet?.ok ? await wallet.json().catch(() => null) : null;
    const balance = Number(info?.data?.wallet_balance ?? info?.balance);
    const available = Math.round(balance * 100);
    if (
      info?.status !== "success" ||
      (info.currency && info.currency !== "GHS") ||
      !Number.isSafeInteger(available) || !Number.isSafeInteger(pkg.cost) ||
      pkg.cost <= 0 || available < pkg.cost
    ) return { queued: true };
    console.info(
      "Bisdel balance covers declined storefront order. Retrying once.",
      payment.reference,
    );
  }
  return { queued: true };
}

async function dispatch(payment: Payment): Promise<DispatchOutcome> {
  const pkg = payment.package;
  const bisdel = pkg.provider === "bisdel";
  const key = bisdel
    ? readSecret("TELCOGH_API_KEY") || readSecret("BISDEL_DB")
    : readSecret("JEHUCA_API_KEY");
  if (!key) return { queued: true };

  if (bisdel) return dispatchBisdel(payment, key);
  {
    const response = await fetch(
      "https://backend.jehucale-business.com/api/balance",
      {
        headers: { "X-API-Key": key, Accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      },
    ).catch(() => null);
    const data = response?.ok ? await response.json().catch(() => null) : null;
    const candidates = [
      data?.balance,
      data?.available_balance,
      data?.wallet_balance,
      data?.data?.balance,
      data?.data?.wallet_balance,
      data?.data?.data?.balance,
      data?.data?.data?.wallet_balance,
      data?.payload?.balance,
    ];
    const balance = candidates.filter((value) =>
      typeof value === "number" ||
      (typeof value === "string" && value.trim())
    ).map(Number).find(Number.isFinite);
    if (balance === undefined || balance < pkg.cost / 100) {
      return { queued: true };
    }
  }

  const normalized = pkg.type.trim().toUpperCase();
  const type = normalized.includes("BIG TIME")
    ? "BIG TIME"
    : normalized.includes("ISHARE")
    ? "ISHARE"
    : normalized.split(/[(-]/)[0].trim();
  const body = {
    packages: [{
      packageId: pkg.id,
      size: Math.round(pkg.size * 1000),
      network: pkg.network,
      type,
      phone: payment.phone,
    }],
  };

  const response = await fetch(
    "https://backend.jehucale-business.com/api/orders",
    {
      method: "POST",
      headers: {
        "X-API-Key": key,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const data = await response.json().catch(() => null);
  const jehucaOrder = Array.isArray(data?.payload)
    ? data.payload[0]
    : data?.payload;
  const orderId = jehucaOrder?.orderId ?? data?.orderId ?? jehucaOrder?.id;
  if (jehucaBalanceRejected(data)) return { queued: true };
  const declined = ["failed", "rejected"].includes(
    String(
      jehucaOrder?.packages?.[0]?.status ?? jehucaOrder?.status ?? data?.status,
    ).trim().toLowerCase(),
  );
  if (declined || !response.ok || data?.status !== true) {
    console.warn(
      "Storefront provider did not confirm acceptance:",
      payment.reference,
      pkg.provider,
      response.status,
    );
    // A missing acknowledgement alone cannot rule out an accepted purchase.
    const rejected = declined || data?.status === false;
    return {
      queued: rejected && response.status < 500 &&
        ![408, 409].includes(response.status) &&
        !String(orderId ?? "").trim(),
    };
  }

  return typeof orderId === "number" ||
      (typeof orderId === "string" && orderId.trim())
    ? { orderId: String(orderId) }
    : {};
}

function jehucaBalanceRejected(data: Record<string, unknown> | null): boolean {
  return String(data?.statusCode) === "404" &&
    /^Insufficient balance and overdraft limit exceeded\./i.test(
      String(data?.message),
    ) &&
    Object.keys(data ?? {}).every((field) =>
      ["message", "error", "statusCode"].includes(field)
    );
}

type Payment = {
  reference: string;
  phone: string;
  package: Product & { provider: Provider };
};
type Intent = {
  id: string;
  actor: string | null;
  kind: string;
  amount: number;
  payload: Record<string, any>;
  details: Record<string, any>;
  reference: string | null;
  status: string;
  sandbox: boolean;
  created_at: string;
  updated_at?: string;
};
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization,apikey,x-client-info,content-type",
  "Cache-Control": "no-store",
};
const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers });
function requireInput(ok: unknown, message = "Invalid request"): asserts ok {
  if (!ok) throw reply({ error: message }, 400);
}
const service = () => readSecret("SUPABASE_SERVICE_ROLE_KEY");
async function database<T>(
  path: string,
  input?: unknown,
  method = input ? "POST" : "GET",
): Promise<T> {
  const res = await fetch(readSecret("SUPABASE_URL") + "/rest/v1/" + path, {
    method,
    headers: {
      apikey: service(),
      Authorization: "Bearer " + service(),
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    if (res.status === 429) {
      throw reply({
        error:
          "Too many attempts. Wait 10 minutes before starting another request.",
      }, 429);
    }
    console.error(
      "Telco database",
      path.split("?")[0],
      res.status,
      (await res.json().catch(() => null))?.code,
    );
    throw Error("Database unavailable");
  }
  return res.status === 204 ? undefined as T : res.json();
}
function providerKey(sandbox: boolean) {
  const key = readSecret(sandbox ? "TEST_TELCOPAY_KEY" : "TELCOPAY_KEY");
  if (!key.startsWith(sandbox ? "tpk_test_" : "tpk_live_")) {
    throw Error("Missing Telco Pay key");
  }
  return key;
}
async function provider(
  sandbox: boolean,
  route: string,
  body?: unknown,
  id?: string,
) {
  const key = providerKey(sandbox);
  const res = await fetch(
    "https://telco-pay.com/api/v1/index.php?route=" + route,
    {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        ...(id ? { "Idempotency-Key": "mysti-" + id } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    },
  );
  const response = await res.json();
  if (!res.ok || response?.success === false || !response?.data) {
    if (
      route === "collections" && res.status === 422 &&
      /duplicate entry/i.test(String(response?.message))
    ) {
      throw reply({
        error:
          "Telco Pay already received this request. Do not pay again. Contact support with the request ID.",
      }, 409);
    }
    throw Error("Provider unavailable");
  }
  return response.data;
}
export async function signed(raw: string, header: string, secret: string) {
  const parts = Object.fromEntries(
    header.split(",").map((x) => x.trim().split("=")),
  );
  if (
    !secret || !/^\d{10}$/.test(parts.t) ||
    Math.abs(Date.now() / 1000 - Number(parts.t)) > 300 ||
    !/^[a-f0-9]{64}$/i.test(parts.v1)
  ) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    "HMAC",
    key,
    Uint8Array.from(parts.v1.match(/../g)!.map((x: string) => parseInt(x, 16))),
    enc.encode(parts.t + "." + raw),
  );
}
const mobile = (v: unknown) => typeof v === "string" && /^0[235]\d{8}$/.test(v);
const MIN_COLLECTION_PESEWAS = 100;
function cents(v: unknown) {
  requireInput(
    /^\d{1,7}(\.\d{1,2})?$/.test(String(v)),
    "Enter a valid GHS amount",
  );
  return Math.round(Number(v) * 100);
}
async function identity(req: Request) {
  const res = await fetch(readSecret("SUPABASE_URL") + "/auth/v1/user", {
    headers: {
      apikey: service(),
      Authorization: req.headers.get("Authorization") || "",
    },
  });
  if (!res.ok) throw reply({ error: "Sign in again" }, 401);
  const user = await res.json();
  const [profile] = await database<
    { role: string; super_agent_id: string | null }[]
  >("user_profiles?select=role,super_agent_id&id=eq." + user.id);
  requireInput(profile?.role, "Account unavailable");
  return {
    id: user.id as string,
    email: user.email,
    role: profile.role.toLowerCase().replace(/[ _-]/g, ""),
    owner: profile.super_agent_id,
  };
}
async function requireCollectionAccess(
  kind: string,
  payer: Awaited<ReturnType<typeof identity>> | null,
  intent?: Intent,
) {
  if (kind === "payout") return;
  const owner = payer?.role === "superagent" ? payer.id : payer?.owner;
  const eligible = kind === "store"
    ? !payer
    : kind === "data"
    ? payer?.role === "normaluser"
    : kind === "wallet" && owner &&
      ["superagent", "subagent"].includes(payer?.role ?? "") &&
      (!intent || intent.details.owner === owner &&
          intent.details.role ===
            (payer?.role === "superagent" ? "super_agent" : "sub_agent"));
  const methods = eligible && await database<{ telcopay: boolean }>(
    "rpc/payment_gateways_for",
    { p_user: payer?.id ?? null },
  );
  if (!methods || methods.telcopay !== true) {
    throw reply({ error: "Payment method unavailable" }, 403);
  }
}
async function prepare(req: Request, b: Record<string, any>, sandbox: boolean) {
  const { kind, network, account, bankCode } = b;
  requireInput(["wallet", "data", "store", "payout"].includes(kind));
  const u = kind === "store" ? null : await identity(req);
  await requireCollectionAccess(kind, u);
  providerKey(sandbox);
  const bank = kind === "payout" && network === "bank";
  requireInput(
    typeof account === "string" &&
      (bank
        ? /^\d{5,24}$/.test(account) && typeof bankCode === "string" &&
          /^\d{2,12}$/.test(bankCode)
        : mobile(account) && ["mtn", "telecel", "at"].includes(network)),
    "Check account and network",
  );
  const id = crypto.randomUUID();
  const details: Record<string, any> = {};
  let amount = 0;
  let name = String(b.name || "").trim();
  if (kind !== "payout") {
    requireInput(
      typeof b.name === "string" && name.length >= 2 && name.length <= 120,
      "Enter the wallet holder's name",
    );
  }
  if (kind === "payout") {
    requireInput(
      u?.role === "admin" &&
        readSecret(sandbox ? "TEST_TELCOPAY_PAYOUTS" : "TELCOPAY_PAYOUTS") ===
          "enabled",
      "Payouts unavailable",
    );
    amount = cents(b.amount);
    requireInput(amount > 0);
    const result = await provider(sandbox, "account-name", {
      type: bank ? "bank" : "momo",
      account_number: account,
      ...(bank ? { bank_code: bankCode } : { network }),
    });
    name = result.account_name ?? result.name;
  } else if (kind === "store") {
    const { offer, phone, email, price, charge } = b;
    requireInput(
      uuid.test(offer) && slug.test(b.slug) && mobile(phone) &&
        typeof email === "string" && email.length <= 254 &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),
    );
    const [quote] = await database<Quote[]>(
      `mysti_store_payment_catalog?slug=eq.${b.slug}&id=eq.${offer}`,
    );
    requireInput(
      quote && quote.price_pesewas === price && Number.isInteger(charge) &&
        charge >= 0,
      "Refresh the store price",
    );
    requireInput(
      price + charge >= MIN_COLLECTION_PESEWAS,
      "Minimum Telco Pay payment is GHS 1",
    );
    const product = await resolvePackage(quote);
    requireInput(product && price >= product.cost, "Bundle unavailable");
    const orderId = crypto.randomUUID();
    details.storeRef = "mysti-stf-" + (sandbox ? "test-" : "live-") + orderId;
    const result = await database("rpc/mysti_store_reserve_charged_payment", {
      p_slug: b.slug,
      p_offer_id: offer,
      p_price: price,
      p_phone: phone,
      p_request_id: orderId,
      p_network: quote.network,
      p_bundle: quote.bundle,
      p_email: email.toLowerCase(),
      p_reference: details.storeRef,
      p_is_test: sandbox,
      p_package: product,
      p_expected_charge: charge,
    });
    requireInput(result === "accepted", "Refresh the offer and try again");
    amount = price + charge;
  } else {
    const [rates] = await database<Record<string, number>[]>(
      "payment_charge_settings?order=updated_at.desc&limit=1",
    );
    if (kind === "wallet") {
      requireInput(
        u &&
          (u.role === "superagent" ||
            (["agent", "subagent"].includes(u.role) && u.owner)),
        "Wallet unavailable",
      );
      details.net = cents(b.amount);
      requireInput(
        details.net >= MIN_COLLECTION_PESEWAS && details.net <= 500000,
        "Top up GHS 1 to 5,000",
      );
      details.owner = u.role === "superagent" ? u.id : u.owner;
      details.role = u.role === "superagent" ? "super_agent" : "sub_agent";
      details.percent = Number(rates?.wallet_topup_percent ?? 1.95);
    } else {
      requireInput(
        u && ["normaluser", "user"].includes(u.role) && mobile(b.phone) &&
          (/^\d+$/.test(b.pricing) || uuid.test(b.pricing)),
        "Check recipient and customer account",
      );
      const [row] = await database<Record<string, any>[]>(
        "normal_user_package_pricing?is_active=eq.true&id=eq." + b.pricing,
      );
      requireInput(
        row && String(row.package_id) === b.product &&
          row.provider === b.provider,
        "Refresh bundle prices",
      );
      const product = await resolvePackage({
        id: "",
        network: networkKey(row.network),
        bundle: "",
        price_pesewas: 0,
        provider: row.provider,
        catalog_key: row.provider + ":" + row.package_id,
        data_value: null,
      });
      const net = cents(row.base_price);
      requireInput(product && net >= product.cost, "Bundle unavailable");
      Object.assign(details, {
        net,
        product,
        phone: b.phone,
        self: b.self === true,
        email: u.email,
        name: u.email?.split("@")[0] || "Customer",
        title: product.type + " " + product.size + "GB",
        percent: Number(rates?.normal_user_percent ?? 1.95),
      });
    }
    amount = details.net +
      cents((details.net * details.percent / 10000).toFixed(2));
    requireInput(
      amount >= MIN_COLLECTION_PESEWAS,
      "Minimum Telco Pay payment is GHS 1",
    );
  }
  requireInput(
    typeof name === "string" && name.trim().length >= 2 && name.length <= 120,
    "Account name required",
  );
  const payload = {
    amount: amount / 100,
    narration: "Mysti " + kind + " " + id,
    ...(kind === "payout"
      ? {
        recipient_name: name,
        ...(bank
          ? {
            channel: "bank_transfer",
            recipient_bank_code: bankCode,
            recipient_account_number: account,
          }
          : { channel: "mobile_money", network, recipient_msisdn: account }),
      }
      : { customer_name: name, customer_msisdn: account, network }),
  };
  await database("telcopay_intents", {
    id,
    actor: u?.id ?? null,
    amount,
    details,
    payload,
    kind,
    sandbox,
  });
  return reply({
    id,
    name,
    amount: amount / 100,
    sandbox,
    status: "review",
    account,
    network,
    bankCode: bank ? bankCode : undefined,
    recipient: details.phone ?? (kind === "store" ? b.phone : undefined),
  });
}
async function deliver(result: { store?: Payment; order?: number }, t: Intent) {
  if (t.sandbox) return;
  if (result.order) {
    const endpoint = t.details.product.provider === "bisdel"
      ? "bisdel-order"
      : "dispatch-order";
    const response = await fetch(
      readSecret("SUPABASE_URL") + "/functions/v1/" + endpoint,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + service(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ order_id: result.order, order_type: "regular" }),
        signal: AbortSignal.timeout(30000),
      },
    );
    if (!response.ok) throw Error("Dispatch failed");
  }
  const payment = result.store;
  if (!payment) return;
  const params = {
    p_channel: "mysti_store_payments",
    p_key: payment.reference,
  };
  const known = await database<boolean>("rpc/mysti_known_recipient", {
    p_phone: payment.phone,
  }).catch(() => null);
  let outcome: DispatchOutcome = {};
  if (known === null) outcome.queued = true;
  else if (known === false) {
    await database("rpc/mysti_hold_new_recipient", params);
  } else if (known === true) {
    outcome = await dispatch(payment).catch(() => ({}));
  }
  if (outcome.orderId) {
    await database("rpc/mysti_dispatch_receipt", {
      ...params,
      p_ref: outcome.orderId,
    }).catch(() => console.warn("Receipt unavailable", t.id));
  }
  if (outcome.queued) {
    await database("rpc/mysti_store_queue_payment", {
      p_reference: payment.reference,
    });
  } else {
    await database("rpc/mysti_store_finish_payment", {
      p_reference: payment.reference,
      p_provider_order_id: outcome.orderId ?? null,
    });
  }
}
// Keep the settlement RPC's existing failure state. Only the display reason
// distinguishes a cancelled collection from other terminal failures.
export function collectionFailure(data: Record<string, unknown>) {
  const status = String(data.status).trim().toLowerCase();
  if (
    !["failed", "cancelled", "canceled", "declined", "rejected", "expired"]
      .includes(status)
  ) return undefined;
  const reason = status === "failed"
    ? String(
      data.failure_reason || data.reason || data.status_reason ||
        data.message || "",
    ).toLowerCase().replace(/[_-]+/g, " ").trim()
    : status;
  if (
    /^(?:(?:transaction|payment|request|customer|user|payer) )?cancel{1,2}ed(?: by (?:the )?(?:customer|user|payer))?[.!]?$/
      .test(reason)
  ) return "cancelled";
  if (/\b(declined|rejected)\b/.test(reason)) return "declined";
  if (/\bexpired\b/.test(reason)) return "expired";
  return undefined;
}
export function checkedStatus(t: Intent, data: Record<string, any>) {
  const status = t.kind !== "payout" && collectionFailure(data)
    ? "failed"
    : data.status;
  if (
    !t.reference || data.reference !== t.reference || data.currency !== "GHS" ||
    (data.type &&
      data.type !== (t.kind === "payout" ? "disbursement" : "collection")) ||
    !["pending", "successful", "failed", "reversed"].includes(status)
  ) throw Error("Unverified response");
  // Neither pending nor failed can release funds or trigger delivery.
  // The provider may report a different amount before settlement.
  if (status === "pending" || status === "failed") return status;
  const gross = cents(data.amount);
  // Some merchants pass Telco Pay's fee to the payer. Bind the extra
  // amount to the provider's own verified fee, never a client estimate.
  if (
    gross !== t.amount && !(t.kind !== "payout" && data.type === "collection" &&
      gross > t.amount && data.fee != null &&
      gross - cents(data.fee) === t.amount)
  ) {
    throw Error("Unverified amount");
  }
  return data.status;
}
async function reconcile(t: Intent, webhook: boolean) {
  if (t.status !== "pending") {
    return reply({
      status: t.status,
      reference: t.reference,
      failureReason: t.details.failureReason,
    });
  }
  const data = await provider(
    t.sandbox,
    "status&reference=" + encodeURIComponent(t.reference!),
  );
  let status;
  try {
    status = checkedStatus(t, data);
  } catch {
    console.warn("Telco status verification failed", {
      referenceMatches: data.reference === t.reference,
      currencyMatches: data.currency === "GHS",
      amountMatches: Math.round(Number(data.amount) * 100) === t.amount,
    });
    return reply({
      error:
        "Payment details could not be verified. Keep this reference and contact support before paying again.",
    }, 409);
  }
  if (status === "pending") {
    return reply({
      status,
      reference: t.reference,
      pendingSince: t.updated_at || t.created_at,
    }, webhook ? 503 : 200);
  }
  const fee = status === "failed" || data.fee == null ? null : cents(data.fee);
  const result = await database<
    { order?: number; store?: Payment; status: string }
  >("rpc/telcopay_finish", {
    p_id: t.id,
    p_reference: t.reference,
    p_status: status,
    p_fee: fee,
  });
  try {
    if (result.status === "successful") await deliver(result, t);
  } catch {
    console.error("Review paid order", t.id);
  }
  const failureReason = result.status === "failed" && t.kind !== "payout"
    ? collectionFailure(data)
    : undefined;
  if (failureReason) {
    await database("telcopay_intents?id=eq." + t.id + "&status=eq.failed", {
      details: { ...t.details, failureReason },
    }, "PATCH")
      .catch(() => console.warn("Telco failure reason unavailable", t.id));
  }
  return reply({
    status: result.status,
    reference: t.reference,
    failureReason,
  });
}
export async function handle(req: Request) {
  if (req.method === "OPTIONS") return new Response(null, { headers });
  if (req.method !== "POST") return reply({}, 405);
  try {
    const path = new URL(req.url).pathname.split("/").filter(Boolean).at(-1);
    requireInput(path === "telcopay-test" || path === "telcopay");
    const sandbox = path === "telcopay-test";
    const raw = await req.text();
    requireInput(raw.length <= 65536);
    const signature = req.headers.get("x-telcopay-signature");
    if (
      signature !== null &&
      !await signed(
        raw,
        signature,
        readSecret(
          sandbox ? "TEST_TELCOPAY_WEBHOOK_SECRET" : "TELCOPAY_WEBHOOK_SECRET",
        ),
      )
    ) return reply({}, 401);
    const b = JSON.parse(raw);
    requireInput(b && typeof b === "object" && !Array.isArray(b));
    const table = "telcopay_intents?sandbox=eq." + sandbox;
    if (signature !== null) {
      if (
        !/^(collection|disbursement)\.(successful|failed|cancelled|canceled|declined|rejected|expired)$/
          .test(b.event)
      ) {
        return reply({});
      }
      const ref = b.data?.reference ?? b.reference;
      requireInput(typeof ref === "string" && /^[\w-]{4,120}$/.test(ref));
      const [t] = await database<Intent[]>(table + "&reference=eq." + ref);
      if (!t) return reply({}, 503);
      return reconcile(t, true).catch(() => reply({}, 503));
    }
    if (b.kind === "store") {
      const token = readSecret("TELCOPAY_STOREFRONT_TOKEN");
      requireInput(token && req.headers.get("x-store-token") === token);
    }
    if (b.action === "prepare") return await prepare(req, b, sandbox);
    requireInput(uuid.test(b.id) && ["confirm", "status"].includes(b.action));
    const filter = table + "&id=eq." + b.id;
    let [t] = await database<Intent[]>(filter);
    requireInput(t && t.kind === b.kind);
    const u = t.actor ? await identity(req) : null;
    if (u) {
      requireInput(
        t.actor === u.id &&
          (t.kind !== "payout" ||
            (u.role === "admin" &&
              readSecret(
                  sandbox ? "TEST_TELCOPAY_PAYOUTS" : "TELCOPAY_PAYOUTS",
                ) === "enabled")),
        "Access denied",
      );
    }
    if (b.action === "confirm" && ["review", "sending"].includes(t.status)) {
      await requireCollectionAccess(t.kind, u, t);
      if (Date.now() - Date.parse(t.created_at) >= 600000) {
        if (t.status === "review") return reply({ status: "expired" });
        return reply({
          error:
            "Outcome unknown. Contact support with this request ID before retrying.",
        }, 409);
      }
      if (t.status === "review") {
        const [claimed] = await database<Intent[]>(
          filter + "&status=eq.review",
          { status: "sending", updated_at: new Date() },
          "PATCH",
        );
        if (!claimed) return reply({ status: "sending" });
        t = claimed;
      }
      const result = await provider(
        sandbox,
        t.kind === "payout" ? "disbursements" : "collections",
        t.payload,
        t.id,
      );
      if (
        typeof result.reference !== "string" ||
        !/^[\w-]{4,120}$/.test(result.reference)
      ) throw Error("No reference");
      const [pending] = await database<Intent[]>(
        filter + "&status=eq.sending",
        {
          status: "pending",
          reference: result.reference,
          updated_at: new Date(),
        },
        "PATCH",
      );
      return reply({
        status: "pending",
        providerTotal: result.amount != null && Number(result.amount) > 0
          ? Number(result.amount)
          : undefined,
        reference: pending?.reference ?? result.reference,
      });
    }
    return await reconcile(t, false);
  } catch (error) {
    if (error instanceof Response) return error;
    if (error instanceof SyntaxError) {
      return reply({ error: "Invalid response or request" }, 400);
    }
    console.error(
      "Telco Pay",
      error instanceof Error ? error.name : "Unavailable",
    );
    return reply({
      error:
        "Telco Pay unavailable. Check the same request again before starting another.",
    }, 503);
  }
}
if (import.meta.main) Deno.serve(handle);
