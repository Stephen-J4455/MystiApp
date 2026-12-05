import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { supabase } from "../lib/supabase";

export default function PriorityNotification({ userId }) {
  const [notification, setNotification] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const mounted = useRef(false);
  const acknowledging = useRef(false);

  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const { data, error: failure } = await supabase.from("notifications")
        .select("id, title, message")
        .eq("user_id", userId)
        .eq("type", "high_priority")
        .is("acknowledged_at", null)
        .order("created_at", { ascending: true, nullsFirst: false })
        .order("id", { ascending: true })
        .limit(1);
      if (failure) throw failure;
      if (mounted.current && id === request.current) setNotification(data?.[0] ?? null);
    } catch (failure) {
      if (mounted.current && failure.code !== "42703" && failure.code !== "PGRST204") {
        console.warn("Could not load priority notifications:", failure.message);
      }
    }
  }, [userId]);

  useEffect(() => {
    mounted.current = true;
    load();
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") load();
    });
    const channel = supabase.channel(`priority-notifications:${userId}:${Date.now()}`)
      .on("postgres_changes", {
        event: "*", schema: "public", table: "notifications", filter: `user_id=eq.${userId}`,
      }, load)
      .subscribe((status) => {
        if (status === "SUBSCRIBED") load();
      });
    const timer = setInterval(() => {
      if (AppState.currentState === "active") load();
    }, 30_000);
    return () => {
      mounted.current = false;
      request.current++;
      clearInterval(timer);
      appState.remove();
      void supabase.removeChannel(channel).catch(() => {});
    };
  }, [load, userId]);

  const acknowledge = async () => {
    if (acknowledging.current || !notification) return;
    acknowledging.current = true;
    setSaving(true);
    setError("");
    try {
      const { data, error: failure } = await supabase.from("notifications")
        .update({ acknowledged_at: new Date().toISOString(), read: true })
        .eq("user_id", userId)
        .eq("type", "high_priority")
        .eq("id", notification.id)
        .select("id")
        .maybeSingle();
      if (failure || !data) throw failure ?? new Error("Notification unavailable");
      if (mounted.current) {
        request.current++;
        setNotification((current) => current?.id === notification.id ? null : current);
        load();
      }
    } catch {
      if (mounted.current) setError("Could not save the acknowledgement. Try again.");
    } finally {
      acknowledging.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  if (!notification) return null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => {}}>
      <View style={styles.backdrop}>
        <View accessibilityViewIsModal style={styles.card}>
          <View style={styles.symbol}>
            <Ionicons name="warning" size={29} color="#FACC6B" accessibilityLabel="Warning" />
          </View>
          <ScrollView style={styles.content} contentContainerStyle={styles.copy}>
            <Text accessibilityRole="header" style={styles.title}>{notification.title || "High priority notification"}</Text>
            {!!notification.message && <Text style={styles.message}>{notification.message}</Text>}
            {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
          </ScrollView>
          <Pressable accessibilityRole="button" accessibilityState={{ disabled: saving, busy: saving }}
            disabled={saving} onPress={acknowledge}
            style={({ pressed }) => [styles.button, (saving || pressed) && styles.buttonDim]}>
            <Text style={styles.buttonText}>{saving ? "Acknowledging…" : "Acknowledge"}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1, padding: 24, alignItems: "center", justifyContent: "center",
    backgroundColor: "rgba(4, 12, 15, 0.72)",
  },
  card: {
    width: "100%", maxWidth: 430, maxHeight: "80%", padding: 20, gap: 16,
    backgroundColor: "#172526", borderColor: "#755C2E", borderWidth: 1, borderRadius: 22,
  },
  symbol: {
    alignSelf: "center", width: 56, height: 56, borderRadius: 28,
    backgroundColor: "#45361E", alignItems: "center", justifyContent: "center",
  },
  content: { flexGrow: 0, flexShrink: 1 },
  copy: { gap: 9 },
  title: { color: "#FFFFFF", fontSize: 21, fontWeight: "800", textAlign: "center" },
  message: { color: "#DCE5E5", lineHeight: 21, textAlign: "center" },
  error: { color: "#FFD49C", textAlign: "center" },
  button: {
    minHeight: 46, borderRadius: 11, backgroundColor: "#FACC6B",
    justifyContent: "center", alignItems: "center", padding: 9,
  },
  buttonDim: { opacity: 0.72 },
  buttonText: { fontSize: 15, color: "#221800", fontWeight: "800" },
});
