import React, { useCallback, useRef, useState } from "react";
import { ActivityIndicator, Linking, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useFocusEffect } from "@react-navigation/native";
import { Ionicons } from "@expo/vector-icons";
import { useNotification } from "../contexts/NotificationContext";
import { useProfile } from "../contexts/ProfileContext";
import { useTheme } from "../contexts/ThemeContext";
import { ConfirmDialog, PrimaryButton, SecondaryButton } from "../components/ui";
import { copyToClipboard } from "../lib/clipboard";
import { IS_TEST_ENV } from "../lib/env";
import { supabase } from "../lib/supabase";

const accountRoute = "partner-api/v1/account";
const apiHost = process.env.EXPO_PUBLIC_MYSTI_API_URL?.trim().replace(/\/+$/, "") ||
  "https://mystiapi.vercel.app";
const apiUrl = `${apiHost}${IS_TEST_ENV ? "/sandbox" : ""}/v1`;
const ledgerLabels = { wallet_funding: "Wallet funding", order_purchase: "Order purchase", order_refund: "Order refund" };
const ledgerPageSize = 20;
const endpoints = [
  ["GET", "/packages", "List available data bundles and API prices."],
  ["POST", "/topups", "Create a Paystack checkout to fund your wallet."],
  ["POST", "/topups/{id}/verify", "Verify the payment and credit your wallet."],
  ["GET", "/wallet", "Check your available balance."],
  ["POST", "/orders", "Buy a bundle using your API balance."],
  ["GET", "/orders/{id}", "Check an order’s delivery status."],
];

async function callAccount(action, details = {}) {
  const { data, error } = await supabase.functions.invoke(accountRoute, { body: { action, ...details } });
  if (error) {
    const response = await error.context?.clone?.().json().catch(() => null);
    if (response?.error === "forbidden") throw new Error("API access is available to subagents and super agents.");
    throw new Error(response?.error?.replaceAll("_", " ") || error.message);
  }
  return data;
}

export default function ApiIntegrationsScreen({ navigation }) {
  const { isSubAgent, isSuperAgent, loading } = useProfile();
  const { c } = useTheme();
  if (!loading && (isSubAgent || isSuperAgent)) {
    return <ApiIntegrations navigation={navigation} />;
  }

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: c.canvas }]}>
      <View style={styles.content}>
        {loading ? <ActivityIndicator color={c.mint} /> : (
          <>
            <Text accessibilityRole="alert" style={{ color: c.textPrimary }}>
              API access is available to sub-agents and super agents.
            </Text>
            <SecondaryButton title="Back" onPress={() => {
              if (navigation.canGoBack()) navigation.goBack();
              else navigation.navigate("Profile");
            }} />
          </>
        )}
      </View>
    </SafeAreaView>
  );
}

function ApiIntegrations({ navigation }) {
  const { c } = useTheme();
  const { showError, showSuccess } = useNotification();
  const [overview, setOverview] = useState(null);
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState(null);
  const [ledger, setLedger] = useState([]);
  const [ledgerOffset, setLedgerOffset] = useState(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerError, setLedgerError] = useState("");
  const focused = useRef(false);
  const ledgerRequest = useRef(0);
  const card = [styles.card, { backgroundColor: c.surface, borderColor: c.hairline }];

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setOverview(await callAccount("overview"));
      setError("");
    } catch (failure) {
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLedger = useCallback(async (offset = 0) => {
    const request = ++ledgerRequest.current;
    setLedgerLoading(true);
    setLedgerError("");
    try {
      const result = await callAccount("ledger", { offset, limit: ledgerPageSize });
      if (request !== ledgerRequest.current) return;
      setLedger((previous) => {
        const combined = offset ? [...previous, ...result.rows] : result.rows;
        return Array.from(new Map(combined.map((row) => [`${row.entry_type}-${row.reference_id}`, row])).values());
      });
      setLedgerOffset(result.has_more ? offset + ledgerPageSize : null);
    } catch (failure) {
      if (request === ledgerRequest.current) setLedgerError(failure.message);
    } finally {
      if (request === ledgerRequest.current) setLedgerLoading(false);
    }
  }, []);

  useFocusEffect(useCallback(() => {
    focused.current = true;
    load();
    loadLedger();
    return () => {
      focused.current = false;
      ledgerRequest.current++;
      setSecret("");
      setConfirmation(null);
    };
  }, [load, loadLedger]));

  async function changeKey(action) {
    setConfirmation(null);
    setBusy(true);
    try {
      const data = await callAccount(action);
      if (focused.current) setSecret(data.api_key ?? "");
      await load();
    } catch (failure) {
      showError("API key", failure.message);
    } finally {
      setBusy(false);
    }
  }

  async function copy(value, label) {
    try {
      if (!await copyToClipboard(value)) throw new Error("Clipboard unavailable.");
      showSuccess("Copied", label);
    } catch (failure) {
      showError("Copy failed", failure.message);
    }
  }

  const key = overview?.key;
  const active = Boolean(key && !key.revoked_at);
  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: c.canvas }]}>
      <View dataSet={{ desktopFrame: "true" }} style={styles.header}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back" hitSlop={8} onPress={() => navigation.goBack()}>
          <Ionicons name="arrow-back" size={23} color={c.textPrimary} />
        </Pressable>
        <Text accessibilityRole="header" style={[styles.headerTitle, { color: c.textPrimary }]}>API Integrations</Text>
      </View>
      <ScrollView dataSet={{ desktopPage: "split" }} contentContainerStyle={styles.content}>
        <View style={[styles.wallet, { backgroundColor: c.heroVia }]}>
          <View style={styles.walletRow}>
            <Ionicons name="wallet-outline" size={24} color="#fff" />
            <Text style={styles.walletMode}>{IS_TEST_ENV ? "Test environment" : "Live environment"}</Text>
          </View>
          <Text style={styles.walletLabel}>{IS_TEST_ENV ? "Sandbox wallet balance" : "Agent wallet balance"}</Text>
          <Text style={styles.balance}>
            {overview ? `GHS ${(overview.balance_pesewas / 100).toFixed(2)}` : "—"}
          </Text>
          <Text style={styles.walletLabel}>
            {IS_TEST_ENV ? "Test funds for simulated API orders." : "Available to spend on API orders from your agent wallet."}
          </Text>
        </View>

        <View style={card}>
          <Text accessibilityRole="header" style={[styles.title, { color: c.textPrimary }]}>API key</Text>
          {loading && !overview && <ActivityIndicator color={c.mint} />}
          {!!error && <>
            <Text accessibilityRole="alert" style={{ color: c.textPrimary }}>{error}</Text>
            <SecondaryButton title="Retry" onPress={load} />
          </>}
          {!!overview && <>
            <Text style={{ color: c.textSecondary }}>
              {active ? `Active · ending in ${key.key_hint}` : key ? "Key revoked" : "No key generated yet"}
            </Text>
            <PrimaryButton title={active ? "Rotate API key" : "Generate API key"} loading={busy}
              onPress={() => active
                ? setConfirmation("issue")
                : changeKey("issue")} />
            {active && !busy && <SecondaryButton title="Revoke key" onPress={() => setConfirmation("revoke")} />}
          </>}
          {!!secret && <View style={[styles.secret, { borderColor: c.hairlineStrong }]}>
            <Text style={{ color: c.textPrimary }}>Save this key now. Mysti displays it once.</Text>
            <Text selectable style={[styles.code, { color: c.textPrimary }]}>{secret}</Text>
            <SecondaryButton title="Copy key" onPress={() => copy(secret, "API key")} />
            <SecondaryButton title="Hide key" onPress={() => setSecret("")} />
          </View>}
        </View>

        <View style={card}>
          <Text accessibilityRole="header" style={[styles.title, { color: c.textPrimary }]}>API wallet activity</Text>
          {ledgerLoading && <ActivityIndicator color={c.mint} />}
          {!ledgerLoading && !!ledgerError && (
            <Text accessibilityRole="alert" style={{ color: c.textPrimary }}>{ledgerError}</Text>
          )}
          {!ledgerLoading && !ledgerError && ledger.length === 0 && (
            <Text style={{ color: c.textSecondary }}>No API wallet activity yet.</Text>
          )}
          {ledger.map((row) => (
            <View key={`${row.entry_type}-${row.reference_id}`} style={[styles.endpoint, { borderColor: c.hairline }]}>
              <Text style={{ color: c.textPrimary }}>
                {ledgerLabels[row.entry_type]} · {row.entry_type === "order_purchase" ? "−" : "+"}GHS {(row.amount_pesewas / 100).toFixed(2)}
              </Text>
              <Text selectable style={[styles.code, { color: c.textSecondary }]}>{row.reference_id}</Text>
              <Text style={{ color: c.textSecondary }}>
                {row.occurred_at ? new Date(row.occurred_at).toLocaleString() : "Original refund date unavailable"}
              </Text>
            </View>
          ))}
          <SecondaryButton title="Refresh activity" onPress={ledgerLoading ? undefined : () => loadLedger()} />
          {ledgerOffset !== null && (
            <SecondaryButton title="Load more activity" onPress={ledgerLoading ? undefined : () => loadLedger(ledgerOffset)} />
          )}
        </View>

        <View style={card}>
          <Text accessibilityRole="header" style={[styles.title, { color: c.textPrimary }]}>Connect your backend</Text>
          <Text style={{ color: c.textSecondary }}>Send your key in the X-Mysti-API-Key header from your server.</Text>
          <Pressable
            accessibilityRole="link"
            accessibilityHint="Opens the Mysti API documentation in your browser"
            onPress={() => Linking.openURL(apiHost).catch(() =>
              showError("Could not open API documentation", "Try opening the API site in your browser."),
            )}
            style={styles.apiLink}
          >
            <Text style={[styles.code, styles.linkText, { color: c.textPrimary }]}>{apiUrl}</Text>
            <Ionicons name="open-outline" size={16} color={c.textPrimary} />
          </Pressable>
          <SecondaryButton title="Copy API address" onPress={() => copy(apiUrl, "API address")} />
          {endpoints.map(([method, path, detail]) => (
            <View key={method + path} style={[styles.endpoint, { borderColor: c.hairline }]}>
              <Text style={[styles.code, { color: c.textPrimary }]}>{method} {path}</Text>
              <Text style={{ color: c.textSecondary }}>{detail}</Text>
            </View>
          ))}
        </View>
      </ScrollView>
      <ConfirmDialog
        visible={Boolean(confirmation)}
        title={confirmation === "issue" ? "Rotate API key?" : "Revoke API key?"}
        message="Requests using the current key will stop working immediately."
        confirmText={confirmation === "issue" ? "Rotate key" : "Revoke key"}
        onConfirm={() => changeKey(confirmation)}
        onCancel={() => setConfirmation(null)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: { padding: 16, flexDirection: "row", alignItems: "center", gap: 14 },
  headerTitle: { fontSize: 20, fontWeight: "800" },
  content: { gap: 16, padding: 16, paddingBottom: 112, width: "100%", maxWidth: 720, alignSelf: "center" },
  wallet: { padding: 20, borderRadius: 20, gap: 8 },
  walletRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 8 },
  walletMode: { color: "#fff", fontSize: 13, fontWeight: "700" },
  walletLabel: { color: "#fff", fontSize: 14 },
  balance: { color: "#fff", fontSize: 32, fontWeight: "800" },
  card: { padding: 16, borderRadius: 16, borderWidth: 1, gap: 12 },
  title: { fontSize: 17, fontWeight: "800" },
  secret: { borderWidth: 1, padding: 12, gap: 10, borderRadius: 12 },
  code: { fontFamily: "monospace", fontSize: 13 },
  apiLink: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 },
  linkText: { flexShrink: 1, textDecorationLine: "underline" },
  endpoint: { borderTopWidth: 1, paddingTop: 10, gap: 4 },
});
