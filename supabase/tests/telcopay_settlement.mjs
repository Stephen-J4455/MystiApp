import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const db = new PGlite();
await db.exec(`
create role anon;create role authenticated;create role service_role;
create schema auth;create table auth.users(id uuid primary key);
insert into auth.users values('11111111-1111-4111-8111-111111111111');
create table mysti_store_payments(reference text,is_test boolean);
create function mysti_store_claim_payment(text,text,integer) returns setof mysti_store_payments language sql as $$select * from public.mysti_store_payments where reference=$1$$;
create table wallet_topups(agent_id uuid,amount numeric,reference text unique,status text);
create function mysti_confirm_wallet_topup(text,uuid,uuid,text,jsonb) returns void language sql as $$ update public.wallet_topups set status='success' where reference=$1 $$;
create table orders(id bigserial,user_id uuid,user_name text,user_email text,phone text,offer_title text,amount numeric,network text,status text,payment_reference text,is_self boolean,data_amount text,buyer_type text,provider_package_id text,provider_type text,provider_size numeric,provider_name text,base_amount numeric,api_cost numeric,cost_source text,paid_at timestamptz,country_code text,channel text);
create table payment_transactions(user_id uuid,order_id bigint,order_type text,provider_name text,payment_reference text,buyer_type text,gross_amount numeric,base_amount numeric,transaction_fee numeric,main_account_amount numeric,settlement_status text,status text,network text,offer_title text,recipient_phone text,channel text);
`);
await db.exec(
  readFileSync("supabase/migrations/20261226090000_telcopay.sql", "utf8"),
);
for (const sandbox of [true, false])
  for (const kind of ["wallet", "data", "store", "payout"]) {
    const ref = kind + sandbox;
    const details = {
      owner: "11111111-1111-4111-8111-111111111111",
      net: 1000,
      product: { cost: 900, size: 2 },
      storeRef: ref,
    };
    if (kind === "store")
      await db.query("insert into mysti_store_payments values($1,$2)", [
        ref,
        sandbox,
      ]);
    const {
      rows: [{ id }],
    } = await db.query(
      "insert into telcopay_intents(actor,kind,sandbox,amount,reference,status,payload,details) values($1,$2,$3,1020,$4,'pending','{}',$5) returning id",
      [kind === "store" ? null : details.owner, kind, sandbox, ref, details],
    );
    const finish = async () =>
      (
        await db.query(
          "select telcopay_finish($1,$2,'successful',5) as result",
          [id, ref],
        )
      ).rows[0].result;
    const first = await finish();
    assert.equal(
      Boolean(first.order || first.store),
      !sandbox && ["data", "store"].includes(kind),
    );
    assert.deepEqual(await finish(), { status: "successful" });
  }
for (const table of ["wallet_topups", "orders", "payment_transactions"])
  assert.equal((await db.query("select * from " + table)).rows.length, 1);
console.log("Settlement tests passed");
await db.close();
