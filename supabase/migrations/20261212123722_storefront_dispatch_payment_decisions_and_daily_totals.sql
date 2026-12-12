begin;

alter table public.mysti_store_orders
  drop constraint mysti_store_orders_status_check,
  add constraint mysti_store_orders_status_check check (status in (
    'pending', 'fulfilled', 'declined', 'awaiting_payment', 'dispatching',
    'sent_to_provider', 'provider_review', 'test_paid', 'queued', 'unpaid', 'cancelled', 'refunded'
  ));
alter table public.mysti_store_payments
  drop constraint mysti_store_payments_status_check,
  add constraint mysti_store_payments_status_check check (status in (
    'awaiting_payment', 'dispatching', 'sent_to_provider', 'provider_review',
    'test_paid', 'queued', 'unpaid', 'cancelled', 'refunded'
  ));

create or replace function mysti_store_private.set_order_status(
  p_order_id uuid, p_status text, p_previous_status text
)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  checkout_status text;
begin
  if auth.uid() is null or not public.mysti_store_is_admin() then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  perform 1 from public.mysti_store_payments where order_id = p_order_id for no key update;
  update public.mysti_store_orders
     set admin_status = p_status
   where id = p_order_id
     and status not in ('awaiting_payment', 'dispatching', 'queued', 'test_paid', 'unpaid', 'cancelled', 'refunded')
     and admin_status is not distinct from p_previous_status
  returning status into checkout_status;
  if not found then return false; end if;
  if p_status in ('completed', 'delivered') then
    perform mysti_store_private.credit_commission(p_order_id);
  end if;
  return true;
end;
$$;

-- The payment row is also locked by the existing Paystack claim RPC.
create function mysti_store_private.resolve_unsubmitted_order(p_order_id uuid, p_test boolean, p_action text)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  payment public.mysti_store_payments%rowtype;
  buyer uuid;
  wallet_owner uuid;
  refund_amount numeric;
  refund_reference text;
  final_status text;
  credit jsonb;
begin
  if p_action is null or p_action not in ('cancel', 'unpaid') then
    raise exception 'Invalid payment decision';
  end if;
  select * into payment from public.mysti_store_payments
    where order_id = p_order_id and is_test = p_test for update;
  if not found or payment.status not in ('awaiting_payment', 'queued') then
    raise exception 'This order has already been resolved or dispatch has started';
  end if;

  if p_action = 'unpaid' then
    if payment.transaction_id is not null then raise exception 'Payment is already confirmed'; end if;
    final_status := 'unpaid';
  elsif payment.transaction_id is not null and not payment.is_test then
    -- Only an authenticated account with a verified matching address and an
    -- existing wallet can receive a guest checkout refund.
    select u.id,
      case when lower(trim(p.role::text)) in ('agent', 'subagent', 'sub_agent')
        then p.super_agent_id else u.id end
    into strict buyer, wallet_owner
    from auth.users u
    join public.user_profiles p on p.id = u.id
    join public.super_agent_wallets w on w.super_agent_id = u.id
    where lower(u.email) = lower(payment.email) and u.email_confirmed_at is not null;
    if wallet_owner is null then raise exception 'The customer wallet does not have a backing account'; end if;
    refund_amount := (payment.amount::numeric + payment.checkout_charge_pesewas) / 100;
    refund_reference := 'storefront-refund-' || p_order_id;
    credit := public.credit_super_agent_wallet(wallet_owner, refund_amount,
      refund_reference, 'storefront_order_refund', jsonb_build_object('order_id', p_order_id, 'buyer_id', buyer));
    if credit->>'success' is distinct from 'true' then raise exception 'Wallet credit failed'; end if;
    if buyer <> wallet_owner then
      credit := public.credit_super_agent_wallet(buyer, refund_amount,
        refund_reference || ':mirror', 'storefront_order_refund', jsonb_build_object('order_id', p_order_id, 'buyer_id', buyer));
      if credit->>'success' is distinct from 'true' then raise exception 'Wallet credit failed'; end if;
    end if;
    final_status := 'refunded';
  else
    final_status := 'cancelled';
  end if;

  update public.mysti_store_payments set status = final_status, updated_at = now() where order_id = p_order_id;
  update public.mysti_store_orders set status = final_status, admin_status = null, payment_updated_at = now()
    where id = p_order_id;
  if not found then raise exception 'Storefront order is missing'; end if;
  return final_status;
exception
  when no_data_found or too_many_rows then
    raise exception 'The confirmed payment could not be matched to one customer wallet';
end;
$$;

revoke all on function mysti_store_private.resolve_unsubmitted_order(uuid,boolean,text) from public, anon, authenticated;
grant usage on schema mysti_store_private to service_role;
grant execute on function mysti_store_private.resolve_unsubmitted_order(uuid,boolean,text) to service_role;

create function public.mysti_store_resolve_unsubmitted_order(p_order_id uuid, p_test boolean, p_action text)
returns text language sql security invoker set search_path = '' as $$
  select mysti_store_private.resolve_unsubmitted_order(p_order_id, p_test, p_action);
$$;

create function public.mysti_store_retry_queued_payment(p_reference text)
returns setof public.mysti_store_payments
language plpgsql security invoker set search_path = '' as $$
declare
  payment public.mysti_store_payments%rowtype;
begin
  update public.mysti_store_payments set status = 'dispatching', updated_at = now()
    where reference = p_reference and status = 'queued' and transaction_id is not null and not is_test
    returning * into payment;
  if not found then return; end if;
  update public.mysti_store_orders set status = 'dispatching', payment_updated_at = now() where id = payment.order_id;
  if not found then raise exception 'Storefront order is missing'; end if;
  return next payment;
end;
$$;

create function public.mysti_store_queue_payment(p_reference text)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  order_uuid uuid;
begin
  update public.mysti_store_payments set status = 'queued', updated_at = now()
    where reference = p_reference and status = 'dispatching' and provider_order_id is null
    returning order_id into order_uuid;
  if not found then return 'provider_review'; end if;
  update public.mysti_store_orders set status = 'queued', admin_status = null, payment_updated_at = now()
    where id = order_uuid;
  if not found then raise exception 'Storefront order is missing'; end if;
  return 'queued';
end;
$$;

revoke all on function public.mysti_store_resolve_unsubmitted_order(uuid,boolean,text),
  public.mysti_store_retry_queued_payment(text), public.mysti_store_queue_payment(text) from public, anon, authenticated;
grant execute on function public.mysti_store_resolve_unsubmitted_order(uuid,boolean,text),
  public.mysti_store_retry_queued_payment(text), public.mysti_store_queue_payment(text) to service_role;
create or replace function public.mysti_store_lookup_orders(p_slug text, p_phone text, p_email text, p_test boolean)
returns table(network text, bundle text, price_pesewas integer, status text, created_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select o.network, o.bundle, p.amount + p.checkout_charge_pesewas,
    case
      when o.status in ('test_paid', 'awaiting_payment', 'queued', 'unpaid', 'cancelled', 'refunded') then o.status
      when d.source = 'provider' and o.status = 'sent_to_provider'
        then coalesce(o.provider_status, nullif(o.admin_status, 'pending'), o.status)
      when o.admin_status is not null then o.admin_status
      when o.status in ('dispatching', 'provider_review') then 'processing'
      else o.status
    end,
    o.created_at
  from public.mysti_stores s
  join public.user_profiles u on u.id = s.owner_id
  join public.mysti_store_payments p on p.seller_id = s.owner_id
  join public.mysti_store_orders o on o.id = p.order_id and o.owner_id = s.owner_id
  left join public.mysti_order_status_display d on d.audience = 'storefront' and d.provider = p.package->>'provider'
  where s.slug = p_slug and s.published
    and lower(trim(u.role::text)) in ('agent', 'subagent', 'sub_agent', 'superagent', 'super_agent')
    and p.phone = p_phone and p.email = p_email and p.is_test = p_test
  order by p.created_at desc, p.order_id desc limit 20;
$$;

revoke all on function public.mysti_store_lookup_orders(text,text,text,boolean) from public, anon, authenticated;
grant execute on function public.mysti_store_lookup_orders(text,text,text,boolean) to service_role;


create or replace function public.mysti_admin_daily_profit(p_limit integer default 30, p_before date default null)
returns table(day date, purchase_total numeric, profit numeric, purchase_count bigint, missing_cost_count bigint)
language plpgsql stable security definer set search_path = '' as $$
declare
  today date := (now() at time zone 'UTC')::date;
  earliest date;
  cutoff date := least(p_before, today);
  page_size integer := greatest(1, least(coalesce(p_limit, 30), 90));
begin
  if not exists (select 1 from public.user_profiles p where p.id = (select auth.uid())
      and lower(trim(p.role::text)) = 'admin') then
    raise exception 'Dashboard access required' using errcode = '42501';
  end if;
  if p_before is null then
    return query select * from mysti_reporting_private.calculate_daily_profit(today, today + 1);
    return;
  end if;
  select least(
    (select min(created_at) from public.payment_transactions),
    (select min(created_at) from public.mysti_partner_orders where not is_test),
    (select min(created_at) from public.mysti_store_payments where not is_test)
  ) at time zone 'UTC' into earliest;
  return query
    select d.* from mysti_reporting_private.calculate_daily_profit(
      greatest(least(earliest, today - 6), cutoff - page_size), cutoff
    ) d order by d.day desc;
end;
$$;

commit;
