import React, { useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Keyboard,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { Ionicons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../contexts/ThemeContext";
import { fonts } from "./theme";
import { useTelcoPay } from "../hooks/useTelcoPay";
import { IS_TEST_ENV } from "../lib/env";

const carriers = [
  { id: "mtn", label: "MTN", logo: require("../../assets/mtn.jpg") },
  {
    id: "telecel",
    label: "Telecel",
    logo: require("../../assets/telecel.jpg"),
  },
  { id: "at", label: "AT", logo: require("../../assets/airteltigo.jpg") },
];
const phone = (v) => String(v).replace(/^(\d{3})(\d{3})(\d{4})$/, "$1 $2 $3");

export default function TelcoCheckout({ input, onSuccess }) {
  const { c } = useTheme();
  const { bottom, top } = useSafeAreaInsets();
  const wide = useWindowDimensions().width >= 600;
  const [open, show] = useState(false);
  const [account, setAccount] = useState("");
  const [network, setNetwork] = useState("mtn");
  const [focus, setFocus] = useState(null);
  const [dismissId, setDismissId] = useState(null);
  const numberField = useRef(null);
  const form = useRef(null);
  const fieldPositions = useRef({});
  const reveal = (id) => {
    const y = fieldPositions.current[id];
    if (y != null) form.current?.scrollTo({ y: Math.max(0, y - 12), animated: true });
  };
  const {
    ticket: t,
    delayed,
    name,
    setName,
    appName,
    useAppName,
    previous,
    stopWaiting,
    busy,
    error,
    run,
  } = useTelcoPay(input.kind, onSuccess, open);
  const stage = t?.status;
  const pending = stage === "pending";
  const review = stage === "review";
  const sending = stage === "sending";
  const success = stage === "successful";
  const terminal = t && !pending && !review && !sending;
  const sandbox = t?.sandbox ?? IS_TEST_ENV;
  const carrier = carriers.find((item) => item.id === t?.network);
  const close = () => {
    Keyboard.dismiss();
    setDismissId(null);
    if (pending) {
      stopWaiting();
      setAccount("");
      setNetwork("mtn");
    }
    show(false);
  };
  const color =
    terminal && !success ? c.rose : pending || sending ? c.amber : c.mint;
  const title =
    {
      review: "Review payment",
      sending: busy ? "Sending request" : "Request unconfirmed",
      pending: error
        ? "Status check paused"
        : delayed
          ? "No final response yet"
          : "Awaiting confirmation",
      successful: "Payment successful",
      failed:
        {
          cancelled: "Payment cancelled",
          declined: "Payment declined",
          expired: "Payment expired",
        }[t?.failureReason] || "Payment failed",
      expired: "Review expired",
      reversed: "Payment reversed",
    }[stage] || "Mobile money";
  const action = !t
    ? "Review payment"
    : review
      ? sandbox
        ? "Start sandbox payment"
        : "Request MoMo prompt"
      : sending
        ? "Retry same request"
        : pending
          ? "Check status"
          : "Done";
  function submit() {
    if (busy) return;
    if (!t) {
      Keyboard.dismiss();
      return run("prepare", { ...input, account, name: name.trim(), network });
    }
    if (pending) return run("status");
    if (review || sending) return run("confirm");
    run("reset");
    close();
  }
  const field = (id, label, icon, props) => (
    <View style={s.group} onLayout={({ nativeEvent }) => {
      fieldPositions.current[id] = nativeEvent.layout.y;
    }}>
      <View style={[s.row, { flexWrap: "wrap", alignItems: "center" }]}>
        <Text style={[s.label, { color: c.textPrimary }]}>{label}</Text>
        {id === "name" && !!appName && (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            hitSlop={8}
            onPress={useAppName}
          >
            <Text style={[s.label, { color: c.mint }]}>Use my app name</Text>
          </Pressable>
        )}
      </View>
      <View
        style={[
          s.input,
          {
            backgroundColor: c.canvas,
            borderColor: focus === id ? c.mint : c.hairlineStrong,
          },
        ]}
      >
        <Ionicons
          name={icon}
          size={19}
          color={focus === id ? c.mint : c.textSecondary}
        />
        <TextInput
          accessibilityLabel={label}
          style={[s.textInput, { color: c.textPrimary }]}
          placeholderTextColor={c.textMuted}
          onFocus={() => { setFocus(id); reveal(id); }}
          onBlur={() => setFocus(null)}
          editable={!busy}
          {...props}
        />
      </View>
    </View>
  );
  const row = (label, value) => (
    <View style={s.row}>
      <Text style={[s.body, { color: c.textSecondary }]}>{label}</Text>
      <Text selectable style={[s.value, { color: c.textPrimary }]}>
        {value}
      </Text>
    </View>
  );
  const hint = pending
    ? error
      ? "Keep this reference and check the same payment again."
      : delayed
        ? "Mysti Pay still reports this request as pending. If you cancelled on your phone, you can stop waiting and check later. Avoid paying twice."
        : sandbox
          ? "Checking the sandbox result. A phone prompt may not appear."
          : "Approve the prompt on your phone. We’ll check automatically."
    : sending
      ? "Retry only this request to avoid a duplicate payment."
      : stage === "expired"
        ? "Start a new review to confirm the total."
        : stage === "failed"
          ? "The payment didn’t go through. You can close this receipt and try again."
          : null;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          Keyboard.dismiss();
          show(true);
          if (pending) run("status");
        }}
        style={({ pressed }) => [
          s.launch,
          {
            backgroundColor: c.surface,
            borderColor: c.hairlineStrong,
            opacity: pressed ? 0.75 : 1,
          },
        ]}
      >
        <Ionicons name="phone-portrait-outline" size={20} color={c.mint} />
        <Text style={[s.label, { flex: 1, color: c.textPrimary }]}>
          {pending ? "Check pending payment" : "Mysti Pay · Mobile money"}
        </Text>
        <Ionicons name="chevron-forward" size={18} color={c.mint} />
      </Pressable>
      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={close}
        statusBarTranslucent
      >
        <KeyboardAvoidingView
          behavior="padding"
          automaticOffset
          style={s.backdrop}
        >
          <Pressable
            accessible={false}
            onPress={close}
            style={StyleSheet.absoluteFill}
          />
          <View pointerEvents="box-none" style={{
            flex: 1,
            width: "100%",
            alignItems: "center",
            justifyContent: wide ? "center" : "flex-end",
            paddingTop: top + 12,
          }}>
          <View
            accessibilityViewIsModal
            style={[
              s.sheet,
              { backgroundColor: c.canvasRaised },
              wide && { borderRadius: 26 },
            ]}
          >
            <View style={[s.header, { borderBottomColor: c.hairline }]}>
              <Ionicons name="wallet-outline" color={c.mint} size={23} />
              <Text style={[s.brand, { color: c.textPrimary }]}>Mysti Pay</Text>
              {sandbox && (
                <Text
                  style={[
                    s.badge,
                    { color: c.amber, backgroundColor: c.amber + "1A" },
                  ]}
                >
                  SANDBOX
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close Mysti Pay"
                hitSlop={6}
                onPress={close}
                style={[s.close, { backgroundColor: c.surfaceHover }]}
              >
                <Ionicons name="close" color={c.textPrimary} size={21} />
              </Pressable>
            </View>
            <ScrollView
              ref={form}
              onLayout={() => { if (focus) reveal(focus); }}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              style={{ flexShrink: 1 }}
              contentContainerStyle={[
                s.content,
                { paddingBottom: wide ? 24 : Math.max(bottom + 12, 22) },
              ]}
            >
              <View style={s.group}>
                <View style={s.heading}>
                  {t && !review && (
                    <Ionicons
                      size={26}
                      color={color}
                      name={
                        success
                          ? "checkmark-circle"
                          : terminal
                            ? "alert-circle"
                            : "time-outline"
                      }
                    />
                  )}
                  <Text
                    accessibilityRole="header"
                    accessibilityLiveRegion="polite"
                    style={[s.title, { color: c.textPrimary }]}
                  >
                    {title}
                  </Text>
                </View>
                {!t && (
                  <Text style={[s.body, { color: c.textSecondary }]}>
                    {input.kind === "wallet" && Number(input.amount) > 0
                      ? "Wallet top-up · GHS " +
                        Number(input.amount).toFixed(2) +
                        " before fees"
                      : input.kind === "data" && input.phone
                        ? "Data bundle for " + phone(input.phone)
                        : "Enter the details of the wallet you’re paying from."}
                  </Text>
                )}
                {hint && (
                  <Text style={[s.body, { color: c.textSecondary }]}>
                    {hint}
                  </Text>
                )}
              </View>
              {!t ? (
                <>
                  {previous.length > 0 && (
                    <View
                      style={[
                        s.group,
                        {
                          backgroundColor: c.surfaceHover,
                          padding: 12,
                          borderRadius: 14,
                        },
                      ]}
                    >
                      <Text style={[s.label, { color: c.amber }]}>
                        Earlier payments awaiting confirmation
                      </Text>
                      {previous.map((item) => (
                        <View
                          key={item.id}
                          style={{
                            borderTopColor: c.hairlineStrong,
                            borderTopWidth: 1,
                            paddingTop: 10,
                            gap: 6,
                          }}
                        >
                          <View>
                            <Text style={[s.label, { color: c.textPrimary }]}>
                              GHS {item.amount.toFixed(2)} ·{" "}
                              {phone(item.account)}
                            </Text>
                            <Text
                              selectable
                              style={[s.caption, { color: c.textSecondary }]}
                            >
                              {item.reference || item.id}
                            </Text>
                          </View>
                          {dismissId === item.id && (
                            <Text
                              accessibilityRole="alert"
                              style={[s.body, { color: c.textPrimary }]}
                            >
                              Remove this payment from this device? This won’t
                              cancel the MoMo request. Decline the prompt on
                              your phone to avoid paying.
                            </Text>
                          )}
                          <View style={[s.row, { flexWrap: "wrap" }]}>
                            <Pressable
                              accessibilityRole="button"
                              disabled={busy}
                              style={s.edit}
                              onPress={() => {
                                setDismissId(null);
                                if (dismissId !== item.id) run("status", item);
                              }}
                            >
                              <Text style={[s.label, { color: c.mint }]}>
                                {dismissId === item.id
                                  ? "Keep payment"
                                  : "Check status"}
                              </Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              disabled={busy}
                              style={s.edit}
                              onPress={() => {
                                if (dismissId !== item.id)
                                  return setDismissId(item.id);
                                setDismissId(null);
                                run("dismiss", item);
                              }}
                            >
                              <Text style={[s.label, { color: c.rose }]}>
                                {dismissId === item.id
                                  ? "Remove from list"
                                  : "Dismiss"}
                              </Text>
                            </Pressable>
                          </View>
                        </View>
                      ))}
                      <Text style={[s.body, { color: c.textSecondary }]}>
                        Use the form below for a new payment. An earlier request
                        could still go through.
                      </Text>
                    </View>
                  )}
                  <View style={s.group}>
                    <Text style={[s.label, { color: c.textPrimary }]}>
                      Paying network
                    </Text>
                    <View style={s.options} accessibilityRole="radiogroup">
                      {carriers.map((item) => {
                        const active = network === item.id;
                        return (
                          <Pressable
                            key={item.id}
                            accessibilityRole="radio"
                            accessibilityState={{ checked: active }}
                            accessibilityLabel={item.label}
                            onPress={() => setNetwork(item.id)}
                            disabled={busy}
                            style={[
                              s.option,
                              {
                                backgroundColor: active
                                  ? c.heroGlow
                                  : c.surface,
                                borderColor: active ? c.mint : c.hairlineStrong,
                              },
                            ]}
                          >
                            <Image
                              source={item.logo}
                              resizeMode="cover"
                              style={s.logo}
                            />
                            <Text style={[s.label, { color: c.textPrimary }]}>
                              {item.label}
                            </Text>
                            {active && (
                              <Ionicons
                                style={s.tick}
                                name="checkmark-circle"
                                size={17}
                                color={c.mint}
                              />
                            )}
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                  {field("name", "Wallet holder’s name", "person-outline", {
                    value: name,
                    onChangeText: setName,
                    autoCapitalize: "words",
                    placeholder: "Full name",
                    returnKeyType: "next",
                    submitBehavior: "submit",
                    onSubmitEditing: () => numberField.current?.focus(),
                    maxLength: 120,
                  })}
                  {field("number", "Mobile money number", "call-outline", {
                    ref: numberField,
                    value: account,
                    onChangeText: (v) =>
                      setAccount(
                        v
                          .replace(/\D/g, "")
                          .replace(/^233(?=\d{9}$)/, "0")
                          .slice(0, 10),
                      ),
                    keyboardType: "phone-pad",
                    placeholder: "024 123 4567",
                  })}
                </>
              ) : (
                <View
                  style={[
                    s.receipt,
                    {
                      backgroundColor: c.surfaceHover,
                      borderColor: c.hairline,
                    },
                  ]}
                >
                  <Text style={[s.body, { color: c.textSecondary }]}>
                    {t.providerTotal ? "MoMo total" : "Mysti payment amount"}
                  </Text>
                  <Text style={[s.amount, { color: c.textPrimary }]}>
                    GHS {(t.providerTotal ?? t.amount).toFixed(2)}
                  </Text>
                  {review && <Text style={[s.body, { color: c.textSecondary }]}>
                    Mysti Pay may add a fee. Check the final total on your MoMo prompt before approving.
                  </Text>}
                  <View
                    style={{ height: 1, backgroundColor: c.hairlineStrong }}
                  />
                  {row("Wallet holder", t.name)}
                  {row(
                    "Paying wallet",
                    (carrier?.label || t.network) + " · " + phone(t.account),
                  )}
                  {t.recipient && row("Bundle recipient", phone(t.recipient))}
                  {!review &&
                    row(
                      t.reference ? "Reference" : "Request ID",
                      t.reference || t.id,
                    )}
                </View>
              )}
              {review && previous.length > 0 && (
                <Text
                  accessibilityRole="alert"
                  style={[s.body, { color: c.amber }]}
                >
                  An earlier payment is still unresolved. If you approve both
                  requests, both can go through.
                </Text>
              )}
              {!!error && (
                <Text
                  accessibilityRole="alert"
                  style={[s.body, { color: c.rose }]}
                >
                  {error}
                </Text>
              )}
              <View style={s.group}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: busy, busy }}
                  disabled={busy}
                  onPress={submit}
                  style={({ pressed }) => [
                    s.primary,
                    {
                      backgroundColor: c.mint,
                      opacity: busy || pressed ? 0.7 : 1,
                    },
                  ]}
                >
                  {busy ? (
                    <ActivityIndicator color={c.onAccent} />
                  ) : (
                    <>
                      <Text style={[s.action, { color: c.onAccent }]}>
                        {action}
                      </Text>
                      <Ionicons
                        color={c.onAccent}
                        size={19}
                        name={
                          terminal
                            ? "checkmark"
                            : pending || sending
                              ? "refresh"
                              : "arrow-forward"
                        }
                      />
                    </>
                  )}
                </Pressable>
                {pending && (
                  <View style={s.group}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={close}
                      style={s.edit}
                    >
                      <Text style={[s.label, { color: c.mint }]}>
                        Stop waiting
                      </Text>
                    </Pressable>
                    <Text
                      style={[
                        s.body,
                        { color: c.textSecondary, textAlign: "center" },
                      ]}
                    >
                      You can start a new payment or check this one later. The
                      original request can still go through.
                    </Text>
                  </View>
                )}
                {review && (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => run("reset")}
                    style={s.edit}
                  >
                    <Text style={[s.label, { color: c.mint }]}>
                      Edit wallet details
                    </Text>
                  </Pressable>
                )}
                <View style={s.note}>
                  <Ionicons
                    name={sandbox ? "flask-outline" : "lock-closed-outline"}
                    color={c.textSecondary}
                    size={14}
                  />
                  <Text style={[s.caption, { color: c.textSecondary }]}>
                    {sandbox
                      ? "Test payment · No real money moves"
                      : "Never share your MoMo PIN"}
                  </Text>
                </View>
              </View>
            </ScrollView>
          </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </>
  );
}
const s = StyleSheet.create({
  launch: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    minHeight: 52,
    borderRadius: 15,
    borderWidth: 1,
    marginVertical: 8,
  },
  backdrop: {
    flex: 1,
    alignItems: "center",
    backgroundColor: "rgba(0,12,14,0.68)",
  },
  sheet: {
    flexShrink: 1,
    width: "100%",
    maxWidth: 480,
    maxHeight: "100%",
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 22,
    paddingVertical: 15,
    gap: 9,
    borderBottomWidth: 1,
  },
  brand: { fontFamily: fonts.bodyBold, fontSize: 18 },
  badge: {
    fontFamily: fonts.bodyBold,
    letterSpacing: 1,
    fontSize: 10,
    paddingVertical: 5,
    paddingHorizontal: 8,
    borderRadius: 7,
  },
  close: {
    height: 36,
    width: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    marginLeft: "auto",
  },
  content: { padding: 22, gap: 19 },
  heading: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontFamily: fonts.displayBold, fontSize: 26, flexShrink: 1 },
  group: { gap: 8 },
  body: { fontFamily: fonts.body, fontSize: 14, lineHeight: 20 },
  label: { fontFamily: fonts.bodySemi, fontSize: 14 },
  options: { flexDirection: "row", gap: 9 },
  option: {
    flex: 1,
    borderWidth: 1.5,
    borderRadius: 15,
    alignItems: "center",
    paddingVertical: 12,
    gap: 7,
  },
  logo: { width: 43, height: 32, borderRadius: 8 },
  tick: { position: "absolute", right: 5, top: 5 },
  input: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 52,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 14,
    gap: 10,
  },
  textInput: {
    flex: 1,
    fontFamily: fonts.body,
    fontSize: 16,
    paddingVertical: 12,
  },
  receipt: { padding: 18, borderRadius: 18, borderWidth: 1, gap: 12 },
  amount: { fontFamily: fonts.bodyBold, fontSize: 29 },
  row: { flexDirection: "row", justifyContent: "space-between", gap: 12 },
  value: {
    fontFamily: fonts.bodySemi,
    fontSize: 14,
    textAlign: "right",
    flexShrink: 1,
    lineHeight: 20,
  },
  primary: {
    minHeight: 54,
    borderRadius: 16,
    justifyContent: "center",
    alignItems: "center",
    flexDirection: "row",
    gap: 10,
    padding: 10,
  },
  action: {
    fontFamily: fonts.bodyBold,
    fontSize: 16,
    textAlign: "center",
    flexShrink: 1,
  },
  edit: { alignItems: "center", justifyContent: "center", minHeight: 44 },
  note: {
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: 6,
    marginTop: 4,
  },
  caption: { fontFamily: fonts.bodyMedium, fontSize: 12, flexShrink: 1 },
});
