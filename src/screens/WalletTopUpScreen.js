import React, {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
} from "react";
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  TextInput,
  Modal,
  Platform,
  ActivityIndicator,
} from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { Ionicons } from "@expo/vector-icons";
import { supabase, getPaystackPublicKey } from "../lib/supabase";
import { removeChannelSafe, uniqueTopic } from "../lib/realtime";
import { useNotification } from "../contexts/NotificationContext";
import { fonts } from "../components/theme";
import { getEdgeFunctionName, IS_TEST_ENV } from "../lib/env";
import { retainsWallet } from "../lib/superAgent";
import { PaymentRecoveryAction } from "../components/PaymentRecovery";
import { fetchNamedTopups } from "../lib/superAgentRoster";
import { WebView } from "react-native-webview";
import { usePaystackPayment } from "../hooks/usePaystackPayment";
import { useDockBottomPadding } from "../hooks/useDockBottomPadding";
import { ThemedScreen, themedStyles } from "../components/ui";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import TelcoCheckout from "../components/TelcoCheckout";
import { usePaymentGateways } from "../hooks/usePaymentGateways";
import { useTheme } from "../contexts/ThemeContext";
import {
  fetchPaymentChargeSettings,
  getTransactionChargeAmount,
} from "../lib/paymentSettings";

const TOP_UP_PAGE_SIZE = 20;
const topUpDate = new Intl.DateTimeFormat("en-GH", {
  dateStyle: "medium",
  timeStyle: "short",
});
const topUpStatuses = {
  success: ["Credited", "mint"],
  credited: ["Credited", "mint"],
  pending: ["Pending", "amber"],
  failed: ["Failed", "rose"],
};

// Escape user-controlled strings before interpolating into inline JS / HTML
// to prevent injection (e.g. breaking out of a quoted string with a `'`).
const escapeJs = (value) => {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
};

const escapeHtml = (value) => {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "\u0026amp;")
    .replace(/</g, "\u003C")
    .replace(/>/g, "\u003E")
    .replace(/"/g, "\u0022")
    .replace(/'/g, "\u0027");
};

const generatePaystackHTML = (
  amount,
  email,
  reference,
  subaccountCode,
  recipientName,
  recipientLabel,
  paystackPublicKey,
  c,
) => {
  const paystackKey = escapeJs(paystackPublicKey || "");
  const safeEmail = escapeJs(email);
  const safeRef = escapeJs(reference);
  const safeSub = subaccountCode ? escapeJs(subaccountCode) : "";
  const paystackSub = safeSub ? ",subaccount:'" + safeSub + "'" : "";
  const jsBody =
    "document.getElementById('pay-btn').onclick=function(){var b=this;b.disabled=true;var started=Date.now();var open=function(){if(!window.PaystackPop){if(Date.now()-started<10000){setTimeout(open,100);return;}window.ReactNativeWebView.postMessage(JSON.stringify({type:'error',message:'Paystack payment service did not load'}));b.disabled=false;return;}var o={" +
    "key:'" +
    paystackKey +
    "'," +
    "email:'" +
    safeEmail +
    "'," +
    "amount:" +
    Math.round(amount * 100) +
    "," +
    "currency:'GHS'," +
    "ref:'" +
    safeRef +
    "'" +
    paystackSub +
    ",callback:function(r){window.ReactNativeWebView.postMessage(JSON.stringify({type:'success',data:r}))}," +
    "onClose:function(){window.ReactNativeWebView.postMessage(JSON.stringify({type:'cancel'}))}};" +
    "try{var handler=PaystackPop.setup(o);handler.openIframe()}catch(e){window.ReactNativeWebView.postMessage(JSON.stringify({type:'error',message:e&&e.message?e.message:'Paystack could not be opened'}));b.disabled=false;}};open();}";
  const safeRecipientLabel = escapeHtml(recipientLabel || "Business");
  return (
    '<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Paystack Payment</title><script src="https://js.paystack.co/v1/inline.js" onerror="window.ReactNativeWebView.postMessage(JSON.stringify({type:\'error\',message:\'Could not load Paystack payment service\'}))"></scr' +
    "ipt>" +
    "<style>:root{--primary:" +
    c.mintDim +
    ";--accent:" +
    c.mint +
    '}body{margin:0;padding:0 20px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:' +
    c.canvas +
    ";display:flex;justify-content:center;align-items:center;min-height:100vh}.container{background:" +
    c.canvas +
    ";padding:0;width:100%;height:100vh;box-shadow:none;text-align:center;display:flex;flex-direction:column;justify-content:center;align-items:center}.icon-box{width:70px;height:70px;background-color:" +
    c.surfaceHover +
    ";border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 24px}.icon{font-size:32px;color:var(--primary)}.title{font-size:22px;font-weight:800;color:" +
    c.textPrimary +
    ";margin-bottom:12px}.subtitle{font-size:14px;color:" +
    c.textSecondary +
    ";margin-bottom:30px;line-height:1.5}.amt-box{background:" +
    c.surface +
    ";padding:20px;border-radius:16px;margin-bottom:35px;border:1px solid " +
    c.hairline +
    "}.amt-label{font-size:13px;font-weight:600;color:var(--primary);text-transform:uppercase;letter-spacing:1px;margin-bottom:8px}.amt-val{font-size:32px;font-weight:900;color:" +
    c.textPrimary +
    "}.pay-btn{width:100%;padding:18px;background:linear-gradient(to right,var(--primary),var(--accent));color:" +
    c.onAccent +
    ";border:none;border-radius:999px;font-size:16px;font-weight:700;cursor:pointer}.cancel-btn{margin-top:20px;padding:10px 20px;color:" +
    c.textMuted +
    ";background:none;border:none;font-size:14px;font-weight:600;cursor:pointer}.secure-note{margin-top:30px;font-size:11px;color:" +
    c.textMuted +
    "}</style>" +
    '</head><body><div class="container"><div class="icon-box"><span class="icon">&#x1F4BC;</span></div><h2 class="title">Wallet Top-up</h2><p class="subtitle">Complete your wallet top-up.</p><div class="amt-box"><div class="amt-label">Top-up Amount</div><div class="amt-val">GHS ' +
    amount.toFixed(2) +
    "</div>" +
    (recipientName
      ? '<div class="amt-label" style="margin-top:6px;font-size:11px;color:' +
        c.textMuted +
        ';">' +
        safeRecipientLabel +
        '</div><div class="amt-val" style="font-size:15px;font-weight:700;color:' +
        c.textSecondary +
        ';">' +
        escapeHtml(recipientName) +
        "</div>"
      : "") +
    '</div><button id="pay-btn" class="pay-btn">Pay with Paystack</button>' +
    '<button onclick="window.ReactNativeWebView.postMessage(JSON.stringify({type:\'cancel\'}))" class="cancel-btn">Cancel</button>' +
    '<div class="secure-note">Secure Transaction by Paystack</div></div><script>' +
    jsBody +
    "</sc" +
    "ript></body></html>"
  );
};

export default function WalletTopUpScreen({ navigation }) {
  const { showError, showSuccess } = useNotification();
  const theme = useTheme();
  const c = theme.c;
  // Edge-to-edge on Android with no navigator header - see ProfileScreen.
  const insets = useSafeAreaInsets();
  const dockPadding = useDockBottomPadding(36);
  const topInset = Platform.OS === "android" ? insets.top : 0;
  const styles = useWalletTopUpStyles(c, topInset);
  const [amount, setAmount] = useState("");
  const [loading, setLoading] = useState(false);
  const [userEmail, setUserEmail] = useState("");
  const [paystackModalVisible, setPaystackModalVisible] = useState(false);
  const [currentReference, setCurrentReference] = useState("");
  const [currentBalance, setCurrentBalance] = useState(0);
  const [businessName, setBusinessName] = useState("");
  const [superAgentName, setSuperAgentName] = useState("");
  const [isSuperAgentUser, setIsSuperAgentUser] = useState(false);
  // A demoted Super Agent who still owns a wallet row. They get a read-only
  // view of their balance; funding stays blocked, because
  // `verify-payment` will not let a non-super-agent spend it.
  const [isFormerSuperAgent, setIsFormerSuperAgent] = useState(false);
  const gateways = usePaymentGateways();
  const showTelcoPay = gateways.telcopay && !isFormerSuperAgent;
  // A SUB-AGENT funding their super agent's wallet. Distinct from
  // `isSuperAgentUser`: this account does NOT own the wallet, cannot spend
  // from it, and is spending real money into someone else's balance - so the
  // screen says so instead of showing a generic "Top up".
  const [fundsSuperAgent, setFundsSuperAgent] = useState(false);
  const [subaccountCode, setSubaccountCode] = useState(null);
  const [paymentCompleted, setPaymentCompleted] = useState(false);
  const paymentCompletedRef = useRef(false);
  const [webPaymentRequested, setWebPaymentRequested] = useState(false);
  const [paystackPublicKey, setPaystackPublicKey] = useState("");
  const [paystackKeyError, setPaystackKeyError] = useState(false);
  const [paymentChargeSettings, setPaymentChargeSettings] = useState({
    normalUserPercent: 1.95,
    superAgentPercent: 1.95,
    walletTopUpPercent: 1.95,
  });
  const [grossTopUpAmount, setGrossTopUpAmount] = useState(0);
  const [historyUserId, setHistoryUserId] = useState(null);
  const [topUps, setTopUps] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState(null);
  const historyPage = useRef({ request: 0, offset: 0, busy: false, hasMore: false });
  const predefinedAmounts = [50, 100, 200, 500, 1000];
  const MIN_AMOUNT = 5;
  const MAX_AMOUNT = 5000;

  const loadTopUpHistory = useCallback(async (reset = false) => {
    const page = historyPage.current;
    if (!historyUserId || (!reset && (page.busy || !page.hasMore))) return;
    const request = ++page.request;
    const offset = reset ? 0 : page.offset;
    page.busy = true;
    setHistoryLoading(true);
    setHistoryError(null);

    try {
      let rows;
      if (isSuperAgentUser) {
        rows = await fetchNamedTopups({
          superAgentId: historyUserId, includeRosterTopups: true, from: offset, to: offset + TOP_UP_PAGE_SIZE,
        });
      } else {
        const { data, error } = await supabase.from("wallet_topups")
          .select("id, agent_id, amount, status, reference, created_at")
          .eq("agent_id", historyUserId)
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(offset, offset + TOP_UP_PAGE_SIZE);
        if (error) throw error;
        rows = data;
      }
      if (page.request !== request) return;
      const items = rows.slice(0, TOP_UP_PAGE_SIZE);
      page.hasMore = rows.length > TOP_UP_PAGE_SIZE;
      page.offset = offset + items.length;
      setTopUps((current) => {
        if (reset) return items;
        const seen = new Set(current.map((row) => row.id));
        return [...current, ...items.filter((row) => !seen.has(row.id))];
      });
    } catch (error) {
      if (page.request !== request) return;
      console.error("Could not load wallet top-up history:", error);
      setHistoryError({ reset });
    } finally {
      if (page.request === request) {
        page.busy = false;
        setHistoryLoading(false);
      }
    }
  }, [historyUserId, isSuperAgentUser]);

  useEffect(() => {
    const page = historyPage.current;
    if (!historyUserId) return;
    setTopUps([]);
    loadTopUpHistory(true);
    return () => { page.request += 1; };
  }, [historyUserId, loadTopUpHistory]);

  const handleHistoryScroll = useCallback(({ nativeEvent }) => {
    const { contentSize, contentOffset, layoutMeasurement } = nativeEvent;
    if (!historyError && contentSize.height - contentOffset.y - layoutMeasurement.height < 240) {
      loadTopUpHistory();
    }
  }, [historyError, loadTopUpHistory]);

  useEffect(() => {
    let active = true;

    const loadSettings = async () => {
      try {
        const settings = await fetchPaymentChargeSettings();
        if (!active) return;
        setPaymentChargeSettings(settings);
      } catch (error) {
        console.warn(
          "Failed to load payment charge settings for wallet top-up:",
          error,
        );
      }
    };

    loadSettings();
    return () => {
      active = false;
    };
  }, []);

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

  const handlePaymentSuccess = useCallback(
    async (response) => {
      paymentCompletedRef.current = true;
      setPaystackModalVisible(false);
      setPaymentCompleted(true);
      const paidReference =
        response?.reference || response?.trxref || currentReference;
      try {
        const { data: result, error } = await supabase.functions.invoke(
          getEdgeFunctionName("verify-wallet-topup"),
          {
            body: { reference: paidReference },
          },
        );
        if (error) {
          console.error("Verify-wallet-topup error:", error);
          showError(
            "Verification Failed",
            "Use Top-up history below to verify and confirm this payment.",
          );
          return;
        }
        if (result && result.success && !result.already_processed) {
          // The server recomputed and verified the split, so quote ITS figures
          // rather than the locally-computed `amount`. They agree today, but the
          // local value is a pre-payment estimate made with a possibly stale
          // rate - and this is the one place the user is told what they were
          // actually charged.
          const credited = Number(
            result.credited_amount ?? parseFloat(amount) ?? 0,
          );
          const charge = Number(result.charge_amount || 0);
          const gross = Number(result.gross_amount || 0);
          const percent = Number(result.charge_percent || 0);

          // A sub-agent's top-up is credited to their SUPER AGENT's wallet as
          // real money, AND raises the sub-agent's own available balance by the
          // same figure - it is their spending power, not a second pot.
          //
          // So this is no longer "their money went to someone else and you got
          // nothing". It is: your payment funds their wallet, and your own
          // available balance rises by the same amount. `new_balance` is the
          // SUPER AGENT's real balance and must never be written into this
          // screen's balance; `sub_agent_balance` is the payer's own.
          const creditedToSuperAgent = Boolean(result.funded_someone_else);
          const balanceLine =
            charge > 0
              ? `Ghc ${credited.toFixed(2)} after a ${percent}% Paystack charge of Ghc ${charge.toFixed(2)} (Ghc ${gross.toFixed(2)} paid).`
              : `Ghc ${credited.toFixed(2)}`;

          showSuccess(
            "Top-up Successful!",
            creditedToSuperAgent
              ? `Your available balance rose by ${balanceLine} ${superAgentName || "Your Super Agent"}'s wallet was funded with the same amount.`
              : `Your wallet has been credited with ${balanceLine}`,
          );
          // The payer's own balance, from `sub_agent_balance`. Falls back to a
          // refresh-free no-op rather than the super agent's figure, which
          // would display another person's money as the payer's.
          if (
            creditedToSuperAgent &&
            result.sub_agent_balance !== null &&
            result.sub_agent_balance !== undefined
          ) {
            setCurrentBalance(Number(result.sub_agent_balance));
          } else if (
            !creditedToSuperAgent &&
            result.new_balance !== undefined
          ) {
            setCurrentBalance(result.new_balance);
          }
          setAmount("");
          setCurrentReference("");
          setBusinessName("");
        } else if (result && result.already_processed) {
          // Edge function already credited this reference; just refresh UI.
          // Same ownership rule: only overwrite a balance this account owns.
          if (result.funded_someone_else) {
            if (
              result.sub_agent_balance !== null &&
              result.sub_agent_balance !== undefined
            ) {
              setCurrentBalance(Number(result.sub_agent_balance));
            }
          } else if (result.new_balance !== undefined) {
            setCurrentBalance(result.new_balance);
          }
          setAmount("");
          setCurrentReference("");
          setBusinessName("");
        } else {
          showError(
            "Verification Failed",
            "Please contact support if amount was debited",
          );
        }
      } catch (error) {
        console.error("Verification error:", error);
        showError("Verification Error", "Please contact support");
      } finally {
        loadTopUpHistory(true);
      }
    },
    [currentReference, amount, superAgentName, showError, showSuccess, loadTopUpHistory],
  );

  const handlePaymentClose = useCallback(() => {
    setPaystackModalVisible(false);
    // Only notify if the user actually cancelled (not after a successful payment).
    if (!paymentCompletedRef.current) {
      showError("Payment Cancelled", "Top-up was not completed");
      loadTopUpHistory(true);
    }
    paymentCompletedRef.current = false;
    setPaymentCompleted(false);
  }, [showError, loadTopUpHistory]);

  const webPaystackConfig = useMemo(() => {
    if (Platform.OS !== "web" || !currentReference || !userEmail) {
      return null;
    }
    return {
      publicKey: paystackPublicKey,
      email: userEmail,
      amount: Math.round(grossTopUpAmount * 100),
      currency: "GHS",
      reference: currentReference,
      subaccount: subaccountCode || null,
      onSuccess: handlePaymentSuccess,
      onClose: handlePaymentClose,
    };
  }, [
    currentReference,
    userEmail,
    grossTopUpAmount,
    paystackPublicKey,
    subaccountCode,
    handlePaymentSuccess,
    handlePaymentClose,
  ]);

  const { initializePayment } = usePaystackPayment(webPaystackConfig);

  useEffect(() => {
    if (
      Platform.OS !== "web" ||
      !webPaymentRequested ||
      !webPaystackConfig ||
      !paystackPublicKey
    ) {
      return;
    }

    setWebPaymentRequested(false);
    initializePayment();
  }, [
    webPaymentRequested,
    webPaystackConfig,
    paystackPublicKey,
    initializePayment,
  ]);

  const fetchUserData = useCallback(async () => {
    try {
      const {
        data: { user },
        error: userError,
      } = await supabase.auth.getUser();
      if (userError || !user) {
        showError("Authentication Error", "Please log in");
        return;
      }
      setUserEmail(user.email);


      // A demoted Super Agent keeps their wallet. `super_agent_wallets` is
      // keyed on `super_agent_id` and its RLS is `super_agent_id =
      // auth.uid()` with NO role term, so the balance is still theirs to read
      // and re-reading it here shows it rather than hiding money they earned.
      //
      // The wallet row is fetched BEFORE the role gate below, because it is
      // what decides whether there is anything to show.
      const { data: wallet, error: walletError } = await supabase
        .from("super_agent_wallets")
        .select("super_agent_id, balance")
        .eq("super_agent_id", user.id)
        .maybeSingle();
      if (walletError) {
        console.error("Super Agent wallet fetch error:", walletError);
      } else if (wallet) {
        setCurrentBalance(wallet.balance || 0);
      }

      // Resolve the funding target from `public.user_profiles`, NOT from
      // `user_metadata`. `user_metadata.role` is writable by the account owner
      // via `auth.updateUser({ data: { role: 'super_agent' } })`, so reading
      // it to decide "whose wallet does this money land in" would let anyone
      // nominate a wallet they have no relationship to. The edge function reads
      // the same table with the same precedence, so this is a display-only
      // mirror of an authority that is enforced server-side either way.
      const { data: profile, error: profileError } = await supabase
        .from("user_profiles")
        .select("role, super_agent_id, full_name, business_name")
        .eq("id", user.id)
        .maybeSingle();
      if (profileError) {
        console.error("Profile fetch error:", profileError);
      }

      const profileRole = String(profile?.role || "").toLowerCase();
      const isSuperAgentRole = profileRole === "super_agent" || profileRole === "superagent";
      const assignedSuperAgentId = profile?.super_agent_id || null;
      const assignedSuperAgentName = profile?.full_name || "";
      // `business_name` lives on the profile too, and is the ONLY source now
      // that `user_metadata` is out of this screen. `handle_new_user()` copies
      // it in from the signup metadata, so this is the same value under RLS
      // rather than one the account owner can rewrite at will via
      // `auth.updateUser()`. Empty when the profile read failed, which the
      // header already tolerates.
      setBusinessName(String(profile?.business_name || ""));

      // `sub_agent` on the AUTHORITATIVE profile is what makes this a sub-agent.
      //
      // This test deliberately does NOT require `assignedSuperAgentId`. An
      // ownerless sub-agent is a real account - migration 20260928_003 repairs
      // only rows with no role in EITHER metadata store, and an admin can
      // assign a role without picking an owner - and they were previously
      // classified as a demoted ex-super-agent, which rendered the Pay button
      // disabled with the label "Top-up unavailable" and no way forward.
      //
      // Letting them reach Pay costs nothing when they have no owner:
      // `verify-wallet-topup` checks `canFundWallet` and returns 403 BEFORE it
      // touches Paystack, so no payment is ever initiated. They get an honest
      // "not assigned to a Super Agent" error rather than a permanently dead
      // button. The owner requirement stays enforced on the server, where it
      // actually protects the money.
      const isSubAgentProfile =
        !isSuperAgentRole &&
        (profileRole === "sub_agent" || profileRole === "subagent");
      const subAgentFundsSuperAgent = isSubAgentProfile;

      if (!isSuperAgentRole) {
        // A NORMAL USER IS REFUSED, and refused FIRST - before the wallet row
        // is even read.
        //
        // A normal user cannot own a wallet: `verify-wallet-topup` rejects their
        // payment outright because they have no super agent for the money to
        // fund, so any `super_agent_wallets` row that exists for them is not
        // theirs to see. The previous code read the row first and only fell
        // through to the generic "Access denied" afterwards, which meant the
        // read still happened and a stray row would have been loaded into state
        // before the redirect.
        //
        // The check is on the AUTHORITATIVE profile role, not `user_metadata`:
        // `user_metadata` is writable by the account owner via
        // `auth.updateUser({ data: { role: 'super_agent' } })`, so gating on it
        // would let a normal user unlock this screen by editing their own
        // metadata.
        if (
          profileRole === "normal_user" ||
          profileRole === "normaluser" ||
          profileRole === "user"
        ) {
          console.warn(
            "[WalletTopUpScreen] Normal user reached the wallet screen; refusing.",
          );
          showError(
            "Access denied",
            "This feature is not available on your account.",
          );
          navigation.goBack();
          return;
        }

        // A SUB-AGENT can fund their super agent's wallet.
        //
        // THIS CHECK MUST COME FIRST.
        // ---------------------
        // Since migrations 008 and 012, EVERY sub-agent has their own
        // `super_agent_wallets` row (008 backfills it at balance 0, and 012
        // seeds it from paid-in history). `super_agent_wallets` is keyed on
        // `super_agent_id` with no role term, so a sub-agent is a row holder
        // exactly like a super agent - which means `retainsWallet` is TRUE for
        // them, and it was being read as "demoted ex-super-agent".
        //
        // That is what made sub-agent top-up impossible: with this order, every
        // sub-agent returned early as READ-ONLY, the Pay button was disabled,
        // and the label read "Top-up unavailable" - the screen for a demoted
        // account that genuinely has no Super Agent to fund. The ownership test
        // is correct about the DATA and was answering the wrong QUESTION: a row
        // is a precondition for funding your own wallet, and a sub-agent's row
        // is a MIRROR, not a former super agent's leftover.
        //
        // Ordering by role rather than by row existence also matches the
        // authority `verify-wallet-topup` enforces: it resolves
        // `identity.superAgentId` from `user_profiles` and credits that owner.
        if (subAgentFundsSuperAgent) {
          setIsSuperAgentUser(false);
          setHistoryUserId(user.id);
          setFundsSuperAgent(true);
          // With no owner there is nobody to name, so the name falls back to a
          // generic phrase rather than claiming a Super Agent exists. The
          // confirmation copy below is guarded on `superAgentName`, so leaving
          // it empty keeps the "credited to <name>'s wallet" line off screen
          // instead of printing a lie.
          setSuperAgentName(assignedSuperAgentName || "");
          return;
        }

        // A demoted ex-super-agent is different: they have no super agent to
        // fund (the ownership key is cleared on demotion), so funding would
        // have no destination. They keep the read-only balance view - which is
        // correct for them precisely BECAUSE they hold a row with no owner to
        // fund, and the check above has already ruled out the sub-agent case.
        // `retainsWallet` takes the account ID, not the auth user - it compares
        // it against the wallet row's `super_agent_id`. Passing the user object
        // used to work because the old signature read `user.id`; the parameter
        // is now the id directly, so passing the object would compare
        // "[object Object]" and always return false, silently re-enabling the
        // wallet for every demoted account.
        if (retainsWallet(user.id, wallet)) {
          setIsSuperAgentUser(false);
          setHistoryUserId(user.id);
          setIsFormerSuperAgent(true);
          return;
        }

        showError(
          "Access denied",
          "Only Super Agents can fund an operational wallet.",
        );
        navigation.goBack();
        return;
      }
      setIsSuperAgentUser(true);
      setHistoryUserId(user.id);

      // Resolve the super agent's Paystack subaccount so wallet top-ups can be
      // routed to the Super Agent settlement account.
      // The super agent's business name lives on super_agent_paystack.business_name.
      //
      // A SUPER AGENT has no owner - `admin-users` writes `super_agent_id =
      // null` for that role and the wallet being funded is their own - so the id
      // is the user themselves rather than a value read out of metadata. The
      // previous read of `user_metadata.super_agent_id` was also wrong here
      // beyond the trust issue: that key is only ever populated for a SUB-AGENT
      // (migration 20260928_001 mirrors it for super agents, but
      // `setUserRole` nulls it for them), so a super agent topped themselves up
      // and silently got no settlement subaccount at all.
      try {
        const { data: subaccountRow } = await supabase
          .from("super_agent_paystack")
          .select("subaccount_code, is_active, business_name")
          .eq("super_agent_id", user.id)
          .maybeSingle();
        if (subaccountRow?.is_active && subaccountRow.subaccount_code) {
          setSubaccountCode(subaccountRow.subaccount_code);
          // Prefer the super agent's business name from the subaccount row so
          // the Paystack page shows who the payment is going to.
          if (subaccountRow.business_name) {
            setSuperAgentName(subaccountRow.business_name);
          }
        }
      } catch (subaccountError) {
        console.warn(
          "Could not resolve super-agent subaccount:",
          subaccountError,
        );
      }
    } catch (error) {
      console.error("Fetch user data err:", error);
    }
  }, [showError]);

  useEffect(() => {
    // Created asynchronously, so it lives in a ref cleanup can reach. A
    // closure variable is still null if the effect is torn down during the
    // awaits, which leaks the channel and lets the next run collide with it.
    const walletChannelRef = { current: null };
    const setupWalletRealtime = async () => {
      try {
        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (user) {
          walletChannelRef.current = supabase
            .channel(uniqueTopic("super_agent_wallet_balance_realtime"))
            .on(
              "postgres_changes",
              {
                event: "UPDATE",
                schema: "public",
                table: "super_agent_wallets",
                filter: `super_agent_id=eq.${user.id}`,
              },
              (payload) => {
                setCurrentBalance(payload.new.balance || 0);
              },
            )
            .subscribe();
        }
      } catch (error) {
        console.error("Setup realtime err:", error);
      }
    };
    fetchUserData();
    setupWalletRealtime();
    return () => {
      removeChannelSafe(walletChannelRef.current);
    };
  }, [fetchUserData]);

  const handleAmountSelect = (val) => {
    setAmount(val.toString());
  };

  const handleTopUp = async () => {
    if (!gateways.paystack) return;
    const numericAmount = parseFloat(amount);
    if (!amount || Number.isNaN(numericAmount)) {
      showError("Invalid Amount", "Please enter a valid amount");
      return;
    }
    if (numericAmount < MIN_AMOUNT) {
      showError("Invalid Amount", `Minimum top-up is Ghc ${MIN_AMOUNT}`);
      return;
    }
    if (numericAmount > MAX_AMOUNT) {
      showError(
        "Invalid Amount",
        `Maximum top-up is Ghc ${MAX_AMOUNT.toLocaleString()}`,
      );
      return;
    }
    setLoading(true);
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) {
        showError("Authentication Error", "Please log in");
        setLoading(false);
        return;
      }

      const chargeFee = getTransactionChargeAmount(
        numericAmount,
        paymentChargeSettings.walletTopUpPercent,
      );
      const grossAmount = Number((numericAmount + chargeFee).toFixed(2));

      const reference = `wt_${IS_TEST_ENV ? "test" : "live"}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

      const { error: insertError } = await supabase
        .from("wallet_topups")
        .insert({
          agent_id: user.id,
          amount: numericAmount,
          reference,
          status: "pending",
        });

      if (insertError) {
        console.error("Failed to create wallet_topups row:", insertError);
        showError("Error", "Failed to create payment reference");
        setLoading(false);
        return;
      }

      setCurrentReference(reference);
      setGrossTopUpAmount(grossAmount);
      paymentCompletedRef.current = false;
      setPaymentCompleted(false);
      if (Platform.OS === "web") {
        setWebPaymentRequested(true);
      } else {
        setPaystackModalVisible(true);
      }
    } catch (error) {
      console.error("Top-up error:", error);
      showError("Error", "Please try again");
    }
    setLoading(false);
  };

  const topUpPreview = useMemo(() => {
    const creditAmount = Number.parseFloat(amount);
    if (!Number.isFinite(creditAmount) || creditAmount <= 0) return null;
    const fee = getTransactionChargeAmount(
      creditAmount,
      paymentChargeSettings.walletTopUpPercent,
    );
    return {
      credit: creditAmount,
      fee,
      total: Number((creditAmount + fee).toFixed(2)),
    };
  }, [amount, paymentChargeSettings.walletTopUpPercent]);

  return (
    <ThemedScreen>
      <View style={styles.safeArea}>
        <KeyboardAwareScrollView dataSet={{ desktopPage: "split" }}
          style={styles.content}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: dockPadding }]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          onScroll={handleHistoryScroll}
          scrollEventThrottle={32}
        >
          <View dataSet={{ desktopSpan: "true" }} style={styles.header}>
            <TouchableOpacity
              style={styles.backButton}
              onPress={() => navigation.goBack()}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel="Go back"
            >
              <Ionicons name="arrow-back" size={20} color={c.textPrimary} />
            </TouchableOpacity>
            <View style={styles.headerText}>
              <Text style={styles.eyebrow}>WALLET</Text>
              <Text style={styles.title}>
                {isFormerSuperAgent
                  ? "Your balance"
                  : isSuperAgentUser
                    ? "Super Agent wallet"
                    : "Add money"}
              </Text>
              <Text style={styles.subtitle}>
                {isFormerSuperAgent
                  ? "Your previous wallet balance is available to view."
                  : fundsSuperAgent
                    ? "Fund your available balance and keep serving customers."
                    : "Top up your operational balance securely."}
              </Text>
            </View>
          </View>

          <View style={styles.balanceCard}>
            <View style={styles.balanceTopRow}>
              <View>
                <Text style={styles.balanceLabel}>
                  {fundsSuperAgent ? "YOUR AVAILABLE BALANCE" : "CURRENT BALANCE"}
                </Text>
                <Text style={styles.balanceAmount}>
                  Ghc {currentBalance.toFixed(2)}
                </Text>
              </View>
              <View style={styles.walletGlyph}>
                <Ionicons name="wallet-outline" size={24} color={c.mint} />
              </View>
            </View>
            <View style={styles.balanceDivider} />
            <View style={styles.balanceFoot}>
              <Ionicons
                name={isFormerSuperAgent ? "eye-outline" : "flash-outline"}
                size={15}
                color={c.mint}
              />
              <Text style={styles.balanceHint}>
                {isFormerSuperAgent
                  ? "Read-only balance"
                  : fundsSuperAgent
                    ? "Your top-ups increase this balance. Orders spend from it; it is not withdrawable."
                    : "Available for your operational orders"}
              </Text>
            </View>
          </View>

          <View style={styles.topUpCard}>
            <View style={styles.sectionHeading}>
              <View style={styles.stepBadge}>
                <Text style={styles.stepBadgeText}>01</Text>
              </View>
              <View style={styles.sectionHeadingCopy}>
                <Text style={styles.sectionTitle}>Choose an amount</Text>
                <Text style={styles.sectionCaption}>
                  Select a quick amount or enter your own
                </Text>
              </View>
            </View>

            <View dataSet={{ desktopLayout: "cards" }} style={styles.amountGrid}>
              {predefinedAmounts.map((preset) => (
                <TouchableOpacity
                  key={preset}
                  style={[
                    styles.amountChip,
                    amount === preset.toString() && styles.amountChipSelected,
                  ]}
                  onPress={() => handleAmountSelect(preset)}
                  activeOpacity={0.7}
                >
                  <Text
                    style={[
                      styles.amountChipText,
                      amount === preset.toString() &&
                        styles.amountChipTextSelected,
                    ]}
                  >
                    {preset === 1000 ? "Ghc 1,000" : `Ghc ${preset}`}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={styles.inputLabel}>Custom amount</Text>
            <View style={styles.inputWrapper}>
              <View style={styles.currencyPrefix}>
                <Text style={styles.currencyText}>Ghc</Text>
              </View>
              <TextInput
                style={styles.input}
                placeholder="0.00"
                value={amount}
                onChangeText={setAmount}
                keyboardType="numeric"
                placeholderTextColor={c.textMuted}
                editable={!isFormerSuperAgent}
                accessibilityLabel="Top-up amount in Ghana cedis"
              />
            </View>

            <View style={styles.limitInfo}>
              <Text style={styles.limitText}>
                {showTelcoPay
                  ? gateways.paystack ? `Minimum · Mysti Pay GHS 1 · Paystack GHS ${MIN_AMOUNT}` : "Minimum GHS 1"
                  : gateways.paystack ? `Minimum GHS ${MIN_AMOUNT}` : gateways.message}
              </Text>
              <View style={styles.limitDot} />
              <Text style={styles.limitText}>Maximum Ghc 5,000</Text>
            </View>

            {topUpPreview ? (
              <View style={styles.paymentSummary}>
                <View style={styles.summaryHeading}>
                  <Ionicons
                    name="receipt-outline"
                    size={16}
                    color={c.textSecondary}
                  />
                  <Text style={styles.summaryTitle}>Payment summary</Text>
                </View>
                <View style={styles.summaryRow}>
                  <Text style={styles.summaryLabel}>Added to wallet</Text>
                  <Text style={styles.summaryValue}>
                    Ghc {topUpPreview.credit.toFixed(2)}
                  </Text>
                </View>
                <View style={styles.summaryRow}>
                  <Text style={styles.summaryLabel}>
                    Payment fee ({paymentChargeSettings.walletTopUpPercent}%)
                  </Text>
                  <Text style={styles.summaryValue}>
                    Ghc {topUpPreview.fee.toFixed(2)}
                  </Text>
                </View>
                <View style={styles.summaryDivider} />
                <View style={styles.summaryRow}>
                  <Text style={styles.totalLabel}>You pay</Text>
                  <Text style={styles.totalValue}>
                    Ghc {topUpPreview.total.toFixed(2)}
                  </Text>
                </View>
              </View>
            ) : null}

            {showTelcoPay && (
              <TelcoCheckout input={{ kind: "wallet", amount }}
                onSuccess={() => { fetchUserData(); loadTopUpHistory(true); setAmount(""); }} />
            )}
            {gateways.paystack && <>
            <TouchableOpacity
              style={[
                styles.payButton,
                (isFormerSuperAgent || !amount) && styles.payButtonDisabled,
              ]}
              onPress={handleTopUp}
              // A former super agent is READ ONLY. Disabling the button is the
              // honest affordance: `verify-payment` would refuse the resulting
              // order anyway, because the wallet-spend path is gated on
              // `identity.role === "super_agent"`.
              disabled={isFormerSuperAgent || !amount || loading}
              activeOpacity={0.8}
            >
              {loading ? (
                <Text style={styles.payButtonText}>Processing...</Text>
              ) : (
                <Text
                  style={[
                    styles.payButtonText,
                    (isFormerSuperAgent || !amount) &&
                      styles.payButtonTextDisabled,
                  ]}
                >
                  {isFormerSuperAgent
                    ? "Top-up unavailable"
                    : fundsSuperAgent
                      ? "Fund wallet"
                      : "Pay with Paystack"}
                  {!loading && !isFormerSuperAgent ? (
                    <Ionicons
                      name="arrow-forward"
                      size={17}
                      color={c.onAccent}
                    />
                  ) : null}
                </Text>
              )}
            </TouchableOpacity>
            <View dataSet={{ desktopSpan: "true" }} style={styles.secureNote}>
              <Ionicons name="lock-closed-outline" size={13} color={c.textMuted} />
              <Text style={styles.secureNoteText}>
                Secure payment powered by Paystack
              </Text>
            </View>
            </>}
            {fundsSuperAgent && (
              <Text dataSet={{ desktopSpan: "true" }} style={styles.fundingNote}>
                {superAgentName ? (
                  <>
                    The amount you pay is credited to {superAgentName}'s wallet
                    as their real
                  </>
                ) : (
                  <>
                    The amount you pay is credited to your Super Agent's wallet
                    as their real
                  </>
                )}
                money, and raises your available balance by the same figure. The
                1.95% charge applies to this top-up only — orders placed from
                your balance are not charged again.
              </Text>
            )}
          </View>
          {historyUserId && (
            <View dataSet={{ desktopSpan: "true" }} style={styles.topUpHistory}>
              <Text accessibilityRole="header" style={styles.sectionTitle}>Top-up history</Text>
              {topUps.map((topUp) => {
                const status = String(topUp.status || "").toLowerCase();
                const [label, color] = topUpStatuses[status] ?? ["Unknown", "textMuted"];
                return (
                  <View key={topUp.id} style={styles.historyRow}>
                    <View style={styles.historyRowHeader}>
                      <View style={styles.historyRowDetails}>
                        <Text style={styles.historyAmount}>Ghc {Number(topUp.amount).toFixed(2)}</Text>
                        {topUp.isSubAgentTransaction && <Text style={styles.sectionCaption}>{topUp.subAgentName}</Text>}
                        <Text style={styles.sectionCaption}>
                          {topUpDate.format(new Date(topUp.created_at))}
                        </Text>
                      </View>
                      <Text style={[styles.historyStatus, { color: c[color] }]}>{label}</Text>
                    </View>
                    {topUp.reference && (
                      <Text selectable style={styles.sectionCaption}>{topUp.reference}</Text>
                    )}
                    {topUp.agent_id === historyUserId && topUp.reference &&
                      status === "pending" && (
                        <PaymentRecoveryAction
                          reference={topUp.reference}
                          kind="topup"
                          onFailed={() => {
                            setTopUps((current) => current.map((row) =>
                              row.id === topUp.id ? { ...row, status: "failed" } : row));
                            loadTopUpHistory(true);
                          }}
                          onComplete={() => {
                            loadTopUpHistory(true);
                            fetchUserData();
                          }}
                        />
                      )}
                  </View>
                );
              })}
              {historyLoading && <ActivityIndicator color={c.mint} />}
              {historyError && (
                <TouchableOpacity accessibilityRole="button" style={styles.historyRetry}
                  onPress={() => loadTopUpHistory(historyError.reset)}>
                  <Text style={styles.historyStatus}>Couldn’t load top-ups. Tap to retry.</Text>
                </TouchableOpacity>
              )}
              {!historyLoading && !historyError && topUps.length === 0 && (
                <Text style={styles.sectionCaption}>No wallet top-ups yet.</Text>
              )}
            </View>
          )}
        </KeyboardAwareScrollView>
        {Platform.OS !== "web" && (
          <Modal
            visible={paystackModalVisible}
            transparent
            animationType="slide"
            onRequestClose={handlePaymentClose}
          >
            <View style={styles.modalOverlay}>
              <View style={styles.modalContent}>
                <View style={styles.modalHeader}>
                  <Text style={styles.modalTitle}>Complete Payment</Text>
                  <TouchableOpacity
                    onPress={handlePaymentClose}
                    style={styles.closeButton}
                  >
                    <Ionicons name="close" size={24} color={c.textMuted} />
                  </TouchableOpacity>
                </View>
                <View style={styles.webviewContainer}>
                  {paystackKeyError && (
                    <View style={styles.webviewError}>
                      <Ionicons
                        name="alert-circle-outline"
                        size={48}
                        color={c.rose}
                      />
                      <Text style={styles.webviewErrorText}>
                        Payment configuration not available
                      </Text>
                      <Text style={styles.webviewErrorSubtext}>
                        Paystack public key could not be loaded. Ensure Paystack
                        secrets are configured on the server.
                      </Text>
                    </View>
                  )}
                  {currentReference && userEmail && amount && (
                    <WebView
                      source={{
                        html: generatePaystackHTML(
                          grossTopUpAmount || parseFloat(amount),
                          userEmail,
                          currentReference,
                          subaccountCode,
                          // Show the super agent (recipient of the payment) when
                          // a subaccount is resolved; otherwise fall back to the
                          // current user's business name.
                          subaccountCode && superAgentName
                            ? superAgentName
                            : businessName,
                          subaccountCode && superAgentName
                            ? "Super Agent"
                            : "Business",
                          paystackPublicKey,
                          c,
                        ),
                      }}
                      javaScriptEnabled
                      domStorageEnabled
                      userAgent="Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.106 Mobile Safari/537.36"
                      scalesPageToFit
                      thirdPartyCookiesEnabled
                      sharedCookiesEnabled
                      mixedContentMode="always"
                      setSupportMultipleWindows={false}
                      startInLoadingState
                      originWhitelist={["*"]}
                      onMessage={(event) => {
                        try {
                          const m = JSON.parse(event.nativeEvent.data);
                          if (m.type === "success")
                            handlePaymentSuccess(m.data);
                          else if (m.type === "cancel") handlePaymentClose();
                          else if (m.type === "error") {
                            console.error("Paystack WebView error:", m.message);
                            showError(
                              "Payment Error",
                              m.message ||
                                "Could not initialize Paystack payment.",
                            );
                          }
                        } catch (e) {
                          console.error("Webview msg err:", e);
                        }
                      }}
                      onError={(syntheticEvent) => {
                        console.error(
                          "WebView error:",
                          syntheticEvent.nativeEvent,
                        );
                        showError(
                          "Payment Error",
                          "Could not load payment page. Please try again.",
                        );
                        handlePaymentClose();
                      }}
                      onHttpError={(syntheticEvent) => {
                        console.error(
                          "WebView HTTP error:",
                          syntheticEvent.nativeEvent,
                        );
                      }}
                      renderError={(errorName) => (
                        <View style={styles.webviewError}>
                          <Ionicons
                            name="alert-circle-outline"
                            size={48}
                            color={c.rose}
                          />
                          <Text style={styles.webviewErrorText}>
                            Failed to load payment page
                          </Text>
                          <Text style={styles.webviewErrorSubtext}>
                            {errorName}
                          </Text>
                        </View>
                      )}
                      style={styles.webview}
                    />
                  )}
                </View>
              </View>
            </View>
          </Modal>
        )}
      </View>
    </ThemedScreen>
  );
}

// Layered on the shared kit. Screen-specific parts are the balance card, the
// top-up flow, the payment summary and the Paystack sheet modal.
const useWalletTopUpStyles = (c, topInset = 0) => {
  const base = themedStyles(c);
  return StyleSheet.create({
    ...base,
    topUpHistory: { marginTop: 12, gap: 10 },
    historyRow: {
      padding: 14, gap: 6, borderWidth: 1, borderColor: c.hairline,
      borderRadius: 14, backgroundColor: c.surface,
    },
    historyRowHeader: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
    historyRowDetails: { flex: 1, gap: 3 },
    historyAmount: { color: c.textPrimary, fontFamily: fonts.bodyBold, fontSize: 16 },
    historyStatus: { color: c.mint, fontFamily: fonts.bodyBold, fontSize: 13 },
    historyRetry: { minHeight: 44, justifyContent: "center" },
    safeArea: { flex: 1 },
    content: { flex: 1 },
    scrollContent: {
      paddingHorizontal: 20,
      paddingTop: 16 + topInset,
    },

    header: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 14,
      paddingBottom: 22,
    },
    backButton: {
      width: 44,
      height: 44,
      borderRadius: 15,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
      justifyContent: "center",
      alignItems: "center",
    },
    headerText: { flex: 1, paddingTop: 1 },
    eyebrow: {
      fontFamily: fonts.bodyBold,
      fontSize: 10,
      color: c.mint,
      letterSpacing: 1.8,
      marginBottom: 5,
    },
    title: {
      fontFamily: fonts.display,
      fontSize: 27,
      lineHeight: 33,
      color: c.textPrimary,
    },
    subtitle: {
      fontFamily: fonts.body,
      fontSize: 13,
      lineHeight: 19,
      color: c.textSecondary,
      marginTop: 5,
    },
    balanceCard: {
      marginBottom: 18,
      padding: 20,
      borderRadius: 24,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairlineStrong,
      overflow: "hidden",
    },
    balanceTopRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
    },
    balanceLabel: {
      fontFamily: fonts.bodySemi,
      fontSize: 10,
      color: c.textMuted,
      letterSpacing: 1.4,
      marginBottom: 8,
    },
    balanceAmount: {
      fontFamily: fonts.display,
      fontSize: 34,
      lineHeight: 41,
      color: c.textPrimary,
    },
    walletGlyph: {
      width: 48,
      height: 48,
      borderRadius: 16,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: `${c.mint}18`,
      borderWidth: 1,
      borderColor: `${c.mint}30`,
    },
    balanceDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: c.hairline,
      marginTop: 17,
      marginBottom: 12,
    },
    balanceFoot: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    balanceHint: {
      fontFamily: fonts.body,
      flex: 1,
      fontSize: 11,
      lineHeight: 16,
      color: c.textSecondary,
    },
    topUpCard: {
      padding: 18,
      borderRadius: 24,
      backgroundColor: c.canvasRaised,
      borderWidth: 1,
      borderColor: c.hairline,
    },
    sectionHeading: {
      flexDirection: "row",
      alignItems: "center",
      gap: 11,
      marginBottom: 18,
    },
    stepBadge: {
      width: 34,
      height: 34,
      borderRadius: 12,
      backgroundColor: `${c.mint}18`,
      alignItems: "center",
      justifyContent: "center",
    },
    stepBadgeText: {
      fontFamily: fonts.bodyBold,
      fontSize: 11,
      color: c.mint,
    },
    sectionHeadingCopy: { flex: 1 },
    sectionTitle: {
      fontFamily: fonts.display,
      fontSize: 18,
      color: c.textPrimary,
    },
    sectionCaption: {
      fontFamily: fonts.body,
      fontSize: 11,
      color: c.textMuted,
      marginTop: 3,
    },
    amountGrid: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "space-between",
      rowGap: 9,
      marginBottom: 18,
    },
    amountChip: {
      width: "31.5%",
      minHeight: 43,
      paddingHorizontal: 8,
      paddingVertical: 10,
      borderRadius: 14,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
      alignItems: "center",
      justifyContent: "center",
    },
    amountChipSelected: {
      backgroundColor: `${c.mint}16`,
      borderColor: c.mint,
    },
    amountChipText: {
      fontFamily: fonts.bodySemi,
      fontSize: 12,
      color: c.textSecondary,
    },
    amountChipTextSelected: { fontFamily: fonts.bodyBold, color: c.mint },
    inputLabel: {
      fontFamily: fonts.bodySemi,
      fontSize: 11,
      color: c.textSecondary,
      marginBottom: 8,
    },
    inputWrapper: {
      flexDirection: "row",
      alignItems: "center",
      minHeight: 60,
      backgroundColor: c.surface,
      borderRadius: 16,
      borderWidth: 1.5,
      borderColor: c.hairlineStrong,
      marginBottom: 10,
    },
    currencyPrefix: {
      paddingLeft: 16,
      paddingRight: 10,
    },
    currencyText: {
      fontFamily: fonts.bodyBold,
      fontSize: 15,
      color: c.mint,
    },
    input: {
      flex: 1,
      paddingHorizontal: 8,
      paddingVertical: 15,
      fontFamily: fonts.display,
      fontSize: 23,
      color: c.textPrimary,
    },
    limitInfo: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      marginBottom: 18,
      paddingHorizontal: 2,
    },
    limitText: {
      fontFamily: fonts.body,
      fontSize: 10,
      color: c.textMuted,
    },
    limitDot: {
      width: 3,
      height: 3,
      borderRadius: 2,
      backgroundColor: c.textMuted,
      marginHorizontal: 8,
    },
    paymentSummary: {
      padding: 14,
      marginBottom: 16,
      borderRadius: 16,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.hairline,
    },
    summaryHeading: {
      flexDirection: "row",
      alignItems: "center",
      gap: 7,
      marginBottom: 11,
    },
    summaryTitle: {
      fontFamily: fonts.bodySemi,
      fontSize: 11,
      color: c.textSecondary,
    },
    summaryRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingVertical: 4,
    },
    summaryLabel: {
      fontFamily: fonts.body,
      fontSize: 11,
      color: c.textMuted,
    },
    summaryValue: {
      fontFamily: fonts.bodySemi,
      fontSize: 11,
      color: c.textSecondary,
    },
    summaryDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: c.hairline,
      marginVertical: 8,
    },
    totalLabel: {
      fontFamily: fonts.bodyBold,
      fontSize: 12,
      color: c.textPrimary,
    },
    totalValue: {
      fontFamily: fonts.bodyBold,
      fontSize: 14,
      color: c.mint,
    },
    payButton: {
      backgroundColor: c.mint,
      minHeight: 54,
      paddingHorizontal: 18,
      borderRadius: 16,
      alignItems: "center",
      justifyContent: "center",
      flexDirection: "row",
      gap: 9,
    },
    payButtonDisabled: { backgroundColor: c.surfaceHover },
    payButtonText: {
      fontFamily: fonts.bodyBold,
      fontSize: 14,
      color: c.onAccent,
    },
    payButtonTextDisabled: { color: c.textMuted },
    secureNote: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
      paddingTop: 13,
    },
    secureNoteText: {
      fontFamily: fonts.body,
      fontSize: 10,
      color: c.textMuted,
    },
    fundingNote: {
      fontFamily: fonts.body,
      fontSize: 11,
      lineHeight: 17,
      color: c.textSecondary,
      marginTop: 14,
      padding: 12,
      borderRadius: 13,
      backgroundColor: `${c.sky}10`,
    },
    // Paystack sheet
    modalOverlay: {
      flex: 1,
      backgroundColor: c.menuBackdrop,
      justifyContent: "flex-end",
    },
    modalContent: {
      backgroundColor: c.canvasRaised,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      maxHeight: "85%",
      borderTopWidth: 1,
      borderColor: c.hairline,
    },
    modalHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      paddingHorizontal: 20,
      paddingTop: 20,
      paddingBottom: 16,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.hairline,
    },
    modalTitle: {
      fontFamily: fonts.display,
      fontSize: 18,
      color: c.textPrimary,
    },
    closeButton: { padding: 4 },
    webviewContainer: { height: 600 },
    webview: { backgroundColor: c.canvas },
    webviewError: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      padding: 20,
    },
    webviewErrorText: {
      fontFamily: fonts.bodyBold,
      fontSize: 16,
      color: c.textPrimary,
      marginTop: 12,
    },
    webviewErrorSubtext: {
      fontFamily: fonts.body,
      fontSize: 13,
      color: c.textMuted,
      marginTop: 4,
      textAlign: "center",
    },
  });
};
