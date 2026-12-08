begin;

-- Existing payments keep their original bundle-only total.
alter table public.mysti_store_payments
  add column checkout_charge_pesewas integer not null default 0,
  add constraint mysti_store_checkout_charge_check check (checkout_charge_pesewas between 0 and amount);

alter table public.mysti_store_payments
  drop constraint if exists mysti_store_payments_paystack_fee_check,
  add constraint mysti_store_payments_paystack_fee_check
    check (paystack_fee between 0 and amount::bigint + checkout_charge_pesewas);

create function public.mysti_store_checkout_charge_bps() returns integer
language sql stable security invoker set search_path = '' as $$
  select round(100 * least(100, greatest(0, coalesce(
    (select normal_user_percent from public.payment_charge_settings
     order by updated_at desc nulls last, id desc limit 1),
    1.95
  ))))::integer;
$$;
revoke all on function public.mysti_store_checkout_charge_bps() from public, anon, authenticated;
grant execute on function public.mysti_store_checkout_charge_bps() to service_role;

create function public.mysti_store_reserve_charged_payment(
  p_slug text, p_offer_id uuid, p_price integer, p_phone text, p_request_id uuid,
  p_network text, p_bundle text, p_email text, p_reference text, p_is_test boolean, p_package jsonb,
  p_expected_charge integer
) returns text
language plpgsql security invoker set search_path = '' as $$
declare
  previous_charge integer;
  charge integer;
  result text;
begin
  if p_price is null or p_price not between 1 and 10000000
    or p_expected_charge is null or p_expected_charge not between 0 and p_price then return 'invalid'; end if;

  -- The original reservation also takes this lock. Take it before reading a
  -- prior charge so concurrent retries cannot change a reserved total.
  perform 1 from public.mysti_stores where slug = p_slug for no key update;
  if not found then return 'unavailable'; end if;

  select checkout_charge_pesewas into previous_charge
    from public.mysti_store_payments where order_id = p_request_id;
  charge := coalesce(previous_charge, (
    (p_price::bigint * public.mysti_store_checkout_charge_bps() + 5000) / 10000
  )::integer);
  if charge <> p_expected_charge then return 'charge_changed'; end if;

  result := public.mysti_store_reserve_payment(
    p_slug, p_offer_id, p_price, p_phone, p_request_id,
    p_network, p_bundle, p_email, p_reference, p_is_test, p_package
  );
  if result = 'accepted' and previous_charge is null then
    update public.mysti_store_payments set checkout_charge_pesewas = charge where order_id = p_request_id;
  end if;
  return result;
end;
$$;
revoke all on function public.mysti_store_reserve_charged_payment(text,uuid,integer,text,uuid,text,text,text,text,boolean,jsonb,integer)
  from public, anon, authenticated;
grant execute on function public.mysti_store_reserve_charged_payment(text,uuid,integer,text,uuid,text,text,text,text,boolean,jsonb,integer)
  to service_role;

create or replace function public.mysti_store_claim_payment(
  p_reference text, p_transaction_id text, p_paystack_fee integer
)
returns setof public.mysti_store_payments
language plpgsql security invoker set search_path = '' as $$
begin
  return query select * from public.mysti_store_claim_payment(p_reference, p_transaction_id);

  update public.mysti_store_payments
     set paystack_fee = p_paystack_fee
   where reference = p_reference and transaction_id = p_transaction_id
     and paystack_fee is null and p_paystack_fee between 0 and amount::bigint + checkout_charge_pesewas;
end;
$$;
create or replace function public.mysti_store_lookup_orders(p_slug text, p_phone text, p_email text, p_test boolean)
returns table(network text, bundle text, price_pesewas integer, status text, created_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select o.network, o.bundle, p.amount + p.checkout_charge_pesewas,
    case
      when o.status in ('awaiting_payment', 'test_paid') then o.status
      when d.source = 'provider' and o.status = 'sent_to_provider' and o.provider_status is not null then o.provider_status
      when o.admin_status is not null then o.admin_status
      when d.source is distinct from 'internal' and o.status = 'sent_to_provider' and o.provider_status is not null then o.provider_status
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

create or replace function public.mysti_store_profit_insights() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.mysti_store_is_admin() then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  return (
    with sales as (
      select p.created_at, p.amount, p.checkout_charge_pesewas, p.admin_base_pesewas, p.paystack_fee,
        case when p.package->>'cost' ~ '^[0-9]{1,8}(\.[0-9]{1,4})?$'
          then (p.package->>'cost')::numeric end as cost
      from public.mysti_store_payments p
      left join public.mysti_store_orders o on o.id = p.order_id
      left join public.mysti_store_commissions c on c.order_id = p.order_id
      where not p.is_test and p.transaction_id is not null
        and (p.status = 'sent_to_provider' or o.admin_status in ('completed', 'delivered'))
        and c.reversed_at is null
        and not coalesce(mysti_store_private.order_failed(o.status, o.admin_status, o.provider_status), false)
    ), orders as (
      select *, admin_base_pesewas + checkout_charge_pesewas - cost - paystack_fee as gain from sales
    ), periods(key, starts_at) as (
      values ('today', date_trunc('day', now(), 'UTC')),
        ('week', date_trunc('week', now(), 'UTC')),
        ('month', date_trunc('month', now(), 'UTC')),
        ('year', date_trunc('year', now(), 'UTC')),
        ('all_time', '-infinity'::timestamptz)
    ), totals as (
      select p.key, jsonb_build_object(
        'transactions', count(o.created_at),
        'gross_sales', coalesce(sum(o.amount + o.checkout_charge_pesewas), 0) / 100.0,
        'platform_revenue', coalesce(sum(o.admin_base_pesewas) filter (where o.gain is not null), 0) / 100.0,
        'api_cost', coalesce(sum(o.cost) filter (where o.gain is not null), 0) / 100,
        'checkout_charge', coalesce(sum(o.checkout_charge_pesewas), 0) / 100.0,
        'paystack_charge', coalesce(sum(o.paystack_fee) filter (where o.gain is not null), 0) / 100.0,
        'gain', coalesce(sum(o.gain), 0) / 100,
        'missing_pricing_orders', count(o.created_at) filter (where o.gain is null)
      ) as metrics
      from periods p left join orders o on o.created_at >= p.starts_at
      group by p.key
    ), trend as (
      select (created_at at time zone 'UTC')::date as day, sum(gain) / 100 as storefront
      from orders where gain is not null
        and created_at >= date_trunc('day', now(), 'UTC') - interval '13 days'
      group by 1
    )
    select jsonb_build_object(
      'periods', (select jsonb_object_agg(key, metrics) from totals),
      'daily_trend', coalesce((select jsonb_agg(to_jsonb(trend)) from trend), '[]'::jsonb)
    )
  );
end;
$$;

revoke all on function public.mysti_store_profit_insights() from public, anon;
grant execute on function public.mysti_store_profit_insights() to authenticated;

commit;
