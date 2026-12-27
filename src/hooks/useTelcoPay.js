import { useState, useRef, useEffect } from "react";
import { AppState } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { supabase } from "../lib/supabase";
import { getEdgeFunctionName, IS_TEST_ENV } from "../lib/env";
import { hasProcessingRecipientOrder } from "../services/processingRecipientOrders";
import { useProfile } from "../contexts/ProfileContext";
import { paymentDisplayText } from "../lib/paymentDisplay";

export function useTelcoPay(kind, onSuccess, checkoutOpen) {
  const { profile } = useProfile();
  const [holder, setHolder] = useState(null);
  const [nameOverride, setNameOverride] = useState(null);
  const appName =
    (profile?.id === holder?.id && profile?.fullName?.trim()) ||
    holder?.fallback ||
    "";
  const name = nameOverride ?? holder?.saved ?? appName;
  const [ticket, setTicket] = useState(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const lock = useRef(false),
    [key, setKey] = useState("");
  const [previous, setPrevious] = useState([]);
  const dismissed = useRef(null);
  useEffect(() => {
    let active = true;
    async function restore() {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw Error("Please sign in");
      const k = ["telcopay", IS_TEST_ENV, user.id, kind].join(":");
      const nameKey = "telcopay:holder:" + user.id;
      const [saved, savedName] = await Promise.all([
        AsyncStorage.getItem(k),
        AsyncStorage.getItem(nameKey).catch(() => null),
      ]);
      if (active) {
        setHolder({
          id: user.id,
          key: nameKey,
          saved: savedName,
          fallback: user.user_metadata?.full_name?.trim() || "",
        });
        if (saved) {
          const record = JSON.parse(saved);
          // Older versions stored a single ticket. Keep unresolved sends
          // active so a retry always uses the original idempotency key.
          if (record.status === "pending") setPrevious([record]);
          else if (record.status) setTicket(record);
          else {
            setPrevious(record.pending || []);
            setTicket(record.active || null);
          }
        }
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
  async function rememberName(value) {
    if (!holder) return;
    // Follow profile edits when the user chooses their own name.
    const saved = value === appName ? null : value;
    setHolder({ ...holder, saved });
    try {
      if (saved) await AsyncStorage.setItem(holder.key, saved);
      else await AsyncStorage.removeItem(holder.key);
    } catch {
      console.warn("Could not save Mysti Pay name preference");
    }
  }
  function useAppName() {
    setNameOverride(null);
    void rememberName(appName);
  }
  // Persist pending references separately from the checkout being edited.
  // One write keeps both lists consistent across restarts.
  async function save(next, removeId = next?.id) {
    const pending = previous.filter((item) => item.id !== removeId);
    if (next?.status === "pending") pending.unshift(next);
    const active = ["review", "sending"].includes(next?.status) ? next : null;
    if (active || pending.length)
      await AsyncStorage.setItem(key, JSON.stringify({ active, pending }));
    else await AsyncStorage.removeItem(key);
    setPrevious(pending);
    if (!next || dismissed.current !== next.id) setTicket(next);
  }
  function stopWaiting() {
    if (ticket?.status !== "pending") return;
    dismissed.current = ticket.id;
    setTicket(null);
    setError("");
  }
  async function run(action, input) {
    if (lock.current || !key) return;
    lock.current = true;
    dismissed.current = null;
    setBusy(true);
    setError("");
    try {
      if (action === "dismiss") {
        if (
          !ticket &&
          previous.some(
            (item) => item.id === input.id && item.status === "pending",
          )
        ) {
          await save(null, input.id);
        }
        return;
      }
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
        await save(null);
        return;
      }
      const current = action === "status" && input ? input : ticket;
      if (action === "status" && input) setTicket(input);
      if (action === "confirm") {
        const sending = { ...ticket, status: "sending" };
        await save(sending);
      }
      const endpoint = getEdgeFunctionName("telcopay");
      const { data, error } = await supabase.functions.invoke(endpoint, {
        body:
          action === "prepare"
            ? { ...input, kind, action }
            : { action, kind, id: current.id },
      });
      if (error) {
        if (action === "confirm" && error.context?.status === 403 && current.status === "review") {
          await save(current);
        }
        const msg = await error.context
          ?.clone?.()
          .json()
          .catch(() => null);
        throw Error(
          msg?.error || "Could not reach Mysti Pay. Retry this request.",
        );
      }
      const next = action === "prepare" ? data : { ...current, ...data };
      if (next.status === "pending" && !next.pendingSince) {
        next.pendingSince = new Date().toISOString();
      }
      await save(next);
      if (action === "prepare" && next.status === "review") {
        await rememberName(input.name);
        setNameOverride(null);
      }
      if (next.status === "successful" && !next.sandbox) onSuccess?.();
    } catch (e) {
      if (!dismissed.current) setError(paymentDisplayText(e.message));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const delayed =
    ticket?.status === "pending" &&
    Date.now() - Date.parse(ticket.pendingSince) >= 120000;
  useEffect(() => {
    if (!checkoutOpen || ticket?.status !== "pending" || busy) return;
    const check = () => {
      if (dismissed.current !== ticket.id) run("status");
    };
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") check();
    });
    const timer = error ? null : setTimeout(check, delayed ? 30000 : 6000);
    return () => {
      subscription.remove();
      clearTimeout(timer);
    };
  }, [checkoutOpen, ticket, key, error, busy, delayed]);
  return {
    ticket,
    delayed,
    previous,
    stopWaiting,
    error,
    busy: busy || !key,
    run,
    appName,
    name,
    setName: setNameOverride,
    useAppName,
  };
}
