import React, { useEffect, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../contexts/ThemeContext";

const playStoreUrl = "https://play.google.com/store/apps/details?id=com.stephenj2.mystiwanebusiness&pcampaignid=web_share";
const dismissalKey = "mysti-play-store-prompt-dismissed";

export default function PlayStorePrompt() {
  const { c } = useTheme();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (Platform.OS !== "web" || !/Android/i.test(globalThis.navigator?.userAgent ?? "")) return;
    let dismissed = false;
    try {
      dismissed = sessionStorage.getItem(dismissalKey) === "yes";
    } catch {
      // The prompt also works in browsers that disable session storage.
    }
    if (!dismissed) setVisible(true);
  }, []);

  const dismiss = () => {
    setVisible(false);
    try {
      sessionStorage.setItem(dismissalKey, "yes");
    } catch {
      // The prompt remains dismissed for the current page.
    }
  };

  if (!visible) return null;
  return (
    <View style={[styles.banner, { backgroundColor: c.surface, borderColor: c.hairline }]}>
      <View style={styles.copy}>
        <Text style={[styles.title, { color: c.textPrimary }]}>Get the Mysti app</Text>
        <Pressable accessibilityRole="link" href={playStoreUrl} style={styles.action}>
          <Text style={[styles.link, { color: c.textPrimary }]}>Download on Google Play</Text>
        </Pressable>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel="Dismiss app download prompt"
        onPress={dismiss} style={styles.action}>
        <Text style={{ color: c.textSecondary }}>Dismiss</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingTop: 6, borderBottomWidth: 1 },
  copy: { flex: 1 },
  title: { fontWeight: "700", fontSize: 16 },
  action: { minHeight: 44, justifyContent: "center" },
  link: { fontSize: 14, fontWeight: "600", textDecorationLine: "underline" },
});
