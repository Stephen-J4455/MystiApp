begin;

alter table public.mysti_store_commissions add column reversed_at timestamptz;
alter table public.mysti_store_payments add column admin_base_pesewas integer
  check (admin_base_pesewas > 0);

create function mysti_store_private.order_failed(p_status text, p_admin text, p_provider text)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(p_admin, case when p_status = 'sent_to_provider' then p_provider end, p_status)
    in ('failed', 'cancelled', 'refunded', 'declined');
$$;

create function mysti_store_private.initialize_commission_state() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  failed boolean;
begin
  select mysti_store_private.order_failed(o.status, o.admin_status, o.provider_status)
    into failed from public.mysti_store_orders o where o.id = new.order_id for no key update;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.seller_id::text, 4139));
  if failed then new.reversed_at := now(); end if;
  return new;
end;
$$;

create function mysti_store_private.sync_commission_state() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  seller uuid;
  failed boolean := mysti_store_private.order_failed(new.status, new.admin_status, new.provider_status);
begin
  if failed is not distinct from mysti_store_private.order_failed(old.status, old.admin_status, old.provider_status)
    then return new; end if;
  select c.seller_id into seller from public.mysti_store_commissions c where c.order_id = new.id;
  if not found then return new; end if;

  -- Serialize the adjustment with both ways of spending commission.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(seller::text, 4139));
  update public.mysti_store_commissions
     set reversed_at = case when failed then coalesce(reversed_at, now()) end
   where order_id = new.id;
  return new;
end;
$$;

revoke all on function mysti_store_private.initialize_commission_state(),
  mysti_store_private.sync_commission_state() from public, anon, authenticated, service_role;

create trigger mysti_initialize_commission_state before insert on public.mysti_store_commissions
  for each row execute function mysti_store_private.initialize_commission_state();
create trigger mysti_sync_commission_state
  after update of status, admin_status, provider_status on public.mysti_store_orders
  for each row execute function mysti_store_private.sync_commission_state();

update public.mysti_store_commissions c set reversed_at = now()
from public.mysti_store_orders o where o.id = c.order_id
  and mysti_store_private.order_failed(o.status, o.admin_status, o.provider_status);

create or replace function public.mysti_store_commission_wallet()
returns table(available_pesewas bigint, minimum_pesewas integer)
language sql stable security invoker set search_path = '' as $$
  select
    (select coalesce(sum(c.amount_pesewas), 0) from public.mysti_store_commissions c
     where c.seller_id = (select auth.uid()) and c.reversed_at is null)
    - (select coalesce(sum(w.amount_pesewas), 0) from public.mysti_store_withdrawals w
       where w.seller_id = (select auth.uid()) and w.status in ('pending', 'paid'))
    - (select coalesce(sum(t.amount_pesewas), 0) from public.mysti_store_commission_transfers t
       where t.seller_id = (select auth.uid())),
    s.minimum_pesewas
  from public.mysti_store_commission_settings s where s.id;
$$;

create function mysti_store_private.admin_base(product jsonb, historical_sale timestamptz default null)
returns integer language sql stable set search_path = '' as $$
  select case when historical_sale is null or p.updated_at <= historical_sale
    then round(p.base_price * 100)::integer end
  from public.package_pricing p
  where p.is_active and p.provider = product->>'provider'
    and trim(p.package_id) = product->>'id'
    and regexp_replace(replace(replace(upper(trim(p.network)), 'VODAFONE', 'TELECEL'), 'VOD', 'TELECEL'), '^(AIRTELTIGO|AIRTEL)$', 'AT')
      = regexp_replace(replace(replace(upper(trim(product->>'network')), 'VODAFONE', 'TELECEL'), 'VOD', 'TELECEL'), '^(AIRTELTIGO|AIRTEL)$', 'AT')
    and p.base_price > 0 and p.base_price <= 100000
  order by p.updated_at desc nulls last, p.id desc limit 1;
$$;

create function mysti_store_private.snapshot_admin_base() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.admin_base_pesewas := mysti_store_private.admin_base(new.package);
  return new;
end;
$$;

revoke all on function mysti_store_private.admin_base(jsonb,timestamptz),
  mysti_store_private.snapshot_admin_base() from public, anon, authenticated, service_role;

create trigger mysti_store_snapshot_admin_base before insert on public.mysti_store_payments
  for each row execute function mysti_store_private.snapshot_admin_base();

update public.mysti_store_payments p
set admin_base_pesewas = mysti_store_private.admin_base(p.package, p.created_at)
where not p.is_test;

create function public.mysti_store_profit_insights() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.mysti_store_is_admin() then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  return (
    with sales as (
      select p.created_at, p.amount, p.admin_base_pesewas, p.paystack_fee,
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
      select *, admin_base_pesewas - cost - paystack_fee as gain from sales
    ), periods(key, starts_at) as (
      values ('today', date_trunc('day', now(), 'UTC')),
        ('week', date_trunc('week', now(), 'UTC')),
        ('month', date_trunc('month', now(), 'UTC')),
        ('year', date_trunc('year', now(), 'UTC')),
        ('all_time', '-infinity'::timestamptz)
    ), totals as (
      select p.key, jsonb_build_object(
        'transactions', count(o.created_at),
        'gross_sales', coalesce(sum(o.amount), 0) / 100.0,
        'platform_revenue', coalesce(sum(o.admin_base_pesewas) filter (where o.gain is not null), 0) / 100.0,
        'api_cost', coalesce(sum(o.cost) filter (where o.gain is not null), 0) / 100,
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
