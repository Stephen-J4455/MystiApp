// Run with Node and @electric-sql/pglite. All database objects are in memory.
import {PGlite} from '@electric-sql/pglite'
import fs from 'node:fs'
import assert from 'node:assert/strict'
const db=new PGlite()
const run=s=>db.exec(s)
const query=async s=>(await db.query(s)).rows[0]
await run(`create role anon; create role authenticated;create role service_role;
create schema auth;create function auth.uid() returns uuid language sql as $$select '00000000-0000-0000-0000-000000000001'::uuid$$;
create function mysti_store_is_admin() returns boolean language sql as $$select true$$;
create schema mysti_store_private;create function mysti_store_private.set_order_status(uuid,text,text) returns boolean language sql as $$select true$$;
create schema cron;create function cron.schedule(text,text,text) returns int language sql as $$select 1$$;
create table orders(id bigint,status text,user_id text,phone text,provider_name text,provider_deferred_reason text,provider_deferred_at timestamptz,jehuca_order_id text,jehuca_order_status text,bisdel_order_status text,payment_reference text);
create table agent_orders(like orders,agent_id text,recipient_phone text,transaction_status text,settlement_status text);
create table payment_transactions(payment_reference text,order_id bigint,order_type text,jehuca_order_id text,provider_name text,status text,settlement_status text);
create table mysti_store_orders(id uuid,status text,admin_status text,network text,bundle text,provider_order_id text,payment_updated_at timestamptz);
create table mysti_store_payments(reference text,order_id uuid,status text,phone text,seller_id text,package jsonb,is_test boolean,provider_order_id text,updated_at timestamptz);
create table mysti_partner_orders(order_id uuid,status text,phone text,owner_id text,package_id uuid,provider_order_id text);
create table mysti_partner_packages(id uuid,network text,bundle text,provider text);
create table mysti_order_status_display(provider text,audience text,source text);
alter table orders add buyer_type text, add provider_order_id text;
alter table agent_orders add buyer_type text, add provider_order_id text;
alter table mysti_store_payments add transaction_id text;
`)
async function applyRelease() {
  for (const file of [
    '20261212160000_sync_auto_order_status.sql',
    '20261212180000_dispatch_recovery.sql',
    '20261213090000_storefront_admin_review_resolution.sql',
  ]) await run(fs.readFileSync(new URL('../migrations/' + file,import.meta.url),'utf8'))
}
await applyRelease()
await run(`insert into orders values(1,'pending','a','123','bisdel'),(2,'pending','a','123','bisdel');
update orders set provider_deferred_reason='provider_submission_started' where id=1;`)
await assert.rejects(run("update orders set status='cancelled' where id=1"))
await assert.rejects(run("update orders set provider_deferred_reason='provider_submission_started' where id=2"))
await run(`select mysti_dispatch_receipt('orders','1','REF');
insert into agent_orders(id,status,agent_id,recipient_phone,provider_name) values(3,'held','b','123','jehuca');
update agent_orders set provider_deferred_reason='provider_submission_started';
update agent_orders set provider_deferred_reason='provider_outcome_unknown',status='pending';
insert into mysti_store_orders values(auth.uid(),'dispatching');
insert into mysti_store_payments values('st',auth.uid(),'dispatching','123','a','{"provider":"bisdel"}',false);
select mysti_dispatch_receipt('mysti_store_payments','st','S');
insert into mysti_partner_packages values(auth.uid(),'MTN','1GB','jehuca');
insert into mysti_partner_orders values(auth.uid(),'dispatching','123','a',auth.uid());
select mysti_dispatch_receipt('mysti_partner_orders',auth.uid()::text,'P');
update mysti_order_private.dispatches set started=now()-interval '5 minutes';
select mysti_order_private.replay_receipts(); select mysti_order_private.replay_receipts();`)
console.log((await db.query('select channel,decision from mysti_order_private.dispatches')).rows)
assert.equal((await query("select count(*) n from mysti_order_private.dispatches where decision='link'")).n,3)
await run("select mysti_reconciliation(id,'absent',null) from mysti_order_private.dispatches where decision is null")
assert.equal((await query("select status from agent_orders")).status,'pending')
await run("update orders set provider_deferred_reason='provider_submission_started' where id=2")
await run("update orders set provider_deferred_reason='balance_check_failed',status='pending' where id=2")
assert.equal((await query("select count(*) n from mysti_order_private.dispatches where decision is null")).n,0)
// Simulate a dashboard installation missing from the release ledger.
await run(`insert into mysti_store_orders values(gen_random_uuid(),'provider_review');
insert into mysti_store_payments(reference,order_id,status,phone,seller_id,package,is_test,transaction_id)
select 'review',id,'dispatching','999','a','{"provider":"bisdel"}',false,'tx'
from mysti_store_orders where status='provider_review';
update mysti_store_payments set status='provider_review' where reference='review';
update mysti_store_orders set admin_status='delivered' where status='provider_review';
update mysti_store_orders set admin_status='processing' where status='provider_review';`)
await applyRelease()
assert.deepEqual((await db.query("select decision from mysti_order_private.dispatches where key='review'")).rows,[{decision:'delivered'}])
assert.equal((await query("select count(*) n from pg_trigger where tgname='mysti_sync_auto_order_status'")).n,2)
await run(`alter table mysti_store_orders add phone text;
alter table mysti_partner_orders add is_test boolean default false;
insert into orders(id,status,phone) values(501,'processing','024 111 1111');`)
await run(fs.readFileSync(new URL('../migrations/20261218150000_recipient_review.sql',import.meta.url),'utf8'))
assert.deepEqual(await query("select status,new_number from orders where id=501"),{status:'processing',new_number:false})
assert.equal((await query("select mysti_known_recipient('+233241111111') known")).known,true)
await run(`insert into agent_orders(id,status,recipient_phone) values(502,'processing','0242222222');
insert into orders(id,status,phone) values(503,'processing','+233242222222');
insert into mysti_store_orders(id,status,phone) values('00000000-0000-0000-0000-000000000511','awaiting_payment','0242222222');
update mysti_store_orders set status='dispatching' where phone='0242222222';
update mysti_store_orders set status='provider_review',admin_status='pending' where phone='0242222222';`)
assert.deepEqual(await query("select new_number,status from orders where id=503"),{new_number:true,status:'pending'})
assert.equal((await query("select new_number from mysti_store_orders where phone='0242222222'")).new_number,true)
assert.equal((await query("select mysti_known_recipient('0242222222') known")).known,false)
await run("update mysti_store_orders set admin_status='completed' where phone='0242222222'")
assert.equal((await query("select new_number from agent_orders where id=502")).new_number,false)
assert.equal((await query("select new_number from orders where id=503")).new_number,false)
await run("insert into orders(id,status,phone) values(504,'processing','0242222222')")
assert.deepEqual(await query("select new_number,status from orders where id=504"),{new_number:false,status:'processing'})
await db.close()
