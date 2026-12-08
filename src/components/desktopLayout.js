import React from "react";
import { FlatList, Platform, View, useWindowDimensions } from "react-native";

const desktopWidth = 1024;
const extraLargeWidth = 1536;
const pageMaxWidth = 1600;

export function desktopPageWidth(width) {
  return Platform.OS === "web" && width >= desktopWidth ? Math.min(width, pageMaxWidth) : width;
}

export function DesktopFlatList({ renderItem, contentContainerStyle, desktopColumns = [2, 3], ...props }) {
  const { width, fontScale } = useWindowDimensions();
  const desktop = Platform.OS === "web" && width >= desktopWidth;
  const columns = desktop && fontScale <= 1.25
    ? desktopColumns[width >= extraLargeWidth ? 1 : 0]
    : 1;
  const renderCell = columns === 1 ? renderItem : (info) => (
    <View dataSet={{ desktopCell: "true" }}
      style={{ flexBasis: `${100 / columns}%`, flexShrink: 0, minWidth: 0, paddingHorizontal: 8 }}>
      {renderItem(info)}
    </View>
  );

  return (
    <FlatList
      {...props}
      dataSet={{ desktopList: "true" }}
      key={columns}
      numColumns={columns}
      renderItem={renderCell}
      contentContainerStyle={[contentContainerStyle, desktop && {
        width: "100%", maxWidth: pageMaxWidth, alignSelf: "center",
      }]}
    />
  );
}

export function installDesktopLayout() {
  if (Platform.OS !== "web" || typeof document === "undefined") return;
  if (document.getElementById("mysti-desktop-layout")) return;
  const style = document.createElement("style");
  style.id = "mysti-desktop-layout";
  style.textContent = `
    @media (min-width: ${desktopWidth}px) {
      :root { --mysti-page: ${pageMaxWidth}px; --mysti-grid-gap: 20px; --mysti-card-columns: 3; --mysti-dense-columns: 4; }
      [data-desktop-frame],
      [data-desktop-page] > div:first-child {
        width: 100% !important;
        max-width: var(--mysti-page) !important;
        margin-inline: auto !important;
      }
      [data-desktop-layout="split"],
      [data-desktop-layout="cards"],
      [data-desktop-layout="dense"],
      [data-desktop-page="split"] > div:first-child,
      [data-desktop-page="reading"] > div:first-child,
      [data-desktop-page="cards"] > div:first-child {
        display: grid !important;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: var(--mysti-grid-gap) !important;
        align-items: start;
        align-content: start;
      }
      [data-desktop-layout="cards"],
      [data-desktop-page="cards"] > div:first-child {
        grid-template-columns: repeat(var(--mysti-card-columns), minmax(0, 1fr));
      }
      [data-desktop-layout="dense"] {
        grid-template-columns: repeat(var(--mysti-dense-columns), minmax(0, 1fr));
      }
      [data-desktop-layout="metrics"] {
        display: grid !important;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: var(--mysti-grid-gap) !important;
      }
      :is([data-desktop-layout="cards"], [data-desktop-layout="dense"], [data-desktop-layout="metrics"]) > *,
      [data-desktop-page="cards"] > div:first-child > * {
        width: auto !important;
        align-self: stretch !important;
      }
      [data-desktop-layout] > *,
      [data-desktop-page] > div:first-child > * { min-width: 0; }
      [data-desktop-span] { grid-column: 1 / -1; }
      [data-desktop-page="reading"] > div:first-child,
      [data-desktop-frame="reading"] { max-width: 1120px !important; }
      [data-desktop-layout="auth"] {
        display: grid !important;
        grid-template-columns: minmax(320px, 0.85fr) minmax(480px, 1.15fr);
        grid-template-rows: minmax(0, 1fr);
        min-height: 0;
      }
      [data-desktop-auth="brand"] {
        justify-content: center;
        padding: 40px !important;
        border-radius: 0 !important;
      }
      [data-desktop-auth="form"] {
        width: 100%;
        max-width: 600px;
        margin-inline: auto;
        justify-content: center;
        min-height: 0;
      }
      [data-desktop-page="home-networks"] > div:first-child {
        align-self: stretch !important;
        display: grid !important;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 12px !important;
      }
      [data-desktop-page="home-networks"] { overflow-x: hidden !important; }
      [data-desktop-network-card] { margin-right: 0 !important; }
      [data-desktop-network-card] > div:first-child { width: 100% !important; }
      [data-desktop-privacy-back] { left: max(24px, calc((100vw - 1120px) / 2 - 48px)) !important; }
    }
    @media (min-width: ${extraLargeWidth}px) {
      :root { --mysti-grid-gap: 24px; --mysti-card-columns: 4; --mysti-dense-columns: 5; }
    }
  `;
  document.head.appendChild(style);
}
