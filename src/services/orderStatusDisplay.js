import { useCallback, useState } from "react";
import { useFocusEffect } from "@react-navigation/native";
import { useProfile } from "../contexts/ProfileContext";
import { supabase } from "../lib/supabase";

export function useOrderStatusDisplay() {
  const { isSubAgent, isSuperAgent } = useProfile();
  const [rules, setRules] = useState({});
  const audience = isSuperAgent ? "super_agent" : isSubAgent ? "agent" : "customer";

  useFocusEffect(useCallback(() => {
    let active = true;
    const load = async () => {
      try {
        const { data, error } = await supabase.from("mysti_order_status_display")
          .select("audience,provider,source").in("audience", [audience, "storefront"]);
        if (active && !error) {
          setRules(Object.fromEntries(data.map((rule) => [`${rule.audience}:${rule.provider}`, rule.source])));
        }
      } catch {
        // Keep the last known choices if the connection drops.
      }
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [audience]));

  return { rules, audience };
}
