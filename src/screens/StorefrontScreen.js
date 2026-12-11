import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, DeviceEventEmitter, Image, Linking, Platform, Pressable, ScrollView, Share, StyleSheet, Switch, Text, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { Ionicons } from "@expo/vector-icons";
import { SafeAreaView } from "react-native-safe-area-context";
import { ConfirmDialog, Field, PrimaryButton, ScreenHeader, SecondaryButton, ThemedScreen } from "../components/ui";
import { useProfile } from "../contexts/ProfileContext";
import { useTheme } from "../contexts/ThemeContext";
import { useNotification } from "../contexts/NotificationContext";
import { useDockBottomPadding } from "../hooks/useDockBottomPadding";
import { PROVIDER_STATUS_SYNCED } from "../hooks/useProviderStatusSync";
import { copyToClipboard } from "../lib/clipboard";
import { getProviderDisplayName } from "../lib/providerDisplay";
import { formatOrderStatusLabel, resolveStorefrontOrderStatus } from "../lib/orderStatus";
import { refreshStorefrontOrderStatuses } from "../services/storefrontOrderStatus";
import { useOrderStatusDisplay } from "../services/orderStatusDisplay";
import {
  loadStorefront, loadStoreOrders, loadStorefrontAssignedPackages, orderPageSize, pesewasToCedis, resolveStoreOrder,
  commissionWithdrawalReference, loadCommissionWallet, requestCommissionWithdrawal, transferCommission,
  deleteStorefront, saveStorefront, saveStoreTierSelection, savePackagePrice, selectedStoreTier, storeLink,
  defaultBranding, isStoreColor, safeStoreUrl, storeColors, storeContacts, storeIcons, storeTemplates, storeThemes,
} from "../lib/storefront";

const emptyStore = { name: "", slug: "", published: false, ...defaultBranding };
const emptyItem = { price: "", active: true };
const pricingNetworks = ["All", "MTN", "Telecel", "AT"];
const pricingPageSize = 20;
const payoutNetworks = [
  { value: "mtn", label: "MTN MoMo" },
  { value: "telecel", label: "Telecel Cash" },
  { value: "airteltigo", label: "AT Money" },
];
const storeSections = {
  Store: "storefront-outline",
  Appearance: "color-palette-outline",
  Contacts: "chatbubbles-outline",
  Pricing: "pricetags-outline",
  Orders: "receipt-outline",
  Commission: "wallet-outline",
};
const statuses = {
  fulfilled: "Fulfilled", declined: "Declined",
};

function orderStatusLabel(order, rules) {
  const status = resolveStorefrontOrderStatus(order, rules);
  return statuses[status] ?? formatOrderStatusLabel(status);
}
const orderDate = new Intl.DateTimeFormat("en-GH", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Accra",
});

function Panel({ title, children, dataSet }) {
  const { c } = useTheme();
  return <View dataSet={dataSet} style={[styles.panel, { backgroundColor: c.surface, borderColor: c.hairline }]}>
    <Text dataSet={{ desktopSpan: "true" }} style={[styles.heading, { color: c.textPrimary }]}>{title}</Text>
    {children}
  </View>;
}

function Note({ children, selectable, error }) {
  const { c } = useTheme();
  return <Text
    accessibilityRole={error ? "alert" : undefined}
    selectable={selectable}
    style={{ color: error ? c.rose : c.textSecondary }}
  >{children}</Text>;
}

function StoreLinkButton({ label, icon, primary, onPress, disabled = false, loading = false }) {
  const { c } = useTheme();
  const color = primary ? "#F5FFF9" : c.textPrimary;

  return <Pressable accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ disabled, busy: loading }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [styles.linkButton, !primary && styles.secondaryLinkButton, {
      backgroundColor: primary ? "#215347" : c.surfaceSunken,
      borderColor: primary ? "#215347" : c.hairline,
      opacity: disabled && !loading ? 0.55 : pressed ? 0.75 : 1,
    }]}>
    {loading ? <ActivityIndicator size="small" color={color} />
      : <Ionicons name={icon} size={19} color={color} accessible={false} />}
    <Text style={[styles.linkButtonLabel, { color }]}>{label}</Text>
  </Pressable>;
}

function PublishControl({ published, disabled, onChange }) {
  const { c } = useTheme();

  return <Pressable accessibilityRole="switch" accessibilityLabel="Publish storefront"
    accessibilityHint="Applies when you save storefront settings"
    accessibilityState={{ checked: published, disabled }} disabled={disabled}
    onPress={() => onChange(!published)}
    style={({ pressed }) => [styles.publishControl, {
      backgroundColor: c.surfaceSunken,
      borderColor: published ? c.mint : c.hairline,
      opacity: pressed || disabled ? 0.7 : 1,
    }]}>
    <View style={[styles.publishIcon, { backgroundColor: c.surface }]}>
      <Ionicons name={published ? "globe-outline" : "lock-closed-outline"} size={20}
        color={c.textPrimary} accessible={false} />
    </View>
    <View style={styles.publishText}>
      <Text style={[styles.publishLabel, { color: c.textPrimary }]}>Publish storefront</Text>
      <Text style={[styles.publishDescription, { color: c.textSecondary }]}>
        {published ? "Visible to customers after saving" : "Hidden from customers after saving"}
      </Text>
    </View>
    <View style={[styles.publishTrack, {
      backgroundColor: published ? "#215347" : c.surface,
      borderColor: published ? "#215347" : c.textSecondary,
      alignItems: published ? "flex-end" : "flex-start",
    }]}>
      <View style={[styles.publishThumb, { backgroundColor: published ? "#F5FFF9" : c.textSecondary }]} />
    </View>
  </Pressable>;
}

function StoreOverview({ store, link, onCopy, onShare, onOpen }) {
  const { c } = useTheme();
  const status = store?.deleted_at ? "Archived" : link ? "Published" : store ? "Unpublished" : "Setup required";
  const statusColor = link ? c.mint : c.textSecondary;

  return <View dataSet={{ desktopLayout: "split" }} style={styles.overview}>
    <View style={styles.overviewHeader}>
      <View style={styles.overviewIcon}>
        <Ionicons name="storefront-outline" size={25} color="#D1FAE5" accessible={false} />
      </View>
      <View style={styles.overviewName}>
        <Text style={styles.overviewLabel}>Your online store</Text>
        <Text accessibilityRole="header" style={styles.overviewTitle}>{store?.name || "Set up your storefront"}</Text>
      </View>
    </View>
    <View style={[styles.linkCard, { backgroundColor: c.surface, borderColor: c.hairline }]}>
      <View style={styles.statusRow}>
        <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
        <Text style={[styles.status, { color: statusColor }]}>{status}</Text>
      </View>
      <Note selectable={Boolean(link)}>{link || (store?.deleted_at
        ? "The public storefront is closed."
        : "Publish your storefront to get a link customers can use to place orders.")}</Note>
      {link && <>
        <StoreLinkButton label="Open store" icon="open-outline" onPress={onOpen} primary />
        <View style={styles.linkActions}>
          <StoreLinkButton label="Copy link" icon="copy-outline" onPress={onCopy} />
          {Platform.OS !== "web" && <StoreLinkButton label="Share link" icon="share-outline" onPress={onShare} />}
        </View>
      </>}
    </View>
  </View>;
}

function StoreNavigation({ tabs, activeTab, disabled, onSelect }) {
  const { c } = useTheme();

  return <View dataSet={{ desktopLayout: "dense" }} style={styles.sectionGrid} accessibilityRole="tablist" accessibilityLabel="Storefront sections">
    {tabs.map((label) => {
      const selected = activeTab === label;
      const color = selected ? c.mint : c.textPrimary;
      return <Pressable key={label} accessibilityRole="tab" accessibilityState={{ selected, disabled }}
        disabled={disabled} onPress={() => onSelect(label)}
        style={({ pressed }) => [styles.sectionTile, {
          backgroundColor: selected ? c.surfaceSunken : c.surface,
          borderColor: selected ? c.mint : c.hairline,
          opacity: pressed || (disabled && !selected) ? 0.65 : 1,
        }]}>
        <Ionicons name={storeSections[label]} size={21} color={color} accessible={false} />
        <Text style={[styles.sectionLabel, { color }]}>{label}</Text>
      </Pressable>;
    })}
  </View>;
}

function BrandChoice({ label, selected, disabled, swatch, onPress }) {
  const { c } = useTheme();
  return <Pressable accessibilityRole="button" accessibilityState={{ selected, disabled }} disabled={disabled}
    onPress={onPress} style={[styles.brandChoice, {
      borderColor: selected ? c.mint : c.hairline,
      backgroundColor: selected ? c.surfaceSunken : c.surface,
    }]}>
    {swatch && <View style={[styles.swatch, { backgroundColor: swatch }]} />}
    <Text style={{ color: selected ? c.mint : c.textPrimary, fontWeight: "600" }}>{label}</Text>
  </Pressable>;
}

function StoreAppearance({ draft, setDraft, disabled }) {
  const accent = isStoreColor(draft.accent_color) ? draft.accent_color : defaultBranding.accent_color;
  const dark = draft.theme === "dark";
  const icon = storeIcons.find((option) => option.key === draft.store_icon);
  const previewText = dark ? "#F3F3FF" : "#17182D";

  return <Panel title="Store appearance" dataSet={{ desktopLayout: "split" }}>
    <View style={styles.formGroup}>
      <Note>Template</Note>
      <View style={styles.templateOptions}>
        {storeTemplates.map(({ key, label, summary }) => <BrandChoice key={key} label={`${label} · ${summary}`} disabled={disabled}
          selected={draft.template === key} onPress={() => setDraft({ ...draft, template: key })} />)}
      </View>
      <Note>Theme</Note>
      <View style={styles.row}>
        {storeThemes.map(({ key, label }) => <BrandChoice key={key} label={label} disabled={disabled}
          selected={draft.theme === key} onPress={() => setDraft({ ...draft, theme: key })} />)}
      </View>
      <Note>Accent color</Note>
      <View style={styles.row}>
        {storeColors.map(({ label, value }) => <BrandChoice key={value} label={label} swatch={value} disabled={disabled}
          selected={draft.accent_color.toUpperCase() === value} onPress={() => setDraft({ ...draft, accent_color: value })} />)}
      </View>
      <Field label="Custom hex color" value={draft.accent_color} maxLength={7} editable={!disabled}
        autoCapitalize="characters" autoCorrect={false} onChangeText={(accent_color) => setDraft({ ...draft, accent_color })} />
      <Note>Store icon</Note>
      <View style={styles.row}>
        {storeIcons.map(({ key, label, symbol }) => <BrandChoice key={key} label={`${symbol} ${label}`} disabled={disabled}
          selected={draft.store_icon === key} onPress={() => setDraft({ ...draft, store_icon: key })} />)}
      </View>
      <Field label="Welcome message" value={draft.welcome_text} maxLength={180} editable={!disabled} multiline
        placeholder="Welcome to my data store" onChangeText={(welcome_text) => setDraft({ ...draft, welcome_text })} />
      <Field label="Store image URL" value={draft.image_url} maxLength={500} editable={!disabled}
        keyboardType="url" autoCapitalize="none" autoCorrect={false} placeholder="https://example.com/store.jpg"
        onChangeText={(image_url) => setDraft({ ...draft, image_url })} />
      <Note>Use a publicly accessible HTTPS image.</Note>
    </View>
    <View style={styles.formGroup}>
      <Note>Preview</Note>
      <View style={[styles.appearancePreview, { backgroundColor: dark ? "#141526" : "#F7F7FF", borderTopColor: accent }]}>
        {!!safeStoreUrl(draft.image_url) && <Image source={{ uri: safeStoreUrl(draft.image_url) }}
          resizeMode="cover" accessibilityLabel="Store image preview" style={styles.storeImage} />}
        <Text accessibilityElementsHidden style={styles.previewIcon}>{icon?.symbol}</Text>
        <Text style={[styles.heading, { color: previewText }]}>{draft.name.trim() || "Your store name"}</Text>
        {!!draft.welcome_text.trim() && <Text style={{ color: previewText }}>{draft.welcome_text}</Text>}
        <View style={[styles.previewBundles, draft.template === "list" && styles.previewList]}>
          {[0, 1, 2].map((item) => <View key={item} accessible={false} style={[styles.previewBundle, {
            backgroundColor: dark ? "#323347" : "#DDDDEF", borderLeftColor: accent,
            borderLeftWidth: draft.template === "showcase" ? 4 : 0,
            height: draft.template === "list" ? 12 : 24,
            flex: draft.template === "list" ? undefined : 1,
          }]} />)}
        </View>
      </View>
    </View>
  </Panel>;
}

function StoreContacts({ draft, setDraft, disabled }) {
  return <Panel title="Public contacts">
    <Note>Customers see the contact details you fill in on your storefront.</Note>
    <View dataSet={{ desktopLayout: "split" }} style={styles.formGroup}>
      {storeContacts.map(({ key, label, placeholder, keyboardType }) => <Field
        key={key} label={label} placeholder={placeholder} keyboardType={keyboardType ?? "url"}
        editable={!disabled} value={draft[key]} autoCapitalize="none" autoCorrect={false}
        maxLength={key === "whatsapp" ? 24 : key === "contact_email" ? 254 : 500}
        onChangeText={(value) => setDraft({ ...draft, [key]: value })} />)}
    </View>
  </Panel>;
}

function bundleLabel(item) {
  return `${item.network} · ${item.bundle}`;
}

function replaceRow(rows, updated) {
  return rows.some((row) => row.id === updated.id)
    ? rows.map((row) => row.id === updated.id ? updated : row)
    : [...rows, updated];
}

function PackagePricing({ items, saving, onSaveItem, superAgentId }) {
  const { c } = useTheme();
  const [item, setItem] = useState(null);
  const [catalog, setCatalog] = useState([]);
  const [tier, setTier] = useState(null);
  const [catalogStatus, setCatalogStatus] = useState("loading");
  const [catalogRequest, setCatalogRequest] = useState(0);
  const [network, setNetwork] = useState("All");
  const [search, setSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(pricingPageSize);

  const savedPrices = new Map(items.map((row) => [row.catalog_key, row]));
  const query = search.trim().toLowerCase();
  const packages = catalog.filter(({ package: pkg }) => (network === "All" || pkg.network === network) &&
    `${bundleLabel(pkg)} ${pricingProvider(pkg)}`.toLowerCase().includes(query));
  const editingKey = item?.id ?? item?.package?.catalog_key;

  useFocusEffect(useCallback(() => {
    let active = true;
    setCatalogStatus("loading");
    setCatalog([]);
    setTier(null);
    setItem(null);
    loadStorefrontAssignedPackages(superAgentId).then((result) => {
      if (!active) return;
      setCatalog(result.packages);
      setTier(result.tier);
      setCatalogStatus("ready");
    }).catch(() => {
      if (active) setCatalogStatus("error");
    });
    return () => { active = false; };
  }, [superAgentId, catalogRequest]));

  function retryCatalog() {
    setCatalogStatus("loading");
    setCatalogRequest((value) => value + 1);
  }

  async function saveItem() {
    const updated = await onSaveItem(item);
    if (updated) setItem(null);
  }

  return <Panel title="Package pricing">
    <View style={styles.row} accessibilityLabel="Filter by network">
      {pricingNetworks.map((name) => <BrandChoice key={name} label={name} selected={network === name}
        disabled={Boolean(item)} onPress={() => {
          setNetwork(name);
          setVisibleCount(pricingPageSize);
        }} />)}
    </View>
    <Field label="Find a package" value={search} editable={!item} onChangeText={(value) => {
      setSearch(value);
      setVisibleCount(pricingPageSize);
    }} />
    {catalogStatus === "loading" && <ActivityIndicator accessibilityLabel="Loading assigned packages" />}
    {catalogStatus === "error" && <>
      <Note error>Could not load your assigned packages.</Note>
      <SecondaryButton title="Retry" icon="refresh-outline" onPress={retryCatalog} />
    </>}
    {catalogStatus === "ready" && <>
      {tier && <Note>Assigned tier · {tier}</Note>}
      <Note>{packages.length} {packages.length === 1 ? "package" : "packages"} · {packages.filter(({ package: pkg }) => savedPrices.has(pkg.catalog_key)).length} priced</Note>
      {!packages.length && <Note>{catalog.length ? "No packages match your filters." : "Your super agent hasn’t assigned any packages to your storefront tier."}</Note>}
    </>}
    <View dataSet={{ desktopLayout: "cards" }} style={styles.formGroup}>
      {packages.slice(0, visibleCount).map(({ package: pkg, tierPrice }) => {
        const saved = savedPrices.get(pkg.catalog_key);
        const key = pkg.catalog_key;
        const editing = editingKey === (saved?.id ?? key);
        const provider = pricingProvider(pkg);
        return <View key={key} style={[styles.packageCard, {
          backgroundColor: c.surfaceSunken, borderColor: editing ? c.mint : c.hairline,
        }]}>
          <View style={styles.packageHeader}>
            <View style={styles.packageIdentity}>
              <Text style={[styles.packageNetwork, { color: c.textSecondary }]}>{pkg.network}{provider ? ` · ${provider}` : ""}</Text>
              <Text style={[styles.packageTitle, { color: c.textPrimary }]}>{pkg.bundle}</Text>
            </View>
            {editing ? <Switch accessibilityLabel="Available on storefront" value={item.active}
              disabled={Boolean(saving)} onValueChange={(active) => setItem({ ...item, active })} />
              : <View style={[styles.packageBadge, { backgroundColor: c.surface, borderColor: c.hairline }]}>
                  <Text style={[styles.packageBadgeText, { color: c.textSecondary }]}>
                    {saved ? (saved.active ? "Available" : "Hidden") : "Unpriced"}
                  </Text>
                </View>}
          </View>
          <View>
            <Note>Super agent price</Note>
            <Text style={[styles.packageTitle, { color: c.textPrimary }]}>GH₵{pesewasToCedis(tierPrice)}</Text>
          </View>
          {editing ? <>
            <Note>{item.active ? "Available on storefront" : "Hidden from storefront"}</Note>
            <Field label="Retail price (GH₵)" value={item.price} maxLength={9} editable={!saving}
              keyboardType="decimal-pad" placeholder="0.00" onChangeText={(price) => setItem({ ...item, price })} />
            <View style={styles.linkActions}>
              <StoreLinkButton label="Cancel" icon="close-outline" disabled={Boolean(saving)} onPress={() => setItem(null)} />
              <View style={styles.savePriceAction}>
                <StoreLinkButton label="Save price" icon="checkmark-outline" primary
                  disabled={Boolean(saving) || !item.price.trim()} loading={saving === "price"} onPress={saveItem} />
              </View>
            </View>
          </> : <View style={styles.packageHeader}>
            <View style={styles.packageIdentity}>
              <Note>Your retail price</Note>
              <Text style={[styles.packageTitle, { color: c.textPrimary }]}>
                {saved ? `GH₵${pesewasToCedis(saved.price_pesewas)}` : "—"}
              </Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityState={{ disabled: Boolean(item) }}
              accessibilityLabel={`${saved ? "Edit price for" : "Set price for"} ${bundleLabel(pkg)}`}
              disabled={Boolean(item)} onPress={() => setItem(saved
                ? { ...saved, price: pesewasToCedis(saved.price_pesewas) } : { ...emptyItem, package: pkg })}
              style={({ pressed }) => [styles.packageEdit, { borderColor: c.hairline, backgroundColor: c.surface,
                opacity: pressed || item ? 0.55 : 1 }]}>
              <Ionicons name={saved ? "create-outline" : "add-outline"} size={17} color={c.textPrimary} accessible={false} />
              <Text style={[styles.linkButtonLabel, { color: c.textPrimary }]}>{saved ? "Edit price" : "Set price"}</Text>
            </Pressable>
          </View>}
        </View>;
      })}
    </View>
    {packages.length > visibleCount && <SecondaryButton title="Show more packages" icon="chevron-down-outline"
      onPress={() => setVisibleCount((count) => count + pricingPageSize)} />}
  </Panel>;
}

function pricingProvider(pkg) {
  return pkg.catalog_key ? getProviderDisplayName(pkg.catalog_key.split(":")[0]) : "";
}

function CommissionWallet({ ownerId }) {
  const { c } = useTheme();
  const { showError, showSuccess } = useNotification();
  const [wallet, setWallet] = useState(null);
  const [error, setError] = useState("");
  const [amount, setAmount] = useState("");
  const [phone, setPhone] = useState("");
  const [network, setNetwork] = useState("");
  const [accountName, setAccountName] = useState("");
  const [saving, setSaving] = useState(null);
  const [confirmTransfer, setConfirmTransfer] = useState(false);
  const lock = useRef(false);
  const transferIntent = useRef(null);
  const withdrawalIntent = useRef(null);
  const refresh = useCallback(async () => {
    try {
      setWallet(await loadCommissionWallet(ownerId));
      setError("");
    } catch (failure) {
      setError(failure.message || "Could not load your commission wallet.");
    }
  }, [ownerId]);
  useFocusEffect(useCallback(() => { refresh(); }, [refresh]));

  const pesewas = /^\d{1,7}(\.\d{1,2})?$/.test(amount.trim()) ? Math.round(Number(amount) * 100) : 0;
  const payoutPhone = phone.replace(/[\s()+-]/g, "").replace(/^233/, "0");
  const payoutName = accountName.trim();
  const canTransfer = pesewas > 0 && pesewas <= wallet?.available_pesewas;
  const canRequest = wallet?.minimum_pesewas > 0 && pesewas >= wallet.minimum_pesewas &&
    pesewas <= wallet.available_pesewas && /^0[235]\d{8}$/.test(payoutPhone) &&
    Boolean(network) && payoutName.length >= 2 && payoutName.length <= 100 &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(payoutName);
  const request = async () => {
    if (!canRequest || lock.current) return;
    lock.current = true;
    setSaving("withdrawal");
    const details = JSON.stringify([pesewas, payoutPhone, network, payoutName]);
    if (withdrawalIntent.current?.details !== details) {
      withdrawalIntent.current = {
        details,
        key: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2).padEnd(12, "0")}`,
      };
    }
    try {
      const id = await requestCommissionWithdrawal({
        amount: pesewas, phone: payoutPhone, network, name: payoutName,
        requestKey: withdrawalIntent.current.key,
      });
      withdrawalIntent.current = null;
      setAmount("");
      showSuccess("Withdrawal requested", `${commissionWithdrawalReference(id)} · Awaiting admin review.`);
      await refresh();
    } catch (failure) {
      showError("Withdrawal unavailable", failure.message);
      await refresh();
    } finally {
      lock.current = false;
      setSaving(null);
    }
  };
  const transfer = async () => {
    if (!canTransfer || lock.current) return;
    lock.current = true;
    setSaving("transfer");
    if (transferIntent.current?.amount !== pesewas) {
      transferIntent.current = {
        amount: pesewas,
        key: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2).padEnd(12, "0")}`,
      };
    }
    try {
      await transferCommission(pesewas, transferIntent.current.key);
      transferIntent.current = null;
      setAmount("");
      showSuccess("Commission transferred", "The funds are available in your purchase wallet.");
    } catch (failure) {
      showError("Transfer unavailable", failure.message);
    } finally {
      setConfirmTransfer(false);
      await refresh();
      lock.current = false;
      setSaving(null);
    }
  };

  return <Panel title="Commission wallet" dataSet={{ desktopLayout: "split" }}>
    {!!error && <><Note error>{error}</Note><SecondaryButton title="Retry" onPress={refresh} /></>}
    {!wallet && !error && <ActivityIndicator />}
    {wallet && <>
      <View dataSet={{ desktopSpan: "true" }} style={[styles.balance, { backgroundColor: c.surfaceSunken, borderColor: c.hairline }]}>
        <Note>Available commission</Note>
        <Text style={[styles.balanceAmount, { color: c.textPrimary }]}>GH₵{pesewasToCedis(wallet.available_pesewas)}</Text>
        {wallet.available_pesewas < 0 && <Note>Future commissions will reduce this balance owed.</Note>}
      </View>
      <View style={styles.formGroup}>
        <Field label="Amount (GH₵)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" editable={!saving} />
        <PrimaryButton title="Move to purchase wallet" onPress={() => setConfirmTransfer(true)}
          disabled={!canTransfer || Boolean(saving) || !!error} loading={saving === "transfer"} />
        <Note>{wallet.minimum_pesewas
          ? `Minimum withdrawal · GH₵${pesewasToCedis(wallet.minimum_pesewas)}`
          : "Withdrawals open once the admin sets a minimum."}</Note>
        {!!wallet.minimum_pesewas && <>
          <Field label="Mobile money number" value={phone} onChangeText={setPhone} keyboardType="phone-pad"
            maxLength={24} editable={!saving} />
          <Text style={[styles.packageNetwork, { color: c.textPrimary }]}>Mobile money network</Text>
          <View style={styles.row} accessibilityRole="radiogroup">
            {payoutNetworks.map(({ value, label }) => {
              const selected = network === value;
              return <Pressable key={value} accessibilityRole="radio"
                accessibilityState={{ checked: selected, disabled: Boolean(saving) }}
                disabled={Boolean(saving)} onPress={() => setNetwork(value)}
                style={[styles.brandChoice, {
                  borderColor: selected ? c.mint : c.hairline,
                  backgroundColor: selected ? c.surfaceHover : c.surface,
                }]}>
                <Text style={{ color: c.textPrimary }}>{label}</Text>
              </Pressable>;
            })}
          </View>
          <Field label="Registered mobile money name" value={accountName} onChangeText={setAccountName}
            maxLength={100} autoCapitalize="words" editable={!saving} />
          <PrimaryButton title="Request withdrawal" onPress={request} loading={saving === "withdrawal"}
            disabled={!canRequest || Boolean(saving) || !!error} />
        </>}
      </View>
      {(wallet.requests.length > 0 || wallet.transfers.length > 0) && <View style={styles.formGroup}>
        {!!wallet.requests.length && <Panel title="Recent withdrawals">
          {wallet.requests.map((row) => <Note key={row.id} selectable>
            {orderDate.format(new Date(row.created_at))} · GH₵{pesewasToCedis(row.amount_pesewas)} · {row.status}
            {`\nPayment reference ${commissionWithdrawalReference(row.id)}`}
            {row.payout_reference && row.payout_reference !== commissionWithdrawalReference(row.id)
              ? `\nPayout reference ${row.payout_reference}` : ""}
          </Note>)}
        </Panel>}
        {!!wallet.transfers.length && <Panel title="Recent wallet transfers">
          {wallet.transfers.map((row) => <Note key={row.request_key} selectable>
            {orderDate.format(new Date(row.created_at))} · GH₵{pesewasToCedis(row.amount_pesewas)}
            {`\nReference store-commission:${ownerId}:${row.request_key}`}
          </Note>)}
        </Panel>}
      </View>}
    </>}
    <ConfirmDialog visible={confirmTransfer} title="Move commission to purchase wallet?"
      message={`GH₵${pesewasToCedis(pesewas)} will become available for data purchases.`}
      confirmText="Move funds" onConfirm={transfer} confirming={saving === "transfer"}
      onCancel={() => setConfirmTransfer(false)} />
  </Panel>;
}

function GuestOrders({ ownerId }) {
  const { rules } = useOrderStatusDisplay();
  const { showError, showSuccess } = useNotification();
  const [orders, setOrders] = useState([]);
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [confirmation, setConfirmation] = useState(null);
  const [saving, setSaving] = useState(false);
  const resolving = useRef(false);

  useEffect(() => {
    const subscription = DeviceEventEmitter.addListener(PROVIDER_STATUS_SYNCED, ({ storefrontStatuses }) => {
      if (!storefrontStatuses || !Object.keys(storefrontStatuses).length) return;
      setOrders((rows) => rows.map((row) => storefrontStatuses[row.id]
        ? { ...row, provider_status: storefrontStatuses[row.id] } : row));
    });
    return () => subscription.remove();
  }, []);

  useFocusEffect(useCallback(() => {
    let active = true;
    setLoading(true);
    setError(false);
    loadStoreOrders(ownerId, page).then((rows) => {
      if (!active) return;
      setOrders(rows);
      refreshStorefrontOrderStatuses(rows.slice(0, orderPageSize))
        .then(async (statuses) => {
          if (!active || !Object.keys(statuses).length) return;
          if (rows.some((row) => statuses[row.id] && statuses[row.id] !== row.provider_status)) {
            const refreshed = await loadStoreOrders(ownerId, page);
            if (active) setOrders(refreshed);
          }
        })
        .catch((error) => console.warn("Unable to refresh storefront statuses:", error));
    }).catch(() => {
      if (active) setError(true);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [ownerId, page, reload]));

  async function resolve() {
    if (!confirmation || resolving.current) return;
    resolving.current = true;
    setSaving(true);
    try {
      const updated = await resolveStoreOrder(ownerId, confirmation.order.id, confirmation.status);
      if (updated) {
        setOrders((rows) => rows.map((row) => row.id === updated.id ? { ...row, status: updated.status } : row));
        showSuccess("Order updated", statuses[updated.status]);
      } else {
        setReload((value) => value + 1);
        showError("Order changed", "This order may have already been updated.");
      }
      setConfirmation(null);
    } catch {
      showError("Could not update order", "Try again in a moment.");
    } finally {
      resolving.current = false;
      setSaving(false);
    }
  }

  return <Panel title="Guest orders">
    <Note>Paystack orders go to the provider after payment. Orders marked for review need reconciliation.</Note>
    <SecondaryButton title="Refresh orders" icon="refresh-outline" onPress={() => setReload((value) => value + 1)} />
    {loading ? <ActivityIndicator /> : error ? <Note error>Could not load guest orders.</Note> : <>
      {orders.length === 0 && <Note>{page === 0 ? "No guest orders yet." : "No older orders."}</Note>}
      <View dataSet={{ desktopLayout: "cards" }} style={styles.formGroup}>
        {orders.slice(0, orderPageSize).map((order) => <Panel key={order.id} title={`${order.network} · ${order.bundle}`}>
          <Note>GH₵{pesewasToCedis(order.price_pesewas)} · {orderStatusLabel(order, rules)}</Note>
          {order.commission_pesewas != null &&
            <Note>Commission {order.commission_reversed ? "reversed" : "earned"} GH₵{pesewasToCedis(order.commission_pesewas)}</Note>}
          {!!order.provider_order_id && <Note selectable>Provider reference {order.provider_order_id}</Note>}
          <Note selectable>{order.phone}</Note>
          <Note>{orderDate.format(new Date(order.created_at))}</Note>
          <Note selectable>Ref {order.id}</Note>
          {order.status === "pending" && !order.admin_status && <View style={styles.row}>
            <SecondaryButton title="Mark fulfilled" onPress={() => setConfirmation({ order, status: "fulfilled" })} />
            <SecondaryButton title="Decline" onPress={() => setConfirmation({ order, status: "declined" })} />
          </View>}
        </Panel>)}
      </View>
      <View style={styles.row}>
        {page > 0 && <SecondaryButton title="Newer orders" onPress={() => setPage(page - 1)} />}
        {orders.length > orderPageSize && <SecondaryButton title="Older orders" onPress={() => setPage(page + 1)} />}
      </View>
    </>}
    <ConfirmDialog
      visible={Boolean(confirmation)}
      title={confirmation?.status === "fulfilled" ? "Mark order fulfilled?" : "Decline this order?"}
      message={confirmation ? `${confirmation.order.network} · ${confirmation.order.bundle} · ${confirmation.order.phone}` : ""}
      onConfirm={resolve}
      onCancel={() => setConfirmation(null)}
      confirming={saving}
    />
  </Panel>;
}

function StoreEditor({ ownerId, packagePricing, superAgentId, initialSection, openTiers }) {
  const { showError, showSuccess } = useNotification();
  const [store, setStore] = useState(null);
  const [draft, setDraft] = useState(emptyStore);
  const [items, setItems] = useState([]);
  const [choices, setChoices] = useState([]);
  const [tierChoice, setTierChoice] = useState("");
  const [request, setRequest] = useState(0);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tab, setTab] = useState(initialSection);
  const writeInFlight = useRef(false);

  useFocusEffect(useCallback(() => {
    let active = true;
    setError(false);
    loadStorefront(ownerId, packagePricing).then((data) => {
      if (!active) return;
      setStore(data.store);
      setDraft(data.store ?? emptyStore);
      setItems(data.items);
      setChoices(data.choices);
      setTierChoice(selectedStoreTier(data.store));
      setReady(true);
    }).catch(() => {
      if (active) setError(true);
    });
    return () => { active = false; };
  }, [ownerId, packagePricing, request]));

  async function save(section, operation) {
    if (writeInFlight.current) return;
    writeInFlight.current = true;
    setSaving(section);
    try {
      return await operation();
    } catch (failure) {
      const duplicates = {
        store: "This link name is in use, or a storefront was just created. Refresh and try again.",
        price: "This package already has a storefront price. Reopen the screen to edit it.",
      };
      const message = failure.code === "23505"
        ? duplicates[section]
        : failure.code === "23514" && section === "selection"
          ? "This tier is no longer available. Open Tier Management to check it."
          : failure instanceof Error ? failure.message : "Try again in a moment.";
      showError("Could not save changes", message);
    } finally {
      writeInFlight.current = false;
      setSaving(null);
    }
  }

  const saveSettings = () => save("store", async () => {
    const updated = await saveStorefront(ownerId, draft, Boolean(store));
    setStore(updated);
    setDraft(updated);
    showSuccess("Storefront saved", updated.published ? "Your storefront is published." : "Your storefront is unpublished.");
  });

  const saveSelection = () => save("selection", async () => {
    const updated = await saveStoreTierSelection(ownerId, tierChoice);
    setStore(updated);
    setTierChoice(selectedStoreTier(updated));
    showSuccess("Storefront tier saved", "Your store now uses this tier’s bundles and prices.");
  });

  const removeStore = () => save("delete", async () => {
    await deleteStorefront(ownerId);
    setStore(null);
    setDraft(emptyStore);
    setTierChoice("");
    setItems([]);
    setChoices([]);
    setTab("Store");
    setConfirmDelete(false);
    setRequest((value) => value + 1);
    showSuccess("Storefront deleted", "Your storefront and guest orders were permanently removed.");
  });

  const savePrice = (values) => save("price", async () => {
    const updated = await savePackagePrice(ownerId, values);
    setItems((rows) => replaceRow(rows, updated));
    return updated;
  });

  const link = store?.published && !store.deleted_at ? storeLink(store.slug) : null;

  async function copyLink() {
    if (await copyToClipboard(link)) {
      showSuccess("Link copied", "Share it with your customers.");
    } else {
      showError("Could not copy link", "You can select and copy the link shown on screen.");
    }
  }

  async function shareLink() {
    try {
      await Share.share({ message: link });
    } catch {
      showError("Could not share link", "You can select and copy the link shown on screen.");
    }
  }

  if (!ready) {
    return error ? <Panel title="Storefront unavailable">
      <Note error>Could not load your storefront.</Note>
      <SecondaryButton title="Retry" onPress={() => setRequest((value) => value + 1)} />
    </Panel> : <ActivityIndicator />;
  }

  const tabs = store?.deleted_at ? ["Store", "Orders", "Commission"]
    : store ? ["Store", "Appearance", "Contacts", "Pricing", "Orders", "Commission"]
    : ["Store", "Appearance", "Contacts", "Commission"];
  const activeTab = tabs.includes(tab) ? tab : "Store";
  const saveButton = <PrimaryButton title="Save storefront" onPress={saveSettings}
    loading={saving === "store"} disabled={Boolean(saving)} />;

  return <>
    {error && <Note error>Could not refresh your storefront. Showing the last loaded settings.</Note>}
    <StoreOverview store={store} link={link} onCopy={copyLink} onShare={shareLink} onOpen={() => {
      Linking.openURL(link).catch(() => showError("Could not open storefront", "Try opening the displayed link in your browser."));
    }} />
    <StoreNavigation tabs={tabs} activeTab={activeTab} disabled={Boolean(saving)} onSelect={setTab} />
    {activeTab === "Store" && <View dataSet={{ desktopLayout: store ? "split" : undefined }} style={styles.formGroup}>
      {!store?.deleted_at && <Panel title="Store settings">
        <Field label="Display name" value={draft.name} maxLength={80} editable={!saving}
          onChangeText={(name) => setDraft({ ...draft, name })} />
        <Field label="Link name" value={draft.slug} maxLength={48} editable={!saving}
          autoCapitalize="none" autoCorrect={false} placeholder="ama-data"
          onChangeText={(slug) => setDraft({ ...draft, slug })} />
        <Note>Changing the link name replaces the old link.</Note>
        <PublishControl published={draft.published} disabled={Boolean(saving)}
          onChange={(published) => setDraft({ ...draft, published })} />
        {saveButton}
      </Panel>}
      {store && <Panel title="Delete storefront">
        <Note>Permanently remove your storefront, its listings, and its guest orders.</Note>
        <SecondaryButton title="Delete storefront" icon="trash-outline"
          onPress={() => { if (!saving) setConfirmDelete(true); }} />
      </Panel>}
    </View>}
    {activeTab === "Appearance" && <>
      <StoreAppearance draft={draft} setDraft={setDraft} disabled={Boolean(saving)} />
      {saveButton}
    </>}
    {activeTab === "Contacts" && <>
      <StoreContacts draft={draft} setDraft={setDraft} disabled={Boolean(saving)} />
      {saveButton}
    </>}
    {activeTab === "Pricing" && store && !store.deleted_at && (packagePricing
      ? <PackagePricing key={superAgentId} items={items} saving={saving} onSaveItem={savePrice} superAgentId={superAgentId} />
      : <>
      <Panel title="Storefront pricing tier">
        <Note>Your storefront uses every available bundle and price in the tier you save.</Note>
        {!!selectedStoreTier(store) && <Note>
          {choices.find((tier) => tier.tier_key === selectedStoreTier(store))?.name ?? "The saved tier is unavailable."}
        </Note>}
        {choices.length === 0 && <Note>Create or activate a tier in Tier Management.</Note>}
        <View style={styles.row}>
          {choices.map((tier) => <SecondaryButton key={tier.tier_key} title={tier.name}
            icon={tier.tier_key === tierChoice ? "checkmark-outline" : undefined}
            onPress={() => { if (!saving) setTierChoice(tier.tier_key); }} />)}
        </View>
        <PrimaryButton title="Save tier" onPress={saveSelection} loading={saving === "selection"}
          disabled={Boolean(saving) || !choices.some((tier) => tier.tier_key === tierChoice) || tierChoice === selectedStoreTier(store)} />
        <SecondaryButton title="Manage packages and tiers" icon="layers-outline" onPress={openTiers} />
      </Panel>
    </>)}
    {activeTab === "Orders" && store && <GuestOrders ownerId={ownerId} />}
    {activeTab === "Commission" && <CommissionWallet ownerId={ownerId} />}
    <ConfirmDialog visible={confirmDelete} title="Delete storefront?" icon="trash-outline" tone="danger"
      message="This permanently deletes your storefront, its listings, any storefront-only tiers, and its guest order history. The public link stops working."
      confirmText="Delete permanently" onConfirm={removeStore}
      confirming={saving === "delete"} onCancel={() => setConfirmDelete(false)} />
  </>;
}

export function AgentTierManagementScreen({ navigation }) {
  return <StorefrontScreen navigation={navigation} initialSection="Pricing" />;
}

export default function StorefrontScreen({ navigation, initialSection = "Store" }) {
  const { profile, isSubAgent, isSuperAgent, superAgentId, loading } = useProfile();
  const bottomPadding = useDockBottomPadding(24);
  const canManage = (isSubAgent || isSuperAgent) && Boolean(profile?.id);

  function back() {
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.replace("Profile");
  }

  function openTiers() {
    navigation.navigate("SuperAgentPricing", { tab: "tiers" });
  }

  return <ThemedScreen>
    <SafeAreaView edges={["top", "left", "right"]} style={styles.safeArea}>
      <ScreenHeader dataSet={{ desktopFrame: "true" }} title="Storefront" onBack={back} />
      <ScrollView dataSet={{ desktopPage: "all" }} keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.content, { paddingBottom: bottomPadding }]}>
        {loading ? <ActivityIndicator /> : canManage
          ? <StoreEditor key={profile.id} ownerId={profile.id}
              packagePricing={isSubAgent} superAgentId={superAgentId} initialSection={initialSection} openTiers={openTiers} />
          : <Note>Storefront management is available to Mysti agents and super agents.</Note>}
      </ScrollView>
    </SafeAreaView>
  </ThemedScreen>;
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 12, gap: 18, width: "100%", maxWidth: 740, alignSelf: "center" },
  overview: { backgroundColor: "#11382F", borderRadius: 24, padding: 16, gap: 16 },
  overviewHeader: { flexDirection: "row", alignItems: "center", gap: 12 },
  overviewIcon: { width: 50, height: 50, borderRadius: 16, backgroundColor: "#215347", alignItems: "center", justifyContent: "center" },
  overviewName: { flex: 1 },
  overviewLabel: { fontSize: 13, fontWeight: "600", color: "#B5E4D4" },
  overviewTitle: { fontSize: 24, fontWeight: "800", color: "#F5FFF9", marginTop: 3 },
  linkCard: { borderWidth: 1, borderRadius: 16, padding: 14, gap: 9 },
  linkActions: { flexDirection: "row", gap: 8 },
  linkButton: { minHeight: 46, padding: 10, gap: 7, borderWidth: 1, borderRadius: 12, flexDirection: "row", justifyContent: "center", alignItems: "center" },
  secondaryLinkButton: { flex: 1 },
  linkButtonLabel: { flexShrink: 1, fontSize: 14, fontWeight: "700", textAlign: "center" },
  publishControl: { flexDirection: "row", alignItems: "center", gap: 10, padding: 12, borderWidth: 1, borderRadius: 14 },
  publishIcon: { width: 36, height: 36, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  publishText: { flex: 1, gap: 3 },
  publishLabel: { fontWeight: "700" },
  publishDescription: { fontSize: 12 },
  publishTrack: { width: 42, height: 24, borderWidth: 1, borderRadius: 12, paddingHorizontal: 3, justifyContent: "center" },
  publishThumb: { width: 16, height: 16, borderRadius: 8 },
  statusRow: { flexDirection: "row", alignItems: "center", gap: 7 },
  statusDot: { width: 7, height: 7, borderRadius: 4 },
  status: { fontSize: 13, fontWeight: "700", flexShrink: 1 },
  sectionGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  sectionTile: { width: "30%", flexGrow: 1, minHeight: 70, padding: 8, gap: 5, borderWidth: 1, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  sectionLabel: { fontSize: 12, fontWeight: "700", textAlign: "center" },
  panel: { borderWidth: 1, borderRadius: 18, padding: 16, gap: 12 },
  formGroup: { gap: 12 },
  heading: { fontSize: 17, fontWeight: "700" },
  balance: { padding: 16, borderWidth: 1, borderRadius: 14, gap: 4 },
  balanceAmount: { fontSize: 28, fontWeight: "800", fontVariant: ["tabular-nums"] },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  packageCard: { borderWidth: 1, borderRadius: 14, padding: 12, gap: 12 },
  packageHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  packageIdentity: { flex: 1, gap: 3 },
  packageNetwork: { fontSize: 12, fontWeight: "700" },
  packageTitle: { fontSize: 16, fontWeight: "800" },
  packageBadge: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 8, paddingVertical: 4, maxWidth: "44%" },
  packageBadgeText: { fontSize: 12, fontWeight: "600", textAlign: "center" },
  packageEdit: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44, paddingHorizontal: 9, borderWidth: 1, borderRadius: 10, maxWidth: "52%" },
  savePriceAction: { flex: 1.35 },
  brandChoice: { minHeight: 44, borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, flexDirection: "row", alignItems: "center", gap: 6 },
  templateOptions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  storeImage: { width: "100%", height: 120, borderRadius: 8 },
  swatch: { width: 16, height: 16, borderRadius: 8 },
  appearancePreview: { borderTopWidth: 4, borderRadius: 12, padding: 14, gap: 7 },
  previewIcon: { fontSize: 25 },
  previewBundles: { flexDirection: "row", gap: 7, marginTop: 6 },
  previewList: { flexDirection: "column" },
  previewBundle: { borderRadius: 4 },
});
