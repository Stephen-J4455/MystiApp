import React, { useState, useEffect, useRef, useMemo } from "react";
import {
  TouchableOpacity,
  Text,
  View,
  ScrollView,
  Linking,
  ImageBackground,
  Animated,
  StyleSheet,
  Platform,
  AppState,
  useWindowDimensions,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { Ionicons } from "@expo/vector-icons";
import { paymentDisplayText } from "../lib/paymentDisplay";
import { LinearGradient } from "expo-linear-gradient";
import { useIsFocused } from "@react-navigation/native";
import { supabase } from "../lib/supabase";
import { desktopPageWidth } from "../components/desktopLayout";
import { useProfile } from "../contexts/ProfileContext";
import { formatOrderStatusLabel, resolveOrderStatus } from "../lib/orderStatus";
import { useOrderStatusDisplay } from "../services/orderStatusDisplay";
import { useNotification } from "../contexts/NotificationContext";
import { useTheme } from "../contexts/ThemeContext";
import { useDockBottomPadding } from "../hooks/useDockBottomPadding";
import { removeChannelSafe, uniqueTopic } from "../lib/realtime";
import { splitReceiptNumber } from "../lib/receiptNumber";
import { fetchSubAgentActivity } from "../lib/superAgentRoster";
import { preloadDataPackages } from "../services/superAgentService";
import { preloadHistoryFirstPage } from "../services/historyPrefetch";
import {
  canReorderHeldOrders,
  isHeldWindowElapsed,
  isReorderableHeldOrder,
  reorderHeldOrder,
} from "../lib/heldOrderReorder";
import { fonts, networks } from "../components/theme";
import AdCreative from "../components/AdCreative";

// Contact numbers and the WhatsApp opener both come from lib/whatsapp.js.
// The admin number used to be defined HERE as "45GU7PROOYDFE1", which is a
// WhatsApp BUSINESS ACCOUNT ID, not a phone number. See lib/whatsapp.js for
// why the `wa.me/message/<id>` form silently drops the message body.
// Do not reintroduce local copies of these constants.
import {
  ADMIN_WHATSAPP,
  SUPPORT_WHATSAPP,
  WHATSAPP_CHANNEL_URL,
  openWhatsApp,
} from "../lib/whatsapp";

// Width of the super-agent drawer. Doubles as the closed slide distance so
// the panel parks fully off-screen instead of peeking past the right edge.
const DRAWER_WIDTH = 292;
const FEATURE_GUTTER = 20;
const AD_GAP = 12;
const AD_FIELDS = "id,title,description,image_url,action_text,action_url,website_url";

const formatGhc = (value) => `Ghc ${Number(value || 0).toFixed(2)}`;

// Order status -> label + pill colours. Delegates to the shared, per-scheme
// tone table in theme.js so every screen agrees on wording and colour.
// "cancelled" is deliberately distinct from "failed": both read red (a dead
// order is an error signal) but the label keeps them distinguishable, which
// matches ReceiptScreen rendering the raw status.
const statusTone = (status, tones) => {
  switch (String(status || "").toLowerCase()) {
    case "completed":
    case "success":
      return tones.completed;
    case "delivered":
      return { ...tones.completed, label: "Delivered" };
    case "processing":
      return tones.processing;
    case "pending":
      return tones.pending;
    case "failed":
      return tones.failed;
    case "cancelled":
    case "canceled": // US spelling, in case the backend ever uses it
      return tones.cancelled;
    case "refunded":
      return tones.refunded;
    // Lifecycle states the app owns itself. Both are in the shared map now, so
    // this is a lookup rather than a special case - but the case is spelled out
    // because the previous default-to-null behaviour silently dropped the pill.
    case "held":
      return tones.held;
    case "expired":
      return tones.expired;
    default:
      return null;
  }
};

const relativeTime = (iso) => {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const diff = Date.now() - then;
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;

  if (diff < minute) return "Just now";
  if (diff < hour) return `${Math.floor(diff / minute)}m ago`;
  if (diff < day) return `${Math.floor(diff / hour)}h ago`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });
};

// ---------------------------------------------------------------------------
// Sub-agent activity rows, normalised for the activity card
// ---------------------------------------------------------------------------
// The card renders ONE row shape - title, meta, amount, status pill - and the
// roster feeds it three different tables: `agent_orders` (a purchase),
// `wallet_topups` (money in) and `super_agent_wallet_ledger` (any wallet
// movement). Each is mapped onto that shape HERE rather than in the render,
// because a row that has to be interpreted conditionally while it is being
// drawn is how "N/A" and a bare "-" start appearing in the amount column.
//
// `activityTitle` is "what happened"; `activityMeta` is the supporting detail
// line. Keeping them distinct is what stops a top-up from rendering as
// "Data Bundle · Bundle".

/**
 * A wallet movement's direction. `entry_type` is 'credit' or 'debit'; anything
 * else is not a movement that can be honestly labelled, so it falls through to
 * a neutral word rather than being guessed at.
 */
const ledgerEntryLabel = (entryType) => {
  const key = String(entryType || "").trim().toLowerCase();
  if (key === "credit") return "Wallet top-up";
  if (key === "debit") return "Wallet debit";
  return "Wallet movement";
};

/**
 * Whether a row's amount ADDS to the wallet rather than spending from it.
 *
 * Sign is load-bearing on this card and only here: every row that came before
 * was a purchase, so a leading "-" was unambiguous. A top-up is money arriving,
 * and rendering "-Ghc 500.00" for it reads as a charge.
 */
const isCreditRow = (row) => {
  if (row?.source === "sub_agent_topup") return true;
  if (row?.source === "sub_agent_ledger") {
    return String(row.entry_type || "").trim().toLowerCase() === "credit";
  }
  return false;
};

/**
 * Maps a row from `fetchSubAgentActivity` onto the card's shape.
 *
 * Only the display fields are set. The row's real columns (`status`, `id`,
 * `amount`, `offer_title`) are left untouched underneath, because the Receipt
 * screen, the reorder path and `statusTone` all read those directly and must
 * not find a rewritten copy.
 */
const normalizeActivityRow = (row) => {
  const source = row?.source;
  const subAgentName = row?.subAgentName || "Sub-agent";
  const credit = isCreditRow(row);

  if (source === "sub_agent_topup") {
    // `fetchSubAgentActivity` resolves `subAgentName` through the roster, so the
    // real name is available here. "You" is that resolver's output for a
    // self-funded top-up, and "Wallet top-up by You" reads as a mistake, so the
    // attribution is dropped entirely for the caller's own funding.
    const isOwnFunding = !row.isSubAgentTransaction;
    return {
      ...row,
      activityTitle: isOwnFunding
        ? "Wallet top-up"
        : `Wallet top-up by ${subAgentName}`,
      activityMeta: row.channel
        ? `${paymentDisplayText(String(row.channel).toUpperCase())} · ${subAgentName}`
        : `Wallet funding · ${subAgentName}`,
      activityAmount: `${credit ? "+" : "-"}${formatGhc(row.amount)}`,
      activityActionable: false,
    };
  }

  if (source === "sub_agent_ledger") {
    return {
      ...row,
      activityTitle: `${ledgerEntryLabel(row.entry_type)} · ${subAgentName}`,
      activityMeta: "Wallet movement",
      activityAmount: `${credit ? "+" : "-"}${formatGhc(row.amount)}`,
      activityActionable: false,
    };
  }

  // A sub-agent order. `agent_orders` carries no `data_amount` column - the
  // size lives inside `offer_title` - so the network is the useful second line
  // and the sub-agent's name is what a super agent is actually scanning for.
  return {
    ...row,
    activityTitle: row.offer_title || "Data purchase",
    activityMeta: [
      row.network ? String(row.network).toUpperCase() : null,
      `by ${subAgentName}`,
    ]
      .filter(Boolean)
      .join(" · "),
    activityAmount: row.amount ? `-${formatGhc(row.amount)}` : "N/A",
    activityActionable: true,
  };
};

/**
 * The receipt number for a row, or null.
 *
 * `getReceiptNumber` derives `MYS-<id>` from the row's primary key, which is
 * correct for `orders` and `agent_orders` and wrong for everything else: a
 * `wallet_topups` or ledger id rendered under the `MYS-AG-` prefix is a number
 * support can look up and find nothing. The two new row kinds are therefore
 * excluded here rather than trusted to `orderType`.
 */
const receiptForRow = (row) => {
  if (!row || row.activityActionable === false) return null;
  return splitReceiptNumber(row);
};

// Builds an entrance style: fade + rise, staggered by `index`.
const useEntrance = (index, duration = 280) => {
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration,
      delay: 35 * index,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [progress, duration, index]);

  return {
    opacity: progress,
    transform: [
      {
        translateY: progress.interpolate({
          inputRange: [0, 1],
          outputRange: [14, 0],
        }),
      },
    ],
  };
};

// `styles` and `c` are passed in rather than read from module scope: the
// stylesheet is per-colour-scheme now, so this helper has no way to reach
// the active palette on its own.
function SectionHead({ eyebrow, title, action, onAction, styles, c }) {
  return (
    <View style={styles.sectionHead}>
      <View style={styles.sectionHeadText}>
        {eyebrow ? <Text style={styles.sectionEyebrow}>{eyebrow}</Text> : null}
        <Text style={styles.sectionTitle}>{title}</Text>
      </View>
      {action ? (
        <TouchableOpacity
          style={styles.sectionAction}
          onPress={onAction}
          activeOpacity={0.7}
          hitSlop={8}
        >
          <Text style={styles.sectionActionText}>{action}</Text>
          <Ionicons name="arrow-forward" size={13} color={c.mint} />
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export default function HomeScreen({ navigation }) {
  const statusDisplay = useOrderStatusDisplay();
  const { c, isDark, statusTone: tones } = useTheme();
  const styles = useStyles(c);
  const isFocused = useIsFocused();
  const { width, fontScale } = useWindowDimensions();
  const pageWidth = desktopPageWidth(width);
  const featureWidth = Math.max(1, pageWidth - FEATURE_GUTTER * 2);
  const compactFeatures = featureWidth / fontScale < 600;
  const slideWidth = Math.min(featureWidth, Math.max(240, Math.floor(featureWidth * (compactFeatures ? 0.78 : 0.52))));
  const adStep = slideWidth + AD_GAP;
  const adCardStyle = [styles.adCard, { width: slideWidth }];
  const adFillStyle = [styles.adCardFill, compactFeatures && styles.adCardFillCompact];
  const adTitleStyle = [styles.adTitle, compactFeatures && styles.adTitleCompact];
  // Clears the floating bottom dock so the footer text is never trapped
  // underneath it. Zero on web, where there is no dock.
  const dockPadding = useDockBottomPadding(16);
  const [user, setUser] = useState(null);
  // Role and ownership come from `public.user_profiles` via `ProfileProvider`.
  //
  // These four were LOCAL state resolved from the auth record, and that was the
  // bug: `user_metadata` is writable by the account owner via
  // `auth.updateUser()`, and `app_metadata` lives in the ACCESS TOKEN, which
  // supabase-js caches for up to an hour. So the hero could offer a wallet to an
  // account the server treats as a normal user, and a demotion could take up to
  // an hour to remove it. The context reads the same table every edge function
  // authorizes from and updates live.
  const {
    // `isSubAgent`, NOT `isAgent` - the context exposes `isSubAgent`, so
    // destructuring `isAgent` yielded `undefined`. That is falsy, so EVERY
    // sub-agent fell through the hero pill to the final `else` and rendered
    // "Held" instead of "Mirrored" - the exact label this refactor set out to
    // remove. A wrong property name is a silent `undefined` here, not a crash,
    // which is why the bundler and babel both passed.
    isSubAgent: isAgentRole,
    isSuperAgent: isSuperAgentRole,
    isNormalUser,
    profile,
    loading: profileLoading,
  } = useProfile();
  // Local aliases so the ~15 render sites below keep reading naturally. The
  // distinction from `*Role` above is deliberate: the context value is the
  // authority, these are just the same boolean under the name the JSX already
  // used. Nothing writes them.
  const isAgent = isAgentRole;
  const isSuperAgent = isSuperAgentRole;
  const [unreadCount, setUnreadCount] = useState(0);
  const [transactions, setTransactions] = useState([]);
  const [loadingTransactions, setLoadingTransactions] = useState(true);
  const [ads, setAds] = useState([]);
  const [loadingAds, setLoadingAds] = useState(true);
  const [currentAdIndex, setCurrentAdIndex] = useState(0);
  const [carouselPaused, setCarouselPaused] = useState(false);
  const [carouselDragging, setCarouselDragging] = useState(false);
  const slideCount = ads.length + (loadingAds ? 3 : 2);
  const [viewedAds, setViewedAds] = useState(new Set()); // Track viewed ads for impressions
  const [menuOpen, setMenuOpen] = useState(false);
  // The drawer host is a full-screen absolute overlay, so keeping it mounted
  // while closed means it sits on top of the very button that opens it. That
  // is fragile - whether it swallows the tap depends on how the platform
  // resolves pointerEvents - and the failure mode is silent: the button looks
  // dead. Tracking mount state explicitly removes the ambiguity; `menuOpen`
  // only drives the animation, `menuMounted` drives the presence in the tree.
  const [menuMounted, setMenuMounted] = useState(false);
  const [isEnterpriseSuperAgent, setIsEnterpriseSuperAgent] = useState(true);
  const [walletBalance, setWalletBalance] = useState(null);
  const [loadingWallet, setLoadingWallet] = useState(false);
  const adsScrollViewRef = useRef(null);
  const adRefs = useRef({}); // Refs for each ad component
  const { showSuccess, showError } = useNotification();
  // Id of the held order currently being retried, or null. One id rather than a
  // boolean so a second row cannot be tapped mid-flight and the tapped row shows
  // its own spinner.
  const [reorderingId, setReorderingId] = useState(null);
  const transactionsSkeletonOpacity = useRef(new Animated.Value(0.6)).current;
  const drawerAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!user || profileLoading || !profile || profile.id !== user.id) return;

    const prefetchOptions = {
      user,
      isSubAgent: isAgentRole,
      isSuperAgent: isSuperAgentRole,
      superAgentId: profile.superAgentId,
    };

    Promise.all([
      preloadDataPackages(prefetchOptions),
      preloadHistoryFirstPage({
        userId: user.id,
        isAgent: isAgentRole,
        isSuperAgent: isSuperAgentRole,
      }),
    ]).catch((error) => {
      console.warn("Could not prefetch screen data:", error);
    });
  }, [
    user?.id,
    user?.user_metadata?.tier_name,
    user?.app_metadata?.tier_name,
    profileLoading,
    profile?.id,
    profile?.role,
    profile?.superAgentId,
    isAgentRole,
    isSuperAgentRole,
  ]);

  // Open: mount first, then slide in. Close: slide out, then unmount once the
  // animation settles. Unmounting immediately would make the panel disappear
  // mid-slide instead of sliding away, which is why the mount flag exists
  // rather than gating the render on `menuOpen` alone.
  useEffect(() => {
    if (menuOpen) {
      setMenuMounted(true);
      const anim = Animated.timing(drawerAnim, {
        toValue: 1,
        duration: 220,
        useNativeDriver: true,
      });
      anim.start();
      return () => anim.stop();
    }

    const anim = Animated.timing(drawerAnim, {
      toValue: 0,
      duration: 220,
      useNativeDriver: true,
    });
    anim.start(({ finished }) => {
      if (finished) setMenuMounted(false);
    });
    return () => anim.stop();
  }, [drawerAnim, menuOpen]);

  const toggleMenu = () => {
    if (menuOpen) {
      setMenuOpen(false);
    } else {
      setMenuMounted(true);
      setMenuOpen(true);
    }
  };

  const drawerStyle = useMemo(
    () => ({
      transform: [
        {
          translateX: drawerAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [DRAWER_WIDTH + 40, 0],
          }),
        },
      ],
    }),
    [drawerAnim],
  );

  const heroEntrance = useEntrance(0);
  const quickEntrance = useEntrance(1);
  const suiteEntrance = useEntrance(2);
  const networkEntrance = useEntrance(3);
  const activityEntrance = useEntrance(4);
  const promoEntrance = useEntrance(1);

  // The badge lives in `app_metadata` ONLY - `user_profiles` has no column for
  // it. `app_metadata` is the service-role-only store, so it cannot be forged
  // by the account owner; the old `user_metadata`-first read could, via
  // `auth.updateUser()`, which is how a Pro account could grant itself the
  // Enterprise badge. See roles-and-badges.md.
  const badgeValue = String(
    user?.app_metadata?.super_agent_badge || "enterprise",
  ).toLowerCase();
  const isProSuperAgent = isSuperAgent && badgeValue === "pro";

  // Does this hero show a WALLET, as opposed to the "Your data hub" summary?
  //
  // A wallet row is not the same thing as holding the super agent role. A
  // sub-agent demoted from Super Agent still owns their `super_agent_wallets`
  // row - the table is keyed on `super_agent_id` and its RLS is
  // `super_agent_id = auth.uid()` with no role term - so their balance is real
  // and belongs on screen. Gating this on the role is what made the money look
  // like it had vanished.
  //
  // A NORMAL USER is the one case that is excluded outright. `isNormalUser`
  // must be in this expression, not just left to fall out of the other two:
  // `walletBalance !== null` is true for anyone with a stray row, and a normal
  // user cannot earn a legitimate one - `verify-wallet-topup` refuses their
  // payment outright because they have no super agent. If a row was ever
  // created for one by a bad backfill or a demotion, showing the hero would be
  // advertising a balance they can neither spend nor withdraw.
  //
  // A current super agent gets the wallet presentation even before their row
  // exists, because the top-up flow is what creates it; the amount itself still
  // renders the "Ghc —.—" placeholder until the read lands.
  const hasWallet = !isNormalUser && (isSuperAgent || walletBalance !== null);

  const networkCards = [
    {
      key: "mtn",
      name: "MTN",
      desc: "Super Fast Data",
      sub: "5G Ready",
      tag: "Best Value",
      accent: networks.mtn,
      image: require("../../assets/mtn.jpg"),
    },
    {
      key: "telecel",
      name: "Telecel",
      desc: "Voice & Bundles",
      sub: "Flexible Plans",
      tag: "Popular",
      accent: networks.telecel,
      image: require("../../assets/telecel.jpg"),
    },
    {
      key: "airteltigo",
      name: "AirtelTigo",
      desc: "Stay Connected",
      sub: "Daily Deals",
      tag: "Hot",
      accent: networks.airteltigo,
      image: require("../../assets/airteltigo.jpg"),
    },
  ];

  useEffect(() => {
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(transactionsSkeletonOpacity, {
          toValue: 1,
          duration: 800,
          useNativeDriver: true,
        }),
        Animated.timing(transactionsSkeletonOpacity, {
          toValue: 0.6,
          duration: 800,
          useNativeDriver: true,
        }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [transactionsSkeletonOpacity]);

  useEffect(() => {
    getCurrentUser();
    fetchUnreadNotifications();

    // Add listener to refresh data when returning to screen
    const unsubscribe = navigation.addListener("focus", () => {
      checkAgentStatus({ refreshTransactions: false });
      fetchUnreadNotifications(); // Refresh notification count when screen comes into focus
      setViewedAds(new Set()); // Reset viewed ads when returning to screen
    });

    return unsubscribe;
  }, [navigation]);

  // Real-time notification count updates
  useEffect(() => {
    const subscriptionRef = { current: null };

    const setupRealtimeSubscription = async () => {
      try {
        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (user) {
          subscriptionRef.current = supabase
            .channel(uniqueTopic("notification_count_realtime"))
            .on(
              "postgres_changes",
              {
                event: "INSERT",
                schema: "public",
                table: "notifications",
                filter: `user_id=eq.${user.id}`,
              },
              (payload) => {
                // Increment count if the new notification is unread
                if (!payload.new.read) {
                  setUnreadCount((prev) => prev + 1);
                }
              },
            )
            .on(
              "postgres_changes",
              {
                event: "UPDATE",
                schema: "public",
                table: "notifications",
                filter: `user_id=eq.${user.id}`,
              },
              (payload) => {
                // Handle read status changes
                if (payload.old.read !== payload.new.read) {
                  if (payload.new.read) {
                    // Marked as read - decrement count
                    setUnreadCount((prev) => Math.max(0, prev - 1));
                  } else {
                    // Marked as unread - increment count
                    setUnreadCount((prev) => prev + 1);
                  }
                }
              },
            )
            .on(
              "postgres_changes",
              {
                event: "DELETE",
                schema: "public",
                table: "notifications",
                filter: `user_id=eq.${user.id}`,
              },
              (payload) => {
                // Decrement count if the deleted notification was unread
                if (!payload.old.read) {
                  setUnreadCount((prev) => Math.max(0, prev - 1));
                }
              },
            )
            .subscribe();
        }
      } catch (error) {
        console.error(
          "Error setting up notification count realtime subscription:",
          error,
        );
      }
    };

    setupRealtimeSubscription();

    // Cleanup subscription on unmount
    return () => {
      removeChannelSafe(subscriptionRef.current);
    };
  }, []);

  // Real-time updates for transactions
  useEffect(() => {
    let ordersSubscription = null;
    let agentOrdersSubscription = null;
    let rosterOrdersSubscription = null;

    const setupTransactionsRealtime = async () => {
      try {
        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (user) {
          // Subscribe to regular orders
          ordersSubscription = supabase
            .channel(uniqueTopic("home_orders_realtime"))
            .on(
              "postgres_changes",
              {
                event: "*",
                schema: "public",
                table: "orders",
                filter: `user_id=eq.${user.id}`,
              },
              (payload) => {
                if (payload.eventType === "DELETE") {
                  removeRecentTransaction(payload.old?.id);
                  return;
                }
                upsertRecentTransaction(payload.new, "regular");
              },
            )
            .subscribe();

          // Subscribe to sub-agent orders using the PROFILE role, not a wallet.
          // `isAgentRole` comes from `public.user_profiles`; the old test read
          // `user_metadata.role` / `user_metadata.super_agent_id`, both of which
          // the account owner can rewrite with `auth.updateUser()`.
          if (isAgentRole) {
            agentOrdersSubscription = supabase
              .channel(uniqueTopic("home_agent_orders_realtime"))
              .on(
                "postgres_changes",
                {
                  event: "*",
                  schema: "public",
                  table: "agent_orders",
                  filter: `agent_id=eq.${user.id}`,
                },
                (payload) => {
                  if (payload.eventType === "DELETE") {
                    removeRecentTransaction(payload.old?.id);
                    return;
                  }
                  upsertRecentTransaction(payload.new, "agent");
                },
              )
              .subscribe();
          }

          // A super agent watches their ROSTER's orders on a different filter:
          // `super_agent_id`, not `agent_id`. Without this subscription the
          // list they see on Home was correct only until they pulled to refresh,
          // so a sub-agent's purchase made while the screen was open simply
          // never appeared - the list looked frozen while the business moved.
          //
          // `isSuperAgentRole` rather than a wallet read, for the same reason as
          // above: `ProfileProvider` holds the authoritative `user_profiles`
          // role. A full re-read is issued instead of patching the single row,
          // because the merged row carries the payment split and the sub-agent's
          // name, neither of which is in the realtime payload - splicing the
          // bare `payload.new` in would drop both.
          if (isSuperAgentRole) {
            rosterOrdersSubscription = supabase
              .channel(uniqueTopic("home_roster_orders_realtime"))
              .on(
                "postgres_changes",
                {
                  event: "*",
                  schema: "public",
                  table: "agent_orders",
                  filter: `super_agent_id=eq.${user.id}`,
                },
                () => {
                  fetchRecentTransactions(isAgentRole);
                },
              )
              .subscribe();
          }
        }
      } catch (error) {
        console.error(
          "Error setting up transactions realtime subscriptions:",
          error,
        );
      }
    };

    setupTransactionsRealtime();

    return () => {
      removeChannelSafe(ordersSubscription);
      removeChannelSafe(agentOrdersSubscription);
      removeChannelSafe(rosterOrdersSubscription);
    };
  }, []);

  // Super-agent wallet balance for the hero card, kept live.
  //
  // NOT gated on the role. `super_agent_wallets` is keyed on `super_agent_id`
  // and its RLS is `super_agent_id = auth.uid()` with no role term, so a
  // sub-agent demoted from Super Agent still owns their row and the balance is
  // still theirs. This effect used to return early for every non-super-agent,
  // which is why a demoted account with a real balance saw "Your data hub"
  // instead of the number.
  //
  // The read itself decides: no row means `walletBalance` stays null and the
  // hero falls back to the non-wallet presentation below.
  useEffect(() => {
    let cancelled = false;
    // Keyed by user id: the channel needs the id in its filter, which is only
    // known after `getUser()` resolves. Registering the channel in a ref as
    // soon as it exists is what makes cleanup reliable - a plain closure
    // variable is still null if the effect is torn down during the awaits, and
    // the channel then leaks and collides with the next mount.
    const walletChannelRef = { current: null };

    const loadWallet = async () => {
      try {
        setLoadingWallet(true);
        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (!user || cancelled) return;

        const { data, error } = await supabase
          .from("super_agent_wallets")
          .select("balance")
          .eq("super_agent_id", user.id)
          .maybeSingle();

        if (cancelled) return;
        if (error) {
          console.error("Wallet balance fetch error:", error);
        } else if (isNormalUser) {
          // A normal user has no legitimate wallet, so a row is not read even
          // though RLS would return one (`super_agent_id = auth.uid()` has no
          // role term). This is the belt to the hero gate's braces: hiding the
          // entry is a presentation concern, and a stray row from a bad
          // backfill or a demotion should never put a number on this screen.
          setWalletBalance(null);
        } else {
          setWalletBalance(Number(data?.balance || 0));
        }
      } catch (error) {
        console.error("Wallet balance error:", error);
      } finally {
        if (!cancelled) setLoadingWallet(false);
      }
    };

    const setupWalletRealtime = async () => {
      try {
        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (!user || cancelled) return;

        walletChannelRef.current = supabase
          .channel(uniqueTopic("home_wallet_balance_realtime"))
          .on(
            "postgres_changes",
            {
              event: "*",
              schema: "public",
              table: "super_agent_wallets",
              filter: `super_agent_id=eq.${user.id}`,
            },
            (payload) => {
              if (payload.eventType === "DELETE") {
                setWalletBalance(null);
                return;
              }
              setWalletBalance(Number(payload.new?.balance || 0));
            },
          )
          .subscribe((status, error) => {
            if (status === "SUBSCRIBED") {
              // Re-read after the socket is live so a balance change between
              // the initial query and subscription cannot leave a stale card.
              loadWallet();
            } else if (
              error ||
              status === "CHANNEL_ERROR" ||
              status === "TIMED_OUT"
            ) {
              console.warn(
                "Home wallet realtime subscription unavailable:",
                status,
                error,
              );
            }
          });
      } catch (error) {
        console.error("Home wallet realtime setup failed:", error);
      }
    };

    loadWallet();
    setupWalletRealtime();
    const unsubscribeFocus = navigation.addListener("focus", loadWallet);
    const appStateSubscription = AppState.addEventListener(
      "change",
      (state) => {
        if (state === "active") loadWallet();
      },
    );

    return () => {
      cancelled = true;
      unsubscribeFocus();
      appStateSubscription.remove();
      removeChannelSafe(walletChannelRef.current);
    };
    // `isNormalUser` is a dependency, not just `isSuperAgent`. Both flags are
    // set from the same async `getUser()` and start as false, so with only
    // `isSuperAgent` in the list this effect could run once BEFORE the role
    // resolved - reading a stray row for a normal user and rendering it. The
    // role flags flip together, so listing both means the read is re-attempted
    // with the correct authority once the role is actually known.
  }, [isSuperAgentRole, isNormalUser, navigation]);

  const scrollToFeature = (index) => {
    setCurrentAdIndex(index);
    adsScrollViewRef.current?.scrollTo({ x: index * adStep, animated: true });
  };

  useEffect(() => {
    if (!isFocused || loadingAds || carouselPaused || carouselDragging) return;
    const timer = setTimeout(() => {
      const nextIndex = (currentAdIndex + 1) % slideCount;
      setCurrentAdIndex(nextIndex);
      adsScrollViewRef.current?.scrollTo({ x: nextIndex * adStep, animated: true });
    }, 5000);
    return () => clearTimeout(timer);
  }, [isFocused, loadingAds, carouselPaused, carouselDragging, currentAdIndex, slideCount, adStep]);

  // Check ad visibility when ads are loaded
  useEffect(() => {
    if (ads.length > 0) {
      // Delay to ensure components are rendered
      setTimeout(() => {
        ads.forEach((ad) => {
          const checkVisibilityWithRetry = (retries = 3) => {
            const adRef = adRefs.current[ad.id];
            if (adRef && typeof adRef.measure === "function") {
              checkAdVisibility(ad.id, adRef);
            } else if (retries > 0) {
              setTimeout(() => checkVisibilityWithRetry(retries - 1), 200);
            }
          };
          checkVisibilityWithRetry();
        });
      }, 500);
    }
  }, [ads]);

  // Reset state when ads change
  useEffect(() => {
    setViewedAds(new Set());
  }, [ads]);

  useEffect(() => {
    setCurrentAdIndex(0);
    if (adsScrollViewRef.current) {
      adsScrollViewRef.current.scrollTo({ x: 0, animated: false });
    }
  }, [ads, adStep]);

  const getCurrentUser = async () => {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    setUser(user);

    // The role is NOT resolved here. `ProfileProvider` already holds the
    // authoritative `user_profiles` row and keeps it live over realtime, so
    // this function used to re-derive the same three flags from the auth
    // record - which is how the hero could show a wallet to an account the
    // server considered a normal user, and how a stale token role survived up
    // to an hour after a demotion.
    //
    // The only thing still needed from the auth record is the badge, which
    // `user_profiles` has no column for. It is read from `app_metadata` ONLY:
    // `user_metadata.super_agent_badge` is writable by the account owner via
    // `auth.updateUser()`, so the old `user_metadata`-first read let anyone
    // grant themselves the Enterprise badge.
    setIsEnterpriseSuperAgent(
      !isSuperAgentRole ||
        String(
          user?.app_metadata?.super_agent_badge || "enterprise",
        ).toLowerCase() !== "pro",
    );

    if (user) {
      try {
        // A sub-agent is one whose PROFILE says so. The old test also accepted
        // "has a `super_agent_id` in metadata", which the owner controls.
        const agentStatus = isAgentRole;

        await fetchRecentTransactions(agentStatus);
      } catch (error) {
        console.error("Error checking agent status:", error);
        // Fetch data even if agent check fails
        await fetchRecentTransactions(false);
      }
    } else {
      await fetchRecentTransactions(false);
    }
  };

  const checkAgentStatus = async ({ refreshTransactions = true } = {}) => {
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (user) {
        // The role flags are NOT re-set here. They come from
        // `ProfileProvider`, which holds the authoritative `user_profiles` row
        // and updates it live. The previous version re-derived them from the
        // auth record on every refresh, which meant a refresh could silently
        // reset the wallet gate using a stale token role - the exact bug that
        // let a demoted account keep seeing a balance.
        setIsEnterpriseSuperAgent(
          !isSuperAgentRole ||
            String(
              user?.app_metadata?.super_agent_badge || "enterprise",
            ).toLowerCase() !== "pro",
        );

        const agentStatus = isAgentRole;

        if (refreshTransactions) {
          fetchRecentTransactions(agentStatus);
        }
      }
    } catch (error) {
      console.error("Error checking agent status:", error);
      if (refreshTransactions) {
        fetchRecentTransactions(false);
      }
    }
  };

  const fetchUnreadNotifications = async () => {
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (user) {
        const { data, error } = await supabase
          .from("notifications")
          .select("id")
          .eq("user_id", user.id)
          .eq("read", false);

        if (error) {
          console.error("Error fetching unread notifications:", error);
        } else {
          setUnreadCount(data?.length || 0);
        }
      }
    } catch (error) {
      console.error("Error:", error);
    }
  };

  const normalizeTransaction = (transaction, orderType) => ({
    ...transaction,
    orderType,
    ...(orderType === "agent" && {
      displayName: transaction.recipient_name,
      displayPhone: transaction.recipient_phone,
    }),
  });

  const upsertRecentTransaction = (transaction, orderType) => {
    if (!transaction) return;
    const normalized = normalizeTransaction(transaction, orderType);
    setTransactions((prev) => {
      const next = [
        normalized,
        ...prev.filter((item) => item.id !== normalized.id),
      ];
      return next
        .sort(
          (a, b) =>
            new Date(b.created_at || 0).getTime() -
            new Date(a.created_at || 0).getTime(),
        )
        .slice(0, 5);
    });
  };

  const removeRecentTransaction = (transactionId) => {
    if (!transactionId) return;
    setTransactions((prev) => prev.filter((item) => item.id !== transactionId));
  };

  // Retries a held sub-agent order from the activity list. The window check, the
  // invoke and the error unwrapping all live in lib/heldOrderReorder.js so this
  // screen, the Receipt, History and the Held Orders screen cannot drift.
  // Re-reads the list on success so the row's status and the wallet balance both
  // reflect the new order.
  const handleReorderHeldOrder = async (transaction) => {
    setReorderingId(transaction.id);
    try {
      const result = await reorderHeldOrder(transaction);
      if (!result.ok) {
        showError("Reorder Failed", result.message);
        return;
      }
      showSuccess("Order Reordered", "The package was sent to Mys.");
      checkAgentStatus({ refreshTransactions: true });
    } finally {
      setReorderingId(null);
    }
  };

  const fetchRecentTransactions = async (agentStatus = isAgent) => {
    try {
      setLoadingTransactions(true);
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (user) {
        let data, error;

        if (agentStatus) {
          // Fetch from agent_orders for agents
          const result = await supabase
            .from("agent_orders")
            .select("*")
            .eq("agent_id", user.id)
            .order("created_at", { ascending: false })
            .limit(5);
          data = result.data;
          error = result.error;
        } else {
          // Fetch from regular orders for regular users
          const result = await supabase
            .from("orders")
            .select("*")
            .eq("user_id", user.id)
            .order("created_at", { ascending: false })
            .limit(5);
          data = result.data;
          error = result.error;
        }

        if (error) {
          console.error("Error fetching transactions:", error);
        } else {
          // Normalize transactions to include orderType and display fields
          let normalizedTransactions = (data || []).map((transaction) => ({
            ...transaction,
            orderType: agentStatus ? "agent" : "regular",
            ...(agentStatus && {
              displayName: transaction.recipient_name,
              displayPhone: transaction.recipient_phone,
            }),
          }));

          // ===================================================================
          // A super agent's Home list also carries their ROSTER's activity
          // ===================================================================
          // Both branches above select by `agent_id` or `user_id` - i.e. only
          // what the super agent did THEMSELVES. Their sub-agents' orders, top
          // ups and wallet movements were invisible on Home entirely, which is
          // the wrong screen for it: the super agent's whole job is running
          // that roster, and the Transactions screen (two taps deeper) showed
          // only its orders. Home is the screen they open.
          //
          // This block previously pulled in ONLY `status = 'held'` orders, on
          // the reasoning that held rows are the ones needing action. That is a
          // repair queue, not a business view: a super agent whose sub-agent
          // bought forty packages successfully saw an almost-empty list,
          // because none of those forty were held.
          //
          // `fetchSubAgentActivity` now merges all four roster sources - orders,
          // their payment records, top-ups and every wallet movement - and
          // names each row by its sub-agent. Per-source failures are caught
          // inside it, so a missing RLS policy degrades one kind of row instead
          // of blanking the section.
          //
          // Gated on `isSuperAgent` alone. The roster policies are keyed on
          // `user_profiles.super_agent_id`, so a non-super-agent's request
          // matches nothing; the guard makes that explicit and saves the four
          // round trips on every normal user's and sub-agent's Home screen.
          if (isSuperAgent) {
            const rosterRows = await fetchSubAgentActivity({
              superAgentId: user.id,
              // Over-fetched, then merged and re-capped below. Capping here
              // would let four sources compete for five slots and let one of
              // them crowd the others out.
              limit: 40,
              onWarning: (message) => {
                // Surfaced rather than swallowed: these reads fail CLOSED and
                // SILENTLY, so a missing policy would otherwise be
                // indistinguishable from "no sub-agent activity".
                console.warn("[home] roster activity:", message);
              },
            });

            const normalizedRoster = (rosterRows || []).map(normalizeActivityRow);

            // `id` is unique only WITHIN a table, and this list now spans four
            // of them, so the bare id is not a safe key - `wallet_topups` id 7
            // and `agent_orders` id 7 are different events. Keyed on the
            // `source` marker instead, which is the thing that distinguishes
            // them.
            //
            // The dedupe is defensive rather than load-bearing: `fetchSubAgent-
            // Activity` emits each order ONCE (it joins `payment_transactions`
            // onto `agent_orders` rather than emitting both), and its own rows
            // cannot collide with the super agent's own because those are keyed
            // on a different column. It is kept because the failure it prevents
            // is invisible - two identical rows on a five-row card - and because
            // nothing structurally guarantees the two lists stay disjoint if
            // this function grows another source.
            const seen = new Set(
              normalizedTransactions.map((item) => `own-${item.id}`),
            );
            const rosterOnly = normalizedRoster.filter((item) => {
              const key = `${item.source}-${item.id}`;
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });

            // ONE list, capped at 5, sorted across both sources.
            //
            // The cap is applied AFTER the merge rather than to each query
            // separately. Two independently-capped lists would each have five
            // slots and then compete, so the super agent's own fifth item could
            // displace every sub-agent item, or vice versa - the list would look
            // like it was randomly ignoring whichever group they cared about.
            // Merging first means the five most recent events are the five most
            // recent events, whoever they belong to.
            normalizedTransactions = [...rosterOnly, ...normalizedTransactions]
              .sort(
                (a, b) =>
                  new Date(b.created_at || 0).getTime() -
                  new Date(a.created_at || 0).getTime(),
              )
              .slice(0, 5);
          }

          setTransactions(normalizedTransactions);
        }
      }
    } catch (error) {
      console.error("Error:", error);
    } finally {
      setLoadingTransactions(false);
    }
  };

  const adAudience = isSuperAgent ? "super_agent" : isAgent ? "sub_agent" : "normal_user";
  useEffect(() => {
    if (!isFocused || profileLoading) return;
    let cancelled = false;
    const loadAds = async () => {
      try {
        const now = new Date().toISOString();
        const fetchAds = (fields) => supabase.from("ads")
          .select(fields)
          .eq("is_active", true)
          .or(`start_date.is.null,start_date.lte.${now}`)
          .or(`end_date.is.null,end_date.gte.${now}`)
          .or(`target_audience.eq.${adAudience},target_audience.is.null,target_audience.not.in.(normal_user,sub_agent,super_agent)`)
          .order("display_order", { ascending: false })
          .order("priority", { ascending: false })
          .order("id", { ascending: false })
          .limit(10);
        let { data, error } = await fetchAds(`${AD_FIELDS},design`);
        if (error?.code === "42703" || error?.code === "PGRST204") {
          ({ data, error } = await fetchAds(AD_FIELDS));
        }
        if (error) throw error;
        if (!cancelled) {
          const next = data ?? [];
          setAds((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next);
        }
      } catch (error) {
        console.error("Error fetching ads:", error);
      } finally {
        if (!cancelled) setLoadingAds(false);
      }
    };
    loadAds();
    const interval = setInterval(loadAds, 60_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [isFocused, profileLoading, adAudience]);

  const updateAdClick = async (adId) => {
    try {
      const { data, error: selectError } = await supabase
        .from("ads")
        .select("click_count")
        .eq("id", adId)
        .single();
      if (selectError) {
        console.error("Error selecting click count:", selectError);
        return;
      }
      const { error: updateError } = await supabase
        .from("ads")
        .update({ click_count: (data.click_count || 0) + 1 })
        .eq("id", adId);
      if (updateError) {
        console.error("Error updating click count:", updateError);
      } else {
      }
    } catch (error) {
      console.error("Error:", error);
    }
  };

  const updateAdImpression = async (adId) => {
    try {
      const { data, error: selectError } = await supabase
        .from("ads")
        .select("impression_count")
        .eq("id", adId)
        .single();
      if (selectError) {
        console.error("Error selecting impression count:", selectError);
        return;
      }
      const { error: updateError } = await supabase
        .from("ads")
        .update({ impression_count: (data.impression_count || 0) + 1 })
        .eq("id", adId);
      if (updateError) {
        console.error("Error updating impression count:", updateError);
      }
    } catch (error) {
      console.error("Error:", error);
    }
  };

  // Check if ad is in viewport and update impression
  const checkAdVisibility = async (adId, adRef) => {
    if (!adRef || viewedAds.has(adId) || typeof adRef.measure !== "function")
      return;

    try {
      adRef.measure((_x, _y, cardWidth, height, pageX, pageY) => {
        // Check if ad is visible in viewport (considering some buffer)
        const screenHeight = 800; // Approximate screen height
        const isVisible = pageY + height > 0 && pageY < screenHeight &&
          pageX + cardWidth > 0 && pageX < width;

        if (isVisible && !viewedAds.has(adId)) {
          setViewedAds((prev) => new Set([...prev, adId]));
          updateAdImpression(adId);
        }
      });
    } catch (error) {
      // Silently handle measurement errors to avoid console spam
    }
  };

  // Handle scroll to check ad visibility
  const handleScroll = () => {
    ads.forEach((ad) => {
      const adRef = adRefs.current[ad.id];
      if (adRef) {
        checkAdVisibility(ad.id, adRef);
      }
    });
  };

  const renderRecentTransactionPlaceholders = () => (
    <View style={styles.skeletonList}>
      {[0, 1, 2].map((index) => (
        <Animated.View
          key={`transaction-placeholder-${index}`}
          style={[styles.skeletonRow, { opacity: transactionsSkeletonOpacity }]}
        >
          <View style={styles.skeletonMark} />
          <View style={styles.skeletonBody}>
            <View style={styles.skeletonLineWide} />
            <View style={styles.skeletonLineNarrow} />
          </View>
          <View style={styles.skeletonTail}>
            <View style={styles.skeletonLineAmount} />
            <View style={styles.skeletonLineTiny} />
          </View>
        </Animated.View>
      ))}
    </View>
  );

  const storefrontAction = {
    key: "storefront",
    label: "Storefront",
    icon: "storefront-outline",
    tint: c.mint,
    onPress: () => navigation.navigate("Storefront"),
  };

  const openWhatsAppChannel = () => Linking.openURL(WHATSAPP_CHANNEL_URL).catch(() => {
    showError("Cannot Open WhatsApp", "Could not open the WhatsApp channel.");
  });

  const quickActions = [
    {
      key: "history",
      label: "Orders",
      icon: "receipt-outline",
      tint: c.mint,
      onPress: () => navigation.navigate("History"),
    },
    {
      key: "afa",
      label: "AFA Reg",
      icon: "shield-checkmark-outline",
      tint: c.sky,
      onPress: () => navigation.navigate("AfaRegistration"),
    },
    {
      key: "support",
      label: "Support",
      icon: "chatbubbles-outline",
      tint: c.amber,
      // `openWhatsApp` now reports a failure instead of swallowing it into a
      // console.warn, so a device with no WhatsApp installed tells the user
      // rather than appearing to do nothing when tapped.
      onPress: () =>
        openWhatsApp(
          SUPPORT_WHATSAPP,
          "Hi, I need help with the Mystiwan E-Business app",
        ).then((result) => {
          if (!result.ok) showError("Cannot Open WhatsApp", result.message);
        }),
    },
    isAgent || isSuperAgent
      ? storefrontAction
      : {
          key: "settings",
          label: "Settings",
          icon: "options-outline",
          tint: c.textSecondary,
          onPress: () => navigation.navigate("Profile"),
        },
  ];

  const suiteItems = [
    {
      key: "analytics",
      label: "Analytics",
      icon: "stats-chart-outline",
      tint: c.sky,
      onPress: () => navigation.navigate("SuperAgentAnalytics"),
    },
    {
      key: "agents",
      label: "Agents",
      icon: "people-outline",
      tint: c.amber,
      onPress: () => navigation.navigate("SuperAgentAgents"),
    },
    ...(isEnterpriseSuperAgent
      ? [
          {
            key: "pricing",
            label: "Pricing",
            icon: "pricetags-outline",
            tint: c.mint,
            onPress: () => navigation.navigate("SuperAgentPricing"),
          },
          {
            key: "paystack",
            label: "Paystack",
            icon: "card-outline",
            tint: c.sky,
            onPress: () => navigation.navigate("SuperAgentPaystack"),
          },
        ]
      : []),
    {
      key: "topup",
      label: "Top Up",
      icon: "wallet-outline",
      tint: c.amber,
      onPress: () => navigation.navigate("WalletTopUp"),
    },
    {
      // The complete record of every credit and debit to the super agent's
      // wallet, including their sub-agents' mirrored movements. Offered to both
      // tiers: a Pro super agent has no offers, tiers or agent-management
      // screens, but their wallet is what every sub-agent purchase debits, and
      // this is the only place they can reconcile it.
      key: "ledger",
      label: "Ledger",
      icon: "book-outline",
      tint: c.mint,
      onPress: () => navigation.navigate("SuperAgentLedger"),
    },
  ];

  const menuItems = [
    ...(isEnterpriseSuperAgent
      ? [
          {
            key: "orders",
            icon: "receipt-outline",
            label: "All Orders",
            tint: c.mint,
            onPress: () => navigation.navigate("History"),
          },
          {
            key: "pricing",
            icon: "pricetags-outline",
            label: "Pricing",
            tint: c.mint,
            onPress: () => navigation.navigate("SuperAgentPricing"),
          },
          {
            key: "agents",
            icon: "people-outline",
            label: "Agents",
            tint: c.mint,
            onPress: () => navigation.navigate("SuperAgentAgents"),
          },
          {
            key: "analytics",
            icon: "stats-chart-outline",
            label: "Business Analytics",
            tint: c.mint,
            onPress: () => navigation.navigate("SuperAgentAnalytics"),
          },
          {
            key: "paystack",
            icon: "card-outline",
            label: "Paystack Sub-Account",
            tint: c.mint,
            onPress: () => navigation.navigate("SuperAgentPaystack"),
          },
        ]
      : []),
    {
      key: "afa",
      icon: "shield-checkmark-outline",
      label: "AFA Registration",
      tint: c.sky,
      onPress: () => navigation.navigate("AfaRegistration"),
    },
    // Hidden outright for a normal user, matching the hero card and the dock's
    // More popup. Showing a "Wallet Top-up" entry to an account with no wallet
    // is a dead tap: `WalletTopUpScreen` refuses them on mount with "Access
    // denied" and navigates back, so the entry promised something the screen
    // would not deliver. The screen's own guard stays in place - this is
    // presentation, not authorization.
    //
    // The ledger shares the same gate because it shares the same precondition:
    // there is nothing to reconcile on a wallet that cannot be funded or spent.
    // Present for every non-normal user, alongside Wallet Top-up, for the same
    // reason it is in the suite: both tiers of super agent hold real money.
    // A sub-agent also gets it, because their mirrored balance is a wallet they
    // spend from and this is the only record of how it moved.
    ...(isNormalUser
      ? []
      : [
          {
            key: "ledger",
            icon: "book-outline",
            label: "Wallet Ledger",
            tint: c.mint,
            onPress: () => navigation.navigate("SuperAgentLedger"),
          },
          {
            key: "topup",
            icon: "wallet-outline",
            label: "Wallet Top-up",
            tint: c.mint,
            onPress: () => navigation.navigate("WalletTopUp"),
          },
        ]),
    isSuperAgent
      ? storefrontAction
      : {
          key: "settings",
          icon: "options-outline",
          label: "Settings",
          tint: c.mint,
          onPress: () => navigation.navigate("Profile"),
        },
    {
      key: "whatsapp-channel",
      icon: "logo-whatsapp",
      label: "WhatsApp Channel",
      tint: c.mint,
      onPress: openWhatsAppChannel,
    },
    {
      key: "admin",
      icon: "logo-whatsapp",
      label: "Contact Admin",
      tint: c.mint,
      onPress: () =>
        openWhatsApp(
          ADMIN_WHATSAPP,
          "Hi Admin, I need help with my Super Agent account on the Mystiwan E-Business app.",
        ).then((result) => {
          if (!result.ok) showError("Cannot Open WhatsApp", result.message);
        }),
    },
  ];

  // Display name from the PROFILE, which is RLS-protected and populated by
  // `handle_new_user()`. `user_metadata.full_name` is writable by the account
  // owner, so a self-written value would have replaced their real name on the
  // header. Falls back to the email local-part, as before.
  const displayName = profile?.fullName || user?.email?.split("@")[0] || "User";

  const greeting = (() => {
    const hour = new Date().getHours();
    if (hour < 12) return "Good morning";
    if (hour < 17) return "Good afternoon";
    return "Good evening";
  })();

  return (
    <View style={styles.root}>
      <StatusBar style={isDark ? "light" : "dark"} />
      <ScrollView dataSet={{ desktopPage: "all" }}
        vertical
        showsVerticalScrollIndicator={false}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: dockPadding },
        ]}
      >
        {/* Ambient glow anchored behind the hero */}
        <View pointerEvents="none" style={styles.ambientGlow} />

        <SafeAreaView edges={["top"]} style={styles.safeArea}>
          {/* ---------- Top bar ---------- */}
          <Animated.View style={[styles.topBar, heroEntrance]}>
            <TouchableOpacity
              style={styles.identity}
              onPress={() => navigation.navigate("Profile")}
              activeOpacity={0.75}
            >
              <LinearGradient
                colors={[c.heroVia, c.heroTo]}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
                style={styles.avatar}
              >
                <Text style={styles.avatarInitial}>
                  {displayName.charAt(0).toUpperCase()}
                </Text>
              </LinearGradient>

              <View style={styles.identityText}>
                <Text style={styles.greeting} numberOfLines={1}>
                  {greeting}
                </Text>
                <Text style={styles.displayName} numberOfLines={1}>
                  {displayName}
                </Text>
                {isSuperAgent ? (
                  <View
                    style={[
                      styles.roleBadge,
                      isProSuperAgent
                        ? styles.roleBadgePro
                        : styles.roleBadgeEnterprise,
                    ]}
                  >
                    <Ionicons
                      name={isProSuperAgent ? "flash" : "business"}
                      size={9}
                      color={isProSuperAgent ? c.amber : c.mint}
                    />
                    <Text
                      style={[
                        styles.roleBadgeText,
                        { color: isProSuperAgent ? c.amber : c.mint },
                      ]}
                    >
                      {isProSuperAgent ? "Pro Agent" : "Enterprise"}
                    </Text>
                  </View>
                ) : isAgent ? (
                  <View style={[styles.roleBadge, styles.roleBadgeAgent]}>
                    <Ionicons name="people" size={9} color={c.sky} />
                    <Text style={[styles.roleBadgeText, { color: c.sky }]}>
                      Agent
                    </Text>
                  </View>
                ) : null}
              </View>
            </TouchableOpacity>

            <View style={styles.topBarActions}>
              <TouchableOpacity
                style={styles.iconButton}
                onPress={() => navigation.navigate("Notifications")}
                activeOpacity={0.7}
              >
                <Ionicons
                  name="notifications-outline"
                  size={20}
                  color={c.textPrimary}
                />
                {unreadCount > 0 && (
                  <View style={styles.notificationBadge}>
                    <Text style={styles.badgeText}>
                      {unreadCount > 99 ? "99+" : unreadCount}
                    </Text>
                  </View>
                )}
              </TouchableOpacity>

              {isSuperAgent ? (
                /* The bottom dock's centre button owns the overflow menu on
                   native, and the in-tree drawer never reliably received its
                   own open tap. Native therefore shows the profile button here
                   and reaches every destination through the dock instead. */
                Platform.OS === "web" ? (
                  <TouchableOpacity
                    style={styles.iconButton}
                    onPress={toggleMenu}
                    activeOpacity={0.7}
                    hitSlop={6}
                  >
                    <Ionicons
                      name="ellipsis-horizontal"
                      size={20}
                      color={c.textPrimary}
                    />
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity
                    style={styles.iconButton}
                    onPress={() => navigation.navigate("Profile")}
                    activeOpacity={0.7}
                  >
                    <Ionicons
                      name="person-outline"
                      size={20}
                      color={c.textPrimary}
                    />
                  </TouchableOpacity>
                )
              ) : (
                <TouchableOpacity
                  style={styles.iconButton}
                  onPress={() => navigation.navigate("Profile")}
                  activeOpacity={0.7}
                >
                  <Ionicons
                    name="person-outline"
                    size={20}
                    color={c.textPrimary}
                  />
                </TouchableOpacity>
              )}
            </View>
          </Animated.View>

          {/* ---------- Balance and Discover ---------- */}
          <Animated.View style={promoEntrance}>
          <ScrollView
            ref={adsScrollViewRef}
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.adsScrollView}
            contentContainerStyle={[
              styles.adsScrollContent,
              { paddingRight: Math.max(0, pageWidth - FEATURE_GUTTER - adStep) },
            ]}
            snapToInterval={adStep}
            bounces={false}
            onScroll={handleScroll}
            onScrollBeginDrag={() => setCarouselDragging(true)}
            onScrollEndDrag={() => setCarouselDragging(false)}
            onMomentumScrollEnd={(event) => {
              const index = Math.min(slideCount - 1, Math.max(0, Math.round(event.nativeEvent.contentOffset.x / adStep)));
              setCurrentAdIndex(index);
            }}
            scrollEventThrottle={16}
          >
          <View style={[styles.heroSlide, { width: slideWidth }]}>
            <LinearGradient
              colors={[c.heroFrom, c.heroVia, c.heroTo]}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={[styles.hero, styles.heroFill, compactFeatures && styles.heroCompact]}
            >
              <View pointerEvents="none" style={styles.heroHalo} />
              <View pointerEvents="none" style={styles.heroArc} />

              <View style={styles.heroTopRow}>
                <View style={styles.heroLabelRow}>
                  <Ionicons
                    name={hasWallet ? "wallet" : "sparkles"}
                    size={13}
                    color={c.heroTextDim}
                  />
                  <Text style={styles.heroLabel}>
                    {hasWallet ? "Available balance" : "Your data hub"}
                  </Text>
                </View>
                <View style={styles.heroPill}>
                  <View style={styles.heroPillDot} />
                  <Text style={styles.heroPillText}>
                    {hasWallet
                      ? isSuperAgent
                        ? isProSuperAgent
                          ? "Pro"
                          : "Enterprise"
                        : isAgent
                          ? "Mirrored"
                          : "Held"
                      : "Live"}
                  </Text>
                </View>
              </View>

              {hasWallet ? (
                <>
                  <Text style={[styles.heroAmount, compactFeatures && styles.heroAmountCompact]}>
                    {loadingWallet && walletBalance === null
                      ? "Ghc —.—"
                      : formatGhc(walletBalance)}
                  </Text>
                  <Text style={styles.heroFootnote}>
                    {isSuperAgent
                      ? "Operational balance for agent orders"
                      : isAgent
                        ? "Spending power funded by your own top-ups. Not withdrawable."
                        : "Balance held from a previous Super Agent role"}
                  </Text>

                  <View style={styles.heroActions}>
                    <TouchableOpacity
                      style={styles.heroPrimaryAction}
                      onPress={() =>
                        navigation.navigate("Data", { network: "mtn" })
                      }
                      activeOpacity={0.85}
                    >
                      <Ionicons name="flash" size={15} color="#04231F" />
                      <Text style={styles.heroPrimaryText}>Buy Data</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.heroGhostAction}
                      onPress={() => navigation.navigate("WalletTopUp")}
                      activeOpacity={0.85}
                    >
                      <Ionicons name="add" size={16} color={c.mint} />
                      <Text style={styles.heroGhostText}>Top Up</Text>
                    </TouchableOpacity>
                  </View>
                </>
              ) : (
                <>
                  <Text style={[styles.heroTagline, compactFeatures && styles.heroTaglineCompact]}>
                    {"Airtime, bundles and\ndata across all networks."}
                  </Text>
                  <View style={styles.heroActions}>
                    <TouchableOpacity
                      style={styles.heroPrimaryAction}
                      onPress={() =>
                        navigation.navigate("Data", { network: "mtn" })
                      }
                      activeOpacity={0.85}
                    >
                      <Ionicons name="flash" size={15} color="#04231F" />
                      <Text style={styles.heroPrimaryText}>Buy Data</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.heroGhostAction}
                      onPress={() => navigation.navigate("History")}
                      activeOpacity={0.85}
                    >
                      <Ionicons name="receipt" size={15} color={c.mint} />
                      <Text style={styles.heroGhostText}>My Orders</Text>
                    </TouchableOpacity>
                  </View>
                </>
              )}
            </LinearGradient>
          </View>

          {/* ---------- Promotions ---------- */}
              {loadingAds
                ? [0, 1].map((index) => (
                    <View key={`ad-skeleton-${index}`} style={adCardStyle}>
                      <Animated.View
                        style={[
                          adFillStyle,
                          { opacity: transactionsSkeletonOpacity },
                        ]}
                      />
                    </View>
                  ))
                : null}

              {ads.map((ad, index) => {
                return (
                  <TouchableOpacity
                    key={ad.id || index}
                    ref={(ref) => (adRefs.current[ad.id] = ref)}
                    style={adCardStyle}
                    activeOpacity={0.9}
                    accessibilityRole="button"
                    onLayout={() => {
                      // Check visibility when ad is laid out
                      const checkVisibilityWithRetry = (retries = 3) => {
                        const adRef = adRefs.current[ad.id];
                        if (adRef && typeof adRef.measure === "function") {
                          setTimeout(
                            () => checkAdVisibility(ad.id, adRef),
                            100,
                          );
                        } else if (retries > 0) {
                          setTimeout(
                            () => checkVisibilityWithRetry(retries - 1),
                            200,
                          );
                        }
                      };
                      checkVisibilityWithRetry();
                    }}
                    onPress={async () => {
                      await updateAdClick(ad.id);
                      if (ad?.website_url) {
                        Linking.openURL(ad.website_url);
                      } else if (ad?.action_url) {
                        if (ad.action_url.startsWith("http")) {
                          Linking.openURL(ad.action_url);
                        } else {
                          switch (ad.action_url) {
                            case "data":
                              navigation.navigate("Data");
                              break;
                            case "payments":
                              showSuccess(
                                "Payments",
                                "Multiple payment options available!",
                              );
                              break;
                            case "airtime":
                              showSuccess(
                                "Airtime",
                                "Airtime top-up coming soon!",
                              );
                              break;
                            case "shop":
                              showSuccess(
                                "Shopping",
                                "Online shopping coming soon!",
                              );
                              break;
                            case "business":
                              showSuccess(
                                "Business",
                                "Contact us for business solutions!",
                              );
                              break;
                            case "signup":
                              showSuccess(
                                "Welcome!",
                                "Enjoy your free data bonus!",
                              );
                              break;
                            default:
                              showSuccess("Ad", ad.action_text || "Learn More");
                          }
                        }
                      } else {
                        showSuccess("Ad", ad.action_text || "Learn More");
                      }
                    }}
                  >
                    <AdCreative ad={ad} compact={compactFeatures} />
                  </TouchableOpacity>
                );
              })}

              {!loadingAds && (
                <TouchableOpacity
                  key="whatsapp-inapp-ad"
                  style={adCardStyle}
                  activeOpacity={0.9}
                  onPress={() =>
                    openWhatsApp(
                      SUPPORT_WHATSAPP,
                      "Hi, I want to advertise my business on your app",
                    ).then((result) => {
                      if (!result.ok) {
                        showError("Cannot Open WhatsApp", result.message);
                      }
                    })
                  }
                >
                  <LinearGradient
                    colors={["#0B3B33", "#00A88F"]}
                    start={{ x: 0, y: 1 }}
                    end={{ x: 1, y: 0 }}
                    style={adFillStyle}
                  >
                    <View style={styles.adBadge}>
                      <Ionicons name="megaphone" size={10} color="#04231F" />
                      <Text style={styles.adBadgeText}>Promo</Text>
                    </View>
                    <Text style={adTitleStyle} numberOfLines={3}>
                      Advertise your business here
                    </Text>
                    <Text style={styles.adDescription} numberOfLines={2}>
                      Reach thousands of users instantly.
                    </Text>
                    <View style={styles.adActionRow}>
                      <Text style={styles.adActionText}>Contact us</Text>
                      <Ionicons name="arrow-forward" size={13} color={c.mint} />
                    </View>
                  </LinearGradient>
                </TouchableOpacity>
              )}

            </ScrollView>

              <View style={styles.adIndicators}>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel={carouselPaused ? "Play carousel" : "Pause carousel"}
                  onPress={() => setCarouselPaused((paused) => !paused)}
                  hitSlop={6}
                >
                  <Ionicons name={carouselPaused ? "play" : "pause"} size={15} color={c.mint} />
                </TouchableOpacity>
                {Array.from({ length: slideCount }, (_, index) => (
                  <TouchableOpacity
                    key={index}
                    accessibilityRole="button"
                    accessibilityLabel={index === 0
                      ? (hasWallet ? "Show balance" : "Show data hub")
                      : !loadingAds && index === slideCount - 1
                        ? "Show advertising promo"
                        : `Show ad ${index}`}
                    accessibilityState={{ selected: index === currentAdIndex }}
                    hitSlop={8}
                    style={[
                      styles.adIndicator,
                      index === currentAdIndex && styles.adIndicatorActive,
                    ]}
                    onPress={() => scrollToFeature(index)}
                  />
                ))}
              </View>
          </Animated.View>

          {/* ---------- Quick services ---------- */}
          <Animated.View style={quickEntrance}>
            <View dataSet={{ desktopLayout: "dense" }} style={styles.quickGrid}>
              {quickActions.map((action) => (
                <TouchableOpacity
                  key={action.key}
                  style={styles.quickTile}
                  accessibilityRole="button"
                  accessibilityLabel={action.label}
                  onPress={action.onPress}
                  activeOpacity={0.75}
                >
                  <View
                    style={[
                      styles.quickIcon,
                      { borderColor: `${action.tint}33` },
                    ]}
                  >
                    <Ionicons
                      name={action.icon}
                      size={19}
                      color={action.tint}
                    />
                  </View>
                  <Text style={styles.quickLabel} numberOfLines={1}>
                    {action.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            {(Platform.OS !== "web" || !isSuperAgent) && (
              <TouchableOpacity
                accessibilityRole="link"
                onPress={openWhatsAppChannel}
                style={styles.whatsappChannelLink}
              >
                <Ionicons name="logo-whatsapp" size={20} color={c.mint} />
                <Text style={styles.whatsappChannelLabel}>WhatsApp Channel</Text>
                <Ionicons name="open-outline" size={16} color={c.textSecondary} />
              </TouchableOpacity>
            )}
          </Animated.View>

          {/* ---------- Business suite (super agents) ---------- */}
          {isSuperAgent ? (
            <Animated.View style={[styles.section, suiteEntrance]}>
              <SectionHead
                styles={styles}
                c={c}
                eyebrow="Manage"
                title="Business Suite"
                action="Analytics"
                onAction={() => navigation.navigate("SuperAgentAnalytics")}
              />
              <View dataSet={{ desktopLayout: "dense" }} style={styles.suiteGrid}>
                {suiteItems.map((item) => (
                  <TouchableOpacity
                    key={item.key}
                    style={styles.suiteTile}
                    onPress={item.onPress}
                    activeOpacity={0.75}
                  >
                    <View
                      style={[
                        styles.suiteIcon,
                        { backgroundColor: `${item.tint}1A` },
                      ]}
                    >
                      <Ionicons name={item.icon} size={18} color={item.tint} />
                    </View>
                    <Text style={styles.suiteLabel} numberOfLines={1}>
                      {item.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </Animated.View>
          ) : null}

          {/* ---------- Networks ---------- */}
          <Animated.View style={[styles.section, networkEntrance]}>
            <SectionHead
              styles={styles}
              c={c}
              eyebrow="Buy"
              title="Choose a network"
              action="Browse"
              onAction={() => navigation.navigate("Data")}
            />
            <ScrollView dataSet={{ desktopPage: "home-networks" }}
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.networkScrollContent}
            >
              {networkCards.map((card) => (
                <TouchableOpacity dataSet={{ desktopNetworkCard: "true" }}
                  key={card.key}
                  style={styles.networkCardTouchable}
                  onPress={() =>
                    navigation.navigate("Data", { network: card.key })
                  }
                  activeOpacity={0.88}
                >
                  <ImageBackground
                    source={card.image}
                    style={styles.networkCard}
                    imageStyle={styles.networkImage}
                    resizeMode="cover"
                  >
                    {/* Scrim dims the network photo so the white copy and the
                        brand accent stay legible.

                        No `locations` here on purpose: the Android native
                        gradient has historically been unreliable with 3+ stops
                        when a locations array is also supplied, and a failed
                        stop makes the whole overlay drop out - the dim then
                        only exists on web. Two evenly-spaced stops render
                        identically on both platforms.

                        8-digit rgba() hex is also avoided; plain rgba() with
                        explicit alpha is the form the Android parser
                        accepts consistently. */}
                    <LinearGradient
                      colors={[`${c.scrim}`, `${c.scrim}`]}
                      start={{ x: 0, y: 0 }}
                      end={{ x: 0, y: 1 }}
                      style={styles.networkScrim}
                    />

                    <View style={styles.networkCardContent}>
                      {/* Tag only - the old bordered pill + badge pair was
                          two competing chips for one idea. */}
                      <View style={styles.networkTagRow}>
                        <View
                          style={[
                            styles.networkDot,
                            { backgroundColor: card.accent },
                          ]}
                        />
                        <Text
                          style={[
                            styles.networkTagText,
                            { color: card.accent },
                          ]}
                        >
                          {card.tag}
                        </Text>
                      </View>

                      <View>
                        <Text style={styles.networkName}>{card.name}</Text>
                        <Text style={styles.networkTitle} numberOfLines={2}>
                          {card.desc}
                        </Text>
                        <Text style={styles.networkSubtitle}>{card.sub}</Text>

                        <View style={styles.networkActionRow}>
                          <Text
                            style={[
                              styles.networkActionText,
                              { color: card.accent },
                            ]}
                          >
                            Browse bundles
                          </Text>
                          <View
                            style={[
                              styles.networkActionIcon,
                              {
                                backgroundColor: card.accent,
                                borderColor: card.accent,
                              },
                            ]}
                          >
                            <Ionicons
                              name="arrow-forward"
                              size={13}
                              color="#04231F"
                            />
                          </View>
                        </View>
                      </View>
                    </View>
                  </ImageBackground>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </Animated.View>

          {/* ---------- Recent activity ---------- */}
          <Animated.View style={[styles.section, activityEntrance]}>
            <SectionHead
              styles={styles}
              c={c}
              eyebrow="Latest"
              title="Recent activity"
              action="View all"
              onAction={() => navigation.navigate("History")}
            />

            <View dataSet={{ desktopLayout: "split" }} style={styles.activityCard}>
              {loadingTransactions ? (
                renderRecentTransactionPlaceholders()
              ) : transactions.length === 0 ? (
                <View style={styles.emptyState}>
                  <View style={styles.emptyGlyph}>
                    <Ionicons
                      name="receipt-outline"
                      size={26}
                      color={c.textMuted}
                    />
                  </View>
                  <Text style={styles.emptyTitle}>No activity yet</Text>
                  <Text style={styles.emptyMessage}>
                    Your purchases will appear here once you buy data.
                  </Text>
                  <TouchableOpacity
                    style={styles.emptyCta}
                    onPress={() => navigation.navigate("Data")}
                    activeOpacity={0.85}
                  >
                    <Text style={styles.emptyCtaText}>Browse bundles</Text>
                  </TouchableOpacity>
                </View>
              ) : (
                transactions.map((transaction, index) => {
                  const status = resolveOrderStatus(transaction, statusDisplay);
                  const tone = statusTone(status, tones) || (status
                    ? { label: formatOrderStatusLabel(status), bg: c.surfaceHover, color: c.textSecondary }
                    : null);

                  // A row from the roster carries pre-computed display fields
                  // (`normalizeActivityRow`); a row the super agent placed
                  // themselves does not, and is described inline as before.
                  // Both paths end up reading the same four values below, so
                  // the JSX has no idea which kind of row it is holding.
                  const isRosterRow = Boolean(transaction.activityAmount != null);
                  const title = isRosterRow
                    ? transaction.activityTitle
                    : transaction.offer_title || "Data purchase";
                  const meta = isRosterRow
                    ? transaction.activityMeta
                    : `${transaction.network
                        ? `${String(transaction.network).toUpperCase()} · `
                        : ""}${transaction.data_amount || "Bundle"}`;
                  const amountText = isRosterRow
                    ? transaction.activityAmount
                    : transaction.amount
                      ? `-${formatGhc(transaction.amount)}`
                      : "N/A";
                  // Derived from the row id; see src/lib/receiptNumber.js for
                  // why it is not a stored column, and `receiptForRow` for
                  // which rows are allowed to have one at all.
                  //
                  // A wallet movement has no status, so `statusTone` returns
                  // null for it and the row falls back to its timestamp - which
                  // is why ledger rows are left out of the order status
                  // vocabulary rather than forced into it.
                  const receipt = receiptForRow(transaction);

                  // Only offered to a super agent (the server 403s everyone
                  // else), only inside the 24h window, and only on rows that
                  // ARE orders. A wallet top-up or a ledger movement has no
                  // `agent_orders` row for `reorder-held-agent-order` to find,
                  // so the button would be a permanent 404. The row still
                  // renders as a tap target when the window has closed - hiding
                  // the row would hide the fact that an order died holding real
                  // customer money, which is the opposite of what this list is
                  // for.
                  const canReorder =
                    canReorderHeldOrders(isSuperAgent) &&
                    transaction.activityActionable !== false;
                  const showReorder =
                    canReorder && isReorderableHeldOrder(transaction);
                  const reorderElapsed = showReorder
                    ? isHeldWindowElapsed(transaction, Date.now())
                    : false;
                  const reorderBusy = reorderingId === transaction.id;

                  // Non-order rows are not receipts and have nothing to open, so
                  // the row is not a tap target at all. Rendering it as one
                  // would navigate to a Receipt that renders "Data Bundle
                  // Purchase" and Ghc 0.00 for a wallet top-up.
                  const RowContainer = transaction.activityActionable === false
                    ? View
                    : TouchableOpacity;

                  return (
                    <RowContainer
                      // `id` is unique only within a table and this list spans
                      // four, so `wallet_topups` id 7 and `agent_orders` id 7
                      // would collide and React would drop one of the rows.
                      key={`${transaction.source || "own"}-${transaction.id}`}
                      style={styles.activityRow}
                      {...(RowContainer === TouchableOpacity
                        ? {
                            activeOpacity: 0.7,
                            onPress: () =>
                              navigation.navigate("Receipt", { transaction }),
                          }
                        : {})}
                    >
                      <View
                        style={[
                          styles.activityMarker,
                          index === transactions.length - 1 &&
                            styles.activityMarkerLast,
                        ]}
                      />
                      <View style={styles.activityBody}>
                        <Text style={styles.activityTitle} numberOfLines={1}>
                          {title}
                        </Text>
                        <Text style={styles.activityMeta} numberOfLines={1}>
                          {meta}
                        </Text>
                        {receipt ? (
                          <View style={styles.receiptTag}>
                            <Ionicons
                              name="pricetag-outline"
                              size={10}
                              color={c.textSecondary}
                            />
                            <Text style={styles.receiptTagText}>
                              {receipt.prefix}
                              {receipt.number}
                            </Text>
                          </View>
                        ) : null}
                      </View>

                      <View style={styles.activityTail}>
                        <Text
                          style={[
                            styles.activityAmount,
                            // Credits read in the accent colour so an arriving
                            // payment is not mistaken for a charge at a glance.
                            // Colour is never the ONLY signal - the leading "+"
                            // above carries the meaning on its own - so this
                            // stays accessible without it.
                            transaction.activityAmountIsCredit && {
                              color: c.mint,
                            },
                          ]}
                        >
                          {amountText}
                        </Text>
                        {tone ? (
                          <View
                            style={[
                              styles.statusPill,
                              { backgroundColor: tone.bg },
                            ]}
                          >
                            <Text
                              style={[
                                styles.statusPillText,
                                { color: tone.color },
                              ]}
                            >
                              {tone.label}
                            </Text>
                          </View>
                        ) : (
                          <Text style={styles.activityTime}>
                            {relativeTime(transaction.created_at) || "—"}
                          </Text>
                        )}

                        {showReorder ? (
                          <TouchableOpacity
                            style={[
                              styles.reorderButton,
                              reorderElapsed && styles.reorderButtonClosed,
                            ]}
                            // Stop propagation so the retry does not also
                            // navigate to the Receipt - the row is a
                            // TouchableOpacity, so without this one tap fires
                            // both handlers and the user lands on a page they
                            // did not ask for while the retry runs.
                            onPress={(event) => {
                              if (event?.stopPropagation) {
                                event.stopPropagation();
                              }
                              handleReorderHeldOrder(transaction);
                            }}
                            disabled={reorderBusy || reorderElapsed}
                            activeOpacity={0.85}
                            accessibilityRole="button"
                            accessibilityLabel={
                              reorderElapsed
                                ? "Reorder window closed"
                                : "Reorder this held order"
                            }
                          >
                            <Ionicons
                              name="refresh"
                              size={11}
                              color={reorderElapsed ? c.textMuted : c.onAccent}
                            />
                            <Text
                              style={[
                                styles.reorderButtonText,
                                reorderElapsed &&
                                  styles.reorderButtonTextClosed,
                              ]}
                            >
                              {reorderElapsed
                                ? "Closed"
                                : reorderBusy
                                  ? "Retrying…"
                                  : "Reorder"}
                            </Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>
                    </RowContainer>
                  );
                })
              )}
            </View>
          </Animated.View>

          {/* ---------- Footer ---------- */}
          <View style={styles.footer}>
            <View style={styles.footerMark}>
              <Ionicons name="shield-checkmark" size={13} color={c.mint} />
            </View>
            <Text style={styles.footerText}>
              Powered by Mystiwan E-Business
            </Text>
            <Text style={styles.footerSubText}>
              Secure &amp; reliable transactions
            </Text>
          </View>
        </SafeAreaView>
      </ScrollView>

      {/* ---------- Overflow drawer ---------- */}
      {/* Full-height edge drawer, not a floating card: it is opaque, spans
          top to bottom, and carries no drop shadow. There is deliberately no
          dimmed backdrop - the page stays readable behind it and the panel is
          dismissed with the close button or by picking a destination. */}
      {isSuperAgent && menuMounted && Platform.OS === "web" ? (
        // `box-none` so the host never captures a touch on the page behind it -
        // only the panel itself is interactive.
        <View
          pointerEvents="box-none"
          style={[styles.menuOverlay, styles.menuOverlayPassThrough]}
        >
          <Animated.View
            style={[
              styles.menuDrawer,
              drawerStyle,
              menuOpen ? null : styles.menuDrawerHidden,
            ]}
          >
            <SafeAreaView edges={["top", "bottom"]} style={styles.menuSafeArea}>
              <View style={styles.menuHeader}>
                <Text style={styles.menuTitle}>Super Agent Menu</Text>
                <TouchableOpacity
                  onPress={() => setMenuOpen(false)}
                  hitSlop={10}
                  activeOpacity={0.7}
                >
                  <Ionicons name="close" size={18} color={c.textMuted} />
                </TouchableOpacity>
              </View>

              <ScrollView
                style={styles.menuScroll}
                showsVerticalScrollIndicator={false}
              >
                {menuItems.map((item) => (
                  <TouchableOpacity
                    key={`${item.key}-${item.label}`}
                    style={styles.menuItem}
                    onPress={() => {
                      setMenuOpen(false);
                      item.onPress();
                    }}
                    activeOpacity={0.7}
                  >
                    <View
                      style={[
                        styles.menuIcon,
                        { backgroundColor: `${item.tint}1A` },
                      ]}
                    >
                      <Ionicons name={item.icon} size={16} color={item.tint} />
                    </View>
                    <Text style={styles.menuItemText}>{item.label}</Text>
                    <Ionicons
                      name="chevron-forward"
                      size={14}
                      color={c.textMuted}
                    />
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </SafeAreaView>
          </Animated.View>
        </View>
      ) : null}
    </View>
  );
}

// Cross-platform elevation. `boxShadow` keeps the web build from flattening
// the cards the way `shadow*` props do under react-native-web. Takes the
// palette so the shadow colour is a token rather than hardcoded black - pure
// black shadows read fine on a near-black canvas but muddy on white.
const shadow = (elevation, shadowOpacity = 0.3, tone = "#000000") =>
  Platform.select({
    ios: {
      shadowColor: tone,
      shadowOffset: { width: 0, height: elevation },
      shadowOpacity,
      shadowRadius: elevation * 1.6,
    },
    android: { elevation },
    default: {
      // Web wants one composite value; the hex tone plus a hex alpha is the
      // only form react-native-web accepts here.
      boxShadow: `${tone}${Math.round(shadowOpacity * 255)
        .toString(16)
        .padStart(2, "0")} 0px ${elevation}px ${elevation * 1.8}px`,
    },
  });

// One stylesheet instance per colour scheme, rebuilt only when the scheme
// flips. Keeps every style lookup below a plain `styles.x` reference.
const useStyles = (c) => useMemo(() => buildStyles(c), [c]);

// Stylesheet is a function of the palette: `c` is the light or dark token
// set from useTheme(). Building it per scheme is cheaper than threading
// dynamic styles through 40+ call sites, and keeps this file declarative.
const buildStyles = (c) =>
  StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: c.canvas,
      // The parked drawer sits past the right edge; without this the root
      // can scroll horizontally on web and flash a sliver of the panel.
      overflow: "hidden",
    },
    scrollContent: {
      // Replaced per-render with the dock-aware value; see `dockPadding` in the
      // component. Zero here so the static style alone never adds dead space.
      paddingBottom: 0,
    },
    safeArea: {
      flex: 1,
    },
    ambientGlow: {
      position: "absolute",
      top: -190,
      left: -110,
      width: 460,
      height: 460,
      borderRadius: 230,
      backgroundColor: c.heroGlow,
      opacity: 0.16,
    },

    /* ---------- Top bar ---------- */
    topBar: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 20,
      paddingTop: 10,
      paddingBottom: 18,
    },
    identity: {
      flexDirection: "row",
      alignItems: "center",
      flex: 1,
      marginRight: 12,
    },
    avatar: {
      width: 46,
      height: 46,
      borderRadius: 16,
      alignItems: "center",
      justifyContent: "center",
      borderWidth: 1,
      borderColor: "rgba(255,255,255,0.18)",
    },
    avatarInitial: {
      fontFamily: fonts.displayBold,
      fontSize: 20,
      color: "#04231F",
    },
    identityText: {
      flex: 1,
      marginLeft: 12,
    },
    greeting: {
      fontFamily: fonts.body,
      fontSize: 11,
      color: c.textMuted,
      letterSpacing: 0.4,
      textTransform: "uppercase",
    },
    displayName: {
      fontFamily: fonts.display,
      fontSize: 19,
      color: c.textPrimary,
      marginTop: 2,
    },
    roleBadge: {
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "flex-start",
      gap: 4,
      borderWidth: 1,
      borderRadius: 999,
      paddingHorizontal: 8,
      paddingVertical: 2,
      marginTop: 5,
    },
    roleBadgeEnterprise: {
      borderColor: "rgba(92,240,200,0.45)",
      backgroundColor: "rgba(92,240,200,0.10)",
    },
    roleBadgePro: {
      borderColor: "rgba(245,196,81,0.5)",
      backgroundColor: "rgba(245,196,81,0.12)",
    },
    roleBadgeAgent: {
      borderColor: "rgba(111,200,245,0.45)",
      backgroundColor: "rgba(111,200,245,0.10)",
    },
    roleBadgeText: {
      fontFamily: fonts.bodyBold,
      fontSize: 9,
      letterSpacing: 0.5,
    },
    topBarActions: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    iconButton: {
      width: 42,
      height: 42,
      borderRadius: 14,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
    },
    notificationBadge: {
      position: "absolute",
      top: 6,
      right: 6,
      backgroundColor: c.rose,
      borderRadius: 8,
      minWidth: 16,
      height: 16,
      alignItems: "center",
      justifyContent: "center",
      borderWidth: 2,
      borderColor: c.canvas,
    },
    badgeText: {
      fontFamily: fonts.bodyBold,
      color: "#1A0500",
      fontSize: 8,
    },

    /* ---------- Hero ---------- */
    heroSlide: {
      marginRight: AD_GAP,
    },
    heroFill: {
      flex: 1,
    },
    heroCompact: {
      padding: 13,
      borderRadius: 22,
    },
    hero: {
      borderRadius: 28,
      padding: 22,
      overflow: "hidden",
      ...shadow(10, 0.4, c.shadow),
    },
    heroHalo: {
      position: "absolute",
      top: -80,
      right: -60,
      width: 240,
      height: 240,
      borderRadius: 120,
      backgroundColor: "rgba(255,255,255,0.14)",
    },
    heroArc: {
      position: "absolute",
      bottom: -120,
      left: -40,
      width: 220,
      height: 220,
      borderRadius: 110,
      borderWidth: 34,
      borderColor: "rgba(255,255,255,0.06)",
    },
    heroTopRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 5,
    },
    heroLabelRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    heroLabel: {
      fontFamily: fonts.bodySemi,
      fontSize: 12,
      color: c.heroTextDim,
      letterSpacing: 0.3,
    },
    heroPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      backgroundColor: "rgba(4,35,31,0.32)",
      borderRadius: 999,
      paddingHorizontal: 9,
      paddingVertical: 4,
    },
    heroPillDot: {
      width: 5,
      height: 5,
      borderRadius: 3,
      backgroundColor: c.mint,
    },
    heroPillText: {
      fontFamily: fonts.bodyBold,
      fontSize: 9,
      color: c.mint,
      letterSpacing: 0.5,
      textTransform: "uppercase",
    },
    heroAmount: {
      fontFamily: fonts.displayBold,
      fontSize: 34,
      color: "#FFFFFF",
      marginTop: 14,
      letterSpacing: -0.5,
    },
    heroAmountCompact: {
      fontSize: 25,
      marginTop: 10,
    },
    heroTagline: {
      fontFamily: fonts.display,
      fontSize: 24,
      lineHeight: 31,
      color: "#FFFFFF",
      marginTop: 12,
    },
    heroTaglineCompact: {
      fontSize: 19,
      lineHeight: 23,
    },
    heroFootnote: {
      fontFamily: fonts.body,
      fontSize: 12,
      color: c.heroTextDim,
      marginTop: 6,
    },
    heroActions: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 10,
      marginTop: 20,
    },
    heroPrimaryAction: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      backgroundColor: c.mint,
      borderRadius: 999,
      paddingHorizontal: 18,
      paddingVertical: 11,
    },
    heroPrimaryText: {
      fontFamily: fonts.bodyBold,
      fontSize: 13,
      color: "#04231F",
    },
    heroGhostAction: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      borderWidth: 1,
      borderColor: "rgba(255,255,255,0.32)",
      borderRadius: 999,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
    heroGhostText: {
      fontFamily: fonts.bodySemi,
      fontSize: 13,
      color: "#FFFFFF",
    },

    /* ---------- Quick services ---------- */
    whatsappChannelLink: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      minHeight: 48,
      marginTop: 10,
      marginHorizontal: 12,
      paddingHorizontal: 12,
      borderWidth: 1,
      borderColor: c.hairline,
      borderRadius: 12,
      backgroundColor: c.surface,
    },
    whatsappChannelLabel: {
      flex: 1,
      color: c.textPrimary,
      fontSize: 14,
      fontWeight: "600",
    },
    quickGrid: {
      flexDirection: "row",
      gap: 10,
      paddingHorizontal: 20,
      marginTop: 18,
    },
    quickTile: {
      flex: 1,
      alignItems: "center",
      paddingVertical: 14,
      borderRadius: 20,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
    },
    quickIcon: {
      width: 38,
      height: 38,
      borderRadius: 13,
      alignItems: "center",
      justifyContent: "center",
      borderWidth: 1,
    },
    quickLabel: {
      fontFamily: fonts.bodySemi,
      fontSize: 11,
      color: c.textSecondary,
      marginTop: 8,
    },

    /* ---------- Sections ---------- */
    section: {
      marginTop: 30,
    },
    sectionHead: {
      flexDirection: "row",
      alignItems: "flex-end",
      justifyContent: "space-between",
      paddingHorizontal: 20,
      marginBottom: 14,
    },
    sectionHeadText: {
      flex: 1,
    },
    sectionEyebrow: {
      fontFamily: fonts.bodySemi,
      fontSize: 10,
      color: c.mintDim,
      letterSpacing: 1.4,
      textTransform: "uppercase",
    },
    sectionTitle: {
      fontFamily: fonts.display,
      fontSize: 22,
      color: c.textPrimary,
      marginTop: 3,
    },
    sectionAction: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingBottom: 3,
    },
    sectionActionText: {
      fontFamily: fonts.bodySemi,
      fontSize: 12,
      color: c.mint,
    },

    /* ---------- Business suite ---------- */
    suiteGrid: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 10,
      paddingHorizontal: 20,
    },
    suiteTile: {
      // 30.5% + 2 gaps of 10 fits 3-up on every phone width (a 3x 31.5% row plus
      // gaps overflows the container and collapses to 2 columns on ~360dp
      // screens). Fixed fraction rather than `flex` so a 4-item Pro row wraps
      // as 3 + 1 instead of stretching one lonely tile.
      width: "30.5%",
      alignItems: "center",
      paddingVertical: 16,
      borderRadius: 20,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
    },
    suiteIcon: {
      width: 38,
      height: 38,
      borderRadius: 13,
      alignItems: "center",
      justifyContent: "center",
    },
    suiteLabel: {
      fontFamily: fonts.bodySemi,
      fontSize: 11,
      color: c.textSecondary,
      marginTop: 9,
    },

    /* ---------- Networks ---------- */
    networkScrollContent: {
      paddingHorizontal: 20,
    },
    networkCardTouchable: {
      marginRight: 14,
    },
    networkCard: {
      width: 214,
      height: 216,
      borderRadius: 24,
      overflow: "hidden",
      justifyContent: "space-between",
      // Solid base under the scrim. If the gradient ever fails to paint on a
      // given platform the photo still reads as a dimmed card instead of
      // blowing out to full brightness with unreadable copy on top of it.
      backgroundColor: c.canvas,
      borderWidth: 1,
      borderColor: "rgba(255,255,255,0.10)",
      ...shadow(6, 0.35, c.shadow),
    },
    networkImage: {
      borderRadius: 24,
    },
    networkScrim: {
      // Spelled out rather than ...StyleSheet.absoluteFillObject. absoluteFill
      // resolves against the nearest positioned ancestor, and inside
      // ImageBackground on Android that is not reliably the card - the scrim
      // collapses to zero height and the dim silently disappears. Explicit
      // insets only need the card to establish the bounds, which it does via
      // its fixed width/height.
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
    },
    networkCardContent: {
      flex: 1,
      padding: 16,
      justifyContent: "space-between",
    },
    // Single accent chip in the corner. Replaces the previous
    // pill + bordered-badge pair, which competed for attention.
    networkTagRow: {
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "flex-start",
      gap: 6,
      backgroundColor: c.scrim,
      borderWidth: 1,
      borderColor: "rgba(255,255,255,0.12)",
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: 999,
    },
    networkDot: {
      width: 5,
      height: 5,
      borderRadius: 3,
    },
    networkTagText: {
      fontFamily: fonts.bodyBold,
      fontSize: 9,
      letterSpacing: 0.5,
      textTransform: "uppercase",
    },
    // Network name leads the card now; the marketing line sits beneath it.
    networkName: {
      fontFamily: fonts.bodyBlack,
      fontSize: 22,
      lineHeight: 26,
      letterSpacing: -0.3,
      color: "#FFFFFF",
    },
    networkTitle: {
      // Body sans, not the display serif. The card titles sit on top of busy
      // network photography, and a decorative face loses legibility there while
      // also reading as inconsistent next to every other title on the page.
      fontFamily: fonts.bodySemi,
      fontSize: 13,
      lineHeight: 18,
      color: "#FFFFFF",
      marginTop: 3,
    },
    networkSubtitle: {
      fontFamily: fonts.body,
      fontSize: 11.5,
      color: c.textSecondary,
      marginTop: 2,
    },
    networkActionRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      marginTop: 14,
    },
    networkActionText: {
      fontFamily: fonts.bodyBold,
      fontSize: 12,
      letterSpacing: 0.2,
    },
    networkActionIcon: {
      width: 28,
      height: 28,
      borderRadius: 14,
      borderWidth: 1,
      alignItems: "center",
      justifyContent: "center",
    },

    /* ---------- Activity ---------- */
    activityCard: {
      marginHorizontal: 20,
      backgroundColor: c.surface,
      borderRadius: 24,
      borderWidth: 1,
      borderColor: c.hairline,
      paddingVertical: 6,
    },
    activityRow: {
      flexDirection: "row",
      alignItems: "center",
      paddingVertical: 14,
      paddingHorizontal: 16,
    },
    activityMarker: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: c.mintDim,
      marginRight: 13,
    },
    activityMarkerLast: {
      backgroundColor: c.textMuted,
    },
    activityBody: {
      flex: 1,
      marginRight: 10,
    },
    activityTitle: {
      fontFamily: fonts.bodySemi,
      fontSize: 14,
      color: c.textPrimary,
    },
    activityMeta: {
      fontFamily: fonts.body,
      fontSize: 11,
      color: c.textMuted,
      marginTop: 3,
    },
    // Receipt number line. Kept as a pill so it reads as a reference to quote
    // rather than as part of the order's identity (title above).
    //
    // textSecondary, not textMuted: the app-wide `textMuted` measures 3.85:1
    // on this surface in dark mode, under the 4.5:1 needed for 10px text. That
    // deficit is pre-existing and app-wide (see theming-system.md), so rather
    // than quietly widen the global token from one screen, this new element
    // uses the next token up and passes at 7.07:1 dark / 5.62:1 light.
    receiptTag: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      alignSelf: "flex-start",
      marginTop: 5,
      paddingHorizontal: 7,
      paddingVertical: 3,
      borderRadius: 8,
      backgroundColor: c.surfaceHover,
    },
    receiptTagText: {
      fontFamily: fonts.bodySemi,
      fontSize: 10,
      color: c.textSecondary,
      letterSpacing: 0.3,
    },
    activityTail: {
      alignItems: "flex-end",
    },
    // Retry affordance for a held sub-agent order. Sits under the amount +
    // status pill in the tail so the row's right-hand column stays the
    // money/status summary and the action is clearly secondary to it.
    reorderButton: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      marginTop: 6,
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: c.mint,
    },
    // The disabled state is a grey surface, not a dimmed mint: at reduced
    // opacity the mint fill still reads as the enabled colour on a dark canvas.
    reorderButtonClosed: { backgroundColor: c.surfaceHover },
    reorderButtonText: {
      fontFamily: fonts.bodyBold,
      fontSize: 10.5,
      color: c.onAccent,
    },
    reorderButtonTextClosed: { color: c.textMuted },
    activityAmount: {
      fontFamily: fonts.bodyBold,
      fontSize: 14,
      color: c.textPrimary,
    },
    activityTime: {
      fontFamily: fonts.body,
      fontSize: 10,
      color: c.textMuted,
      marginTop: 4,
    },
    statusPill: {
      borderRadius: 999,
      paddingHorizontal: 8,
      paddingVertical: 2,
      marginTop: 5,
    },
    statusPillText: {
      fontFamily: fonts.bodyBold,
      fontSize: 9,
      letterSpacing: 0.3,
    },

    /* ---------- Skeletons ---------- */
    skeletonList: {
      paddingVertical: 8,
    },
    skeletonRow: {
      flexDirection: "row",
      alignItems: "center",
      paddingVertical: 14,
      paddingHorizontal: 16,
    },
    skeletonMark: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: c.surfaceHover,
      marginRight: 13,
    },
    skeletonBody: {
      flex: 1,
    },
    skeletonLineWide: {
      height: 11,
      width: "68%",
      borderRadius: 6,
      backgroundColor: c.surfaceHover,
    },
    skeletonLineNarrow: {
      height: 9,
      width: "42%",
      borderRadius: 5,
      backgroundColor: c.surfaceHover,
      marginTop: 8,
    },
    skeletonTail: {
      alignItems: "flex-end",
    },
    skeletonLineAmount: {
      height: 11,
      width: 62,
      borderRadius: 6,
      backgroundColor: c.surfaceHover,
    },
    skeletonLineTiny: {
      height: 8,
      width: 44,
      borderRadius: 4,
      backgroundColor: c.surfaceHover,
      marginTop: 8,
    },

    /* ---------- Empty state ---------- */
    emptyState: {
      alignItems: "center",
      paddingVertical: 34,
      paddingHorizontal: 30,
    },
    emptyGlyph: {
      width: 58,
      height: 58,
      borderRadius: 20,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: c.surfaceHover,
      borderWidth: 1,
      borderColor: c.hairline,
    },
    emptyTitle: {
      fontFamily: fonts.display,
      fontSize: 17,
      color: c.textPrimary,
      marginTop: 14,
    },
    emptyMessage: {
      fontFamily: fonts.body,
      fontSize: 12,
      lineHeight: 18,
      color: c.textMuted,
      textAlign: "center",
      marginTop: 6,
    },
    emptyCta: {
      marginTop: 16,
      borderWidth: 1,
      borderColor: c.hairlineStrong,
      borderRadius: 999,
      paddingHorizontal: 18,
      paddingVertical: 9,
    },
    emptyCtaText: {
      fontFamily: fonts.bodySemi,
      fontSize: 12,
      color: c.mint,
    },

    /* ---------- Ads ---------- */
    adsScrollView: {
      overflow: "hidden",
      flexGrow: 0,
    },
    adsScrollContent: {
      alignItems: "stretch",
      paddingLeft: FEATURE_GUTTER,
      paddingVertical: 4,
    },
    adCard: {
      minHeight: 168,
      borderRadius: 24,
      overflow: "hidden",
      marginRight: AD_GAP,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
    },
    adCardFill: {
      flex: 1,
      justifyContent: "center",
      padding: 18,
    },
    adCardFillCompact: {
      padding: 10,
    },
    adBadge: {
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "flex-start",
      gap: 4,
      backgroundColor: c.mint,
      borderRadius: 999,
      paddingHorizontal: 8,
      paddingVertical: 3,
      marginBottom: 10,
    },
    adBadgeText: {
      fontFamily: fonts.bodyBold,
      fontSize: 9,
      color: "#04231F",
      letterSpacing: 0.4,
      textTransform: "uppercase",
    },
    adTitle: {
      fontFamily: fonts.display,
      fontSize: 19,
      color: "#FFFFFF",
    },
    adTitleCompact: {
      fontSize: 15,
    },
    adDescription: {
      fontFamily: fonts.body,
      fontSize: 12,
      lineHeight: 17,
      color: c.heroTextDim,
      marginTop: 5,
    },
    adActionRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      marginTop: 12,
    },
    adActionText: {
      fontFamily: fonts.bodyBold,
      fontSize: 12,
      color: c.mint,
    },
    adIndicators: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      paddingHorizontal: FEATURE_GUTTER,
      marginTop: 8,
    },
    adIndicator: {
      width: 6,
      height: 6,
      borderRadius: 3,
      backgroundColor: c.surfaceHover,
    },
    adIndicatorActive: {
      width: 18,
      backgroundColor: c.mint,
    },

    /* ---------- Footer ---------- */
    footer: {
      alignItems: "center",
      paddingTop: 40,
      paddingBottom: 44,
      marginTop: 32,
      borderTopWidth: 1,
      borderTopColor: c.hairline,
    },
    footerMark: {
      width: 30,
      height: 30,
      borderRadius: 11,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: "rgba(92,240,200,0.10)",
      borderWidth: 1,
      borderColor: c.hairlineStrong,
    },
    footerText: {
      fontFamily: fonts.display,
      fontSize: 14,
      color: c.textSecondary,
      marginTop: 12,
    },
    footerSubText: {
      fontFamily: fonts.body,
      fontSize: 10,
      color: c.textMuted,
      marginTop: 3,
    },

    /* ---------- Overflow drawer ---------- */
    // Host is a zero-padding absolute overlay so it neither consumes layout
    // space nor clips the panel, but the drawer itself is anchored to the
    // right edge and full height.
    menuOverlay: {
      ...StyleSheet.absoluteFillObject,
      zIndex: 30,
    },
    // The host is present only while the drawer is opening, open, or playing
    // its exit slide, but it still spans the whole screen. `box-none` keeps it
    // transparent to touches so the page underneath - including the button
    // that opened it - stays live while the slide is in flight. It is applied
    // in both the prop and the style because the `pointerEvents` prop is
    // deprecated (and ignored) under the new architecture.
    menuOverlayPassThrough: {
      pointerEvents: "box-none",
    },
    // Belt and braces for the exit slide: the panel is on screen but closing,
    // so it should not be pressable until the next open.
    menuDrawerHidden: {
      pointerEvents: "none",
    },
    menuDrawer: {
      position: "absolute",
      top: 0,
      right: 0,
      bottom: 0,
      width: DRAWER_WIDTH,
      backgroundColor: c.canvasRaised,
      borderLeftWidth: 1,
      borderLeftColor: c.hairlineStrong,
    },
    menuSafeArea: {
      flex: 1,
    },
    menuHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 18,
      paddingTop: 10,
      paddingBottom: 14,
    },
    menuTitle: {
      fontFamily: fonts.display,
      fontSize: 17,
      color: c.textPrimary,
    },
    menuScroll: {
      flex: 1,
    },
    menuItem: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 18,
      paddingVertical: 14,
      borderTopWidth: 1,
      borderTopColor: c.hairline,
    },
    menuIcon: {
      width: 32,
      height: 32,
      borderRadius: 11,
      alignItems: "center",
      justifyContent: "center",
      marginRight: 11,
    },
    menuItemText: {
      flex: 1,
      fontFamily: fonts.bodyMedium,
      fontSize: 13,
      color: c.textPrimary,
    },
  });
