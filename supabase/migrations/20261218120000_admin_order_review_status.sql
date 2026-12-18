begin;

-- Resolve only an aged, receipt-free submission. Reuse the existing recovery
-- transaction for settlement, audit history and the storefront payment pair.
create or replace function public.mysti_resolve_order_status(
  p_channel text, p_key text, p_status text
) returns void language plpgsql security definer set search_path = '' as $$
declare
  attempt uuid;
  dispatch_key text;
  outcome text;
  eligible boolean;
begin
  if auth.uid() is null or public.mysti_store_is_admin() is not true then
    raise exception 'Admin access required' using errcode = '42501';
  end if;
  if p_channel = 'mysti_store_payments' and p_status = 'pending' then
    select p.reference into dispatch_key
      from public.mysti_store_payments p join public.mysti_store_orders o on o.id=p.order_id
      where o.id=p_key::uuid and p.status='provider_review' and o.status='provider_review'
        and p.transaction_id is not null and not p.is_test
        and p.provider_order_id is null and o.provider_order_id is null
        and coalesce(o.admin_status,'processing') in ('pending','processing')
      for update of p,o;
  elsif p_channel in ('orders','agent_orders')
    and p_status in ('pending','failed','expired','completed','delivered') then
    execute format('select true from public.%I where id=$1 and status in (''pending'',''processing'')
      and jehuca_order_id is null and provider_order_id is null for update', p_channel)
      into eligible using p_key::bigint;
    if eligible then dispatch_key := p_key; end if;
  else
    raise exception 'Unsupported review decision';
  end if;

  select id into attempt from mysti_order_private.dispatches
    where channel=p_channel and key=dispatch_key and decision is null and receipt is null
      and started < now()-interval '2 minutes' for update nowait;
  if not found then
    raise exception 'Wait two minutes after submission and refresh. If a receipt exists, link it in Needs reconciliation.';
  end if;
  outcome := case when p_status in ('completed','delivered') then 'delivered' else 'absent' end;
  perform mysti_order_private.recover(attempt,outcome,null);
  if p_channel in ('orders','agent_orders') and p_status in ('completed','failed','expired') then
    execute format('update public.%I set status=$1 where id=$2',p_channel)
      using p_status,p_key::bigint;
  end if;
end;
$$;
revoke all on function public.mysti_resolve_order_status(text,text,text) from public,anon;
grant execute on function public.mysti_resolve_order_status(text,text,text) to authenticated;
commit;
