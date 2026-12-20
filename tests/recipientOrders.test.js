import { expect, test } from "bun:test";
import { hasProcessingRecipientOrder } from "../src/services/processingRecipientOrders";

const local = "0241234567";
function client(rows, rules) {
  return {
    from(table) {
      return {
        select() {
          return table === "mysti_order_status_display" ? { data: rules } : this;
        },
        eq(column, id) {
          expect(column).toBe(table === "orders" ? "user_id" : "agent_id");
          expect(id).toBe("buyer");
          return this;
        },
        or(filter) {
          expect(filter).toContain("status.in.(pending,processing)");
          return this;
        },
        order() { return this; },
        range(start, end) { return { data: (rows[table] || []).slice(start, end + 1) }; },
      };
    },
  };
}

for (const [table, buyer_type, audience] of [
  ["orders", "normal_user", "customer"],
  ["orders", "super_agent", "super_agent"],
  ["orders", "sub_agent", "agent"],
  ["agent_orders", "sub_agent", "agent"],
]) {
  for (const provider of ["jehuca", "bisdel"]) {
    test(`${table} ${buyer_type} ${provider} respects Admin status rules`, async () => {
      const row = {
        buyer_type, provider_name: provider,
        [table === "orders" ? "phone" : "recipient_phone"]: "+233 24 123 4567",
      };
      const check = (status, report, source = "provider") => {
        const db = client({ [table]: [{ ...row, status, [provider + "_order_status"]: report }] },
          [{ audience, provider, source }]);
        return hasProcessingRecipientOrder(db, "buyer", local);
      };
      expect(await check("processing", "completed")).toBe(false);
      expect(await check("pending", "delivered")).toBe(false);
      expect(await check("processing", "completed", "default")).toBe(true);
      expect(await check("pending", null)).toBe(true);
      expect(await check("pending", "accepted")).toBe(true);
      expect(await check("completed", "pending")).toBe(false);
      expect(await check("cancelled", "processing")).toBe(false);
      expect(await check("failed", "processing")).toBe(true);
    });
  }
}

test("checks later pages and ignores unrelated recipients", async () => {
  const orders = Array.from({ length: 100 }, () => ({ status: "processing", phone: "0205555555" }));
  const db = client({ orders }, []);
  expect(await hasProcessingRecipientOrder(db, "buyer", local)).toBe(false);
  orders.push({ status: "pending", phone: local });
  expect(await hasProcessingRecipientOrder(db, "buyer", local)).toBe(true);
});
