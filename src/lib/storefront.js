import { supabase } from "./supabase";
import { loadSubAgentPackages } from "../services/superAgentService";
import { normalizeName, providerOf } from "./superAgentPricing";

export const orderPageSize = 20;
export const pesewasToCedis = (price) => (price / 100).toFixed(2);
export const storeContacts = [
  { key: "whatsapp", label: "WhatsApp number", placeholder: "+233 24 123 4567", keyboardType: "phone-pad" },
  { key: "facebook_url", label: "Facebook", placeholder: "https://facebook.com/your-store" },
  { key: "instagram_url", label: "Instagram", placeholder: "https://instagram.com/your-store" },
  { key: "tiktok_url", label: "TikTok", placeholder: "https://tiktok.com/@your-store" },
  { key: "telegram_url", label: "Telegram", placeholder: "https://t.me/your-store" },
  { key: "website_url", label: "Website", placeholder: "https://example.com" },
  { key: "contact_email", label: "Email", placeholder: "shop@example.com", keyboardType: "email-address" },
];
const contactKeys = storeContacts.map(({ key }) => key);
const storeFields = ["name", "slug", "published", "selected_tier_id", "selected_super_tier_id", "deleted_at",
  "template", "theme", "accent_color", "store_icon", "welcome_text", "image_url", ...contactKeys].join(",");

export const storeTemplates = [
  { key: "grid", label: "Grid", summary: "Classic catalog" },
  { key: "list", label: "List", summary: "Full-width rows" },
  { key: "showcase", label: "Showcase", summary: "Centered hero" },
  { key: "split", label: "Split", summary: "Photo beside title" },
  { key: "cover", label: "Cover", summary: "Full-width cover" },
  { key: "networks", label: "Networks", summary: "Grouped by carrier" },
  { key: "sidebar", label: "Sidebar", summary: "Side shop profile" },
  { key: "tiles", label: "Tiles", summary: "Image-led tiles" },
  { key: "editorial", label: "Editorial", summary: "Masthead and lead card" },
  { key: "compact", label: "Compact", summary: "Dense catalog" },
];
export const storeThemes = [{ key: "light", label: "Light" }, { key: "dark", label: "Dark" }];
export const storeIcons = [
  { key: "store", label: "Store", symbol: "🏪" },
  { key: "signal", label: "Signal", symbol: "📶" },
  { key: "bolt", label: "Bolt", symbol: "⚡" },
  { key: "globe", label: "Globe", symbol: "🌐" },
  { key: "star", label: "Star", symbol: "⭐" },
  { key: "gem", label: "Gem", symbol: "💎" },
];
export const storeColors = [
  { label: "Violet", value: "#4933BC" }, { label: "Teal", value: "#007367" },
  { label: "Blue", value: "#2159B6" }, { label: "Rose", value: "#A62F62" },
  { label: "Orange", value: "#A74611" }, { label: "Graphite", value: "#333D52" },
];
export const defaultBranding = {
  template: "grid", theme: "light", accent_color: storeColors[0].value, store_icon: "store", welcome_text: "",
  image_url: "", ...Object.fromEntries(contactKeys.map((key) => [key, ""])),
};
export const isStoreColor = (color) => /^#[0-9a-f]{6}$/i.test(color);

export function safeStoreUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

function contactValues(draft) {
  const values = {};
  for (const { key, label } of storeContacts) {
    const raw = draft[key].trim();
    if (key === "whatsapp") {
      const digits = raw.replace(/[+\s()-]/g, "").replace(/^0([235]\d{8})$/, "233$1");
      if (raw && !/^[1-9]\d{7,14}$/.test(digits)) throw new Error("Enter a valid WhatsApp phone number.");
      values[key] = digits;
    } else if (key === "contact_email") {
      if (raw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) throw new Error("Enter a valid contact email.");
      values[key] = raw;
    } else {
      values[key] = safeStoreUrl(raw);
      if (raw && (!values[key] || values[key].length > 500)) throw new Error(`Enter a valid HTTPS link for ${label}.`);
    }
  }
  return values;
}

export function selectedStoreTier(store) {
  if (store?.selected_super_tier_id != null) return `super:${store.selected_super_tier_id}`;
  return store?.selected_tier_id ?? "";
}

export function storeLink(slug) {
  return `https://mystistorefront.vercel.app/store/${encodeURIComponent(slug)}`;
}

function checked({ data, error }) {
  if (error) throw error;
  return data;
}

const packagePriceFields = "id,catalog_key,network,bundle,price_pesewas,active";

export async function loadStorefront(ownerId, packagePricing) {
  const [storeResult, pricingResult] = await Promise.all([
    supabase.from("mysti_stores").select(storeFields).eq("owner_id", ownerId).maybeSingle(),
    packagePricing
      ? supabase.from("mysti_store_package_prices").select(packagePriceFields)
          .eq("owner_id", ownerId).order("network").order("bundle").order("id")
      : supabase.from("mysti_store_tier_choices").select("tier_key,name").eq("owner_id", ownerId).order("name"),
  ]);
  return {
    store: checked(storeResult),
    items: packagePricing ? checked(pricingResult) : [],
    choices: packagePricing ? [] : checked(pricingResult),
  };
}

export async function loadStoreOrders(ownerId, page) {
  const first = page * orderPageSize;
  const orders = checked(await supabase.from("mysti_store_orders")
    .select("*")
    .eq("owner_id", ownerId).order("created_at", { ascending: false }).order("id")
    .range(first, first + orderPageSize));
  if (!orders.length) return orders;
  const credits = checked(await supabase.from("mysti_store_commissions")
    .select("*")
    .eq("seller_id", ownerId).in("order_id", orders.map((order) => order.id)));
  const byOrder = new Map(credits.map((credit) => [credit.order_id, credit]));
  return orders.map((order) => {
    const credit = byOrder.get(order.id);
    return {
      ...order,
      commission_pesewas: credit?.amount_pesewas ?? null,
      commission_reversed: Boolean(credit?.reversed_at),
    };
  });
}

export const commissionWithdrawalReference = (id) => `COM-${id}`;

export async function loadCommissionWallet(ownerId) {
  const [wallet, requests, transfers] = await Promise.all([
    supabase.rpc("mysti_store_commission_wallet").single(),
    supabase.from("mysti_store_withdrawals")
      .select("id,amount_pesewas,status,created_at,payout_reference")
      .eq("seller_id", ownerId).order("created_at", { ascending: false }).limit(20),
    supabase.from("mysti_store_commission_transfers")
      .select("request_key,amount_pesewas,created_at")
      .eq("seller_id", ownerId).order("created_at", { ascending: false }).limit(20),
  ]);
  return { ...checked(wallet), requests: checked(requests), transfers: checked(transfers) };
}

export async function transferCommission(amount, requestKey) {
  return checked(await supabase.rpc("mysti_store_transfer_commission", {
    p_amount: amount, p_request_key: requestKey,
  }));
}

export async function requestCommissionWithdrawal({ amount, phone, network, name, requestKey }) {
  return checked(await supabase.rpc("mysti_store_request_withdrawal", {
    p_amount: amount, p_phone: phone, p_network: network, p_name: name, p_request_key: requestKey,
  }));
}

export async function saveStorefront(ownerId, draft, exists) {
  const name = draft.name.trim();
  const slug = draft.slug.trim().toLowerCase();
  if (name.length < 2 || name.length > 80 || slug.length < 3 || slug.length > 48 ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new Error("Enter a store name and a 3–48 character link name using letters, numbers and hyphens.");
  }

  const accent_color = draft.accent_color.trim().toUpperCase();
  if (!isStoreColor(accent_color)) throw new Error("Enter a six-digit hex color, such as #4933BC.");
  const image_url = safeStoreUrl(draft.image_url.trim());
  if (draft.image_url.trim() && (!image_url || image_url.length > 500)) throw new Error("Enter a valid HTTPS image URL.");
  const values = {
    name, slug, published: draft.published, accent_color,
    template: draft.template, theme: draft.theme, store_icon: draft.store_icon,
    welcome_text: draft.welcome_text.trim(), image_url, ...contactValues(draft),
  };
  const stores = supabase.from("mysti_stores");
  const query = exists
    ? stores.update(values).eq("owner_id", ownerId).is("deleted_at", null)
    : stores.insert({ ...values, owner_id: ownerId });
  return checked(await query.select(storeFields).single());
}

export async function saveStoreTierSelection(ownerId, key) {
  if (!key) throw new Error("Select a pricing tier.");
  const existing = /^super:(\d+)$/.exec(key);
  return checked(await supabase.from("mysti_stores").update({
    selected_tier_id: existing ? null : key,
    selected_super_tier_id: existing?.[1] ?? null,
  }).eq("owner_id", ownerId).is("deleted_at", null).select(storeFields).single());
}

export async function deleteStorefront(ownerId) {
  const deleted = checked(await supabase.from("mysti_stores").delete()
    .eq("owner_id", ownerId).select("owner_id").maybeSingle());
  if (!deleted) throw new Error("The storefront changed. Reopen this screen and try again.");
}

export async function savePackagePrice(ownerId, draft) {
  const price = draft.price.trim();
  const [whole, fraction = ""] = price.split(".");
  const price_pesewas = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(price) || price_pesewas < 1 || price_pesewas > 10000000) {
    throw new Error("Enter a price between GH₵0.01 and GH₵100,000.");
  }
  if (!draft.id && !draft.package) throw new Error("Select an assigned package.");
  const table = supabase.from("mysti_store_package_prices");
  const values = { price_pesewas, active: draft.active };
  const query = draft.id
    ? table.update(values).eq("id", draft.id).eq("owner_id", ownerId)
    : table.insert({ ...values, ...draft.package, owner_id: ownerId });
  return checked(await query.select(packagePriceFields).single());
}

const catalogNetworks = {
  MTN: "MTN", TELECEL: "Telecel", VOD: "Telecel", VODAFONE: "Telecel",
  AT: "AT", AIRTELTIGO: "AT",
};

export async function loadStorefrontAssignedPackages(superAgentId) {
  if (!superAgentId) return { packages: [], tier: null };

  const { user } = checked(await supabase.auth.getUser());
  if (!user) throw new Error("Sign in to see your assigned packages.");
  const result = await loadSubAgentPackages({ user, superAgentId, forceRefresh: true });
  if (result.error) throw new Error(result.error);
  if (result.super_agent_id !== superAgentId) throw new Error("Your super agent assignment changed. Refresh and try again.");

  const tier = result.agent_tier ?? null;
  const catalog = new Map();
  for (const pkg of result.offers) {
    if (normalizeName(pkg.tier_name) !== normalizeName(tier)) continue;
    const networkKey = String(pkg.network ?? "").toUpperCase().replace(/[^A-Z]/g, "");
    const network = catalogNetworks[networkKey];
    const catalog_key = `${providerOf(pkg)}:${pkg.package_id}`;
    const type = String(pkg.type ?? "").trim();
    const size = Number(pkg.size);
    const sizeLabel = size > 0 ? `${size} GB` : "";
    const bundle = sizeLabel && !type.replace(/\s/g, "").toUpperCase().includes(sizeLabel.replace(" ", ""))
      ? [sizeLabel, type].filter(Boolean).join(" · ")
      : type || sizeLabel;
    const tierPrice = Math.round(Number(pkg.price) * 100);
    if (network && pkg.package_id && bundle && bundle.length <= 60 && catalog_key.length <= 200 &&
        Number.isSafeInteger(tierPrice) && tierPrice > 0) {
      catalog.set(catalog_key, { package: { catalog_key, network, bundle }, tierPrice });
    }
  }
  return { packages: [...catalog.values()], tier };
}

export async function resolveStoreOrder(ownerId, id, status) {
  return checked(await supabase.from("mysti_store_orders").update({ status })
    .eq("id", id).eq("owner_id", ownerId).eq("status", "pending").select("id,status").maybeSingle());
}
