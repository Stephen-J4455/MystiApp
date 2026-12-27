import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const db = new PGlite();
await db.exec(`
create role service_role; create role authenticated; create role anon;
create table user_profiles(id int, business_name text,full_name text);
create table mysti_partner_orders(order_id int,owner_id int,package_id int,is_test boolean,
  phone text,new_number boolean,price_pesewas int,status text,provider_order_id text,
  provider_status text,provider_status_checked_at timestamptz,created_at timestamptz);
create table mysti_partner_packages(id int,provider text,network text,bundle text,is_test boolean);
create table mysti_order_status_display(provider text,audience text,source text);
insert into user_profiles values(1,'Store','Agent');
insert into mysti_partner_packages values(1,'bisdel','MTN','1GB · 1GB',false);
insert into mysti_order_status_display values('bisdel','api','provider');
insert into mysti_partner_orders(order_id,owner_id,package_id,is_test,status)
values(1,1,1,false,'provider_review');
`);
await db.exec(readFileSync("supabase/migrations/20261227100000_partner_order_status.sql","utf8"));
async function check(status, update) {
  if (update) await db.exec("update mysti_partner_orders set " + update);
  const { rows } = await db.query("select display_status from mysti_partner_admin_orders");
  assert.equal(rows[0].display_status,status);
}
await check("pending");
await check("processing","admin_status='processing'");
await check("processing","status='submitted',provider_order_id='ref',provider_status='completed'");
await check("completed","admin_status=null");
await check("failed","provider_status='refunded'");
await db.exec("update mysti_order_status_display set source='default'");
await check("processing");
await check("cancelled","admin_status='cancelled'");
await check("delivered","status='delivered'");
await check("refunded","status='refunded'");
await assert.rejects(check("refunded","admin_status='refunded'"), /check constraint/);
await db.exec("set role authenticated");
await assert.rejects(check("refunded"), /permission denied/);
await db.close();
console.info("Partner order status checks passed");
