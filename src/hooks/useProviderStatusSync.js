import { useEffect } from "react";
import { AppState, DeviceEventEmitter } from "react-native";
import { getEdgeFunctionName } from "../lib/env";
import { supabase } from "../lib/supabase";

export const PROVIDER_STATUS_SYNCED = "mysti:provider-status-synced";

export function useProviderStatusSync(userId) {
  useEffect(() => {
    if (!userId) return;
    let active = true;
    let inFlight = false;
    let lastCheck = 0;

    const sync = async () => {
      if (inFlight || Date.now() - lastCheck < 60_000) return;
      inFlight = true;
      lastCheck = Date.now();
      try {
        const { data, error } = await supabase.functions.invoke(getEdgeFunctionName("check-order-status"), {
          body: { refreshRecent: true },
        });
        if (error) throw error;
        if (active && data?.success && !data.skipped) {
          DeviceEventEmitter.emit(PROVIDER_STATUS_SYNCED, data);
        }
      } catch (error) {
        console.warn("Provider status refresh unavailable:", error.message);
      } finally {
        inFlight = false;
      }
    };

    sync();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") sync();
    });
    return () => {
      active = false;
      subscription.remove();
    };
  }, [userId]);
}
