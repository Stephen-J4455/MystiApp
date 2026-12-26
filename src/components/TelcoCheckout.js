import React, { useState } from "react";
import {
  Modal,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { useTelcoPay } from "../hooks/useTelcoPay";
import { IS_TEST_ENV } from "../lib/env";
export default function TelcoCheckout({ input, onSuccess }) {
  const [open, show] = useState(false),
    [name, setName] = useState(""),
    [account, setAccount] = useState(""),
    [network, setNetwork] = useState("mtn");
  const { ticket: t, busy, error, run } = useTelcoPay(input.kind, onSuccess);
  const button = (label, fn, disabled = busy) => (
    <TouchableOpacity
      disabled={disabled}
      onPress={fn}
      style={{
        backgroundColor: "#006756",
        padding: 14,
        borderRadius: 12,
        marginVertical: 7,
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <Text style={{ textAlign: "center", color: "white", fontWeight: "700" }}>
        {label}
      </Text>
    </TouchableOpacity>
  );
  const field = {
    borderWidth: 1,
    borderColor: "#a4bcb7",
    padding: 13,
    borderRadius: 10,
    color: "#142c2b",
    marginVertical: 8,
  };
  return (
    <>
      {button(
        "Telco Pay · Mobile money" + (IS_TEST_ENV ? " (test)" : ""),
        () => show(true),
        false,
      )}
      <Modal
        visible={open}
        transparent
        animationType="slide"
        onRequestClose={() => show(false)}
      >
        <View
          style={{
            flex: 1,
            justifyContent: "center",
            backgroundColor: "#001a2399",
            padding: 18,
          }}
        >
          <ScrollView
            keyboardShouldPersistTaps="handled"
            style={{
              maxHeight: "85%",
              width: "100%",
              maxWidth: 480,
              alignSelf: "center",
              backgroundColor: "white",
              borderRadius: 22,
            }}
            contentContainerStyle={{ padding: 22, gap: 10 }}
          >
            <Text style={{ fontSize: 23, fontWeight: "700" }}>
              Telco Pay {IS_TEST_ENV ? "· Sandbox" : ""}
            </Text>
            {!t ? (
              <>
                <Text>Choose the paying wallet</Text>
                <View style={{ flexDirection: "row", gap: 7 }}>
                  {["mtn", "telecel", "at"].map((n) => (
                    <TouchableOpacity
                      key={n}
                      style={{
                        ...field,
                        backgroundColor: n === network ? "#bbf4da" : "white",
                      }}
                      onPress={() => setNetwork(n)}
                    >
                      <Text>{n.toUpperCase()}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
                <Text>Wallet holder’s name</Text>
                <TextInput style={field} value={name} onChangeText={setName} />
                <Text>Mobile money number</Text>
                <TextInput
                  style={field}
                  keyboardType="phone-pad"
                  maxLength={10}
                  value={account}
                  onChangeText={setAccount}
                />
                {button("Review payment", () =>
                  run("prepare", { ...input, account, name, network }),
                )}
              </>
            ) : (
              <>
                <Text style={{ fontWeight: "700", fontSize: 20 }}>
                  GHS {t.amount.toFixed(2)}
                </Text>
                <Text>
                  {t.name} · {t.network.toUpperCase()} {t.account}
                </Text>
                {t.recipient && <Text>Bundle recipient · {t.recipient}</Text>}
                <Text selectable>{t.reference || t.id}</Text>
                {t.status === "pending" ? (
                  <>
                    <Text>
                      {error
                        ? "Automatic checks paused. Check this payment again before starting another."
                        : t.sandbox
                          ? "Checking sandbox payment. No real funds move. A phone prompt may not appear."
                          : "Approve the prompt on your phone. Checking payment…"}
                    </Text>
                    {button("Check status", () => run("status"))}
                  </>
                ) : ["sending", "review"].includes(t.status) ? (
                  <>
                    {button(
                      t.status === "sending"
                        ? "Retry same request"
                        : t.sandbox ? "Start sandbox payment" : "Request MoMo prompt",
                      () => run("confirm"),
                    )}
                    {t.status === "review" &&
                      button("Edit", () => run("reset"))}
                  </>
                ) : (
                  <>
                    <Text>
                      Payment {t.status}
                      {t.sandbox ? " · Test only" : ""}
                    </Text>
                    {button("Done", () => {
                      run("reset");
                      show(false);
                    })}
                  </>
                )}
              </>
            )}
            {!!error && <Text style={{ color: "#a12b12" }}>{error}</Text>}
            {button("Close", () => show(false), false)}
          </ScrollView>
        </View>
      </Modal>
    </>
  );
}
