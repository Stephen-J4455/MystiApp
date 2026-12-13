begin;
create schema if not exists mysti_order_private;
create table if not exists mysti_order_private.dispatches(
  id uuid primary key default gen_random_uuid(), channel text not null, key text not null,
  account text not null, phone text not null, package text, provider text not null,
  started timestamptz default now(), receipt text, decision text, reviewer uuid
);
alter table mysti_order_private.dispatches enable row level security;
revoke all on mysti_order_private.dispatches from public,anon,authenticated;
create unique index if not exists dispatch_open on mysti_order_private.dispatches(channel,key) where decision is null;
create unique index if not exists dispatch_number on mysti_order_private.dispatches(account,phone) where decision is null;

-- Record the attempt atomically with the existing pre-send claim.
create or replace function mysti_order_private.track_dispatch() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  r jsonb := to_jsonb(new);
  app boolean := tg_table_name in ('orders','agent_orders');
  store boolean := tg_table_name='mysti_store_payments';
  k text := case when app then r->>'id' when store then r->>'reference' else r->>'order_id' end;
  reason text := r->>'provider_deferred_reason';
  ref text := case when app then r->>'jehuca_order_id' else r->>'provider_order_id' end;
  vendor text := coalesce(r->>'provider_name',r#>>'{package,provider}','jehuca');
  pkg text := coalesce(r->>'offer_title',concat(r#>>'{package,network}',' ',r#>>'{package,size}','GB'));
  who text := case when app then 'app:'||coalesce(r->>'agent_id',r->>'user_id')
    when store then 'store:'||(r->>'seller_id') else 'api:'||(r->>'owner_id') end;
  recipient text := right(regexp_replace(coalesce(r->>'recipient_phone',r->>'phone'),'[^0-9]','','g'),9);
  d mysti_order_private.dispatches;
begin
  if r->>'is_test'='true' then return new; end if;
  if store and tg_op='INSERT' and exists(select from mysti_order_private.dispatches
    where account=who and phone=recipient and decision is null) then raise exception 'Recipient under review'; end if;
  if (app and reason='provider_submission_started' and to_jsonb(old)->>'provider_deferred_reason' is distinct from reason)
    or (not app and new.status='dispatching' and old.status is distinct from 'dispatching') then
    if not app and not store then
      select provider,concat(network,' ',bundle) into strict vendor,pkg from public.mysti_partner_packages
        where id=(r->>'package_id')::uuid;
    end if;
    insert into mysti_order_private.dispatches(channel,key,account,phone,package,provider)
      values(tg_table_name,k,who,recipient,pkg,vendor);
    if app then new.status:='processing'; end if;
    return new;
  end if;
  select * into d from mysti_order_private.dispatches where channel=tg_table_name and key=k and decision is null for update;
  if not found then return new; end if;
  if nullif(trim(ref),'') is not null and new.status in ('submitted','sent_to_provider','processing','completed','delivered','failed') then
    if d.receipt is not null and d.receipt<>ref then raise exception 'Reference mismatch'; end if;
    update mysti_order_private.dispatches set decision='accepted',receipt=ref where id=d.id;
  elsif d.receipt is null and (reason in ('provider_rejected','balance_check_failed','insufficient_api_balance')
    or (store and new.status='queued' and old.status='dispatching')) then
    update mysti_order_private.dispatches set decision='deferred' where id=d.id;
  elsif app and new.status in ('pending','processing') and reason in ('provider_outcome_unknown','provider_response_missing_order_id') then
    new.status:='processing';
  elsif (app and (new.status is distinct from old.status or reason is distinct from to_jsonb(old)->>'provider_deferred_reason'))
    or (not app and new.status not in ('dispatching','provider_review')) then
    raise exception 'Resolve this order in Needs reconciliation first';
  end if;
  return new;
end;
$$;
create or replace trigger track_dispatch before update of status,provider_deferred_reason,jehuca_order_id on public.orders
for each row execute function mysti_order_private.track_dispatch();
create or replace trigger track_dispatch before update of status,provider_deferred_reason,jehuca_order_id on public.agent_orders
for each row execute function mysti_order_private.track_dispatch();
create or replace trigger track_dispatch before insert or update of status,provider_order_id on public.mysti_store_payments
for each row execute function mysti_order_private.track_dispatch();
create or replace trigger track_dispatch before insert or update of status,provider_order_id on public.mysti_partner_orders
for each row execute function mysti_order_private.track_dispatch();

-- A competing retry cannot debit a held order before winning the claim.
create or replace function public.mysti_claim_held_dispatch(p_super_agent_id uuid,p_amount numeric,p_reference text,p_order_id bigint,p_reason text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare result jsonb;
begin
  perform from public.agent_orders where id=p_order_id and super_agent_id=p_super_agent_id
    and status='held' and jehuca_order_id is null and base_amount=p_amount for update;
  if not found then raise exception 'Held order changed'; end if;
  result:=public.debit_super_agent_wallet(p_super_agent_id,p_amount,p_reference,p_order_id,p_reason);
  if result->>'success'='true' then
    update public.agent_orders set provider_deferred_reason='provider_submission_started',
      provider_deferred_at=now(),status='processing' where id=p_order_id;
  end if;
  return result;
end;
$$;
revoke all on function public.mysti_claim_held_dispatch(uuid,numeric,text,bigint,text) from public,anon,authenticated;
grant execute on function public.mysti_claim_held_dispatch(uuid,numeric,text,bigint,text) to service_role;

create or replace function public.mysti_dispatch_receipt(p_channel text,p_key text,p_ref text)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  update mysti_order_private.dispatches set receipt=trim(p_ref) where channel=p_channel and key=p_key
    and started>now()-interval '2 minutes' and decision is null and receipt is null and length(trim(p_ref)) between 1 and 200;
  return found;
end;
$$;
revoke all on function public.mysti_dispatch_receipt(text,text,text) from public,anon,authenticated;
grant execute on function public.mysti_dispatch_receipt(text,text,text) to service_role;

create or replace function mysti_order_private.recover(p_id uuid, action text, supplied text)
returns void language plpgsql security definer set search_path='' as $$
declare
  d mysti_order_private.dispatches;
  ref text;
  target text;
  payment text;
  oid uuid;
  n integer;
begin
  select * into strict d from mysti_order_private.dispatches where id=p_id and decision is null
    and started<now()-interval '2 minutes' for update;
  ref:=coalesce(d.receipt,nullif(trim(supplied),''));
  if action is null or action not in ('link','delivered','absent') or
    (action='link' and ref is null) or (action='absent' and ref is not null) then raise exception 'Invalid resolution'; end if;
  if ref is not null then
    perform pg_advisory_xact_lock(hashtextextended(d.provider||ref,0));
    if exists(select from mysti_order_private.dispatches where receipt=ref and provider=d.provider and id<>d.id)
      or exists(select from public.orders where jehuca_order_id=ref and provider_name=d.provider)
      or exists(select from public.agent_orders where jehuca_order_id=ref and provider_name=d.provider)
      or exists(select from public.mysti_store_payments where provider_order_id=ref)
      or exists(select from public.mysti_partner_orders where provider_order_id=ref)
    then raise exception 'Reference already linked'; end if;
  end if;
  update mysti_order_private.dispatches set decision=action,receipt=ref,reviewer=auth.uid() where id=p_id;
  if d.channel in ('orders','agent_orders') then
    target:=case action when 'absent' then 'pending' when 'delivered' then 'delivered' else 'processing' end;
    execute format('update public.%I set status=$1,jehuca_order_id=$2,provider_deferred_reason=null,
      provider_deferred_at=null,%I=$3 %s where id=$4 and jehuca_order_id is null and status in (''processing'',''pending'')
      returning payment_reference',d.channel,d.provider||'_order_status',
      case when d.channel='agent_orders' and action<>'absent' then ',settlement_status=''settled'',transaction_status=''success''' else '' end)
      into payment using target,ref,case action when 'delivered' then 'delivered' when 'link' then 'accepted' end,d.key::bigint;
    get diagnostics n=row_count;
    if n<>1 then raise exception 'Order changed'; end if;
    if action<>'absent' then
      update public.payment_transactions set jehuca_order_id=ref,provider_name=d.provider,
        status='processing',settlement_status=case when d.channel='agent_orders' then 'settled' else settlement_status end
        where (payment_reference=payment or (payment is null and order_id=d.key::bigint and order_type='agent' and d.channel='agent_orders'))
        and jehuca_order_id is null and status not in ('cancelled','refunded');
    end if;
  elsif d.channel='mysti_store_payments' then
    target:=case action when 'absent' then 'queued' when 'delivered' then 'provider_review' else 'sent_to_provider' end;
    update public.mysti_store_payments set status=target,provider_order_id=ref,updated_at=now()
      where reference=d.key and status in ('dispatching','provider_review') and provider_order_id is null returning order_id into strict oid;
    update public.mysti_store_orders set status=target,provider_order_id=ref,payment_updated_at=now(),admin_status=null
      where id=oid and status in ('dispatching','provider_review') and coalesce(admin_status,'processing') in ('pending','processing');
    if not found then raise exception 'Store order changed'; end if;
    if action='delivered' and not mysti_store_private.set_order_status(oid,'delivered',null) then raise exception 'Delivery not recorded'; end if;
  else
    update public.mysti_partner_orders set status=case action when 'absent' then 'provider_review'
      when 'delivered' then 'delivered' else 'submitted' end,provider_order_id=ref
      where order_id=d.key::uuid and status in ('dispatching','provider_review') and provider_order_id is null;
    if not found then raise exception 'Partner order changed'; end if;
  end if;
end;
$$;
revoke all on function mysti_order_private.recover(uuid,text,text) from public,anon,authenticated;

create or replace function public.mysti_reconciliation(p_id uuid default null,p_action text default null,p_ref text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null or public.mysti_store_is_admin() is not true then raise exception 'Admin access required'; end if;
  if p_id is not null then perform mysti_order_private.recover(p_id,p_action,p_ref); end if;
  return coalesce((select jsonb_agg(q) from (select id,channel,key,phone,package,provider,started,receipt
    from mysti_order_private.dispatches where decision is null and started<now()-interval '2 minutes' order by started) q),'[]');
end;
$$;
revoke all on function public.mysti_reconciliation(uuid,text,text) from public,anon;
grant execute on function public.mysti_reconciliation(uuid,text,text) to authenticated;

create or replace function mysti_order_private.replay_receipts() returns void language plpgsql set search_path='' as $$
declare item uuid;
begin
  for item in select id from mysti_order_private.dispatches where decision is null and receipt is not null
    and started<now()-interval '2 minutes' for update skip locked loop
    begin
      perform mysti_order_private.recover(item,'link',null);
    exception when others then raise warning 'Recovery % failed %',item,sqlstate;
    end;
  end loop;
end;
$$;
revoke all on function mysti_order_private.replay_receipts() from public,anon,authenticated;
insert into mysti_order_private.dispatches(channel,key,account,phone,package,provider,started)
select 'mysti_store_payments',p.reference,'store:'||p.seller_id,right(p.phone,9),concat(o.network,' ',o.bundle),
  p.package->>'provider',p.updated_at from public.mysti_store_payments p join public.mysti_store_orders o on o.id=p.order_id
where p.status='provider_review' and o.status='provider_review' and not p.is_test and p.provider_order_id is null
  and not exists (select 1 from mysti_order_private.dispatches d
                  where d.channel='mysti_store_payments' and d.key=p.reference)
  and coalesce(o.admin_status,'processing') in ('pending','processing') on conflict do nothing;

create or replace function mysti_order_private.guard_store_review() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.admin_status is distinct from old.admin_status and exists(
    select from public.mysti_store_payments p join mysti_order_private.dispatches d on d.key=p.reference
    where p.order_id=new.id and d.channel='mysti_store_payments' and d.decision is null)
  then raise exception 'Resolve this order in Needs reconciliation first'; end if;
  return new;
end;
$$;
create or replace trigger guard_store_review before update of admin_status on public.mysti_store_orders
for each row execute function mysti_order_private.guard_store_review();
select cron.schedule('mysti-dispatch-recovery','*/5 * * * *','select mysti_order_private.replay_receipts()');
commit;
