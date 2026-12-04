import React from "react";
import { Image, Platform, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";

export const AD_LAYOUTS = [
  ["background", "Background"],
  ["left", "Image left"],
  ["right", "Image right"],
  ["top", "Image top"],
  ["text", "Text only"],
];

const palettes = {
  teal: { background: "#082420", accent: "#5CF0C8" },
  navy: { background: "#102345", accent: "#9EC9FF" },
  plum: { background: "#31183B", accent: "#E8BAFF" },
  amber: { background: "#392313", accent: "#FFD192" },
};
export const AD_ICONS = [
  ["", "None"], ["storefront-outline", "Store"],
  ["briefcase-outline", "Business"], ["megaphone-outline", "Announcement"],
  ["gift-outline", "Offer"], ["flash-outline", "Utilities"],
];

export function normalizeAdColor(value) {
  if (typeof value !== "string") return null;
  const hex = value.trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(hex)) return "#" + hex.replace(/./g, (digit) => digit + digit).toUpperCase();
  return /^[0-9a-f]{6}$/i.test(hex) ? "#" + hex.toUpperCase() : null;
}

export function adBackgroundColor(design) {
  return normalizeAdColor(design?.background_color) ||
    (Object.hasOwn(palettes, design?.palette) ? palettes[design.palette] : palettes.teal).background;
}

export function adTextColor(design) {
  return normalizeAdColor(design?.text_color) ||
    (isLightColor(adBackgroundColor(design)) ? "#000000" : "#FFFFFF");
}

function isLightColor(color) {
  const channels = [1, 3, 5].map((offset) => {
    const channel = parseInt(color.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722 > 0.179;
}

export function normalizeAdDesign(design) {
  const layout = AD_LAYOUTS.some(([key]) => key === design?.layout)
    ? design.layout : "background";
  const opacity = typeof design?.opacity === "number" && Number.isFinite(design.opacity)
    ? Math.min(100, Math.max(0, design.opacity))
    : layout === "background" ? 35 : 100;
  return {
    layout,
    opacity,
    palette: Object.hasOwn(palettes, design?.palette) ? design.palette : "teal",
    background_color: normalizeAdColor(design?.background_color),
    text_color: normalizeAdColor(design?.text_color),
    logo_url: typeof design?.logo_url === "string" && /^https?:\/\//i.test(design.logo_url)
      ? design.logo_url : null,
    icon: AD_ICONS.some(([key]) => key === design?.icon) ? design.icon : "",
  };
}

export default function AdCreative({ ad, compact, logoUri }) {
  const design = normalizeAdDesign(ad.design);
  const { layout, opacity, icon } = design;
  const logo = logoUri || design.logo_url;
  const background = adBackgroundColor(design);
  const lightBackground = isLightColor(background);
  const textColor = adTextColor(design);
  const accent = design.text_color || design.background_color ? textColor : palettes[design.palette].accent;
  const hasImage = Boolean(ad.image_url && layout !== "text");
  const side = hasImage && (layout === "left" || layout === "right");
  const top = hasImage && layout === "top";
  return (
    <View style={[styles.card, { backgroundColor: background },
      side && (layout === "left" ? styles.left : styles.right)]}>
      {hasImage && (
        <Image accessible={false} source={{ uri: ad.image_url }} resizeMode="cover"
          style={[side ? styles.sideImage : top ? styles.topImage : styles.backgroundImage,
            { opacity: opacity / 100 }]} />
      )}
      {hasImage && layout === "background" && (
        <View style={[styles.scrim, { backgroundColor: lightBackground ? "rgba(255,255,255,0.55)" : "rgba(0,0,0,0.55)" }]} />
      )}
      <View style={[styles.copy, (compact || side || top) && styles.compactCopy]}>
        {(logo || icon) && (
          <View style={styles.brand}>
            {logo && <Image accessible={false} source={{ uri: logo }} resizeMode="contain" style={styles.logo} />}
            {!!icon && <Ionicons accessible={false} name={icon} size={18} color={accent} />}
          </View>
        )}
        <Text style={[styles.title, { color: textColor }, (compact || side) && styles.compactTitle]} numberOfLines={2}>{ad.title}</Text>
        {!!ad.description && <Text style={[styles.description, { color: textColor }]} numberOfLines={top ? 1 : side ? 2 : 3}>{ad.description}</Text>}
        <View style={styles.action}>
          <Text style={[styles.actionLabel, { color: accent }]} numberOfLines={1}>{ad.action_text || "Learn More"}</Text>
          <Ionicons accessible={false} name="arrow-forward" size={13} color={accent} />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { flex: 1, minHeight: 168, overflow: "hidden" },
  left: { flexDirection: "row" },
  right: { flexDirection: "row-reverse" },
  copy: { flex: 1, minWidth: 0, justifyContent: "center", padding: 16, gap: 5 },
  compactCopy: { padding: 10, gap: 4 },
  backgroundImage: { ...StyleSheet.absoluteFillObject, width: "100%", height: "100%" },
  scrim: { ...StyleSheet.absoluteFillObject },
  sideImage: { width: "36%", alignSelf: "stretch" },
  topImage: { width: "100%", height: 54 },
  brand: { flexDirection: "row", alignItems: "center", gap: 6 },
  logo: { width: 25, height: 25, borderRadius: 5 },
  title: { fontSize: 19, fontFamily: Platform.select({ android: "serif", default: "Georgia" }) },
  compactTitle: { fontSize: 15 },
  description: { fontSize: 12, lineHeight: 16 },
  action: { flexDirection: "row", alignItems: "center", gap: 5, marginTop: 3 },
  actionLabel: { fontSize: 12, fontWeight: "700", flexShrink: 1 },
});
