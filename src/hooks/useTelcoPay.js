import { useState, useRef, useEffect } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { supabase } from "../lib/supabase";
import { getEdgeFunctionName, IS_TEST_ENV } from "../lib/env";
import { hasProcessingRecipientOrder } from "../services/processingRecipientOrders";

export function useTelcoPay(kind, onSuccess) {
  const [ticket, setTicket] = useState(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const lock = useRef(false),
    [key, setKey] = useState("");
  useEffect(() => {
    let active = true;
    async function restore() {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw Error("Please sign in");
      const k = ["telcopay", IS_TEST_ENV, user.id, kind].join(":");
      const saved = await AsyncStorage.getItem(k);
      if (active) {
        if (saved) setTicket(JSON.parse(saved));
        setKey(k);
      }
    }
    restore().catch(() =>
      setError("Unable to load payment history. Reopen this screen."),
    );
    return () => {
      active = false;
    };
  }, [kind]);
  async function run(action, input) {
    if (lock.current || !key) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (kind === "data" && action === "prepare") {
        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (await hasProcessingRecipientOrder(supabase, user.id, input.phone))
          throw Error(
            "You have an active order for this number. Check History first.",
          );
      }
      if (action === "reset") {
        await AsyncStorage.removeItem(key);
        setTicket(null);
        return;
      }
      if (action === "confirm") {
        const sending = { ...ticket, status: "sending" };
        await AsyncStorage.setItem(key, JSON.stringify(sending));
        setTicket(sending);
      }
      const endpoint = getEdgeFunctionName("telcopay");
      const { data, error } = await supabase.functions.invoke(endpoint, {
        body:
          action === "prepare"
            ? { ...input, kind, action }
            : { action, kind, id: ticket.id },
      });
      if (error) {
        const msg = await error.context
          ?.clone?.()
          .json()
          .catch(() => null);
        throw Error(
          msg?.error || "Could not reach Telco Pay. Retry this request.",
        );
      }
      const next = action === "prepare" ? data : { ...ticket, ...data };
      if (["successful", "failed", "reversed", "expired"].includes(next.status))
        await AsyncStorage.removeItem(key);
      else await AsyncStorage.setItem(key, JSON.stringify(next));
      setTicket(next);
      if (next.status === "successful" && !next.sandbox) onSuccess?.();
    } catch (e) {
      setError(e.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    if (ticket?.status !== "pending" || error || busy) return;
    const timer = setTimeout(() => run("status"), 6000);
    return () => clearTimeout(timer);
  }, [ticket, key, error, busy]);
  return { ticket, error, busy: busy || !key, run };
}
