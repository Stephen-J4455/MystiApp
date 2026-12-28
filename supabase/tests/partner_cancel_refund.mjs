import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const db = new PGlite();
const migration = name => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
const id = "11111111-1111-4111-8111-111111111111";
const recovery = migration("20261212180000_dispatch_recovery");
const wallet = migration("20261204232617_partner_api_shared_wallet");
await db.exec(`
create role service_role; create role authenticated; create role anon;
create table user_profiles(id uuid,role text);
insert into user_profiles values('${id}','admin');
create table mysti_partner_orders(order_id uuid,owner_id uuid,is_test boolean,status text,
  admin_status text,provider_order_id text,provider_status text,created_at timestamptz,
  wallet_backing_id uuid,price_pesewas int);
insert into mysti_partner_orders values('${id}','${id}',false,'provider_review',
  'cancelled',null,null,now()-interval '1 day',null,500);
create table mysti_partner_wallets(owner_id uuid,is_test boolean,balance_pesewas int,
  primary key(owner_id,is_test));
create function mysti_partner_wallet_backing(uuid) returns uuid language sql as 'select null::uuid';
${recovery.slice(0, recovery.indexOf("create or replace trigger"))}
${recovery.slice(recovery.indexOf("create or replace trigger track_dispatch before insert or update of status,provider_order_id on public.mysti_partner_orders"), recovery.indexOf("-- A competing retry"))}
commit;
${wallet.slice(wallet.indexOf("create or replace function public.mysti_partner_resolve"),wallet.indexOf("revoke all on function public.mysti_partner_wallet_backing"))}
insert into mysti_order_private.dispatches(channel,key,account,phone,provider,started)
  values('mysti_partner_orders','${id}','api:${id}','000000000','bisdel',now()-interval '1 day');
`);
await db.exec(migration("20261228130000_partner_cancel_refund"));
const scalar = async sql => (await db.query("select " + sql)).rows[0].value;
const cancel = (ref = "null", outcome = "absent") => scalar(
  `mysti_partner_cancel_refund('${id}',false,'${id}','cancelled',${ref},'bisdel','${outcome}') as value`);
for (const change of [
  "update user_profiles set role='agent'",
  "update mysti_order_private.dispatches set started=now()",
  "update mysti_order_private.dispatches set receipt='received'",
  "update mysti_partner_orders set admin_status=null",
  "update mysti_partner_orders set provider_status='delivered'",
]) {
  await db.exec("begin; " + change);
  assert.equal(await cancel(), false);
  await db.exec("rollback");
}
await db.exec("begin; update mysti_partner_orders set status='submitted',provider_order_id='ref'");
assert.equal(await cancel("'ref'", "processing"), false);
assert.equal(await cancel("'ref'", "failed"), true);
await db.exec("rollback");
await db.exec("alter table mysti_partner_wallets add constraint reject_credit check(balance_pesewas=0)");
await assert.rejects(cancel(), /reject_credit/);
assert.equal(await scalar("decision as value from mysti_order_private.dispatches"), null);
await db.exec("alter table mysti_partner_wallets drop constraint reject_credit");
assert.equal(await cancel(), true);
assert.equal(await cancel(), false);
assert.equal(await scalar("balance_pesewas as value from mysti_partner_wallets"), 500);
assert.equal(await scalar("status as value from mysti_partner_orders"), "refunded");
assert.equal(await scalar("decision as value from mysti_order_private.dispatches"), "absent");
await db.close();
