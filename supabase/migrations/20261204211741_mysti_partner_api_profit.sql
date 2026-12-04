begin;

alter table public.mysti_partner_orders
  add column if not exists provider_cost_pesewas integer check (provider_cost_pesewas >= 0);

create or replace function public.mysti_partner_purchase_with_cost(
  p_owner uuid, p_test boolean, p_key text, p_digest text, p_package uuid,
  p_phone text, p_price integer, p_provider_cost integer
)
returns jsonb
language plpgsql set search_path = ''
as $$
declare
  purchase jsonb;
begin
  if not p_test and (p_provider_cost is null or p_provider_cost < 0 or p_provider_cost > p_price) then
    return jsonb_build_object('result', 'package_unavailable');
  end if;

  purchase := public.mysti_partner_purchase(p_owner, p_test, p_key, p_digest, p_package, p_phone, p_price);
  if purchase ->> 'result' = 'created' and not p_test then
    update public.mysti_partner_orders
    set provider_cost_pesewas = p_provider_cost
    where order_id = (purchase ->> 'order_id')::uuid;
  end if;
  return purchase;
end;
$$;

revoke all on function public.mysti_partner_purchase_with_cost(uuid, boolean, text, text, uuid, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.mysti_partner_purchase_with_cost(uuid, boolean, text, text, uuid, text, integer, integer)
  to service_role;

create or replace function public.mysti_partner_profit_insights()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.user_profiles
    where id = (select auth.uid()) and lower(trim(role::text)) = 'admin'
  ) then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  return (
    with orders as (
      select created_at, price_pesewas, provider_cost_pesewas
      from public.mysti_partner_orders
      where not is_test and status in ('submitted', 'delivered')
    ),
    periods(key, starts_at) as (
      values
        ('today', date_trunc('day', now(), 'UTC')),
        ('week', date_trunc('week', now(), 'UTC')),
        ('month', date_trunc('month', now(), 'UTC')),
        ('year', date_trunc('year', now(), 'UTC')),
        ('all_time', '-infinity'::timestamptz)
    ),
    totals as (
      select p.key, jsonb_build_object(
        'transactions', count(o.created_at),
        'gross_sales', coalesce(sum(o.price_pesewas), 0) / 100.0,
        'profit_revenue', coalesce(sum(o.price_pesewas) filter (where o.provider_cost_pesewas is not null), 0) / 100.0,
        'api_cost', coalesce(sum(o.provider_cost_pesewas), 0) / 100.0,
        'gain', coalesce(sum(o.price_pesewas - o.provider_cost_pesewas), 0) / 100.0,
        'missing_api_cost_orders', count(o.created_at) filter (where o.provider_cost_pesewas is null)
      ) as metrics
      from periods p
      left join orders o on o.created_at >= p.starts_at
      group by p.key
    ),
    trend as (
      select (created_at at time zone 'UTC')::date as day,
        sum(price_pesewas - provider_cost_pesewas) / 100.0 as partner_api
      from orders
      where provider_cost_pesewas is not null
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

revoke all on function public.mysti_partner_profit_insights() from public, anon, authenticated;
grant execute on function public.mysti_partner_profit_insights() to authenticated;

commit;
