import { expect, test } from "bun:test";
import { toPesewas } from "../src/lib/pesewas";

test("Paystack receives whole pesewas for the GHS 5 bundle plus its fee", () => {
  expect(toPesewas(5 + 0.1)).toBe(510);
});

test("two-decimal prices and fees retain every pesewa", () => {
  for (let amount = 0; amount <= 100000; amount++) {
    expect(toPesewas(amount / 100)).toBe(amount);
  }
});
