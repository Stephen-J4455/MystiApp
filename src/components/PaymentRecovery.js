import React, { useCallback, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { Ionicons } from "@expo/vector-icons";
import { useTheme } from "../contexts/ThemeContext";
import { useNotification } from "../contexts/NotificationContext";
import { getEdgeFunctionName, IS_TEST_ENV } from "../lib/env";
import { supabase } from "../lib/supabase";
import { PrimaryButton } from "./ui";

const PAGE_SIZE = 25;

export function PaymentRecoveryAction({ reference, kind, onComplete, onFailed }) {
  const { c } = useTheme();
  const { showError, showSuccess } = useNotification();
  const [busy, setBusy] = useState(false);
  const [complete, setComplete] = useState(false);
  const [paymentFailed, setPaymentFailed] = useState(false);
  const working = useRef(false);
  const verify = async () => {
    if (working.current || complete || paymentFailed) return;
    working.current = true;
    setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke(
        getEdgeFunctionName(kind === "topup" ? "verify-wallet-topup" : "verify-payment"),
        { body: { reference, action: "verify" } },
      );
      if (error) {
        const details = await error.context?.clone().json().catch(() => null);
        if (details?.failed) {
          setPaymentFailed(true);
          onFailed?.();
          return;
        }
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
  if (paymentFailed) return <Text style={{ color: c.textPrimary }}>Payment failed</Text>;
  if (complete) return <Text style={{ color: c.textPrimary }}>Payment confirmed</Text>;
  if (kind === "topup") return (
    <View style={{
      gap: 8, paddingTop: 10, marginTop: 4,
      borderTopWidth: 1, borderTopColor: c.hairline,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Ionicons name="time-outline" size={16} color={c.textMuted} />
        <Text style={{ flex: 1, color: c.textSecondary }}>Awaiting payment verification</Text>
      </View>
      <PrimaryButton title="Verify payment" icon="shield-checkmark-outline"
        loading={busy} onPress={verify} />
    </View>
  );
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

export default function PendingPayments({ refreshing, onComplete }) {
  const { c } = useTheme();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [records, setRecords] = useState([]);
  const [hasMore, setHasMore] = useState(false);
  const [failed, setFailed] = useState(false);
  useFocusEffect(useCallback(() => {
    let active = true;
    const load = async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user || !active) return;
      const { data, error } = await supabase.from("mysti_payment_recovery").select("reference, created_at, failed_at")
        .eq("user_id", user.id).eq("is_test", IS_TEST_ENV).eq("kind", "order")
        .is("completed_at", null).order("created_at", { ascending: false }).limit(limit + 1);
      if (!active) return;
      const rows = data ?? [];
      setFailed(Boolean(error));
      setHasMore(rows.length > limit);
      setRecords(rows.slice(0, limit));
    };
    load().catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [limit, refreshing]));

  return <>
    {failed && <Text style={{ color: c.textMuted }}>Some payments could not be loaded. Pull to refresh.</Text>}
    {records.map((row) => <View key={row.reference} style={{
      padding: 12, marginBottom: 8, borderWidth: 1, borderColor: c.hairline,
      backgroundColor: c.surface, borderRadius: 12, gap: 4,
    }}>
      <Text style={{ color: c.textPrimary, fontWeight: "700" }}>
        Data order
      </Text>
      <Text selectable style={{ color: c.textMuted }}>
        {new Date(row.created_at).toLocaleString("en-GH")} · {row.reference}
      </Text>
      {row.failed_at ? <Text style={{ color: c.textPrimary }}>Payment failed</Text> : <PaymentRecoveryAction reference={row.reference} kind="order" onComplete={() => {
        setRecords((previous) => previous.filter((item) => item.reference !== row.reference));
        onComplete?.();
      }} />}
    </View>)}
    {hasMore && <Pressable accessibilityRole="button" onPress={() => setLimit((count) => count + PAGE_SIZE)}
      style={{ minHeight: 44, justifyContent: "center" }}>
      <Text style={{ color: c.primary }}>Show more payments awaiting verification</Text>
    </Pressable>}
  </>;
}
