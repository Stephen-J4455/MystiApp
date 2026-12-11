import React, { useEffect, useMemo, useState, useRef } from "react";
import { NavigationContainer } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { AppState, Linking, Platform } from "react-native";
import { useProviderStatusSync } from "./src/hooks/useProviderStatusSync";
import * as Notifications from "expo-notifications";
import * as SplashScreen from "expo-splash-screen";
import Constants from "expo-constants";
import { useFonts } from "expo-font";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { supabase } from "./src/lib/supabase";
import { uniqueTopic } from "./src/lib/realtime";
import { useProfile, ProfileProvider } from "./src/contexts/ProfileContext";
import {
  NotificationProvider,
  useNotification,
} from "./src/contexts/NotificationContext";
import { useAppVersion } from "./src/hooks/useAppVersion";
import {
  registerForPushNotifications,
  savePushToken,
  setupNotificationListeners,
} from "./src/services/notifications";
import UpdateNotification from "./src/components/UpdateNotification";
import PriorityNotification from "./src/components/PriorityNotification";
import PlayStorePrompt from "./src/components/PlayStorePrompt";
import InstallAppBanner from "./src/components/InstallAppBanner";
import { ThemeProvider, useTheme } from "./src/contexts/ThemeContext";
import { DockVisibilityProvider } from "./src/contexts/DockVisibilityContext";
import DockTabBar from "./src/components/DockTabBar";
import { DOCK_BAR_HEIGHT, isAuthRoute } from "./src/lib/dockNav";
import { getWebLinking } from "./src/lib/webLinking";

SplashScreen.preventAutoHideAsync().catch(() => {
  // The splash module is unavailable on web.
});

const Stack = createNativeStackNavigator();

function UnreadNotificationToast({ userId }) {
  const { showInfo, hideNotification } = useNotification();

  useEffect(() => {
    let cancelled = false;
    let toastId;

    async function showLatestUnread() {
      try {
        const { data, error } = await supabase
          .from("notifications")
          .select("*")
          .eq("user_id", userId)
          .eq("read", false)
          .or("type.is.null,type.neq.high_priority")
          .order("created_at", { ascending: false, nullsFirst: false })
          .order("id", { ascending: false })
          .limit(1);

        if (cancelled) return;
        if (error) throw error;

        const notification = data?.[0];
        if (notification) {
          const title = notification.title?.trim() || "Unread notification";
          const message = notification.message?.trim();
          toastId = showInfo(title, message === title ? undefined : message, 6000);
        }
      } catch (error) {
        if (!cancelled) console.error("Error fetching latest unread notification:", error);
      }
    }

    showLatestUnread();
    return () => {
      cancelled = true;
      if (toastId) hideNotification(toastId);
    };
  }, [userId, showInfo, hideNotification]);

  return null;
}

/**
 * Hosts the bottom dock. Needs the theme (for the palette) and the visibility
 * context, both of which are provided further up the tree, so it lives in its
 * own component rather than inline in `App`'s return.
 *
 * `NavigationContainer` renders its children into a plain flex column, so the
 * dock's `position: absolute; bottom: 0` resolves against the full screen -
 * which is what we want for a bottom bar.
 *
 * The dock is suppressed on auth routes. It is mounted here, ABOVE the
 * navigator, so it would otherwise draw on every screen a signed-out visitor
 * can reach - putting a four-tab bar and a "More" popup on top of the Login
 * and Signup forms. Gating it here rather than in each auth screen means a
 * future auth route is covered by adding its name to `AUTH_ROUTE_NAMES`, with
 * no per-screen opt-out to forget.
 *
 * `isSignedIn` is a second, independent guard and is what makes sign-out
 * correct. `currentRouteName` only updates when the navigation state CHANGES,
 * so the instant `signOut()` clears the session the route name is still
 * "Profile" - and the dock would hang over the login screen until the
 * navigator settled. The navigator only ever registers auth screens while
 * there is no user, so "no session" implies "auth screen" regardless of what
 * the (possibly stale) route name says.
 */
function DockHost({ navigationRef, currentRouteName, isSignedIn, account }) {
  if (!isSignedIn || isAuthRoute(currentRouteName)) return null;

  return (
    <DockVisibilityProvider>
      <DockTabBar
        navigationRef={navigationRef}
        currentRouteName={currentRouteName}
        account={account}
      />
    </DockVisibilityProvider>
  );
}

export default function App() {
  const [user, setUser] = useState(null);
  useProviderStatusSync(user?.id);
  const [userRole, setUserRole] = useState(null);
  const [isAgent, setIsAgent] = useState(false);
  const [authInitialized, setAuthInitialized] = useState(false);
  const [isResettingPassword, setIsResettingPassword] = useState(false);
  // Does this account own a `super_agent_wallets` row? Read once per session
  // change rather than derived from the role, because ownership is a property
  // of the DATA: a sub-agent demoted from Super Agent still owns their wallet,
  // and a freshly promoted Super Agent may not have one yet.
  //
  // It gates ONE thing - the Wallet entry in the dock's More popup - so a
  // demoted account can still see a balance they earned. It grants no ability
  // to move money: `verify-payment` refuses the wallet path unless the role is
  // super_agent, and `WalletTopUpScreen` disables funding.
  const [ownsWallet, setOwnsWallet] = useState(false);
  const navigationRef = useRef(null);
  // Route name of the focused screen. The dock highlights the matching tab; the
  // app uses a single Stack.Navigator (not tabs), so this has to be tracked off
  // the navigation container rather than read from tab descriptors.
  const [currentRouteName, setCurrentRouteName] = useState(null);

  // Fraunces carries the display voice, Public Sans the UI voice. Loading them
  // before the splash hides avoids a visible reflow on first paint.
  const [fontsLoaded, fontError] = useFonts({
    Fraunces_600SemiBold: require(
      "@expo-google-fonts/fraunces/600SemiBold/Fraunces_600SemiBold.ttf",
    ),
    Fraunces_700Bold: require(
      "@expo-google-fonts/fraunces/700Bold/Fraunces_700Bold.ttf",
    ),
    PublicSans_400Regular: require(
      "@expo-google-fonts/public-sans/400Regular/PublicSans_400Regular.ttf",
    ),
    PublicSans_500Medium: require(
      "@expo-google-fonts/public-sans/500Medium/PublicSans_500Medium.ttf",
    ),
    PublicSans_600SemiBold: require(
      "@expo-google-fonts/public-sans/600SemiBold/PublicSans_600SemiBold.ttf",
    ),
    PublicSans_700Bold: require(
      "@expo-google-fonts/public-sans/700Bold/PublicSans_700Bold.ttf",
    ),
    PublicSans_800ExtraBold: require(
      "@expo-google-fonts/public-sans/800ExtraBold/PublicSans_800ExtraBold.ttf",
    ),
  });

  const fontsReady = fontsLoaded || Boolean(fontError);

  const {
    versionChecked,
    canEnterApp,
    updateModal,
    setUpdateModal,
    handleDownload,
  } = useAppVersion();

  useEffect(() => {
    let mounted = true;

    const initializeApp = async () => {
      try {
        // Auth initialization only (version check is handled by hook)

        if (!mounted) return;

        // Handle deep linking for password reset
        const initialUrl = await Linking.getInitialURL();
        if (initialUrl) {
          handleDeepLink(initialUrl);
        }

        // Simple session check
        const {
          data: { session },
          error,
        } = await supabase.auth.getSession();
        console.log(
          "Initial session check:",
          session ? "User logged in" : "No session",
          error,
        );

        if (error) {
          console.error("Session error:", error);
        }

        if (mounted) {
          setUser(session?.user ?? null);
          // The role is NOT derived here. It comes from `public.user_profiles`
          // via `useProfile()`, which reads the same table every edge function
          // authorizes from. Setting it from the auth record is what let a stale
          // token role disagree with the server for up to an hour, and the role
          // lives in the access token precisely because that is a bad place to
          // keep it.
          setAuthInitialized(true);
        }

        // On web, try to refresh the session if we have a session but no user
        if (Platform.OS === "web" && session && !session.user) {
          console.log("Web: Refreshing session...");
          const { data: refreshData, error: refreshError } =
            await supabase.auth.refreshSession();
          if (refreshError) {
            console.error("Session refresh error:", refreshError);
          } else if (refreshData.session) {
            console.log("Session refreshed successfully");
            if (mounted) {
              const refreshedUser = refreshData.session.user;
              setUser(refreshedUser);
            }
          }
        }
      } catch (error) {
        console.error("App initialization error:", error);
        if (mounted) {
          setUser(null);
          setAuthInitialized(true);
        }
      }
    };

    const handleDeepLink = async (url) => {
      console.log("Handling deep link:", url);
      if (url.includes("access_token") || url.includes("type=recovery")) {
        // Extract tokens from URL (could be in hash or query)
        let params = null;
        if (url.includes("#")) {
          const hash = url.split("#")[1];
          params = new URLSearchParams(hash);
        } else {
          const urlObj = new URL(url);
          params = urlObj.searchParams;
        }
        const accessToken = params.get("access_token");
        const refreshToken = params.get("refresh_token");
        const type = params.get("type");
        if (accessToken && refreshToken && type === "recovery") {
          const { error } = await supabase.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken,
          });
          if (error) {
            console.error("Error setting session from deep link:", error);
          } else {
            console.log("Session set from deep link for password reset");
            if (mounted) {
              setIsResettingPassword(true);
            }
            // Navigate to ResetPasswordScreen after a short delay
            setTimeout(() => {
              if (navigationRef.current) {
                navigationRef.current.navigate("ResetPassword");
              }
            }, 100);
          }
        }
      }
    };

    initializeApp();

    // Listen for deep link URL changes
    const urlListener = Linking.addEventListener("url", (event) => {
      handleDeepLink(event.url);
    });

    // Simple auth state listener
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      console.log("Auth event:", event, session?.user?.email || "No user");

      if (!mounted) return;

      const nextUser = session?.user ?? null;
      setUser(nextUser);

      if (event === "PASSWORD_RECOVERY") {
        setIsResettingPassword(true);
      } else if (event === "USER_UPDATED" && isResettingPassword) {
        setIsResettingPassword(false);
      }
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
      urlListener.remove();
    };
  }, []);

  /**
   * Mirror the authoritative role into the one piece of app state the dock
   * still needs.
   *
   * `ProfileProvider` already watches the signed-in user's own
   * `public.user_profiles` row over realtime (migration 20260928_004), so a
   * promotion or demotion lands immediately. This effect only forwards it.
   *
   * The `refreshSession()` workaround that used to live here is GONE, and that
   * is the point of the whole change: it existed solely to re-read a role out
   * of the access token after `user_profiles` had already changed. The token
   * is no longer a role source, so there is nothing to re-read and nothing to
   * wait an hour for.
   */
  const profile = useProfile();
  const profileRoleValue = profile.role;

  useEffect(() => {
    setUserRole(profileRoleValue);
    setIsAgent(profileRoleValue === "Agent");
  }, [profileRoleValue]);

  /**
   * Does this account own a `super_agent_wallets` row?
   *
   * WHY THIS IS A SEPARATE READ RATHER THAN A ROLE CHECK
   * ---------------------------------------------------
   * Demoting a Super Agent to sub_agent must not hide money they earned.
   * Nothing deletes the wallet row on a role change, and the table's RLS is
   * `super_agent_id = auth.uid()` with NO role term - so ownership is a
   * property of the DATA, not of the role. Deriving it from the role was the
   * original bug: the dock's Wallet entry was gated on `superAgent`, so a
   * demoted ex-super-agent had a real balance they could never open.
   *
   * Kept live on the `super_agent_wallets` channel so the entry appears the
   * moment a first top-up creates the row, rather than needing a restart.
   */
  useEffect(() => {
    const userId = user?.id;
    if (!userId) {
      setOwnsWallet(false);
      return undefined;
    }

    let cancelled = false;

    const checkOwnership = async () => {
      try {
        // `select("super_agent_id")` only. Deliberately not the balance: this
        // flag is about EXISTENCE, and fetching money into app-level state for
        // a flag that never reads it is needless exposure.
        const { data, error } = await supabase
          .from("super_agent_wallets")
          .select("super_agent_id")
          .eq("super_agent_id", userId)
          .maybeSingle();
        if (cancelled) return;
        if (error) {
          // A read error must not claim they have no wallet and hide the
          // entry - fail to the visible side and let the screen itself decide.
          console.error("Wallet ownership check failed:", error);
          setOwnsWallet(true);
          return;
        }
        setOwnsWallet(Boolean(data));
      } catch (ownershipError) {
        if (cancelled) return;
        console.error("Wallet ownership check threw:", ownershipError);
        setOwnsWallet(true);
      }
    };

    checkOwnership();

    const channel = supabase
      .channel(uniqueTopic("app_wallet_ownership_realtime"))
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "super_agent_wallets",
          filter: `super_agent_id=eq.${userId}`,
        },
        () => {
          checkOwnership();
        },
      )
      .subscribe();

    return () => {
      cancelled = true;
      supabase.removeChannel(channel).catch(() => {});
    };
  }, [user?.id]);

  /**
   * Resume-time refresh, kept as a second line of defence.
   *
   * The subscription above covers the common case, but it only fires while the
   * app is in the foreground AND the socket is healthy. A backgrounded app, a
   * dropped connection, or a mobile OS that froze the process can all miss an
   * event, so resuming is still the moment a token refresh is cheapest and
   * most valuable.
   *
   * Guarded so a rapid app-switch does not fire a token request per resume.
   */
  useEffect(() => {
    // Local flag, NOT the `mounted` from the init effect above - that one is
    // a `let` scoped to its own effect body and is not visible here.
    let subscribed = true;
    let lastResumedAt = 0;

    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;

      const now = Date.now();
      if (now - lastResumedAt < 5000) return;
      lastResumedAt = now;

      supabase.auth
        .refreshSession()
        .then(({ data, error }) => {
          if (!subscribed || error || !data?.session) return;
          // Session validity only. The ROLE is not re-derived here: it lives in
          // `public.user_profiles` now, and `ProfileProvider` is subscribed to
          // that row directly, so a role change is already applied the moment it
          // is written. Re-reading it from the token is what used to take up to
          // an hour to catch up.
          setUser(data.session.user);
        })
        .catch((refreshError) => {
          // A failed refresh is not fatal - the cached session is still valid
          // until it expires, and the user is already signed in. Swallowing it
          // avoids an unhandled rejection on every resume.
          console.error("Session refresh on resume failed:", refreshError);
        });
    });

    return () => {
      subscribed = false;
      subscription?.remove?.();
    };
  }, []);

  const isSignedIn = Boolean(user);

  // What the dock is allowed to show. Derived from the SAME `user` the
  // navigator branches on, so the dock and the hamburger drawer can never
  // disagree about who is a Super Agent or which badge they hold.
  //
  // The badge is read from `app_metadata` first: it is the authoritative store
  // (the user can self-write `user_metadata` via `auth.updateUser()`), and
  // every gated screen already gates on it that way. See roles-and-badges.md.
  const account = {
    isSuperAgent: userRole === "SuperAgent",
    // Explicit, so a gate can DENY a normal user rather than infer it from the
    // absence of a super agent role. A normal user must never see a wallet, and
    // "not a super agent" is the wrong test for that: a sub-agent is also not
    // a super agent, and they legitimately DO get the wallet.
    isNormalUser: userRole === "NormalUser",
    isEnterprise:
      userRole === "SuperAgent" &&
      String(
        user?.app_metadata?.super_agent_badge || "enterprise",
      ).toLowerCase() !== "pro",
    // Whether this account owns a `super_agent_wallets` row, INDEPENDENT of
    // role. See the effect below.
    ownsWallet: ownsWallet,
  };

  // Web-only linking config. Without it the container never subscribes to
  // `popstate`, so the browser Back button changes the URL without issuing a
  // `GO_BACK` and the stack is stuck on the pushed screen.
  //
  // Gated on web only: the native build already has its own `Linking` handling
  // in the effect above for the password-recovery deep link, and a second
  // config would give the container its own URL listener and compete with it.
  //
  // Deps are on the BOOLEAN, not on `user`. The config's content only changes
  // when the navigator swaps between its auth and app branches, and React
  // Navigation re-subscribes whenever the `linking` object identity changes -
  // so depending on the `user` object itself (which changes identity on every
  // token refresh) would resubscribe for no reason.
  const webLinking = useMemo(
    () => (Platform.OS === "web" ? getWebLinking(isSignedIn) : undefined),
    [isSignedIn],
  );

  // Configure notifications on app start
  useEffect(() => {
    // Notifications are configured automatically by the service
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowAlert: true,
        shouldPlaySound: true,
        shouldSetBadge: true,
      }),
    });
  }, []);

  // Notification setup and token registration
  useEffect(() => {
    let isMounted = true;
    let notificationSubscription = null;

    const setupNotifications = async () => {
      // Browser push registration is unnecessary for the web app and adds
      // permission/device work during startup.
      if (Platform.OS === "web" || !user) return;

      console.log("Registering push notifications for user:", user.id);
      const token = await registerForPushNotifications();
      if (token) {
        const saved = await savePushToken(token, user.id);
        if (saved) {
          console.log("Push notifications registered successfully");
        } else {
          console.error(
            "Push token was obtained but could not be saved. Check user_push_tokens permissions.",
          );
        }
      } else {
        const isExpoGo = Constants?.appOwnership === "expo";
        console.log(
          isExpoGo
            ? "Push notification registration skipped: running in Expo Go (push notifications require a standalone build)"
            : "Push notification registration skipped or failed: check console for details",
        );
      }

      notificationSubscription = setupNotificationListeners(
        (notification) => {
          console.log("Notification received in foreground:", {
            title: notification.request.content.title,
            body: notification.request.content.body,
            data: notification.request.content.data,
          });
        },
        (response) => {
          console.log("Notification tapped:", {
            title: response.notification.request.content.title,
            body: response.notification.request.content.body,
            data: response.notification.request.content.data,
          });
        },
      );
    };

    setupNotifications();

    return () => {
      isMounted = false;
      if (notificationSubscription) {
        notificationSubscription.remove();
      }
    };
  }, [user]);

  // Keep Expo's native splash visible until the app is ready to render.
  useEffect(() => {
    const splashCanHide =
      fontsReady && versionChecked && (!canEnterApp || authInitialized);

    if (splashCanHide) {
      SplashScreen.hideAsync().catch(() => {
        // SplashScreen is a no-op on web.
      });
    }
  }, [fontsReady, versionChecked, canEnterApp, authInitialized]);

  return (
    <KeyboardProvider preload={false} statusBarTranslucent>
      <SafeAreaProvider>
        <NotificationProvider>
          <ThemeProvider>
            <PlayStorePrompt />
            {canEnterApp && fontsReady && authInitialized && user?.id && !isResettingPassword ? (
              <>
                <UnreadNotificationToast userId={user.id} />
                <PriorityNotification key={user.id} userId={user.id} />
              </>
            ) : null}
            {/* Wraps everything the navigator renders so every screen reads the
                same authoritative role. Inside the theme but outside the
                navigation container: it needs no navigation, and screens reach
                it through context rather than props. */}
            <ProfileProvider user={user}>
              {canEnterApp && fontsReady && authInitialized ? (
                <NavigationContainer
                  ref={navigationRef}
                  // Web only. `undefined` on native - see the memo above. This is
                  // what makes the browser Back button pop the stack.
                  linking={webLinking}
                  // The dock highlights whichever tab matches the focused screen,
                  // so the route has to be tracked from the container.
                  //
                  // `onReady` matters as much as `onStateChange`: on the very
                  // first render the state does not CHANGE, so without this the
                  // route name stays null and the dock renders for a frame over
                  // the Login screen before the first navigation corrects it.
                  // That flash is visible on cold start, which is exactly when a
                  // signed-out user is looking at it.
                  onReady={() =>
                    setCurrentRouteName(
                      navigationRef.current?.getCurrentRoute()?.name ?? null,
                    )
                  }
                  onStateChange={() =>
                    setCurrentRouteName(
                      navigationRef.current?.getCurrentRoute()?.name ?? null,
                    )
                  }
                >
                  <Stack.Navigator
                    screenOptions={{ headerShown: false }}
                    initialRouteName={
                      isResettingPassword
                        ? "ResetPassword"
                        : user
                          ? "Home"
                          : "Login"
                    }
                  >
                    {user && !isResettingPassword ? (
                      <>
                        <Stack.Screen
                          name="Home"
                          getComponent={() =>
                            require("./src/screens/HomeScreen").default
                          }
                        />
                        <Stack.Screen
                          name="Profile"
                          getComponent={() =>
                            require("./src/screens/ProfileScreen").default
                          }
                        />
                        <Stack.Screen
                          name="Storefront"
                          getComponent={() =>
                            require("./src/screens/StorefrontScreen").default
                          }
                        />
                        <Stack.Screen
                          name="ApiIntegrations"
                          getComponent={() =>
                            require("./src/screens/ApiIntegrationsScreen").default
                          }
                        />
                        <Stack.Screen
                          name="AgentTierManagement"
                          getComponent={() =>
                            require("./src/screens/StorefrontScreen")
                              .AgentTierManagementScreen
                          }
                        />
                        <Stack.Screen
                          name="PrivacyPolicy"
                          getComponent={() =>
                            require("./src/screens/PrivacyPolicyScreen").default
                          }
                        />
                        <Stack.Screen
                          name="Notifications"
                          getComponent={() =>
                            require("./src/screens/NotificationsScreen").default
                          }
                        />
                        <Stack.Screen
                          name="Data"
                          getComponent={() =>
                            require("./src/screens/DataScreen").default
                          }
                        />
                        <Stack.Screen
                          name="SuperAgentManagement"
                          getComponent={() =>
                            require("./src/screens/SuperAgentManagementScreen")
                              .default
                          }
                        />
                        <Stack.Screen
                          name="SuperAgentPricing"
                          getComponent={() =>
                            require("./src/screens/SuperAgentPricingScreen").default
                          }
                        />
                        <Stack.Screen
                          name="SuperAgentOffers"
                          getComponent={() =>
                            require("./src/screens/SuperAgentPricingScreen").default
                          }
                        />
                        <Stack.Screen
                          name="SuperAgentTierManagement"
                          getComponent={() =>
                            require("./src/screens/SuperAgentPricingScreen").default
                          }
                        />
                        <Stack.Screen
                          name="SuperAgentAgents"
                          getComponent={() =>
                            require("./src/screens/SuperAgentAgentsScreen")
                              .default
                          }
                        />
                        <Stack.Screen
                          name="SuperAgentPaystack"
                          getComponent={() =>
                            require("./src/screens/SuperAgentPaystackScreen")
                              .default
                          }
                        />
                        <Stack.Screen
                          name="SuperAgentAnalytics"
                          getComponent={() =>
                            require("./src/screens/SuperAgentAnalyticsScreen")
                              .default
                          }
                        />
                        <Stack.Screen
                          name="SuperAgentHeldOrders"
                          getComponent={() =>
                            require("./src/screens/SuperAgentHeldOrdersScreen")
                              .default
                          }
                        />
                        {/* The super agent's operational console, reached from the
                            "Transactions" button on SuperAgentManagementScreen.

                            Registered here for the first time. The button has always
                            called `navigate("SuperAgentTransactions")`, but no
                            `Stack.Screen` declared that name - so tapping it
                            navigated to a route that did not exist. On a stack
                            navigator that silently does nothing rather than
                            throwing, so it read as "the button is broken" with no
                            error anywhere to explain it.

                            It is NOT a duplicate of History. That screen is the
                            read-only orders list; this one adds the two things a
                            super agent needs and Orders cannot give them: the
                            per-sub-agent mirrored balance strip, and the inline
                            reorder / lifecycle-status controls that act through
                            `super-agent-order-status`. See the header on the
                            screen for why it once showed ONLY held orders - a
                            repair queue rather than a business view - and why the
                            roster scope is now the default.
                        */}
                        <Stack.Screen
                          name="SuperAgentTransactions"
                          getComponent={() =>
                            require(
                              "./src/screens/SuperAgentTransactionsScreen",
                            ).default
                          }
                        />
                        <Stack.Screen
                          name="SuperAgentLedger"
                          getComponent={() =>
                            require("./src/screens/SuperAgentLedgerScreen")
                              .default
                          }
                        />
                        <Stack.Screen
                          name="Receipt"
                          getComponent={() =>
                            require("./src/screens/ReceiptScreen").default
                          }
                        />
                        <Stack.Screen
                          name="History"
                          getComponent={() =>
                            require("./src/screens/HistoryScreen").default
                          }
                        />
                        <Stack.Screen
                          name="WalletTopUp"
                          getComponent={() =>
                            require("./src/screens/WalletTopUpScreen").default
                          }
                        />
                        <Stack.Screen
                          name="AfaRegistration"
                          getComponent={() =>
                            require("./src/screens/AfaRegistrationScreen")
                              .default
                          }
                        />
                      </>
                    ) : (
                      <>
                        <Stack.Screen
                          name="Login"
                          getComponent={() =>
                            require("./src/screens/LoginScreen").default
                          }
                        />
                        <Stack.Screen
                          name="Signup"
                          getComponent={() =>
                            require("./src/screens/SignupScreen").default
                          }
                        />
                        <Stack.Screen
                          name="ForgotPassword"
                          getComponent={() =>
                            require("./src/screens/ForgotPasswordScreen")
                              .default
                          }
                        />
                        <Stack.Screen
                          name="ResetPassword"
                          getComponent={() =>
                            require("./src/screens/ResetPasswordScreen")
                              .default
                          }
                          initialParams={{ isResetting: isResettingPassword }}
                        />
                      </>
                    )}
                  </Stack.Navigator>
                  {/* Bottom dock, native only. The web build keeps the top-bar
                    overflow menu, so the dock is gated on Platform.OS. It sits
                    inside the container as a sibling of the navigator so it
                    floats over the active screen rather than pushing layout. */}
                  {Platform.OS !== "web" ? (
                    <DockHost
                      navigationRef={navigationRef}
                      currentRouteName={currentRouteName}
                      isSignedIn={isSignedIn}
                      account={account}
                    />
                  ) : null}
                </NavigationContainer>
              ) : null}
            </ProfileProvider>
            <UpdateNotification
              visible={updateModal.visible}
              title={updateModal.title}
              message={updateModal.message}
              downloadUrl={updateModal.downloadUrl}
              releaseNotes={updateModal.releaseNotes}
              onDownload={handleDownload}
            />
            <InstallAppBanner />
          </ThemeProvider>
        </NotificationProvider>
      </SafeAreaProvider>
    </KeyboardProvider>
  );
}
