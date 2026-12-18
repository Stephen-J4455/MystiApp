begin;

-- Snapshot prior recipients without changing the status or contents of any order.
create function mysti_order_private.phone_key(value text) returns text
language sql immutable strict set search_path = '' as $$
  select case when digits ~ '^(233|0)?[0-9]{9}$' then right(digits,9) end
  from (select regexp_replace(value,'[^0-9]','','g') digits) normalized
$$;

create table mysti_order_private.known_recipients(phone text primary key);
revoke all on mysti_order_private.known_recipients from public,anon,authenticated;

alter table public.orders add column new_number boolean not null default false;
create index orders_new_number on public.orders
  (mysti_order_private.phone_key(phone)) where new_number;
alter table public.agent_orders add column new_number boolean not null default false;
create index agent_orders_new_number on public.agent_orders
  (mysti_order_private.phone_key(recipient_phone)) where new_number;
alter table public.mysti_store_orders add column new_number boolean not null default false;
create index mysti_store_orders_new_number on public.mysti_store_orders
  (mysti_order_private.phone_key(phone)) where new_number;
alter table public.mysti_partner_orders add column new_number boolean not null default false;
create index mysti_partner_orders_new_number on public.mysti_partner_orders
  (mysti_order_private.phone_key(phone)) where new_number;

insert into mysti_order_private.known_recipients
select distinct mysti_order_private.phone_key(recipient) from (
  select phone as recipient from public.orders
  union all
  select recipient_phone as recipient from public.agent_orders
  union all
  select phone as recipient from public.mysti_store_orders where status not in ('awaiting_payment','test_paid','unpaid')
  union all
  select phone as recipient from public.mysti_partner_orders where not is_test
) history where mysti_order_private.phone_key(recipient) is not null;

create function public.mysti_known_recipient(p_phone text) returns boolean
language sql security definer set search_path = '' as $$
  select exists(select from mysti_order_private.known_recipients
    where phone=mysti_order_private.phone_key(p_phone))
$$;
revoke all on function public.mysti_known_recipient(text) from public,anon,authenticated;
grant execute on function public.mysti_known_recipient(text) to service_role;

-- Storefront and partner payment claims open a recovery record before the
-- edge function runs. A deliberate hold has no ambiguous provider outcome.
create function public.mysti_hold_new_recipient(p_channel text, p_key text)
returns boolean language sql security definer set search_path = '' as $$
  update mysti_order_private.dispatches set decision='new_number'
    where channel=p_channel and key=p_key and receipt is null and decision is null
      and channel in ('mysti_store_payments','mysti_partner_orders')
  returning true
$$;
revoke all on function public.mysti_hold_new_recipient(text,text) from public,anon,authenticated;
grant execute on function public.mysti_hold_new_recipient(text,text) to service_role;

create function mysti_order_private.recipient_review() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  recipient text := case when tg_table_name='agent_orders' then to_jsonb(new)->>'recipient_phone' else to_jsonb(new)->>'phone' end;
  k text := mysti_order_private.phone_key(recipient);
  storefront boolean := tg_table_name='mysti_store_orders';
  outcome text := case when storefront then to_jsonb(new)->>'admin_status' else new.status end;
begin
  if tg_when='AFTER' then
    if not old.new_number or outcome is null or outcome not in ('completed','delivered') or k is null then return new; end if;
    if auth.uid() is not null and public.mysti_store_is_admin() is not true then
      raise exception 'Admin access required for recipient approval' using errcode='42501';
    end if;
    perform pg_advisory_xact_lock(hashtextextended(k, 71));
    insert into mysti_order_private.known_recipients values(k) on conflict do nothing;
    update public.orders set new_number=false where new_number
      and mysti_order_private.phone_key(phone)=k;
    update public.agent_orders set new_number=false where new_number
      and mysti_order_private.phone_key(recipient_phone)=k;
    update public.mysti_store_orders set new_number=false where new_number
      and mysti_order_private.phone_key(phone)=k;
    update public.mysti_partner_orders set new_number=false where new_number
      and mysti_order_private.phone_key(phone)=k;
  elsif tg_op='INSERT' or (storefront and new.status='dispatching' and old.status='awaiting_payment') then
    if storefront and new.status <> 'dispatching' then new.new_number:=false; return new; end if;
    if tg_table_name='mysti_partner_orders' and to_jsonb(new)->>'is_test'='true' then
      new.new_number:=false; return new;
    end if;
    perform pg_advisory_xact_lock(hashtextextended(k, 71));
    new.new_number := not public.mysti_known_recipient(recipient);
    if new.new_number and tg_table_name in ('orders','agent_orders') and new.status='processing' then
      new.status:='pending';
    end if;
  end if;
  return new;
end;
$$;
create trigger recipient_review before insert on public.orders
for each row execute function mysti_order_private.recipient_review();
create trigger recipient_approved after update of status on public.orders
for each row when (old.new_number) execute function mysti_order_private.recipient_review();
create trigger recipient_review before insert on public.agent_orders
for each row execute function mysti_order_private.recipient_review();
create trigger recipient_approved after update of status on public.agent_orders
for each row when (old.new_number) execute function mysti_order_private.recipient_review();
create trigger recipient_review before insert or update of status on public.mysti_store_orders
for each row execute function mysti_order_private.recipient_review();
create trigger recipient_approved after update of status,admin_status on public.mysti_store_orders
for each row when (old.new_number) execute function mysti_order_private.recipient_review();
create trigger recipient_review before insert on public.mysti_partner_orders
for each row execute function mysti_order_private.recipient_review();
create trigger recipient_approved after update of status on public.mysti_partner_orders
for each row when (old.new_number) execute function mysti_order_private.recipient_review();
commit;
