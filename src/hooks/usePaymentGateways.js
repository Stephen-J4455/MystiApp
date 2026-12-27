import { useCallback, useState } from "react";
import { useFocusEffect } from "@react-navigation/native";
import { supabase } from "../lib/supabase";

export function usePaymentGateways() {
  const [methods, setMethods] = useState(null);
  useFocusEffect(useCallback(() => {
    let active = true;
    setMethods(null);
    supabase.rpc("my_payment_gateways").then(({ data, error }) => {
      if (active) setMethods(!error && data && data.audience !== "store" ? data : {});
    });
    return () => { active = false; };
  }, []));
  return {
    paystack: methods?.paystack === true,
    telcopay: methods?.telcopay === true,
    message: !methods ? "Checking payment methods…" :
      !methods.audience ? "Unable to load payment methods. Reopen this screen to retry." :
      "Online payments are currently unavailable.",
  };
}
