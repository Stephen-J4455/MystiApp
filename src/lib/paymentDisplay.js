// Preserve stored channel values and request identifiers for reconciliation.
export function paymentGatewayName(transaction) {
  const reference = transaction?.payment_reference || transaction?.reference || "";
  return /^telco-/i.test(reference) || paymentDisplayText(transaction?.channel) === "Mysti Pay"
    ? "Mysti Pay" : "Paystack";
}

export function paymentDisplayText(value) {
  return String(value ?? "").replace(/\btelco[\s_-]*pay\b/gi, "Mysti Pay");
}
