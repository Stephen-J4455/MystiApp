import React, {
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
} from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  Animated,
  ActivityIndicator,
  StyleSheet,
  TextInput,
  ImageBackground,
  Alert,
  StatusBar,
  Platform,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useFocusEffect } from "@react-navigation/native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { supabase } from "../lib/supabase";
import { useNotification } from "../contexts/NotificationContext";
import { useProfile } from "../contexts/ProfileContext";
import TelcoCheckout from "../components/TelcoCheckout";
import { usePaymentGateways } from "../hooks/usePaymentGateways";
import { useTheme } from "../contexts/ThemeContext";
import { ConfirmDialog, EmptyState } from "../components/ui";
import { fonts, networks } from "../components/theme";
import { WebView } from "react-native-webview";
import { invokeEdgeFunction } from "../lib/edgeFunctions.js";
import { Modal } from "react-native";
import { usePaystackPayment } from "../hooks/usePaystackPayment";
import { toPesewas } from "../lib/pesewas";
import { getPaystackPublicKey } from "../lib/supabase";
import { getEdgeFunctionName } from "../lib/env";
import { getProviderDisplayName } from "../lib/providerDisplay";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useDockBottomPadding } from "../hooks/useDockBottomPadding";

import {
  loadSubAgentPackages,
  formatBundleSizeFromDescriptor,
  fetchCatalogPackages,
  fetchPackagePricing,
  fetchSuperAgentPackageBasePrices,
} from "../services/superAgentService";
import {
  fetchPaymentChargeSettings,
  getTransactionChargeAmount,
} from "../lib/paymentSettings";
import { getGhanaPhoneError, sanitizeGhanaPhone } from "../lib/ghanaPhone";
import { hasProcessingRecipientOrder } from "../services/processingRecipientOrders";
import { getPackageDescriptor, matchAgentPackagePrices, matchCurrentPackagePrices } from "../lib/superAgentPricing";

// Tab order for the data-type switcher. The key must match the value returned
// by getBundleFamily in the component.
const BUNDLE_FAMILY_ORDER = [
  { key: "ishare", label: "iShare", icon: "people-outline" },
  { key: "everyday", label: "Everyday", icon: "flash-outline" },
  { key: "big_time", label: "Big Time", icon: "trending-up-outline" },
];

const normalizeUiNetwork = (value) => {
  const key = String(value || "").trim().toLowerCase();
  if (key === "vodafone" || key === "vod") return "telecel";
  if (key === "telecel") return "telecel";
  return key;
};

const formatUiNetwork = (value) => {
  const key = normalizeUiNetwork(value);
  if (!key) return "";
  return key.charAt(0).toUpperCase() + key.slice(1);
};

// Provider package IDs are scoped to their provider. Keep list keys separate
// from the IDs sent to checkout.
const withUniqueBundleCards = (bundles) => {
  const cards = new Map();
  for (const bundle of bundles) {
    const provider = String(bundle.provider || "jehuca").toLowerCase();
    const identity = bundle.pricingRowId != null
      ? ["pricing", String(bundle.pricingRowId)]
      : bundle.superAgentOfferId != null
        ? ["offer", provider, String(bundle.superAgentOfferId)]
        : [
            "catalog",
            provider,
            normalizeUiNetwork(bundle.network),
            String(bundle.package_id ?? bundle.id ?? ""),
            bundle.type,
            bundle.dataSize,
          ];
    const cardKey = JSON.stringify(identity);
    if (!cards.has(cardKey)) cards.set(cardKey, { ...bundle, cardKey });
  }
  return [...cards.values()];
};

const mapPricedBundles = (matches, network, agentPricing) =>
  matches
    .filter(({ pkg }) => normalizeUiNetwork(pkg.network) === network)
    .map(({ pkg, row }) => {
      const provider = String(pkg.provider).trim().toLowerCase();
      const packageId = String(pkg.id).trim();
      const descriptor = getPackageDescriptor(pkg);
      const type = agentPricing && pkg.type ? pkg.type : descriptor;
      const uiNetwork = formatUiNetwork(pkg.network);
      const price = Number(row.base_price || 0);

      return {
        pricingRowId: row.id,
        id: packageId,
        package_id: packageId,
        provider,
        network: uiNetwork,
        type,
        category: pkg.category ?? null,
        data_volume: pkg.data_volume ?? null,
        name: `${uiNetwork} — ${descriptor} · ${getProviderDisplayName(provider)}`,
        price: `Ghc ${price.toFixed(2)}`,
        base_price: price,
        dataSize: pkg.size == null ? "" : `${pkg.size} GB`,
      };
    });

export default function DataScreen({ navigation, route }) {
  // Several call sites reach this screen without params (the "Browse" action,
  // the empty-state CTA, ad deep links). `route.params` is undefined there, so
  // this must not destructure directly. MTN is the default landing network -
  // it matches the hero "Buy Data" button and the first network card.
  // Bisdel packages may come through as "vodafone", but the customer-facing UI
  // should still present Telecel branding and comparisons against the selected
  // network should match that alias.
  const network = normalizeUiNetwork(route.params?.network || "mtn");
  const { c, isDark } = useTheme();
  const s = useDataStyles(c);
  // Clears the floating bottom dock so the last bundle row stays reachable.
  const dockPadding = useDockBottomPadding(12);
  // The app is edge-to-edge on Android and this screen has no navigator header,
  // so it must inset itself below the status bar. iOS already spaces its
  // content, so the inset is only consumed there.
  const insets = useSafeAreaInsets();
  const topInset = Platform.OS === "android" ? insets.top : 0;

  const [selectedBundle, setSelectedBundle] = useState(null);
  const [bundles, setBundles] = useState([]);
  const [activeFamily, setActiveFamily] = useState(null);
  const [loading, setLoading] = useState(true);
  const [paystackModalVisible, setPaystackModalVisible] = useState(false);
  const [nativeCheckoutReference, setNativeCheckoutReference] = useState(null);
  const [checkoutReady, setCheckoutReady] = useState(false);
  const [directPaystackRequested, setDirectPaystackRequested] = useState(false);
  const [recipientModalVisible, setRecipientModalVisible] = useState(false);
  // Super agents buy straight from their own wallet: no Paystack, no
  // recoverable step. The tap on a bundle therefore debits real balance
  // immediately, so the order is held in `walletConfirm` and only released
  // once the agent explicitly confirms the cost breakdown.
  const [walletConfirm, setWalletConfirm] = useState(null);
  const [walletPurchasing, setWalletPurchasing] = useState(false);
  // Which of a sub-agent's two settlement paths to use. `'direct'` is the
  // default because it is the only path that works for an ownerless sub-agent,
  // and it needs no balance to be present.
  //
  // Super agents are deliberately NOT included: their wallet is the only way
  // they can buy (see `continueAgentPurchase`), so offering them a choice would
  // be offering a second route to a purchase they cannot make by Paystack.
  const gateways = usePaymentGateways();
  const [agentChoice, setAgentPaymentMethod] = useState("direct");
  const agentPaymentMethod = gateways.paystack ? agentChoice : "wallet";
  // The sub-agent's OWN mirrored balance, which is the ceiling on what a wallet
  // purchase may spend. `null` = not loaded, and is deliberately NOT the same
  // as 0: an unread balance must not be shown as an empty wallet, which would
  // read as "you cannot afford this" when the truth is "we do not know yet".
  const [subAgentBalance, setSubAgentBalance] = useState(null);
  const [userEmail, setUserEmail] = useState("");
  const [recipientPhone, setRecipientPhone] = useState("");
  const [userPhone, setUserPhone] = useState("");

  // Sanitises on every keystroke so the field can only ever hold digits, and
  // folds an international number down to the 10-digit local form. Without
  // this the user can paste or type letters, spaces and a 13th digit, and the
  // value is only discovered to be wrong several taps later.
  //
  // Sanitising rather than rejecting is deliberate: a pasted
  // "0532 973 455" or "+233532973455" still produces the number the user meant
  // instead of being thrown away. `keyboardType="phone-pad"` is only a hint -
  // it does not filter pasted text - so this is what actually enforces the rule.
  const handleRecipientPhoneChange = (text) => {
    setRecipientPhone(sanitizeGhanaPhone(text));
  };
  const [purchaseType, setPurchaseType] = useState("self"); // 'self' or 'others'
  const [isAgent, setIsAgent] = useState(false);
  const [isSuperAgentUser, setIsSuperAgentUser] = useState(false);
  const [resolvedSubaccountCode, setResolvedSubaccountCode] = useState(null);
  const [paystackSubaccount, setPaystackSubaccount] = useState(null);
  const [subaccountLoading, setSubaccountLoading] = useState(false);
  const [superAgentId, setSuperAgentId] = useState(null);
  const [agentChecked, setAgentChecked] = useState(false);
  const [agentBalance, setAgentBalance] = useState(0);
  const [agentTier, setAgentTier] = useState(null);
  const [paymentChargeSettings, setPaymentChargeSettings] = useState({
    normalUserPercent: 1.95,
    superAgentPercent: 1.95,
    walletTopUpPercent: 1.95,
  });
  const { showError, showSuccess } = useNotification();
  // Role + ownership from `public.user_profiles`. See ProfileContext: the auth
  // record is not a trustworthy role source (`user_metadata` is self-writable,
  // `app_metadata` lives in the access token).
  const {
    isSuperAgent: isSuperAgentProfile,
    isSubAgent: isAgentProfile,
    superAgentId: profileSuperAgentId,
    profile,
  } = useProfile();
  const bundleSkeletonOpacity = useRef(new Animated.Value(0.6)).current;

  // A SUB-AGENT specifically: `isAgent` is true for sub-agents AND super
  // agents (both may buy from an agent package list), and `isSuperAgentUser`
  // distinguishes the two. This flag is the "sub-agent and not a super agent"
  // test, which is what the UI needs wherever the two roles must be treated
  // differently - e.g. hiding the base-price/markup split.
  const isAgentSubAgent = isAgent && !isSuperAgentUser;

  useEffect(() => {
    let active = true;

    const loadSettings = async () => {
      try {
        const settings = await fetchPaymentChargeSettings();
        if (!active) return;
        setPaymentChargeSettings(settings);
      } catch (error) {
        console.warn(
          "Failed to load payment charge settings, using defaults:",
          error,
        );
      }
    };

    loadSettings();
    return () => {
      active = false;
    };
  }, []);

  const getAgentPaymentBreakdown = useCallback(() => {
    if (!selectedBundle || !selectedBundle.base_price) {
      return null;
    }

    const baseAmount = Number(selectedBundle.base_price || 0);
    const agentMarkup = Number(selectedBundle.tier_extra || 0);
    const chargePercent = superAgentId
      ? paymentChargeSettings.superAgentPercent
      : paymentChargeSettings.normalUserPercent;
    const transactionFee = getTransactionChargeAmount(
      baseAmount,
      chargePercent,
    );

    return {
      baseAmount,
      agentMarkup,
      transactionFee,
      grossAmount: Number(
        (baseAmount + agentMarkup + transactionFee).toFixed(2),
      ),
      mainAccountAmount: transactionFee,
    };
  }, [selectedBundle, superAgentId, paymentChargeSettings]);

  const dispatchProviderOrder = useCallback(
    async (orderId, orderType, provider) => {
      const functionName = getEdgeFunctionName(
        String(provider || "").toLowerCase() === "bisdel"
          ? "bisdel-order"
          : "dispatch-order",
      );
      const { data, error } = await supabase.functions.invoke(functionName, {
        body: { order_id: orderId, order_type: orderType },
      });

      // A 2xx that reports `deferred: true` is a QUEUED order: the provider
      // could not be reached yet (usually an unfunded provider account) and the
      // admin will retry it. A 4xx is a PERMANENT failure - the order is missing
      // data it can never be dispatched with, so retrying will not help.
      //
      // These must not be collapsed into one another. Reporting a 4xx as
      // "queued, we'll complete the delivery shortly" is how an undeliverable
      // order ends up looking identical to a legitimately deferred one.
      const status = Number(error?.status || error?.context?.status || 0);
      const rejected = Boolean(error) && status >= 400 && status < 500;

      return {
        data,
        error,
        // The edge function reports a queued order as deferred rather than
        // failed, so the customer keeps a confirmed receipt.
        deferred: Boolean(!error && data?.deferred),
        dispatched: Boolean(!error && data?.success && !data?.deferred),
        // Undispatchable: needs a fix, not a retry. Surfaced so the caller can
        // tell the customer their order cannot be delivered.
        rejected,
        status,
        errorMessage:
          data?.error ||
          error?.context?.error ||
          error?.message ||
          "The provider could not accept this order.",
      };
    },
    [],
  );

  // Paystack payment handlers
  const handlePaymentSuccess = useCallback(
    async (response) => {
      setPaystackModalVisible(false);

      try {
        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (!user) {
          showError("Authentication Error", "User not found");
          return;
        }

        const functionName = getEdgeFunctionName("verify-payment");
        const { data, error } = await supabase.functions.invoke(functionName, {
          body: {
            reference: response.reference,
            user_id: user.id,
            offer_id: selectedBundle.id,
            provider_package_id: selectedBundle.package_id || null,
            provider_name: selectedBundle.provider || "jehuca",
            package_name: selectedBundle.name,
            package_type: selectedBundle.type || null,
            package_size: selectedBundle.dataSize || null,
            provider_type: selectedBundle.type || null,
            provider_size: Number(
              String(selectedBundle.dataSize || "").match(/[\d.]+/)?.[0] || 0,
            ),
            amount:
              getAgentPaymentBreakdown()?.grossAmount ||
              parseFloat(selectedBundle.price.replace("Ghc ", "")),
            network: network,
            recipient_phone: isAgent
              ? recipientPhone.trim().replace(/\s+/g, "")
              : purchaseType === "self"
                ? userPhone
                : recipientPhone.trim().replace(/\s+/g, ""),
            super_agent_id: superAgentId,
            paystack_subaccount_code: resolvedSubaccountCode,
            base_price: getAgentPaymentBreakdown()?.baseAmount || 0,
            tier_extra: getAgentPaymentBreakdown()?.agentMarkup || 0,
            transaction_fee: getAgentPaymentBreakdown()?.transactionFee || 0,
          },
        });

        if (error) {
          console.error("[Purchase] Edge function failed:", {
            function: functionName,
            name: error.name,
            message: error.message,
            status: error.status,
            details: error.context || error.error || null,
          });

          // The wallet path returns 402 when the super agent cannot afford the
          // purchase. That is a specific, actionable condition - "top up your
          // wallet" - and lumping it in with "contact support if payment was
          // deducted" told the user to chase support for something only they
          // can fix. Read the real reason off `err.context` (a Response), which
          // is where supabase-js puts a non-2xx body; `err.error` / `err.data`
          // are empty here, so reading those loses the message.
          let serverPayload = null;
          const context = error.context;
          if (context && typeof context.clone === "function") {
            try {
              serverPayload = await context.clone().json();
            } catch {
              serverPayload = null;
            }
          }

          if (serverPayload?.insufficient_balance) {
            const shortfall = Number(serverPayload.shortfall || 0);
            // `formatCedi` is this screen's money formatter (see its definition
            // below); there is no `formatGhc` in this file.
            showError(
              "Insufficient Wallet Balance",
              `This purchase costs ${formatCedi(
                serverPayload.required || 0,
              )} but your wallet holds ${formatCedi(
                serverPayload.balance || 0,
              )}. Top up your wallet by ${formatCedi(shortfall)} to continue.`,
            );
            return;
          }

          showError(
            "Payment Verification Failed",
            [serverPayload?.error, "Open Order History to verify and confirm this payment."]
              .filter(Boolean).join(" "),
          );
          return;
        }

        if (data.success) {
          if (data.held) {
            showError(
              "Order Pending",
              "Payment received, but the Super Agent wallet needs funding before this order can be fulfilled.",
            );
            return;
          }

          const orderType = data.is_agent_order ? "agent" : "regular";
          const providerResult = await dispatchProviderOrder(
            data.order.id,
            orderType,
            selectedBundle?.provider,
          );

          if (providerResult.rejected) {
            // Permanent failure, distinct from a queue state. Reporting this as
            // "confirmed and being processed" would leave the customer with a
            // paid order that can never be dispatched and no indication of it.
            showError(
              "Order Could Not Be Delivered",
              `Your payment went through, but this order could not be sent to the provider. ${providerResult.errorMessage} Contact support with reference ${data.order.payment_reference}.`,
            );
            return;
          }

          if (providerResult.deferred) {
            // The payment succeeded but the provider could not be reached
            // (usually the admin's provider account is out of funds). The
            // order is queued and the admin can send it once they top up, so
            // tell the customer it is being processed rather than showing a
            // failure they cannot act on.
            showSuccess(
              "Order Received",
              // The deferred reason comes from the DISPATCH response, not
              // from verify-payment. Reading it off `data` meant it was always
              // undefined, so every queued order claimed the balance message
              // regardless of the actual reason.
              providerResult.data?.reason === "insufficient_api_balance"
                ? "Your order is confirmed and is being processed. It will be delivered shortly."
                : "Your order is confirmed and is queued for delivery.",
            );
            navigation.navigate("Receipt", {
              transaction: {
                id: data.order.id,
                status: "pending",
                offer_title: selectedBundle.name,
                network: network,
                data_amount: selectedBundle.name,
                amount: data.order.amount,
                created_at: data.order.created_at,
                payment_reference: data.order.payment_reference,
                user_name:
                  user.user_metadata?.full_name ||
                  user.email?.split("@")[0] ||
                  "N/A",
                user_email: user.email,
                phone: isAgent
                  ? recipientPhone.trim().replace(/\s+/g, "")
                  : purchaseType === "self"
                    ? userPhone
                    : recipientPhone.trim().replace(/\s+/g, ""),
                country_code: "GH",
                orderType: "user",
              },
            });
            return;
          }

          if (!providerResult.dispatched) {
            showError(
              "Order Queued",
              "Your payment went through and the order is saved. Our team will complete the delivery shortly.",
            );
            return;
          }

          showSuccess(
            "Purchase Successful!",
            `Your ${selectedBundle.name} data bundle has been purchased successfully!`,
          );
          navigation.navigate("Receipt", {
            transaction: {
              id: data.order.id,
              status: "processing",
              offer_title: selectedBundle.name,
              network: network,
              data_amount: selectedBundle.name,
              amount: data.order.amount,
              created_at: data.order.created_at,
              payment_reference: data.order.payment_reference,
              user_name:
                user.user_metadata?.full_name ||
                user.email?.split("@")[0] ||
                "N/A",
              user_email: user.email,
              phone: isAgent
                ? recipientPhone.trim().replace(/\s+/g, "")
                : purchaseType === "self"
                  ? userPhone
                  : recipientPhone.trim().replace(/\s+/g, ""),
              country_code: "GH",
              orderType: "user",
            },
          });
        } else {
          showError(
            "Payment Failed",
            data.message || "Payment verification failed",
          );
        }
      } catch (error) {
        console.error("Payment verification error:", error);
        showError(
          "Payment Verification Failed",
          "Open Order History to verify and confirm this payment.",
        );
      }
    },
    [
      selectedBundle,
      isAgent,
      purchaseType,
      userPhone,
      recipientPhone,
      network,
      navigation,
      showError,
      showSuccess,
      dispatchProviderOrder,
      getAgentPaymentBreakdown,
    ],
  );

  const handlePaymentClose = useCallback(() => {
    setPaystackModalVisible(false);
    showError("Payment Cancelled", "Payment was cancelled by user");
  }, [showError]);

  const [paystackPublicKey, setPaystackPublicKey] = useState("");
  const [paystackKeyError, setPaystackKeyError] = useState(false);

  useEffect(() => {
    let active = true;

    const loadPaystackPublicKey = async () => {
      try {
        const key = await getPaystackPublicKey();
        if (!active) return;
        if (key) {
          setPaystackPublicKey(key);
        } else {
          setPaystackKeyError(true);
          console.error(
            "Paystack public key unavailable. Ensure the Paystack secret keys are configured in the edge function secrets.",
          );
        }
      } catch (err) {
        if (active) {
          setPaystackKeyError(true);
          console.error("Failed to load Paystack public key:", err);
        }
      }
    };

    loadPaystackPublicKey();

    return () => {
      active = false;
    };
  }, []);

  // Paystack configuration
  const paystackConfig = useMemo(() => {
    if (!selectedBundle || !userEmail) return null;

    const paymentBreakdown = getAgentPaymentBreakdown();
    const payableAmount = paymentBreakdown
      ? paymentBreakdown.grossAmount
      : parseFloat(selectedBundle.price.replace("Ghc ", ""));

    return {
      reference: `ref_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      email: userEmail,
      amount: toPesewas(payableAmount),
      transactionCharge: paymentBreakdown
        ? toPesewas(paymentBreakdown.mainAccountAmount)
        : null,
      currency: "GHS",
      publicKey: paystackPublicKey,
      subaccount: resolvedSubaccountCode || null,
      metadata: {
        offer_id: selectedBundle.id,
        offer_title: selectedBundle.name,
        provider_name: selectedBundle.provider || "jehuca",
        network: network,
        is_self: purchaseType === "self",
        recipient_phone:
          purchaseType === "self"
            ? userPhone
            : recipientPhone.trim().replace(/\s+/g, ""),
        super_agent_id: superAgentId || null,
        paystack_subaccount_code: resolvedSubaccountCode || null,
        base_price: selectedBundle.base_price || 0,
        tier_price: payableAmount,
        transaction_fee: paymentBreakdown?.transactionFee || 0,
      },
      beforeOpen: async (reference) => {
        const { data, error } = await supabase.functions.invoke(getEdgeFunctionName("verify-payment"), {
          body: {
            action: "register",
            reference,
            offer_id: selectedBundle.id,
            provider_package_id: selectedBundle.package_id || null,
            provider_name: selectedBundle.provider || "jehuca",
            package_name: selectedBundle.name,
            package_type: selectedBundle.type || null,
            package_size: selectedBundle.dataSize || null,
            provider_type: selectedBundle.type || null,
            provider_size: Number(String(selectedBundle.dataSize || "").match(/[\d.]+/)?.[0] || 0),
            amount: payableAmount,
            network,
            recipient_phone: !isAgent && purchaseType === "self"
              ? userPhone : recipientPhone.trim().replace(/\s+/g, ""),
            super_agent_id: superAgentId,
            base_price: paymentBreakdown?.baseAmount || 0,
            tier_extra: paymentBreakdown?.agentMarkup || 0,
            transaction_fee: paymentBreakdown?.transactionFee || 0,
          },
        });
        if (error || !data?.success) throw error || new Error("Could not save checkout");
      },
      onSuccess: handlePaymentSuccess,
      onClose: handlePaymentClose,
    };
  }, [
    selectedBundle,
    userEmail,
    network,
    purchaseType,
    userPhone,
    recipientPhone,
    resolvedSubaccountCode,
    superAgentId,
    paystackPublicKey,
    handlePaymentSuccess,
    handlePaymentClose,
    isAgent,
    getAgentPaymentBreakdown,
  ]);

  const { initializePayment, isLoaded, isLoading } =
    usePaystackPayment(paystackConfig);

  useEffect(() => {
    if (Platform.OS === "web") return;
    if (!paystackModalVisible) {
      setNativeCheckoutReference(null);
      setCheckoutReady(false);
      return;
    }
    if (!paystackConfig?.publicKey || nativeCheckoutReference) return;
    let active = true;
    const { reference, beforeOpen } = paystackConfig;
    beforeOpen(reference).then(() => {
      if (active) setNativeCheckoutReference(reference);
    }).catch(() => {
      if (!active) return;
      setPaystackModalVisible(false);
      showError("Payment unavailable", "We could not save this checkout. Try again.");
    });
    return () => { active = false; };
  }, [paystackModalVisible, paystackConfig, nativeCheckoutReference, showError]);

  // Add loading state for Paystack initialization
  const [paystackLoading, setPaystackLoading] = useState(false);

  useEffect(() => {
    if (
      Platform.OS !== "web" ||
      !directPaystackRequested ||
      !selectedBundle ||
      !initializePayment ||
      !paystackPublicKey
    ) {
      return;
    }

    setDirectPaystackRequested(false);
    setPaystackLoading(true);
    Promise.resolve(initializePayment())
      .catch((error) => {
        console.error("Paystack initialization error:", error);
        showError("Payment Error", "Failed to open Paystack payment.");
      })
      .finally(() => setPaystackLoading(false));
  }, [
    directPaystackRequested,
    selectedBundle,
    paystackPublicKey,
    initializePayment,
    showError,
  ]);

  // Format network name for display (uppercase)
  const displayNetwork = network.toUpperCase();

  useEffect(() => {
    fetchUserEmail();
  }, [network]);

  useEffect(() => {
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(bundleSkeletonOpacity, {
          toValue: 1,
          duration: 800,
          useNativeDriver: true,
        }),
        Animated.timing(bundleSkeletonOpacity, {
          toValue: 0.6,
          duration: 800,
          useNativeDriver: true,
        }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [bundleSkeletonOpacity]);

  const fetchUserEmail = async () => {
    try {
      const {
        data: { user },
        error,
      } = await supabase.auth.getUser();
      if (user && user.email) {
        setUserEmail(user.email);
        setUserPhone(profile?.phone || user.user_metadata?.phone || "");

        // The owning Super Agent, from `public.user_profiles.super_agent_id`
        // via the profile context.
        //
        // This local was REMOVED during the profile refactor while the
        // `if (assignedSuperAgentId)` below still read it. That threw a
        // `ReferenceError`, which the `catch` at the end of this function
        // swallowed into `setAgentChecked(true)` - so nothing surfaced, the
        // sub-account block was simply skipped, and a sub-agent ended up buying
        // with the PLATFORM Paystack account instead of their Super Agent's
        // settlement subaccount.
        //
        // Lesson (twice now, see the `retainsWallet(userId, ...)` call):
        // removing a declaration means grepping for EVERY reference to it, not
        // just the block being edited - and note the failure here was worse
        // than a crash, because the catch turned it into missing behaviour.
        const assignedSuperAgentId = profileSuperAgentId || null;

        // Role and ownership come from `public.user_profiles` (the profile
        // context), NOT from auth metadata: `user_metadata.role` and
        // `user_metadata.super_agent_id` are both writable by the account owner
        // via `auth.updateUser()`, so they cannot decide who somebody is or
        // which Super Agent settles their purchase.
        //
        // `phone` and `tier_name` are the two exceptions and are NOT roles -
        // `user_profiles` has no such column, so they still come from metadata.
        // They are display/contact data, not authorization.
        setSuperAgentId(profileSuperAgentId || null);
        setAgentTier(
          user.user_metadata?.tier_name || user.app_metadata?.tier_name || null,
        );

        setIsSuperAgentUser(isSuperAgentProfile);
        // A sub-agent OR a super agent may buy from an agent package list, and
        // an ownerless sub-agent still gets the General list.
        const isUserRoleAgent = isAgentProfile || isSuperAgentProfile;

        setIsAgent(isUserRoleAgent);

        // If this user is a sub-agent of a super agent, fetch the exact
        // Paystack sub-account details used to settle the purchase.
        if (assignedSuperAgentId) {
          setSubaccountLoading(true);
          try {
            const { data: subaccountResponse, error: subaccountError } =
              await supabase.functions.invoke(
                getEdgeFunctionName("super-agent-user-management"),
                { body: { action: "getPaystackSubaccount" } },
              );
            const record = subaccountResponse?.subaccount || null;
            if (subaccountError || !record) {
              setPaystackSubaccount(null);
              setResolvedSubaccountCode(null);
            } else if (record?.is_active && record.subaccount_code) {
              setPaystackSubaccount(record);
              setResolvedSubaccountCode(record.subaccount_code);
            } else {
              setPaystackSubaccount(record);
              setResolvedSubaccountCode(null);
            }
          } catch (subaccountError) {
            setPaystackSubaccount(null);
            setResolvedSubaccountCode(null);
            console.warn(
              "Could not resolve Paystack subaccount for data purchase:",
              subaccountError,
            );
          } finally {
            setSubaccountLoading(false);
          }
        } else {
          setPaystackSubaccount(null);
          setResolvedSubaccountCode(null);
        }

        setAgentChecked(true);
      } else {
        // No user logged in, treat as regular user
        setIsAgent(false);
        setAgentChecked(true);
      }
    } catch (error) {
      console.error("Error fetching user email:", error);
      setIsAgent(false);
      setAgentChecked(true);
    }
  };

  // The sub-agent's OWN mirrored balance, which is what the payment picker has
  // to quote and what the edge function treats as their ceiling.
  //
  // Read from `super_agent_wallets` on the CALLER's own id, never on
  // `superAgentId`. The owner row is the real money and is not this account's;
  // showing it to a sub-agent would present someone else's balance as their
  // spending power. RLS (`super_agent_id = auth.uid()`) is what makes this row
  // readable at all - and migration 008 backfills one per sub-agent at balance
  // 0, so a missing row genuinely means "no mirror", not "not loaded yet".
  useEffect(() => {
    let active = true;

    if (!agentChecked || isSuperAgentUser || !isAgent) {
      setSubAgentBalance(null);
      return undefined;
    }

    (async () => {
      try {
        const {
          data: { user },
          error: userError,
        } = await supabase.auth.getUser();
        if (userError || !user || !active) return;

        const { data, error } = await supabase
          .from("super_agent_wallets")
          .select("balance")
          .eq("super_agent_id", user.id)
          .maybeSingle();
        if (error) {
          console.warn("Could not read sub-agent wallet balance:", error);
          return;
        }
        if (!active) return;
        setSubAgentBalance(Number(data?.balance || 0));
      } catch (balanceError) {
        console.warn("Could not read sub-agent wallet balance:", balanceError);
      }
    })();

    return () => {
      active = false;
    };
  }, [agentChecked, isAgent, isSuperAgentUser]);

  const fetchOffers = useCallback(async (isCurrent) => {
    try {
      setLoading(true);
      let useManagedPricing = false;

      if (isAgent) {
        const {
          data: { user },
          error: userError,
        } = await supabase.auth.getUser();
        if (!isCurrent()) return;

        if (userError || !user) {
          setBundles([]);
          setLoading(false);
          return;
        }

        // The owning Super Agent, from the profile. The old chain preferred
        // `user_metadata.super_agent_id`, which the account owner controls, and
        // would silently fall back to a locally-held id - so a user could point
        // their purchases at an arbitrary settlement account.
        const assignedSuperAgentId = profileSuperAgentId || null;
        useManagedPricing = isSuperAgentProfile &&
          String(user.app_metadata?.super_agent_badge || "").toLowerCase() === "enterprise";

        // Sub-agents buy from the packages their super agent published for the
        // tier they were granted (falling back to the super agent's General prices).
        if (assignedSuperAgentId && !isSuperAgentProfile) {
          // The owner is passed in from the profile rather than re-read from
          // auth metadata inside the service - see the note there.
          const agentPackagesResult = await loadSubAgentPackages({
            user,
            superAgentId: assignedSuperAgentId,
          });
          if (!isCurrent()) return;

          if (
            agentPackagesResult.error &&
            (!agentPackagesResult.offers ||
              agentPackagesResult.offers.length === 0)
          ) {
            console.error(
              "Error fetching super agent packages:",
              agentPackagesResult.error,
            );
            showError("Error", "Failed to load your assigned data bundles");
            setBundles([]);
            setLoading(false);
            return;
          }

          setAgentTier(agentPackagesResult.agent_tier || null);

          const superAgentOffers = Array.isArray(agentPackagesResult.offers)
            ? agentPackagesResult.offers
            : [];

          if (superAgentOffers.length === 0) {
            setBundles([]);
            setLoading(false);
            return;
          }

          const mappedBundles = superAgentOffers
            .filter(
              (agentOffer) =>
                normalizeUiNetwork(agentOffer.network) === network,
            )
            .map((agentOffer) => {
              const descriptor = String(agentOffer.data_value || "");
              const uiNetwork = formatUiNetwork(agentOffer.network);

              return {
                id: String(agentOffer.superAgentOfferId || agentOffer.id),
                package_id: agentOffer.package_id || null,
                provider: agentOffer.provider || "jehuca",
                superAgentOfferId:
                  agentOffer.superAgentOfferId || agentOffer.id,
                network: uiNetwork,
                data_value: descriptor,
                title: `${uiNetwork} — ${descriptor}`,
                type: String(agentOffer.type || descriptor).toUpperCase(),
                name:
                  `${uiNetwork} — ${descriptor} · ${getProviderDisplayName(agentOffer.provider)}`,
                price:
                  typeof agentOffer.price === "string" &&
                  agentOffer.price.startsWith("Ghc")
                    ? agentOffer.price
                    : `Ghc ${Number(agentOffer.price || 0).toFixed(2)}`,
                dataSize:
                  agentOffer.dataSize ||
                  (agentOffer.size
                    ? `${agentOffer.size} GB`
                    : formatBundleSizeFromDescriptor(descriptor)),
                base_price: Number(
                  agentOffer.base_price || agentOffer.price || 0,
                ),
                tier_extra: Number(agentOffer.tier_extra || 0),
                tierName: agentOffer.tier_name || null,
              };
            });

          setBundles(withUniqueBundleCards(mappedBundles));
          setLoading(false);
          return;
        }
      }

      const [catalogOffers, managedPricing] = await Promise.all([
        fetchCatalogPackages(),
        useManagedPricing ? fetchSuperAgentPackageBasePrices() : null,
      ]);
      if (!isCurrent()) return;
      if (catalogOffers.length === 0) {
        setBundles([]);
        setLoading(false);
        showError("Provider Unavailable", "Could not load the active provider catalog.");
        return;
      }
      let pricingRows = managedPricing?.pricing;
      if (!managedPricing) {
        const providers = [...new Set(catalogOffers.map((pkg) => pkg.provider))];
        const { data, error } = await fetchPackagePricing(
          isAgent ? "package_pricing" : "normal_user_package_pricing",
          providers,
          "id, provider, package_id, network, base_price, is_active, updated_at",
          profile?.id,
        );
        if (!isCurrent()) return;
        if (error) throw error;
        pricingRows = data || [];
      }
      const matches = isAgent
        ? matchAgentPackagePrices(catalogOffers, pricingRows, managedPricing?.providers)
        : matchCurrentPackagePrices(catalogOffers, pricingRows);
      const mappedBundles = mapPricedBundles(matches, network, isAgent);
      setBundles(withUniqueBundleCards(mappedBundles));
    } catch (error) {
      if (!isCurrent()) return;
      console.error("Error:", error);
      showError("Error", "Failed to load data bundles");
      setBundles([]);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [isAgent, isSuperAgentProfile, network, profile?.id, profileSuperAgentId, showError]);

  useFocusEffect(useCallback(() => {
    if (!agentChecked) return;
    let current = true;
    void fetchOffers(() => current);
    return () => { current = false; };
  }, [agentChecked, fetchOffers]));

  // Groups bundles by network and sorts each group by displayed price.
  const groupBundlesByNetwork = useCallback((list) => {
    const grouped = {};
    list.forEach((bundle) => {
      const networkName = bundle.name.split(" — ")[0]?.trim() || "Other";
      if (!grouped[networkName]) {
        grouped[networkName] = [];
      }
      grouped[networkName].push(bundle);
    });

    Object.values(grouped).forEach((networkBundles) => {
      networkBundles.sort((first, second) => {
        const firstDisplayPrice = Number(
          String(first.price || "").replace(/[^0-9.]/g, ""),
        );
        const secondDisplayPrice = Number(
          String(second.price || "").replace(/[^0-9.]/g, ""),
        );
        const firstPrice = Number.isFinite(firstDisplayPrice)
          ? firstDisplayPrice
          : Number(first.base_price ?? Number.POSITIVE_INFINITY);
        const secondPrice = Number.isFinite(secondDisplayPrice)
          ? secondDisplayPrice
          : Number(second.base_price ?? Number.POSITIVE_INFINITY);
        return firstPrice - secondPrice;
      });
    });

    return grouped;
  }, []);

  // Provider family shown as a tab. The type strings are free-form
  // (e.g. "MTN 1GB - Daily"), so the family is inferred the same way the
  // provider API groups them: BIG TIME, ISHARE, everything else.
  const getBundleFamily = (bundle) => {
    const type = [
      bundle?.type,
      bundle?.data_value,
      bundle?.category,
      bundle?.name,
    ]
      .filter(Boolean)
      .join(" ")
      .toUpperCase()
      .replace(/[\s_-]+/g, "");
    if (type.includes("BIGTIME")) return "big_time";
    if (type.includes("ISHARE")) return "ishare";
    return "everyday";
  };

  const bundleFamilies = useMemo(() => {
    const families = new Map();
    bundles.forEach((bundle) => {
      const family = getBundleFamily(bundle);
      const existing = families.get(family) || { key: family, count: 0 };
      existing.count += 1;
      families.set(family, existing);
    });

    // Stable, meaningful order rather than Map insertion order.
    return BUNDLE_FAMILY_ORDER.filter((family) => families.has(family.key)).map(
      (family) => families.get(family.key),
    );
  }, [bundles]);

  // A single family means there is nothing to switch between, so the tab strip
  // is hidden entirely rather than showing one pointless tab.
  const showFamilyTabs = bundleFamilies.length > 1;

  const activeFamilyKey = useMemo(() => {
    if (!showFamilyTabs) return null;
    const stillExists = bundleFamilies.some(
      (family) => family.key === activeFamily,
    );
    if (stillExists) return activeFamily;
    return bundleFamilies[0]?.key || null;
  }, [activeFamily, bundleFamilies, showFamilyTabs]);

  // Reset the active tab when the network changes so a family that does not
  // exist on the new network never shows an empty list.
  useEffect(() => {
    setActiveFamily(null);
  }, [network, isAgent]);

  const visibleBundles = useMemo(() => {
    if (!showFamilyTabs || !activeFamilyKey) return bundles;
    return bundles.filter(
      (bundle) => getBundleFamily(bundle) === activeFamilyKey,
    );
  }, [bundles, showFamilyTabs, activeFamilyKey]);

  const visibleBundlesByNetwork = useMemo(
    () => groupBundlesByNetwork(visibleBundles),
    [visibleBundles, groupBundlesByNetwork],
  );

  const canOrderForRecipient = async (phone, userId) => {
    try {
      if (!userId) {
        const { data, error } = await supabase.auth.getUser();
        if (error || !data?.user) {
          showError("Authentication Error", "Please log in to make a purchase");
          return false;
        }
        userId = data.user.id;
      }
      if (await hasProcessingRecipientOrder(supabase, userId, phone)) {
        showError(
          "Order Already Pending or Processing",
          "You already have an active order for this number. Check its status in History before ordering again.",
        );
        return false;
      }
      return true;
    } catch (error) {
      console.error("Could not check processing orders:", error);
      showError("Could Not Check Orders", "Please try again before continuing with payment.");
      return false;
    }
  };

  const handlePurchaseForSelf = async (bundle) => {
    try {
      // Get current user
      const {
        data: { user },
        error: userError,
      } = await supabase.auth.getUser();

      if (userError || !user) {
        showError("Authentication Error", "Please log in to make a purchase");
        return;
      }

      // Check if user has a phone number
      if (!userPhone.trim()) {
        showError(
          "Phone Number Required",
          "Please update your profile with a phone number to purchase for yourself",
        );
        return;
      }

      if (!(await canOrderForRecipient(userPhone, user.id))) return;

      // Wallet purchases use the same base, markup, and 2% fee contract.
      const price = parseFloat(bundle.price.replace("Ghc ", ""));
      const basePrice = Number(bundle.base_price || price);
      const agentMarkup = Number(
        bundle.tier_extra ?? Math.max(0, price - basePrice),
      );
      const transactionFee = Number((basePrice * 0.02).toFixed(2));
      const grossPrice = Number(
        (basePrice + agentMarkup + transactionFee).toFixed(2),
      );

      if (isNaN(price)) {
        showError("Error", "Invalid bundle price");
        return;
      }

      // Open Paystack payment modal
      setSelectedBundle(bundle);
      if (Platform.OS === "web") {
        setDirectPaystackRequested(true);
      } else {
        setPaystackModalVisible(true);
      }
    } catch (error) {
      console.error("Purchase error:", error);
      showError("Error", "Failed to initiate purchase");
    }
  };

  const handlePurchaseForOthers = async (bundle) => {
    try {
      // Get current user
      const {
        data: { user },
        error: userError,
      } = await supabase.auth.getUser();

      if (userError || !user) {
        showError("Authentication Error", "Please log in to make a purchase");
        return;
      }

      // Validate recipient phone number
      if (!recipientPhone.trim()) {
        showError(
          "Phone Number Required",
          "Please enter the recipient's phone number",
        );
        return;
      }

      // The field is already sanitised, so this only has to catch an
      // incomplete or wrongly-prefixed number. `getGhanaPhoneError` names the
      // actual problem instead of one generic "invalid format" string, which
      // is what the previous single regex produced for every failure.
      const cleanPhone = recipientPhone.trim();
      const phoneError = getGhanaPhoneError(cleanPhone);
      if (phoneError) {
        showError("Invalid Phone Number", phoneError);
        return;
      }

      if (!(await canOrderForRecipient(cleanPhone, user.id))) return;

      // Extract price as number (remove 'Ghc ' prefix)
      const price = parseFloat(bundle.price.replace("Ghc ", ""));

      if (isNaN(price)) {
        showError("Error", "Invalid bundle price");
        return;
      }

      // Open Paystack payment modal
      setSelectedBundle(bundle);
      if (Platform.OS === "web") {
        setDirectPaystackRequested(true);
      } else {
        setPaystackModalVisible(true);
      }
    } catch (error) {
      console.error("Purchase error:", error);
      showError("Error", "Failed to initiate purchase");
    }
  };

  const handleAgentPurchase = async (bundle) => {
    try {
      const price = parseFloat(bundle.price.replace("Ghc ", ""));
      if (isNaN(price)) {
        showError("Error", "Invalid bundle price");
        return;
      }

      setSelectedBundle(bundle);
      setRecipientModalVisible(true);
    } catch (error) {
      console.error("Agent package selection error:", error);
      showError("Error", "Failed to select package");
    }
  };

  const openNormalPurchase = (bundle) => {
    setSelectedBundle(bundle);
    setPurchaseType("self");
    setRecipientPhone("");
    setRecipientModalVisible(true);
  };

  const continueNormalPurchase = async () => {
    if (!gateways.paystack) return;
    if (purchaseType === "self") {
      setRecipientModalVisible(false);
      await handlePurchaseForSelf(selectedBundle);
      return;
    }

    setRecipientModalVisible(false);
    await handlePurchaseForOthers(selectedBundle);
  };

  const openPaymentConfirmation = async () => {
    if (isAgent && !isSuperAgentUser) {
      setSubaccountLoading(true);
      try {
        const { data: subaccountResponse, error: subaccountError } =
          await supabase.functions.invoke(
            getEdgeFunctionName("super-agent-user-management"),
            { body: { action: "getPaystackSubaccount" } },
          );
        const record = subaccountResponse?.subaccount || null;
        if (subaccountError || subaccountResponse?.error || !record) {
          setPaystackSubaccount(null);
          setResolvedSubaccountCode(null);
          showError(
            "Payment Unavailable",
            "Could not fetch your Super Agent's Paystack settlement details. Please try again.",
          );
          return;
        }

        setPaystackSubaccount(record);
        if (!record.is_active || !record.subaccount_code) {
          setResolvedSubaccountCode(null);
          showError(
            "Payment Unavailable",
            "Your Super Agent's Paystack settlement account is not active. Please contact your Super Agent before paying.",
          );
          return;
        }

        setResolvedSubaccountCode(record.subaccount_code);
        // Keep the confirmation screen open for sub-agents on every platform
        // so the settlement destination is visible before Paystack opens.
        setPaystackModalVisible(true);
        return;
      } catch (error) {
        setPaystackSubaccount(null);
        setResolvedSubaccountCode(null);
        showError(
          "Payment Unavailable",
          "Could not fetch your Super Agent's Paystack settlement details. Please try again.",
        );
        return;
      } finally {
        setSubaccountLoading(false);
      }
    }

    if (Platform.OS === "web") {
      setDirectPaystackRequested(true);
    } else {
      setPaystackModalVisible(true);
    }
  };

  const handleSuperAgentWalletPurchase = async (bundle, phone) => {
    // WHAT GETS DEBITED IS THE PRICE ON THE CARD, NOT `base_price`.
    // -------------------------------------------------------
    // This used to hardcode `bundle.base_price`, which is only correct for a
    // super agent: their catalog branch sets `price === base_price` with no
    // markup. A SUB-AGENT buys from their super agent's published offers, where
    // the card price is `base_price + tier_extra` and `tier_extra` is the super
    // agent's markup.
    //
    // Debiting `base_price` would have charged a "Ghc 25" package 20. The
    // displayed price becomes a lie, the sub-agent is under-charged by the
    // markup on every order, and the super agent's margin silently disappears -
    // with nothing anywhere reporting that it happened.
    //
    // Sale price is also the correct figure against the mirror invariant: an
    // order debits both sides by the amount actually paid for it.
    const baseAmount = Number(bundle.base_price || 0);
    const tierExtra = Number(bundle.tier_extra || 0);
    // WHY THERE IS NO TRANSACTION FEE HERE
    // -----------------------------------
    // The 1.95% Paystack charge is applied at TOP-UP time, not per order, and
    // the wallet is credited the NET figure: top up Ghc 100 and the user pays
    // 101.95 to Paystack but the wallet receives 100 (see
    // `verify-wallet-topup`, which credits `wallet_topups.amount` - the net).
    //
    // Charging it again per order was a genuine double-charge. A super agent
    // who topped up 100 and bought two Ghc 50 packages was debited
    // 50.98 + 50.98 = 101.96 for 100 of data, on top of the 1.95 they had
    // already paid at the till. Over a lot of orders that silently ate the
    // entire margin the tier pricing was built to give them.
    //
    // The wallet therefore debits the PACKAGE PRICE and nothing else.
    // `transaction_fee` is sent as 0, not omitted: the server treats a missing
    // fee as "not configured" and falls back to its own split calculation.
    const transactionFee = 0;
    const grossAmount = Number((baseAmount + tierExtra).toFixed(2));
    const reference = `wallet_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const functionName = getEdgeFunctionName("verify-payment");

    try {
      const { data, error } = await supabase.functions.invoke(functionName, {
        body: {
          wallet_order: true,
          reference,
          offer_id: bundle.id,
          provider_name: bundle.provider || "jehuca",
          package_name: bundle.name,
          package_size: bundle.dataSize || null,
          // Provider identity. Without these the order cannot be dispatched:
          // `dispatch-order` rejects any order missing a package id, size or
          // type BEFORE it ever contacts the provider, so the wallet would be
          // debited for an order that can never be delivered. Mirrors the
          // Paystack path above.
          provider_package_id: bundle.package_id || null,
          package_type: bundle.type || null,
          provider_type: bundle.type || null,
          provider_size: Number(
            String(bundle.dataSize || "").match(/[\d.]+/)?.[0] || 0,
          ),
          recipient_phone: phone,
          amount: grossAmount,
          network,
          base_price: baseAmount,
          // Recorded on the `payment_transactions` row so revenue analytics can
          // still see the super agent's markup on a wallet-funded order. The
          // server hardcodes `transaction_fee: 0` for this path regardless of
          // what arrives here - that is deliberate, see above.
          tier_extra: tierExtra,
          transaction_fee: transactionFee,
        },
      });

      if (error || !data?.success) {
        console.error("[Purchase] Wallet edge function failed:", {
          function: functionName,
          message: error?.message || data?.error,
          details: error?.context || data?.details || null,
        });
        showError(
          "Wallet Purchase Failed",
          data?.reason === "insufficient_balance"
            ? "Your Super Agent wallet balance is insufficient."
            : data?.error || "Could not debit the Super Agent wallet.",
        );
        return;
      }

      if (data.held) {
        showError(
          "Insufficient Wallet Balance",
          "Your Super Agent wallet does not have enough balance for this package.",
        );
        return;
      }

      const providerResult = await dispatchProviderOrder(
        data.order.id,
        "regular",
        bundle?.provider,
      );

      if (providerResult.rejected) {
        // The wallet was debited but the order cannot be dispatched - it is
        // missing data no retry can supply. Say so instead of implying the
        // data is on its way, so the customer does not silently lose the money.
        showError(
          "Order Could Not Be Delivered",
          `Your wallet was debited, but this order could not be sent to the provider. ${providerResult.errorMessage} Contact support with reference ${data.order.payment_reference}.`,
        );
        return;
      }

      if (!providerResult.dispatched) {
        // The wallet was already debited, so the order is recorded either way.
        // A deferred dispatch means the provider could not be reached yet and
        // the admin will retry it.
        showSuccess(
          providerResult.deferred ? "Order Queued" : "Purchase Saved",
          providerResult.deferred
            ? "Your wallet was debited and the order is queued for delivery."
            : "Your wallet was debited and the order was saved. Our team will complete the delivery shortly.",
        );
      } else {
        showSuccess(
          "Purchase Successful!",
          `${bundle.name} was purchased from your wallet.`,
        );
      }

      navigation.navigate("Receipt", {
        transaction: {
          id: data.order.id,
          status: providerResult.dispatched ? "processing" : "pending",
          offer_title: data.order.offer_title,
          network,
          data_amount: data.order.data_amount,
          amount: data.order.amount,
          created_at: data.order.created_at,
          payment_reference: data.order.payment_reference,
          user_email: userEmail,
          phone,
          country_code: "GH",
          orderType: "user",
        },
      });
    } catch (error) {
      console.error("[Purchase] Wallet purchase error:", error);
      showError("Wallet Purchase Failed", "Please try again.");
    }
  };

  // Mirrors the amounts `handleSuperAgentWalletPurchase` sends to the edge
  // function, so the confirmation shows exactly what will be debited.
  //
  // No transaction fee: the 1.95% is charged at top-up time and the wallet is
  // credited net, so re-charging it here would take it twice from the same
  // money. See `handleSuperAgentWalletPurchase`.
  //
  // The total includes `tier_extra` because that is what the purchase now
  // costs - see the long note there. Quoting `base_price` as the total here
  // would understate the charge by the super agent's markup, which is the same
  // figure the user sees on the bundle card, so the dialog must agree with it.
  const getWalletPurchaseBreakdown = useCallback(
    (bundle) => {
      const baseAmount = Number(bundle?.base_price || 0);
      const tierExtra = Number(bundle?.tier_extra || 0);
      const transactionFee = 0;
      return {
        baseAmount,
        tierExtra,
        transactionFee,
        grossAmount: Number(
          (baseAmount + tierExtra + transactionFee).toFixed(2),
        ),
      };
    },
    [paymentChargeSettings],
  );

  const formatCedi = (amount) => `GHS ${Number(amount || 0).toFixed(2)}`;

  const openWalletConfirmation = (bundle, phone) => {
    const breakdown = getWalletPurchaseBreakdown(bundle);
    if (breakdown.grossAmount <= 0) {
      showError("Purchase Unavailable", "This package has no valid price.");
      return;
    }

    setWalletConfirm({
      bundle,
      phone,
      breakdown,
      // Read live rather than trusting a cached value: the dialog quotes the
      // post-debit balance, and the server is the authority on whether the
      // order clears. `null` means "not loaded yet".
      agentBalance: isSuperAgentUser ? null : subAgentBalance,
    });

    // The balance is a nice-to-have in the dialog, not a gate - the edge
    // function re-checks it authoritatively, so a failure here must not block
    // the agent from confirming.
    //
    // Only a super agent needs a fresh read. For a sub-agent, `superAgentId`
    // is the owner of the wallet the edge function debits, and this screen
    // must never show it to them: it is not their money and it is not the
    // ceiling on what they may spend. Their own mirrored row - the one RLS
    // lets them read - is the correct figure, and `subAgentBalance` already
    // holds it.
    if (isSuperAgentUser) {
      (async () => {
        try {
          const { data: auth } = await supabase.auth.getUser();
          const userId = auth?.user?.id;
          if (!userId) return;
          const { data, error } = await supabase
            .from("super_agent_wallets")
            .select("balance")
            .eq("super_agent_id", userId)
            .maybeSingle();
          if (error) return;
          setAgentBalance(Number(data?.balance || 0));
          setWalletConfirm((prev) =>
            prev ? { ...prev, agentBalance: Number(data?.balance || 0) } : prev,
          );
        } catch (balanceError) {
          console.warn(
            "Could not read wallet balance for confirmation:",
            balanceError,
          );
        }
      })();
    }
  };

  const confirmWalletPurchase = async () => {
    if (!walletConfirm || walletPurchasing) return;
    setWalletPurchasing(true);
    const { bundle, phone } = walletConfirm;
    try {
      if (!(await canOrderForRecipient(phone))) return;
      await handleSuperAgentWalletPurchase(bundle, phone);
    } finally {
      setWalletPurchasing(false);
      setWalletConfirm(null);
    }
  };

  const continueAgentPurchase = async () => {
    if (!recipientPhone.trim()) {
      showError(
        "Phone Number Required",
        "Please enter the recipient's phone number",
      );
      return;
    }

    const cleanPhone = recipientPhone.trim();
    const phoneError = getGhanaPhoneError(cleanPhone);
    if (phoneError) {
      showError("Invalid Phone Number", phoneError);
      return;
    }

    setRecipientModalVisible(false);
    if (!(await canOrderForRecipient(cleanPhone))) return;
    if (isSuperAgentUser) {
      // Money leaves the wallet the moment the edge function runs, so confirm
      // the amount, recipient and resulting balance with the agent first.
      openWalletConfirmation(selectedBundle, cleanPhone);
      return;
    }

    // A SUB-AGENT picks their settlement path. `agentPaymentMethod` decides it,
    // and both branches are already supported end to end:
    //
    // - wallet: `verify-payment`'s `wallet_order` branch accepts
    //   `role === "sub_agent"`, resolves the owner from their assigned super
    //   agent, checks the sub-agent's mirrored balance as a ceiling, and debits
    //   both sides of the mirror.
    // - direct: the Paystack path below, which settles to their super agent's
    //   subaccount.
    //
    // The order matters and must not be collapsed: an ownerless sub-agent has
    // no wallet at all (the server returns 403 `no_wallet`), so the wallet
    // branch cannot be reached for them - which is exactly why 'direct' is the
    // default rather than 'wallet'.
    if (agentPaymentMethod === "wallet") {
      openWalletConfirmation(selectedBundle, cleanPhone);
      return;
    }

    await openPaymentConfirmation();
  };

  const generatePaystackHTML = (
    amount,
    email,
    reference,
    subaccountCode,
    transactionCharge,
    paystackPublicKey,
    settlementBusinessName,
    settlementBank,
    baseAmount,
    agentMarkup,
    transactionFee,
    showPackagePrice,
    packagePrice,
  ) => {
    const safeKey = paystackPublicKey
      ? String(paystackPublicKey).replace(/\\/g, "\\\\").replace(/'/g, "\\'")
      : "";
    const safeEmail = String(email || "")
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'");
    const safeRef = String(reference || "")
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'");
    const safeSub = subaccountCode
      ? String(subaccountCode).replace(/\\/g, "\\\\").replace(/'/g, "\\'")
      : "";
    const safeBusinessName = String(settlementBusinessName || "Super Agent")
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'");
    const safeBank = String(settlementBank || "Paystack settlement account")
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'");
    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Paystack Payment</title>
        <style>
          :root {
            --primary: #006769;
            --secondary: #2B5F1F;
            --accent: #40A578;
            --light: #f7f9fa;
          }
          body {
            margin: 0;
            padding: 0 20px;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            background: white;
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: 100vh;
          }
          .container {
            background: white;
            border-radius: 24px;
            padding: 40px 30px;
            width: 100%;
            max-width: 380px;
            box-shadow: 0 20px 40px rgba(0, 0, 0, 0.2);
            text-align: center;
            transform: translateY(0);
            transition: all 0.3s ease;
          }
          .icon-container {
            width: 70px;
            height: 70px;
            background-color: #e6f7f7;
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            margin: 0 auto 24px;
          }
          .icon {
            font-size: 32px;
            color: var(--primary);
          }
          .title {
            font-size: 22px;
            font-weight: 800;
            color: #1A1A1A;
            margin-bottom: 12px;
          }
          .subtitle {
            font-size: 14px;
            color: #666;
            margin-bottom: 30px;
            line-height: 1.5;
          }
          .amount-container {
            background-color: var(--light);
            padding: 18px;
            border-radius: 16px;
            margin-bottom: 20px;
            border: 1px solid #eee;
          }
          .amount-label {
            font-size: 13px;
            font-weight: 600;
            color: var(--primary);
            text-transform: uppercase;
            letter-spacing: 1px;
            margin-bottom: 8px;
          }
          .amount {
            font-size: 30px;
            font-weight: 900;
            color: #1A1A1A;
            margin-bottom: 14px;
          }
          .breakdown-row {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 7px 0;
            border-top: 1px solid #e5e9eb;
            font-size: 13px;
          }
          .breakdown-label { color: #667; }
          .breakdown-value { color: #1A1A1A; font-weight: 700; }
          .breakdown-total {
            border-top: 1px solid #cfd8dc;
            margin-top: 3px;
            padding-top: 10px;
            font-weight: 800;
          }
          .settlement-card {
            background: #f0faf5;
            border: 1px solid #b9e5ce;
            border-radius: 14px;
            padding: 14px;
            margin: -20px 0 30px;
            text-align: left;
          }
          .settlement-label {
            font-size: 11px;
            font-weight: 700;
            letter-spacing: 0.5px;
            text-transform: uppercase;
            color: #2B5F1F;
            margin-bottom: 6px;
          }
          .settlement-business {
            font-size: 14px;
            font-weight: 700;
            color: #1A1A1A;
            margin-bottom: 2px;
          }
          .settlement-bank,
          .settlement-account {
            font-size: 12px;
            color: #48604a;
            margin-top: 2px;
          }
          .pay-button {
            width: 100%;
            padding: 18px;
            background: linear-gradient(to right, var(--primary), var(--accent));
            color: white;
            border: none;
            border-radius: 16px;
            font-size: 16px;
            font-weight: 700;
            cursor: pointer;
            box-shadow: 0 8px 20px rgba(0, 103, 105, 0.3);
            transition: transform 0.2s ease, box-shadow 0.2s ease;
          }
          .pay-button:active {
            transform: scale(0.98);
            box-shadow: 0 4px 10px rgba(0, 103, 105, 0.2);
          }
          .pay-button:disabled::before {
            content: '';
            display: inline-block;
            width: 14px;
            height: 14px;
            margin-right: 10px;
            vertical-align: middle;
            border: 2px solid #ffffff66;
            border-top-color: white;
            border-radius: 50%;
            animation: spin 0.8s linear infinite;
          }
          @keyframes spin { to { transform: rotate(360deg); } }
          .cancel-button {
            margin-top: 20px;
            padding: 10px 20px;
            color: #888;
            background: none;
            border: none;
            font-size: 14px;
            font-weight: 600;
            cursor: pointer;
            transition: color 0.2s ease;
          }
          .cancel-button:hover {
            color: var(--danger, #e74c3c);
          }
          .secure-note {
            margin-top: 30px;
            font-size: 11px;
            color: #aaa;
            display: flex;
            align-items: center;
            justify-content: center;
          }
          .secure-note span {
            margin-right: 5px;
          }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="icon-container">
            <span class="icon">🔒</span>
          </div>
          <h2 class="title">Secure Payment</h2>
          <p class="subtitle">You are about to complete your data bundle purchase. Your payment is secured and encrypted.</p>
          
          <div class="amount-container">
            <div class="amount-label">Payable Amount</div>
            <div class="amount">GHS ${amount.toFixed(2)}</div>
            <div class="breakdown-row">
              <span class="breakdown-label">${showPackagePrice ? "Package price" : "Base data price"}</span>
              <span class="breakdown-value">GHS ${Number(showPackagePrice ? packagePrice : baseAmount || 0).toFixed(2)}</span>
            </div>
            <div class="breakdown-row">
              <span class="breakdown-label">Transaction fee</span>
              <span class="breakdown-value">GHS ${Number(transactionFee || 0).toFixed(2)}</span>
            </div>
            <div class="breakdown-row breakdown-total">
              <span class="breakdown-label">Total payment</span>
              <span class="breakdown-value">GHS ${amount.toFixed(2)}</span>
            </div>
          </div>

          ${
            subaccountCode
              ? `
          <div class="settlement-card">
            <div class="settlement-label">Payment will be sent to</div>
            <div class="settlement-business">${safeBusinessName}</div>
            <div class="settlement-bank">${safeBank}</div>
          </div>`
              : ""
          }
          
          <button id="paystack-button" class="pay-button" disabled>
            Loading Paystack…
          </button>
          <div id="payment-error" role="alert"></div>
          
          <button onclick="window.ReactNativeWebView.postMessage(JSON.stringify({type: 'cancel'}))" class="cancel-button">
            Cancel Transaction
          </button>
          
          <div class="secure-note">
            <span>🛡️</span> Secure Transaction by Paystack
          </div>
        </div>
 
        <script>
          var payButton = document.getElementById('paystack-button');
          var paymentError = document.getElementById('payment-error');
          function loadPaystack() {
            payButton.disabled = true;
            payButton.textContent = 'Loading Paystack…';
            paymentError.textContent = '';
            var sdk = document.createElement('script');
            var timer = setTimeout(loadFailed, 15000);
            function loadFailed() {
              clearTimeout(timer);
              sdk.onload = sdk.onerror = null;
              sdk.remove();
              paymentError.textContent = 'Could not load Paystack. Check your connection and try again.';
              payButton.textContent = 'Retry';
              payButton.onclick = loadPaystack;
              payButton.disabled = false;
              window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ready' }));
            }
            sdk.onerror = loadFailed;
            sdk.onload = function() {
              clearTimeout(timer);
              if (!window.PaystackPop) return loadFailed();
              payButton.textContent = 'Pay with Paystack';
              payButton.onclick = openPayment;
              payButton.disabled = false;
              window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ready' }));
            };
            sdk.src = 'https://js.paystack.co/v1/inline.js';
            document.head.appendChild(sdk);
          }
          loadPaystack();
          function openPayment() {
            payButton.disabled = true;
            payButton.textContent = 'Opening Paystack…';
            paymentError.textContent = '';
            var setupOptions = {
              key: '${safeKey}',
              email: '${safeEmail}',
              amount: ${toPesewas(amount)},
              currency: 'GHS',
              ref: '${safeRef}',
              callback: function(response) {
                window.ReactNativeWebView.postMessage(JSON.stringify({
                  type: 'success',
                  data: response
                }));
              },
              onClose: function() {
                window.ReactNativeWebView.postMessage(JSON.stringify({
                  type: 'cancel'
                }));
              }
            };
            ${safeSub ? "setupOptions.subaccount = '" + safeSub + "';" : ""}
            ${safeSub && transactionCharge ? `setupOptions.transaction_charge = ${transactionCharge};` : ""}
            try {
              PaystackPop.setup(setupOptions).openIframe();
            } catch (error) {
              payButton.disabled = false;
              payButton.textContent = 'Pay with Paystack';
              paymentError.textContent = 'Could not open Paystack. Please try again.';
            }
          }
        </script>
      </body>
      </html>
    `;
  };

  const getNetworkColor = (networkName) => {
    // Brand tokens from theme.js rather than inline hexes, so the network
    // badge matches the same colours the home-screen network cards use.
    switch (networkName) {
      case "MTN":
        return networks.mtn;
      case "TELECEL":
        return networks.telecel;
      case "AIRTELTIGO":
        return networks.airteltigo;
      default:
        return c.mintDim;
    }
  };

  const getNetworkImage = (networkName) => {
    switch (networkName) {
      case "MTN":
        return require("../../assets/mtn.jpg");
      case "TELECEL":
        return require("../../assets/telecel.jpg");
      case "AIRTELTIGO":
        return require("../../assets/airteltigo.jpg");
      default:
        return null;
    }
  };

  // The hero photo is painted under an 88%-opaque near-black scrim (`adScrim`),
  // which is deliberately dark in BOTH schemes. The hero text therefore must not
  // follow the scheme: in light mode `c.textPrimary` is near-black, and rendered
  // on that scrim it was effectively invisible. Text is light whenever the
  // scrim is present, falling back to the scheme colours only for the
  // no-image variant, which has no scrim and a plain `c.surface` behind it.
  const heroImage = getNetworkImage(displayNetwork);
  const heroText = heroImage ? c.heroText : c.textPrimary;
  const heroTextDim = heroImage ? c.heroTextDim : c.textMuted;
  // `mintDim` is mid-tone and fails against the scrim in light mode; the hero
  // count needs a fixed bright mint that reads on near-black in both schemes.
  const heroAccent = heroImage ? "#5CF0C8" : c.mintDim;

  const renderPaymentLoading = () => (
    <View style={s.paymentLoading}>
      <ActivityIndicator size="large" color={c.mintDim} />
      <View style={s.paymentLoadingDetails}>
        <Text style={s.paymentLoadingText} accessibilityLiveRegion="polite">
          Preparing payment…
        </Text>
        <TouchableOpacity
          accessibilityRole="button"
          onPress={() => setPaystackModalVisible(false)}
          style={{ padding: 12 }}
        >
          <Text style={{ color: c.mintDim, fontFamily: fonts.bodySemi }}>Cancel</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  const renderBundlePlaceholders = () => (
    <View dataSet={{ desktopLayout: "dense" }} style={s.bundleList}>
      {[0, 1, 2, 3, 4].map((index) => (
        <Animated.View
          key={`bundle-placeholder-${index}`}
          style={[s.bundleCard, { opacity: bundleSkeletonOpacity }]}
        >
          <View style={s.skeletonBody}>
            <View style={s.skeletonLine} />
            <View style={s.skeletonLineShort} />
          </View>
          <View style={s.skeletonPrice} />
        </Animated.View>
      ))}
    </View>
  );

  return (
    <View style={s.screen}>
      <StatusBar
        translucent
        backgroundColor="transparent"
        barStyle={isDark ? "light-content" : "dark-content"}
      />

      <ScrollView dataSet={{ desktopPage: "all" }}
        contentContainerStyle={[
          s.scrollContent,
          { paddingTop: topInset, paddingBottom: dockPadding },
        ]}
        showsVerticalScrollIndicator={false}
      >
        {/* Network header. The photo sits under a dark scrim (ad imagery and
            carrier art have no guaranteed brightness), and the badge initial
            uses the carrier brand token. */}
        <View style={s.hero}>
          {heroImage ? (
            <ImageBackground
              source={heroImage}
              style={s.heroImage}
              imageStyle={Platform.OS === "web" ? s.heroImageWeb : undefined}
              resizeMode="cover"
            >
              <View style={s.heroScrim} />
            </ImageBackground>
          ) : null}
          <View style={s.heroContent}>
            <View style={s.heroTop}>
              <View
                style={[
                  s.networkBadgeLarge,
                  { backgroundColor: getNetworkColor(displayNetwork) },
                ]}
              >
                <Text style={s.networkInitialLarge}>
                  {displayNetwork.charAt(0)}
                </Text>
              </View>
              <View style={s.heroHeadText}>
                <Text style={[s.heroTitle, { color: heroText }]}>
                  {displayNetwork}
                </Text>
                <Text style={[s.heroSubtitle, { color: heroTextDim }]}>
                  Choose your preferred data bundle
                </Text>
              </View>
            </View>
            <Text style={[s.heroCount, { color: heroAccent }]}>
              {loading || !agentChecked
                ? "Loading packages…"
                : `${visibleBundles.length} package${
                    visibleBundles.length === 1 ? "" : "s"
                  } available`}
            </Text>
          </View>
        </View>

        {/* Super agent package source - shown to sub-agents only */}
        {isAgent ? (
          <View style={s.tierBanner}>
            <Ionicons name="pricetags" size={16} color={c.mintDim} />
            <Text style={s.tierBannerText}>
              {agentTier
                ? `${agentTier} tier · prices set by your super agent`
                : "Packages and prices set by your super agent"}
            </Text>
          </View>
        ) : null}

        {showFamilyTabs ? (
          <View style={s.familyTabsWrap}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={s.familyTabsContent}
            >
              {bundleFamilies.map((family) => {
                const meta =
                  BUNDLE_FAMILY_ORDER.find(
                    (entry) => entry.key === family.key,
                  ) || BUNDLE_FAMILY_ORDER[0];
                const isActive = family.key === activeFamilyKey;
                return (
                  <TouchableOpacity
                    key={family.key}
                    style={[s.familyTab, isActive ? s.familyTabActive : null]}
                    onPress={() => setActiveFamily(family.key)}
                    activeOpacity={0.85}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: isActive }}
                    accessibilityLabel={`${meta.label} data, ${family.count} packages`}
                  >
                    <Ionicons
                      name={meta.icon}
                      size={13}
                      color={isActive ? c.onAccent : c.textMuted}
                    />
                    <Text
                      style={[
                        s.familyTabText,
                        isActive ? s.familyTabTextActive : null,
                      ]}
                    >
                      {meta.label}
                    </Text>
                    <View
                      style={[
                        s.familyTabCount,
                        isActive ? s.familyTabCountActive : null,
                      ]}
                    >
                      <Text
                        style={[
                          s.familyTabCountText,
                          isActive ? s.familyTabCountTextActive : null,
                        ]}
                      >
                        {family.count}
                      </Text>
                    </View>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        ) : null}

        {loading || !agentChecked ? (
          renderBundlePlaceholders()
        ) : visibleBundles.length === 0 ? (
          <EmptyState
            icon="wifi-outline"
            title="No data bundles"
            message={
              bundles.length > 0
                ? "No packages in this data type. Try another tab."
                : isAgentSubAgent && profileSuperAgentId
                  ? "Your super agent has not published packages for this network in your tier yet."
                  : `No data bundles available for ${displayNetwork} at the moment.`
            }
          />
        ) : (
          <View style={s.bundleList}>
            {Object.entries(visibleBundlesByNetwork).map(
              ([networkName, networkBundles]) => (
                <View dataSet={{ desktopLayout: "dense" }} key={networkName} style={s.group}>
                  {networkBundles.map((bundle) => (
                    <TouchableOpacity
                      key={bundle.cardKey}
                      style={s.bundleCard}
                      activeOpacity={0.85}
                      onPress={() => {
                        if (isAgent) {
                          handleAgentPurchase(bundle);
                        } else {
                          openNormalPurchase(bundle);
                        }
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`${bundle.name}, ${bundle.price}`}
                    >
                      <View style={s.bundleBody}>
                        <View style={s.bundleHead}>
                          <View
                            style={[
                              s.networkBadge,
                              {
                                backgroundColor: `${getNetworkColor(
                                  displayNetwork,
                                )}26`,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                s.networkBadgeText,
                                { color: getNetworkColor(displayNetwork) },
                              ]}
                            >
                              {bundle.network}
                            </Text>
                          </View>
                          <Text style={s.bundleType} numberOfLines={1}>
                            {bundle.type}
                          </Text>
                        </View>

                        <View style={s.bundleMeta}>
                          <View style={s.metaItem}>
                            <Text style={s.metaLabel}>Data</Text>
                            <Text style={s.metaValue}>{bundle.dataSize}</Text>
                          </View>
                          <View style={s.metaDivider} />
                          <View style={s.metaItem}>
                            <Text style={s.metaLabel}>Price</Text>
                            <Text style={s.metaValueStrong}>
                              {bundle.price}
                            </Text>
                          </View>
                        </View>
                      </View>

                      <Ionicons
                        name="chevron-forward"
                        size={16}
                        color={c.textMuted}
                        style={s.bundleChevron}
                      />
                    </TouchableOpacity>
                  ))}
                </View>
              ),
            )}
          </View>
        )}

        <View style={s.infoCard}>
          <View style={s.infoHead}>
            <Ionicons
              name="information-circle-outline"
              size={16}
              color={c.mintDim}
            />
            <Text style={s.infoTitle}>Good to know</Text>
          </View>
          <View dataSet={{ desktopLayout: "split" }} style={s.infoList}>
            {[
              "Data bundles activate automatically on purchase",
              "Validity starts from the moment of activation",
              "Unused data expires at the end of the validity period",
              "All prices include applicable taxes",
            ].map((line) => (
              <View key={line} style={s.infoRow}>
                <View style={s.infoBullet} />
                <Text style={s.infoText}>{line}</Text>
              </View>
            ))}
          </View>
        </View>
      </ScrollView>

      {!isAgent && selectedBundle && recipientModalVisible && (
        <Modal
          visible={recipientModalVisible}
          transparent
          animationType="slide"
          onRequestClose={() => setRecipientModalVisible(false)}
        >
          <View style={s.recipientModalOverlay}>
            <KeyboardAvoidingView
              style={s.recipientModalAvoidingView}
              behavior="padding"
            >
              <View style={s.recipientModalCard}>
                <View style={s.recipientModalContent}>
                  <View style={s.recipientModalHeader}>
                    <View>
                      <Text style={s.recipientModalTitle}>
                        Who is this data for?
                      </Text>
                      <Text style={s.recipientModalSubtitle}>
                        {selectedBundle.name}
                      </Text>
                    </View>
                    <TouchableOpacity
                      onPress={() => setRecipientModalVisible(false)}
                      style={s.recipientModalClose}
                    >
                      <Ionicons name="close" size={22} color={c.textMuted} />
                    </TouchableOpacity>
                  </View>

                  <View style={s.purchaseTypeButtons}>
                    <TouchableOpacity
                      style={[
                        s.purchaseTypeButton,
                        purchaseType === "self" && s.purchaseTypeButtonActive,
                      ]}
                      onPress={() => setPurchaseType("self")}
                    >
                      <Ionicons
                        name="person"
                        size={18}
                        color={
                          purchaseType === "self" ? c.onAccent : c.textSecondary
                        }
                      />
                      <Text
                        style={[
                          s.purchaseTypeButtonText,
                          purchaseType === "self" &&
                            s.purchaseTypeButtonTextActive,
                        ]}
                      >
                        For Myself
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[
                        s.purchaseTypeButton,
                        purchaseType === "others" && s.purchaseTypeButtonActive,
                      ]}
                      onPress={() => setPurchaseType("others")}
                    >
                      <Ionicons
                        name="people"
                        size={18}
                        color={
                          purchaseType === "others"
                            ? c.onAccent
                            : c.textSecondary
                        }
                      />
                      <Text
                        style={[
                          s.purchaseTypeButtonText,
                          purchaseType === "others" &&
                            s.purchaseTypeButtonTextActive,
                        ]}
                      >
                        For Others
                      </Text>
                    </TouchableOpacity>
                  </View>

                  {purchaseType === "self" && (
                    <View style={s.userPhoneContainer}>
                      <Ionicons
                        name="phone-portrait"
                        size={20}
                        color={c.mintDim}
                      />
                      <Text style={s.userPhoneText}>
                        Data will be sent to:{" "}
                        {userPhone || "your profile phone"}
                      </Text>
                    </View>
                  )}

                  {purchaseType === "others" && (
                    <>
                      <Text style={s.phoneInputLabel}>
                        Recipient Phone Number
                      </Text>
                      <View style={s.phoneInputWrapper}>
                        <Ionicons
                          name="call"
                          size={20}
                          color={c.textMuted}
                          style={s.phoneIcon}
                        />
                        <TextInput
                          style={s.phoneInput}
                          placeholder="Enter phone number (e.g., 0532973455)"
                          placeholderTextColor={c.textMuted}
                          value={recipientPhone}
                          onChangeText={handleRecipientPhoneChange}
                          keyboardType="phone-pad"
                          maxLength={10}
                        />
                      </View>
                    </>
                  )}

                  {gateways.paystack && (
                    <TouchableOpacity style={s.recipientContinueButton} onPress={continueNormalPurchase}>
                      <Text style={s.recipientContinueText}>Pay with Paystack</Text>
                    </TouchableOpacity>
                  )}
                  {gateways.telcopay && selectedBundle && purchaseType && (
                    <TelcoCheckout input={{
                      kind: "data", pricing: selectedBundle.pricingRowId,
                      product: selectedBundle.package_id, provider: selectedBundle.provider,
                      phone: purchaseType === "self" ? userPhone : recipientPhone,
                      self: purchaseType === "self",
                    }} />
                  )}
                  {!gateways.paystack && !gateways.telcopay && (
                    <Text style={s.phoneInputLabel}>{gateways.message}</Text>
                  )}
                </View>
              </View>
            </KeyboardAvoidingView>
          </View>
        </Modal>
      )}

      {isAgent && selectedBundle && recipientModalVisible && (
        <Modal
          visible={recipientModalVisible}
          transparent
          animationType="slide"
          onRequestClose={() => setRecipientModalVisible(false)}
        >
          <View style={s.recipientModalOverlay}>
            <KeyboardAvoidingView
              style={s.recipientModalAvoidingView}
              behavior="padding"
            >
              <View style={s.recipientModalCard}>
                <View style={s.recipientModalContent}>
                  <View style={s.recipientModalHeader}>
                    <View>
                      <Text style={s.recipientModalTitle}>
                        Recipient Details
                      </Text>
                      <Text style={s.recipientModalSubtitle}>
                        {selectedBundle.name}
                      </Text>
                    </View>
                    <TouchableOpacity
                      onPress={() => setRecipientModalVisible(false)}
                      style={s.recipientModalClose}
                    >
                      <Ionicons name="close" size={22} color={c.textMuted} />
                    </TouchableOpacity>
                  </View>

                  {/* Settlement path. Sub-agents only - a super agent's
                      wallet is the sole way they can buy, so there is nothing
                      to choose between. */}
                  {!isSuperAgentUser ? (
                    <View style={s.methodPicker}>
                      <Text style={s.methodPickerLabel}>
                        How would you like to pay?
                      </Text>
                      <View style={s.methodButtons}>
                        {gateways.paystack && <TouchableOpacity
                          style={[
                            s.methodButton,
                            agentPaymentMethod === "direct" &&
                              s.methodButtonActive,
                          ]}
                          onPress={() => setAgentPaymentMethod("direct")}
                          accessibilityRole="radio"
                          accessibilityState={{
                            selected: agentPaymentMethod === "direct",
                          }}
                          activeOpacity={0.85}
                        >
                          <Ionicons
                            name="card-outline"
                            size={18}
                            color={
                              agentPaymentMethod === "direct"
                                ? c.onAccent
                                : c.textSecondary
                            }
                          />
                          <Text
                            style={[
                              s.methodButtonText,
                              agentPaymentMethod === "direct" &&
                                s.methodButtonTextActive,
                            ]}
                          >
                            Pay directly
                          </Text>
                          <Text
                            style={[
                              s.methodButtonHint,
                              agentPaymentMethod === "direct" &&
                                s.methodButtonHintActive,
                            ]}
                          >
                            Card or mobile money
                          </Text>
                        </TouchableOpacity>}

                        <TouchableOpacity
                          style={[
                            s.methodButton,
                            agentPaymentMethod === "wallet" &&
                              s.methodButtonActive,
                          ]}
                          onPress={() => setAgentPaymentMethod("wallet")}
                          accessibilityRole="radio"
                          accessibilityState={{
                            selected: agentPaymentMethod === "wallet",
                          }}
                          activeOpacity={0.85}
                        >
                          <Ionicons
                            name="wallet-outline"
                            size={18}
                            color={
                              agentPaymentMethod === "wallet"
                                ? c.onAccent
                                : c.textSecondary
                            }
                          />
                          <Text
                            style={[
                              s.methodButtonText,
                              agentPaymentMethod === "wallet" &&
                                s.methodButtonTextActive,
                            ]}
                          >
                            Use wallet
                          </Text>
                          {/* The sub-agent's OWN balance. Deliberately not the
                              super agent's - that is the real money and not
                              this account's to see or spend. */}
                          <Text
                            style={[
                              s.methodButtonHint,
                              agentPaymentMethod === "wallet" &&
                                s.methodButtonHintActive,
                            ]}
                          >
                            {subAgentBalance == null
                              ? "Balance unavailable"
                              : `${formatCedi(subAgentBalance)} available`}
                          </Text>
                        </TouchableOpacity>
                      </View>

                      {agentPaymentMethod === "wallet" ? (
                        <View style={s.methodNote}>
                          <Ionicons
                            name="information-circle-outline"
                            size={15}
                            color={c.textMuted}
                            style={{ marginTop: 1 }}
                          />
                          <Text style={s.methodNoteText}>
                            {selectedBundle ? (
                              <>
                                This order will be debited{" "}
                                {formatCedi(
                                  getWalletPurchaseBreakdown(selectedBundle)
                                    .grossAmount,
                                )}{" "}
                                from your wallet balance. No Paystack charge
                                applies - it was taken when the wallet was
                                funded.
                              </>
                            ) : null}
                          </Text>
                        </View>
                      ) : null}

                      {agentPaymentMethod === "wallet" &&
                      subAgentBalance != null &&
                      Number(
                        getWalletPurchaseBreakdown(selectedBundle || {})
                          .grossAmount,
                      ) > subAgentBalance ? (
                        <View style={[s.methodNote, s.methodNoteWarn]}>
                          <Ionicons
                            name="alert-circle"
                            size={15}
                            color={c.amber}
                            style={{ marginTop: 1 }}
                          />
                          <Text
                            style={[s.methodNoteText, s.methodNoteWarnText]}
                          >
                            Your wallet does not hold enough for this package.
                            Top up to continue.
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  ) : null}

                  <Text style={s.phoneInputLabel}>Phone Number</Text>
                  <View style={s.phoneInputWrapper}>
                    <Ionicons
                      name="call"
                      size={20}
                      color={c.textMuted}
                      style={s.phoneIcon}
                    />
                    <TextInput
                      style={s.phoneInput}
                      placeholder="Enter phone number (e.g., 0532973455)"
                      placeholderTextColor={c.textMuted}
                      value={recipientPhone}
                      onChangeText={handleRecipientPhoneChange}
                      keyboardType="phone-pad"
                      maxLength={10}
                      autoFocus
                    />
                  </View>

                  <TouchableOpacity
                    style={s.recipientContinueButton}
                    onPress={continueAgentPurchase}
                  >
                    <Text style={s.recipientContinueText}>
                      {isSuperAgentUser ||
                      (!isSuperAgentUser && agentPaymentMethod === "wallet")
                        ? "Review Order"
                        : "Continue to Payment"}
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            </KeyboardAvoidingView>
          </View>
        </Modal>
      )}

      {walletConfirm ? (
        <ConfirmDialog
          visible={Boolean(walletConfirm)}
          icon="wallet"
          title="Confirm Wallet Purchase"
          // WHO the wallet belongs to differs by role, and naming the wrong
          // one is worse than not naming it at all. A super agent spends their
          // OWN wallet. A sub-agent spends their MIRRORED balance, which is
          // funded by the wallet their super agent holds - so "your Super
          // Agent wallet" was both inaccurate (it is not theirs to spend
          // arbitrarily) and, per the mirror model, overstates what they can
          // actually buy.
          message={`Buy ${walletConfirm.bundle?.name} using ${
            isSuperAgentUser ? "your wallet" : "your wallet balance"
          } for ${walletConfirm.phone}? This is debited immediately and cannot be undone.`}
          warning={
            walletConfirm.agentBalance != null &&
            walletConfirm.breakdown.grossAmount > walletConfirm.agentBalance
              ? `Your wallet balance of ${formatCedi(walletConfirm.agentBalance)} is less than this order. The order will be rejected until the wallet is funded.`
              : undefined
          }
          rows={[
            { label: "Package", value: walletConfirm.bundle?.name || "-" },
            { label: "Recipient", value: walletConfirm.phone },
            // Split base and markup only when there IS a markup AND the buyer
            // is entitled to see the split.
            //
            // A SUB-AGENT buys at their super agent's published offer price,
            // which is `base_price + tier_extra`. The base price and the
            // markup are the super agent's internal cost and margin - the
            // sub-agent has no business seeing how the offer is built up, and
            // showing them invites the sub-agent to believe they are being
            // overcharged by a markup that is simply the price they agreed to
            // pay. So for a sub-agent the dialog quotes the price on the card
            // only, as a single "Package price" row.
            //
            // A zero row would imply a fee that does not exist, the same
            // reason there is no transaction-fee row.
            //
            // A SUPER AGENT keeps the split: the markup is their own margin
            // on a purchase out of their own wallet, and seeing it here is
            // what makes the dialog agree with the bundle card.
            ...(walletConfirm.breakdown.tierExtra > 0 &&
            !isAgentSubAgent
              ? [
                  {
                    label: "Base price",
                    value: formatCedi(walletConfirm.breakdown.baseAmount),
                  },
                ]
              : []),
            ...(walletConfirm.breakdown.tierExtra > 0 &&
            !isAgentSubAgent
              ? [
                  {
                    label: "Super Agent markup",
                    value: formatCedi(walletConfirm.breakdown.tierExtra),
                  },
                ]
              : []),
            // The single price row a sub-agent sees in place of the split.
            // For a sub-agent the card price IS the total, so the separate
            // "Total from wallet" row would repeat the same figure - the
            // package price row carries the emphasis instead.
            ...(isAgentSubAgent
              ? [
                  {
                    label: "Package price",
                    value: formatCedi(walletConfirm.breakdown.grossAmount),
                    emphasis: true,
                  },
                ]
              : []),
            // The 1.95% Paystack charge is paid at top-up, not here, so no fee
            // row: showing a 0.00 "Transaction fee" would imply a charge that
            // does not exist and hide where the money actually went.
            ...(!isAgentSubAgent
              ? [
                  {
                    label: "Total from wallet",
                    value: formatCedi(walletConfirm.breakdown.grossAmount),
                    emphasis: true,
                  },
                ]
              : []),
            ...(walletConfirm.agentBalance != null
              ? [
                  {
                    label: "Balance after",
                    value: formatCedi(
                      walletConfirm.agentBalance -
                        walletConfirm.breakdown.grossAmount,
                    ),
                  },
                ]
              : []),
          ]}
          confirmText="Pay Now"
          cancelText="Cancel"
          confirming={walletPurchasing}
          onCancel={() => {
            if (walletPurchasing) return;
            setWalletConfirm(null);
          }}
          onConfirm={confirmWalletPurchase}
        />
      ) : null}

      {selectedBundle && paystackModalVisible && (
        <Modal visible={paystackModalVisible} animationType="fade" onRequestClose={() => setPaystackModalVisible(false)}>
          {Platform.OS === "web" ? (
            // Web implementation using Paystack inline SDK
            <View
              style={{
                flex: 1,
                backgroundColor: "rgba(0, 0, 0, 0.5)",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <View
                style={{
                  backgroundColor: "white",
                  borderRadius: 20,
                  padding: 30,
                  width: "90%",
                  maxWidth: 400,
                  alignItems: "center",
                  shadowColor: "#000",
                  shadowOffset: { width: 0, height: 10 },
                  shadowOpacity: 0.25,
                  shadowRadius: 10,
                  elevation: 10,
                }}
              >
                {/* Header with icon */}
                <View style={{ alignItems: "center", marginBottom: 20 }}>
                  <View
                    style={{
                      width: 60,
                      height: 60,
                      borderRadius: 30,
                      backgroundColor: c.surfaceSunken,
                      justifyContent: "center",
                      alignItems: "center",
                      marginBottom: 15,
                    }}
                  >
                    <Ionicons name="card" size={30} color={c.mint} />
                  </View>
                  <Text
                    style={{
                      fontSize: 24,
                      fontWeight: "bold",
                      color: c.textPrimary,
                      textAlign: "center",
                    }}
                  >
                    Complete Your Payment
                  </Text>
                </View>
                {/* Amount display */}
                <View
                  style={{
                    backgroundColor: c.surfaceSunken,
                    paddingHorizontal: 16,
                    paddingVertical: 15,
                    borderRadius: 12,
                    marginBottom: isAgent && !isSuperAgentUser ? 14 : 30,
                    width: "100%",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      color: c.textMuted,
                      marginBottom: 4,
                      textAlign: "center",
                      fontWeight: "600",
                    }}
                  >
                    Amount to Pay
                  </Text>
                  <Text
                    style={{
                      fontSize: 27,
                      fontWeight: "bold",
                      color: c.mint,
                      textAlign: "center",
                      marginBottom: 12,
                    }}
                  >
                    GHS{" "}
                    {(
                      getAgentPaymentBreakdown()?.grossAmount ||
                      parseFloat(selectedBundle.price.replace("Ghc ", ""))
                    ).toFixed(2)}
                  </Text>
                  <View style={s.paymentBreakdownRow}>
                    <Text style={s.paymentBreakdownLabel}>
                      {isAgent && !isSuperAgentUser
                        ? "Package price"
                        : "Base data price"}
                    </Text>
                    <Text style={s.paymentBreakdownValue}>
                      GHS{" "}
                      {isAgent && !isSuperAgentUser
                        ? (
                            (getAgentPaymentBreakdown()?.baseAmount || 0) +
                            (getAgentPaymentBreakdown()?.agentMarkup || 0)
                          ).toFixed(2)
                        : (
                            getAgentPaymentBreakdown()?.baseAmount ||
                            parseFloat(selectedBundle.price.replace("Ghc ", ""))
                          ).toFixed(2)}
                    </Text>
                  </View>
                  <View style={s.paymentBreakdownRow}>
                    <Text style={s.paymentBreakdownLabel}>Transaction fee</Text>
                    <Text style={s.paymentBreakdownFee}>
                      GHS{" "}
                      {(
                        getAgentPaymentBreakdown()?.transactionFee || 0
                      ).toFixed(2)}
                    </Text>
                  </View>
                  <View
                    style={[s.paymentBreakdownRow, s.paymentBreakdownTotal]}
                  >
                    <Text style={s.paymentBreakdownTotalLabel}>
                      Total payment
                    </Text>
                    <Text style={s.paymentBreakdownTotalValue}>
                      GHS{" "}
                      {(
                        getAgentPaymentBreakdown()?.grossAmount ||
                        parseFloat(selectedBundle.price.replace("Ghc ", ""))
                      ).toFixed(2)}
                    </Text>
                  </View>
                </View>
                {isAgent && !isSuperAgentUser && (
                  <View
                    style={{
                      alignSelf: "stretch",
                      backgroundColor: `${c.mint}12`,
                      borderColor: `${c.mint}33`,
                      borderWidth: 1,
                      borderRadius: 12,
                      padding: 14,
                      marginBottom: 20,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        marginBottom: 9,
                      }}
                    >
                      <Ionicons
                        name="shield-checkmark"
                        size={19}
                        color={c.mintDim}
                        style={{ marginRight: 7 }}
                      />
                      <Text
                        style={{
                          color: c.textPrimary,
                          fontWeight: "700",
                          fontSize: 15,
                        }}
                      >
                        Payment will be sent to
                      </Text>
                    </View>
                    <Text
                      style={{
                        color: c.textPrimary,
                        fontWeight: "600",
                        fontSize: 15,
                        marginBottom: 3,
                      }}
                    >
                      {paystackSubaccount?.business_name || "Super Agent"}
                    </Text>
                    {paystackSubaccount?.settlement_bank && (
                      <Text
                        style={{
                          color: c.textMuted,
                          fontSize: 13,
                          marginBottom: 2,
                        }}
                      >
                        {paystackSubaccount.settlement_bank}
                      </Text>
                    )}
                  </View>
                )}
                <TouchableOpacity
                  style={{
                    backgroundColor: c.mint,
                    paddingHorizontal: 40,
                    paddingVertical: 16,
                    borderRadius: 12,
                    width: "100%",
                    alignItems: "center",
                    marginBottom: 15,
                    opacity: paystackLoading ? 0.7 : 1,
                  }}
                  onPress={async () => {
                    if (paystackLoading || isLoading) return;

                    setPaystackLoading(true);

                    try {
                      const phone = !isAgent && purchaseType === "self" ? userPhone : recipientPhone;
                      if (!(await canOrderForRecipient(phone))) return;
                      if (
                        initializePayment &&
                        typeof initializePayment === "function"
                      ) {
                        await initializePayment();
                      } else {
                        console.error("Paystack payment not initialized");
                        showError(
                          "Payment Error",
                          "Payment system not ready. Please wait a moment and try again.",
                        );
                      }
                    } catch (error) {
                      console.error("Payment initialization error:", error);
                      showError(
                        "Payment Error",
                        "Failed to initialize payment. Please try again.",
                      );
                    } finally {
                      // Reset loading after a short delay to allow Paystack to open
                      setTimeout(() => setPaystackLoading(false), 2000);
                    }
                  }}
                  disabled={paystackLoading || isLoading}
                >
                  <Text
                    style={{
                      color: c.onAccent,
                      fontSize: 18,
                      fontWeight: "bold",
                    }}
                  >
                    {paystackLoading || isLoading ? "Processing..." : "Pay Now"}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{
                    paddingVertical: 10,
                    paddingHorizontal: 20,
                  }}
                  onPress={() => setPaystackModalVisible(false)}
                >
                  <Text style={{ color: c.textMuted, fontSize: 16 }}>
                    Cancel
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : (
            <View style={s.screen} collapsable={false}>
            {nativeCheckoutReference && <WebView
              onError={() => {
                setPaystackModalVisible(false);
                showError("Payment unavailable", "Could not load Paystack. Please try again.");
              }}
              source={{
                html: generatePaystackHTML(
                  getAgentPaymentBreakdown()?.grossAmount ||
                    parseFloat(selectedBundle.price.replace("Ghc ", "")),
                  userEmail,
                  nativeCheckoutReference,
                  resolvedSubaccountCode,
                  paystackConfig?.transactionCharge,
                  paystackPublicKey,
                  isAgent && !isSuperAgentUser
                    ? paystackSubaccount?.business_name
                    : null,
                  isAgent && !isSuperAgentUser
                    ? paystackSubaccount?.settlement_bank
                    : null,
                  getAgentPaymentBreakdown()?.baseAmount ||
                    parseFloat(selectedBundle.price.replace("Ghc ", "")),
                  getAgentPaymentBreakdown()?.agentMarkup || 0,
                  getAgentPaymentBreakdown()?.transactionFee || 0,
                  isAgent && !isSuperAgentUser,
                  (getAgentPaymentBreakdown()?.baseAmount || 0) +
                    (getAgentPaymentBreakdown()?.agentMarkup || 0),
                ),
              }}
              style={{ flex: 1 }}
              userAgent="Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.106 Mobile Safari/537.36"
              scalesPageToFit={true}
              javaScriptEnabled={true}
              domStorageEnabled={true}
              onMessage={async (event) => {
                const message = JSON.parse(event.nativeEvent.data);

                if (message.type === "ready") {
                  setCheckoutReady(true);
                  return;
                }

                if (message.type === "success") {
                  setPaystackModalVisible(false);

                  try {
                    // Get current user
                    const {
                      data: { user },
                    } = await supabase.auth.getUser();

                    if (!user) {
                      showError("Authentication Error", "User not found");
                      return;
                    }

                    // Call Supabase edge function to verify payment and create order
                    const functionName = getEdgeFunctionName("verify-payment");
                    const { data, error } = await supabase.functions.invoke(
                      functionName,
                      {
                        body: {
                          reference: message.data.reference,
                          user_id: user.id,
                          offer_id: selectedBundle.id,
                          provider_package_id: selectedBundle.package_id || null,
                          provider_name: selectedBundle.provider || "jehuca",
                          package_name: selectedBundle.name,
                          package_type: selectedBundle.type || null,
                          package_size: selectedBundle.dataSize || null,
                          provider_type: selectedBundle.type || null,
                          provider_size: Number(
                            String(selectedBundle.dataSize || "").match(
                              /[\d.]+/,
                            )?.[0] || 0,
                          ),
                          amount:
                            getAgentPaymentBreakdown()?.grossAmount ||
                            parseFloat(
                              selectedBundle.price.replace("Ghc ", ""),
                            ),
                          network: network,
                          recipient_phone: isAgent
                            ? recipientPhone.trim().replace(/\s+/g, "")
                            : purchaseType === "self"
                              ? userPhone
                              : recipientPhone.trim().replace(/\s+/g, ""), // Clean phone number
                          super_agent_id: superAgentId,
                          paystack_subaccount_code: resolvedSubaccountCode,
                          base_price: selectedBundle.base_price || 0,
                          tier_extra: selectedBundle.tier_extra || 0,
                          transaction_fee:
                            getAgentPaymentBreakdown()?.transactionFee || 0,
                        },
                      },
                    );

                    if (error) {
                      console.error("[Purchase] Edge function failed:", {
                        function: functionName,
                        name: error.name,
                        message: error.message,
                        status: error.status,
                        details: error.context || error.error || null,
                      });
                      showError(
                        "Payment Verification Failed",
                        "Open Order History to verify and confirm this payment.",
                      );
                      return;
                    }

                    if (data.success) {
                      if (data.held) {
                        showError(
                          "Order Pending",
                          "Payment received, but the Super Agent wallet needs funding before this order can be fulfilled.",
                        );
                        return;
                      }

                      // Must pass the order id and type, matching the
                      // signature of dispatchProviderOrder. The previous call
                      // here passed the bundle and a phone number, so the
                      // function received order_id = NaN and a phone number as
                      // order_type, and the edge function rejected every mobile
                      // purchase with a 400 before contacting the provider.
                      const providerResult = await dispatchProviderOrder(
                        data.order.id,
                        data.is_agent_order ? "agent" : "regular",
                        selectedBundle?.provider,
                      );

                      if (providerResult.rejected) {
                        // Permanent failure - the order cannot be dispatched.
                        // Do not report this as a successful purchase.
                        showError(
                          "Order Could Not Be Delivered",
                          providerResult.errorMessage,
                        );
                        return;
                      }

                      if (!providerResult.dispatched) {
                        // Queued, not delivered. The payment is settled and the
                        // admin can retry once the provider is reachable.
                        showSuccess(
                          "Order Queued",
                          providerResult.deferred
                            ? "Your order is confirmed and is queued for delivery."
                            : "Your order is confirmed and is being processed. It will be delivered shortly.",
                        );
                        navigation.navigate("Receipt", {
                          transaction: {
                            id: data.order.id,
                            status: "pending",
                            offer_title: selectedBundle.name,
                            network,
                            data_amount: selectedBundle.name,
                            amount: data.order.amount,
                            created_at: data.order.created_at,
                            payment_reference: data.order.payment_reference,
                            user_email: userEmail,
                            phone: isAgent
                              ? recipientPhone
                              : purchaseType === "self"
                                ? userPhone
                                : recipientPhone,
                            country_code: "GH",
                            orderType: "user",
                          },
                        });
                        return;
                      }

                      // No client-side write-back of the provider order id here.
                      // `dispatch-order` already persists the provider order id,
                      // provider-specific status and response on the order
                      // row using the service role. Repeating it from the app
                      // was a silent no-op: these tables are RLS-scoped and the
                      // client only holds the anon key, so the update was
                      // rejected while the code carried on as if it had
                      // succeeded.

                      showSuccess(
                        "Purchase Successful!",
                        `Your ${selectedBundle.name} data bundle has been purchased successfully!`,
                      );
                      // Navigate to receipt screen
                      navigation.navigate("Receipt", {
                        transaction: {
                          id: data.order.id,
                          status: "processing",
                          offer_title: selectedBundle.name,
                          network: network,
                          data_amount: selectedBundle.name,
                          amount: data.order.amount,
                          created_at: data.order.created_at,
                          payment_reference: data.order.payment_reference,
                          user_name:
                            user.user_metadata?.full_name ||
                            user.email?.split("@")[0] ||
                            "N/A",
                          user_email: user.email,
                          phone: isAgent
                            ? recipientPhone.trim().replace(/\s+/g, "")
                            : purchaseType === "self"
                              ? userPhone
                              : recipientPhone.trim().replace(/\s+/g, ""),
                          country_code: "GH",
                          orderType: "user",
                        },
                      });
                    } else {
                      showError(
                        "Payment Failed",
                        data.message || "Payment verification failed",
                      );
                    }
                  } catch (error) {
                    console.error("Payment verification error:", error);
                    showError(
                      "Payment Verification Failed",
                      "Open Order History to verify and confirm this payment.",
                    );
                  }
                } else if (message.type === "cancel") {
                  setPaystackModalVisible(false);
                  showError(
                    "Payment Cancelled",
                    "Payment was cancelled by user",
                  );
                }
              }}
            />}
            {!checkoutReady && renderPaymentLoading()}
            </View>
          )}
        </Modal>
      )}
    </View>
  );
}

// Cross-platform elevation. Mirrors HomeScreen/ProfileScreen: `boxShadow` for
// web (where `shadow*` flattens), native props elsewhere, palette tone.
const shadow = (elevation, shadowOpacity = 0.16, tone = "#000000") =>
  Platform.select({
    ios: {
      shadowColor: tone,
      shadowOffset: { width: 0, height: elevation },
      shadowOpacity,
      shadowRadius: elevation * 1.6,
    },
    android: { elevation },
    default: {
      boxShadow: `${tone}${Math.round(shadowOpacity * 255)
        .toString(16)
        .padStart(2, "0")} 0px ${elevation}px ${elevation * 1.8}px`,
    },
  });

const useDataStyles = (c) => useMemo(() => buildStyles(c), [c]);

// One stylesheet per colour scheme, rebuilt only when the scheme flips. The
// modal/payment styles that used to be a hardcoded light sheet are included
// here too, so the checkout sheets follow the scheme as well.
const buildStyles = (c) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: c.canvas,
    },
    paymentLoading: {
      position: "absolute",
      zIndex: 1,
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      backgroundColor: c.canvas,
      alignItems: "center",
      justifyContent: "center",
    },
    paymentLoadingDetails: {
      position: "absolute",
      top: "50%",
      left: 0,
      right: 0,
      paddingTop: 36,
      alignItems: "center",
    },
    paymentLoadingText: {
      color: c.textPrimary,
      fontFamily: fonts.bodySemi,
      fontSize: 16,
    },
    scrollContent: {
      paddingHorizontal: 20,
      paddingBottom: 36,
    },

    /* ---------- Network hero ---------- */
    hero: {
      borderRadius: 26,
      overflow: "hidden",
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
      marginTop: 8,
      ...shadow(5, 0.18, c.shadow),
    },
    heroImage: {
      ...StyleSheet.absoluteFillObject,
    },
    heroImageWeb: { width: "100%", height: "100%" },
    // Explicit top/left/right/bottom rather than absoluteFill: on Android
    // absoluteFill inside a background image can collapse to zero height.
    heroScrim: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: c.adScrim,
    },
    heroContent: {
      padding: 18,
    },
    heroTop: {
      flexDirection: "row",
      alignItems: "center",
      gap: 14,
    },
    heroHeadText: {
      flex: 1,
    },
    heroTitle: {
      fontFamily: fonts.display,
      fontSize: 22,
      color: c.textPrimary,
    },
    heroSubtitle: {
      fontFamily: fonts.body,
      fontSize: 12.5,
      color: c.textMuted,
      marginTop: 2,
    },
    heroCount: {
      fontFamily: fonts.bodySemi,
      fontSize: 11.5,
      color: c.mintDim,
      marginTop: 14,
    },
    networkBadgeLarge: {
      width: 48,
      height: 48,
      borderRadius: 16,
      alignItems: "center",
      justifyContent: "center",
    },
    networkInitialLarge: {
      fontFamily: fonts.displayBold,
      fontSize: 22,
      color: "#04231F",
    },

    /* ---------- Agent tier banner ---------- */
    tierBanner: {
      flexDirection: "row",
      alignItems: "center",
      gap: 9,
      marginTop: 14,
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderRadius: 16,
      backgroundColor: `${c.mint}12`,
      borderWidth: 1,
      borderColor: `${c.mint}33`,
    },
    tierBannerText: {
      flex: 1,
      fontFamily: fonts.body,
      fontSize: 12.5,
      color: c.textSecondary,
    },

    /* ---------- Family tabs ---------- */
    familyTabsWrap: {
      marginTop: 18,
    },
    familyTabsContent: {
      gap: 8,
      paddingRight: 20,
    },
    familyTab: {
      flexDirection: "row",
      alignItems: "center",
      gap: 7,
      paddingHorizontal: 14,
      height: 38,
      borderRadius: 999,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
    },
    familyTabActive: {
      backgroundColor: c.mint,
      borderColor: c.mint,
    },
    familyTabText: {
      fontFamily: fonts.bodySemi,
      fontSize: 12.5,
      color: c.textSecondary,
    },
    familyTabTextActive: {
      color: c.onAccent,
    },
    familyTabCount: {
      minWidth: 20,
      height: 20,
      borderRadius: 10,
      paddingHorizontal: 6,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: c.surfaceHover,
    },
    familyTabCountActive: {
      backgroundColor: "rgba(0, 0, 0, 0.18)",
    },
    familyTabCountText: {
      fontFamily: fonts.bodyBold,
      fontSize: 10.5,
      color: c.textMuted,
    },
    familyTabCountTextActive: {
      color: c.onAccent,
    },

    /* ---------- Bundle cards ---------- */
    bundleList: {
      gap: 10,
      marginTop: 16,
    },
    group: {
      gap: 10,
    },
    bundleCard: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: c.surface,
      borderRadius: 20,
      borderWidth: 1,
      borderColor: c.hairline,
      padding: 14,
      ...shadow(3, 0.14, c.shadow),
    },
    bundleBody: {
      flex: 1,
    },
    bundleHead: {
      flexDirection: "row",
      alignItems: "center",
      gap: 9,
    },
    bundleType: {
      flex: 1,
      fontFamily: fonts.bodySemi,
      fontSize: 14.5,
      color: c.textPrimary,
    },
    networkBadge: {
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
    },
    networkBadgeText: {
      fontFamily: fonts.bodyBold,
      fontSize: 9.5,
      letterSpacing: 0.6,
    },
    bundleMeta: {
      flexDirection: "row",
      alignItems: "center",
      marginTop: 12,
      gap: 14,
    },
    metaItem: {
      gap: 3,
    },
    metaDivider: {
      width: StyleSheet.hairlineWidth,
      height: 26,
      backgroundColor: c.hairline,
    },
    metaLabel: {
      fontFamily: fonts.body,
      fontSize: 10.5,
      color: c.textMuted,
      letterSpacing: 0.3,
    },
    metaValue: {
      fontFamily: fonts.bodySemi,
      fontSize: 13,
      color: c.textSecondary,
    },
    metaValueStrong: {
      fontFamily: fonts.displayBold,
      fontSize: 15,
      color: c.mint,
    },
    bundleChevron: {
      marginLeft: 10,
    },

    /* ---------- Skeleton ---------- */
    skeletonBody: {
      flex: 1,
      gap: 9,
    },
    skeletonLine: {
      height: 12,
      borderRadius: 6,
      backgroundColor: c.surfaceHover,
      width: "60%",
    },
    skeletonLineShort: {
      height: 10,
      borderRadius: 5,
      backgroundColor: c.surfaceHover,
      width: "38%",
    },
    skeletonPrice: {
      height: 22,
      borderRadius: 8,
      backgroundColor: c.surfaceHover,
      width: 72,
    },

    /* ---------- Info card ---------- */
    infoCard: {
      marginTop: 24,
      backgroundColor: c.surface,
      borderRadius: 20,
      borderWidth: 1,
      borderColor: c.hairline,
      padding: 16,
    },
    infoHead: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      marginBottom: 12,
    },
    infoTitle: {
      fontFamily: fonts.bodySemi,
      fontSize: 13.5,
      color: c.textPrimary,
    },
    infoList: {
      gap: 9,
    },
    infoRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 10,
    },
    infoBullet: {
      width: 5,
      height: 5,
      borderRadius: 3,
      backgroundColor: c.mintDim,
      marginTop: 7,
    },
    infoText: {
      flex: 1,
      fontFamily: fonts.body,
      fontSize: 12.5,
      lineHeight: 18,
      color: c.textMuted,
    },

    /* ---------- Recipient / checkout modals ---------- */
    recipientModalOverlay: {
      flex: 1,
      backgroundColor: c.scrim,
      justifyContent: "flex-end",
    },
    recipientModalAvoidingView: {
      width: "100%",
    },
    recipientModalCard: {
      backgroundColor: c.surface,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      borderWidth: 1,
      borderColor: c.hairline,
      maxHeight: "88%",
    },
    recipientModalContent: {
      padding: 22,
    },
    recipientModalHeader: {
      flexDirection: "row",
      alignItems: "flex-start",
      justifyContent: "space-between",
      marginBottom: 18,
    },
    recipientModalTitle: {
      fontFamily: fonts.display,
      fontSize: 20,
      color: c.textPrimary,
    },
    recipientModalSubtitle: {
      fontFamily: fonts.body,
      fontSize: 12.5,
      color: c.textMuted,
      marginTop: 3,
    },
    recipientModalClose: {
      width: 34,
      height: 34,
      borderRadius: 12,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: c.surfaceHover,
    },
    purchaseTypeButtons: {
      flexDirection: "row",
      gap: 10,
      marginBottom: 18,
    },
    purchaseTypeButton: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
      height: 50,
      borderRadius: 16,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
    },
    purchaseTypeButtonActive: {
      backgroundColor: c.mint,
      borderColor: c.mint,
    },
    purchaseTypeButtonText: {
      fontFamily: fonts.bodySemi,
      fontSize: 13.5,
      color: c.textSecondary,
    },
    purchaseTypeButtonTextActive: {
      color: c.onAccent,
    },
    userPhoneContainer: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      padding: 14,
      borderRadius: 16,
      backgroundColor: c.surfaceSunken,
      marginBottom: 18,
    },
    userPhoneText: {
      flex: 1,
      fontFamily: fonts.body,
      fontSize: 13,
      color: c.textSecondary,
    },
    phoneInputLabel: {
      fontFamily: fonts.bodySemi,
      fontSize: 11.5,
      color: c.textSecondary,
      letterSpacing: 0.3,
      marginBottom: 7,
    },

    /* ---------- Payment method picker (sub-agents) ---------- */
    methodPicker: {
      marginBottom: 18,
    },
    methodPickerLabel: {
      fontFamily: fonts.bodySemi,
      fontSize: 11.5,
      color: c.textSecondary,
      letterSpacing: 0.3,
      marginBottom: 9,
    },
    methodButtons: {
      flexDirection: "row",
      gap: 10,
    },
    // Column layout (icon over label over hint) rather than the single-row
    // `purchaseTypeButton`, because each option carries a two-line label plus a
    // balance hint that would not fit on one line beside an icon.
    methodButton: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      gap: 4,
      paddingVertical: 14,
      paddingHorizontal: 8,
      borderRadius: 16,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
    },
    methodButtonActive: {
      backgroundColor: c.mint,
      borderColor: c.mint,
    },
    methodButtonText: {
      fontFamily: fonts.bodySemi,
      fontSize: 13,
      color: c.textSecondary,
      textAlign: "center",
    },
    methodButtonTextActive: {
      color: c.onAccent,
    },
    methodButtonHint: {
      fontFamily: fonts.body,
      fontSize: 11,
      color: c.textMuted,
      textAlign: "center",
    },
    methodButtonHintActive: {
      color: c.onAccent,
      opacity: 0.85,
    },
    methodNote: {
      flexDirection: "row",
      gap: 9,
      alignItems: "flex-start",
      marginTop: 12,
      padding: 12,
      borderRadius: 14,
      backgroundColor: c.surfaceSunken,
    },
    methodNoteWarn: {
      marginTop: 8,
      backgroundColor: `${c.amber}14`,
    },
    methodNoteText: {
      flex: 1,
      fontFamily: fonts.body,
      fontSize: 12,
      color: c.textSecondary,
      lineHeight: 17,
    },
    methodNoteWarnText: {
      color: c.amber,
    },
    phoneInputWrapper: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      height: 52,
      borderRadius: 16,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
      paddingHorizontal: 14,
      marginBottom: 16,
    },
    phoneIcon: {
      marginRight: 2,
    },
    phoneInput: {
      flex: 1,
      fontFamily: fonts.body,
      fontSize: 15,
      color: c.textPrimary,
      // Android adds its own vertical padding that misaligns the row.
      paddingVertical: 0,
    },
    recipientContinueButton: {
      height: 52,
      borderRadius: 999,
      backgroundColor: c.mint,
      alignItems: "center",
      justifyContent: "center",
      marginTop: 4,
    },
    recipientContinueText: {
      fontFamily: fonts.bodyBold,
      fontSize: 15,
      color: c.onAccent,
    },

    /* ---------- Payment breakdown (web checkout) ---------- */
    paymentBreakdownRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingTop: 8,
      marginTop: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.hairline,
    },
    paymentBreakdownLabel: {
      fontFamily: fonts.body,
      fontSize: 12.5,
      color: c.textMuted,
    },
    paymentBreakdownValue: {
      fontFamily: fonts.bodySemi,
      fontSize: 12.5,
      color: c.textSecondary,
    },
    paymentBreakdownFee: {
      fontFamily: fonts.bodySemi,
      fontSize: 12.5,
      color: c.amber,
    },
    paymentBreakdownTotal: {
      borderTopColor: c.hairlineStrong,
    },
    paymentBreakdownTotalLabel: {
      fontFamily: fonts.bodyBold,
      fontSize: 13,
      color: c.textPrimary,
    },
    paymentBreakdownTotalValue: {
      fontFamily: fonts.bodyBold,
      fontSize: 13,
      color: c.mint,
    },
  });
