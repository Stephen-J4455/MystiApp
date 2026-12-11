import React, { useCallback, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { useTheme } from "../contexts/ThemeContext";
import { useNotification } from "../contexts/NotificationContext";
import { getEdgeFunctionName, IS_TEST_ENV } from "../lib/env";
import { supabase } from "../lib/supabase";

const PAGE_SIZE = 25;

export function PaymentRecoveryAction({ reference, kind, onComplete }) {
  const { c } = useTheme();
  const { showError, showSuccess } = useNotification();
  const [busy, setBusy] = useState(false);
  const [complete, setComplete] = useState(false);
  const working = useRef(false);
  const verify = async () => {
    if (working.current || complete) return;
    working.current = true;
    setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke(
        getEdgeFunctionName(kind === "topup" ? "verify-wallet-topup" : "verify-payment"),
        { body: { reference, action: "recover" } },
      );
      if (error) {
        const details = await error.context?.clone().json().catch(() => null);
        throw new Error(details?.error || "Please try again.");
      }
      if (data?.success) {
        setComplete(true);
        const message = kind === "topup" ? "The wallet has been credited."
          : data.held || data.order?.status === "held"
            ? "Your order is on hold until the Super Agent wallet is funded."
            : "Your payment was recorded. Check order history for delivery status.";
        showSuccess("Payment confirmed", message);
        onComplete?.();
      } else {
        showError("Payment not found yet", "If you were charged, check again shortly.");
      }
    } catch (error) {
      showError("Could not verify payment", error.message);
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  if (complete) return <Text style={{ color: c.textPrimary }}>Payment confirmed</Text>;
  return <View style={{ gap: 6 }}>
    <Text style={{ color: c.textPrimary }}>Awaiting Payment Verification</Text>
    <Pressable accessibilityRole="button" disabled={busy} onPress={verify}
      accessibilityState={{ busy, disabled: busy }}
      style={{ alignSelf: "flex-start", justifyContent: "center", minHeight: 44 }}>
      {busy ? <ActivityIndicator color={c.primary} /> :
        <Text style={{ color: c.primary, fontWeight: "700" }}>
          Verify Payment
        </Text>}
    </Pressable>
  </View>;
}

export default function PendingPayments({ refreshing, onComplete, includeTopups = true }) {
  const { c } = useTheme();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [records, setRecords] = useState([]);
  const [hasMore, setHasMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [showReference, setShowReference] = useState(false);
  const [enteredReference, setEnteredReference] = useState("");
  const reference = enteredReference.trim();
  const entryKind = /^ref_[A-Za-z0-9._=-]{4,96}$/.test(reference) ? "order"
    : includeTopups && /^wt_[A-Za-z0-9._=-]{5,97}$/.test(reference) ? "topup" : null;
  useFocusEffect(useCallback(() => {
    let active = true;
    const load = async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user || !active) return;
      const [orders, topups] = await Promise.all([
        supabase.from("mysti_payment_recovery").select("reference, kind, created_at")
          .eq("user_id", user.id).eq("is_test", IS_TEST_ENV).eq("kind", "order")
          .is("completed_at", null).order("created_at", { ascending: false }).limit(limit + 1),
        includeTopups ? supabase.from("wallet_topups").select("reference, created_at, amount")
          .eq("agent_id", user.id).in("status", ["pending", "failed"])
          .order("created_at", { ascending: false }).limit(limit + 1) : { data: [] },
      ]);
      if (!active) return;
      const rows = [...(orders.data ?? []), ...(topups.data ?? []).map((row) => ({ ...row, kind: "topup" }))]
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      setFailed(Boolean(orders.error || topups.error));
      setHasMore(rows.length > limit);
      setRecords(rows.slice(0, limit));
    };
    load().catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [includeTopups, limit, refreshing]));

  return <>
    {includeTopups && <View style={{ gap: 8, marginBottom: 8 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: showReference }}
        onPress={() => setShowReference((open) => !open)} style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={{ color: c.primary, fontWeight: "700" }}>Verify by payment reference</Text>
      </Pressable>
      {showReference && <>
        <TextInput accessibilityLabel="Paystack payment reference" placeholder="Paystack payment reference"
          placeholderTextColor={c.textMuted} autoCapitalize="none" autoCorrect={false} maxLength={110}
          value={enteredReference} onChangeText={setEnteredReference}
          style={{ color: c.textPrimary, borderColor: c.hairline, borderWidth: 1, borderRadius: 10, minHeight: 44, paddingHorizontal: 12 }} />
        {entryKind
          ? <PaymentRecoveryAction key={reference} reference={reference} kind={entryKind} onComplete={onComplete} />
          : <Text style={{ color: c.textMuted }}>Enter the reference from your Paystack receipt.</Text>}
      </>}
    </View>}
    {failed && <Text style={{ color: c.textMuted }}>Some payments could not be loaded. Pull to refresh.</Text>}
    {records.map((row) => <View key={row.kind + row.reference} style={{
      padding: 12, marginBottom: 8, borderWidth: 1, borderColor: c.hairline,
      backgroundColor: c.surface, borderRadius: 12, gap: 4,
    }}>
      <Text style={{ color: c.textPrimary, fontWeight: "700" }}>
        {row.kind === "topup" ? `Wallet top-up · Ghc ${Number(row.amount).toFixed(2)}` : "Data order"}
      </Text>
      <Text selectable style={{ color: c.textMuted }}>
        {new Date(row.created_at).toLocaleString("en-GH")} · {row.reference}
      </Text>
      <PaymentRecoveryAction reference={row.reference} kind={row.kind} onComplete={() => {
        setRecords((previous) => previous.filter((item) => item.reference !== row.reference));
        onComplete?.();
      }} />
    </View>)}
    {hasMore && <Pressable accessibilityRole="button" onPress={() => setLimit((count) => count + PAGE_SIZE)}
      style={{ minHeight: 44, justifyContent: "center" }}>
      <Text style={{ color: c.primary }}>Show more payments awaiting verification</Text>
    </Pressable>}
  </>;
}
