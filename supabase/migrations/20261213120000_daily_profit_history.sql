begin;

-- Keep the no-argument Insights calls at 14 days. The admin history page
-- requests the same aggregates without the daily trend cutoff.

CREATE OR REPLACE function public.get_admin_channel_revenue_analytics(p_all_days boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  result jsonb;
  include_daily_gross_sales boolean := coalesce(public.mysti_store_is_admin(), false);
BEGIN
  IF p_all_days AND (auth.uid() IS NULL OR NOT include_daily_gross_sales) THEN
    RAISE EXCEPTION 'Admin access required' USING errcode = '42501';
  END IF;
  WITH
  payment_rows AS (
    SELECT
      pt.created_at,
      CASE
        -- Wallet-funded sub-agent orders are stored as regular orders. The
        -- mirrored debit is the reliable discriminator for historic rows
        -- whose buyer_type was recorded as super_agent.
        WHEN pt.order_type = 'regular'
          AND EXISTS (
            SELECT 1
            FROM public.super_agent_wallet_ledger AS mirror
            WHERE mirror.order_id = pt.order_id
              AND mirror.entry_type = 'debit'
              AND mirror.reason = 'sub_agent_package_purchase'
          )
          THEN 'sub_agent'
        WHEN pt.order_type = 'agent' THEN 'sub_agent'
        ELSE COALESCE(
          NULLIF(pt.buyer_type, ''),
          CASE
            WHEN pt.order_type = 'regular'
                 AND pt.payment_reference LIKE 'wallet_%'
              THEN 'super_agent'
            WHEN pt.order_type = 'regular' THEN 'normal_user'
            ELSE ''
          END
        )
      END AS channel,
      pt.gross_amount,
      pt.base_amount,
      CASE
        WHEN pt.order_type = 'agent' THEN
          CASE
            WHEN agent_order.cost_source = 'fallback' THEN NULL
            ELSE agent_order.api_cost
          END
        WHEN EXISTS (
          SELECT 1
          FROM public.super_agent_wallet_ledger AS mirror
          WHERE mirror.order_id = pt.order_id
            AND mirror.entry_type = 'debit'
            AND mirror.reason = 'sub_agent_package_purchase'
        ) THEN
          CASE
            WHEN normal_order.cost_source = 'fallback' THEN NULL
            ELSE normal_order.api_cost
          END
        ELSE COALESCE(normal_order.api_cost, pt.base_amount)
      END AS effective_cost,
      pt.transaction_fee
    FROM public.payment_transactions AS pt
    LEFT JOIN public.orders AS normal_order
      ON pt.order_type = 'regular'
     AND normal_order.id = pt.order_id
    LEFT JOIN public.agent_orders AS agent_order
      ON pt.order_type = 'agent'
     AND agent_order.id = pt.order_id
    WHERE CASE
      WHEN pt.order_type = 'regular' THEN normal_order.id IS NOT NULL
        AND COALESCE(normal_order.status, '') NOT IN ('cancelled', 'failed')
      WHEN pt.order_type = 'agent' THEN agent_order.id IS NOT NULL
        AND COALESCE(agent_order.status, '') NOT IN ('cancelled', 'failed')
      ELSE false
    END
  ),
  channel_tx AS (
    SELECT
      created_at,
      channel,
      gross_amount,
      CASE
        WHEN channel = 'sub_agent' THEN COALESCE(base_amount, 0)
        WHEN channel = 'normal_user' THEN gross_amount - COALESCE(transaction_fee, 0)
        ELSE gross_amount
      END AS platform_revenue,
      effective_cost,
      transaction_fee
    FROM payment_rows
  ),
  periods AS (
    SELECT *
    FROM (
      VALUES
        ('today', current_date::timestamptz),
        ('week', date_trunc('week', now())),
        ('month', date_trunc('month', now())),
        ('year', date_trunc('year', now())),
        ('all_time', '-infinity'::timestamptz)
    ) AS period(period, since)
  ),
  channels AS (
    SELECT *
    FROM (
      VALUES
        ('normal_user'::text, 'Normal Users'::text, 1),
        ('sub_agent', 'Sub-agents', 2),
        ('super_agent', 'Super Agents', 3),
        ('all', 'All channels', 0)
    ) AS channel(channel, label, sort)
  ),
  per_channel AS (
    SELECT
      c.channel,
      c.label,
      c.sort,
      p.period,
      COUNT(tx.created_at)::int AS transactions,
      COALESCE(SUM(tx.gross_amount), 0) AS gross_sales,
      COALESCE(SUM(tx.platform_revenue), 0) AS platform_revenue,
      COALESCE(
        SUM(tx.platform_revenue) FILTER (WHERE tx.effective_cost IS NOT NULL),
        0
      ) AS profit_revenue,
      COALESCE(
        SUM(tx.effective_cost) FILTER (WHERE tx.effective_cost IS NOT NULL),
        0
      ) AS api_cost,
      COALESCE(
        SUM(tx.platform_revenue - tx.effective_cost)
          FILTER (WHERE tx.effective_cost IS NOT NULL),
        0
      ) AS gain,
      COUNT(tx.created_at) FILTER (WHERE tx.effective_cost IS NULL)::int
        AS missing_api_cost_orders,
      COALESCE(SUM(tx.transaction_fee), 0) AS platform_fees,
      COALESCE(
        SUM(tx.transaction_fee) FILTER (WHERE tx.channel = 'normal_user'),
        0
      ) AS paystack_charge
    FROM channels AS c
    CROSS JOIN periods AS p
    LEFT JOIN channel_tx AS tx
      ON tx.created_at >= p.since
     AND (c.channel = 'all' OR tx.channel = c.channel)
    GROUP BY c.channel, c.label, c.sort, p.period
  ),
  daily_trend AS (
    SELECT
      date_trunc('day', tx.created_at)::date AS day,
      CASE WHEN include_daily_gross_sales THEN COALESCE(SUM(tx.gross_amount), 0) END AS app_gross_sales,
      COUNT(*) FILTER (WHERE tx.effective_cost IS NULL) AS app_missing_costs,
      COALESCE(SUM(tx.platform_revenue - tx.effective_cost)
        FILTER (WHERE tx.channel = 'normal_user'), 0) AS normal_user,
      COALESCE(SUM(tx.platform_revenue - tx.effective_cost)
        FILTER (WHERE tx.channel = 'sub_agent'), 0) AS sub_agent,
      COALESCE(SUM(tx.platform_revenue - tx.effective_cost)
        FILTER (WHERE tx.channel = 'super_agent'), 0) AS super_agent,
      COALESCE(SUM(tx.platform_revenue - tx.effective_cost), 0) AS total,
      COUNT(*)::int AS transactions
    FROM channel_tx AS tx
    where p_all_days or tx.created_at >= current_date - interval '13 days'
    GROUP BY date_trunc('day', tx.created_at)::date
  )
  SELECT jsonb_build_object(
    'channels', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'channel', scope.channel,
          'label', scope.label,
          'periods', (
            SELECT COALESCE(
              jsonb_object_agg(
                row.period,
                jsonb_build_object(
                  'transactions', row.transactions,
                  'gross_sales', row.gross_sales,
                  'platform_revenue', row.platform_revenue,
                  'profit_revenue', row.profit_revenue,
                  'api_cost', row.api_cost,
                  'gain', row.gain,
                  'missing_api_cost_orders', row.missing_api_cost_orders,
                  'platform_fees', row.platform_fees,
                  'paystack_charge', row.paystack_charge
                )
              ),
              '{}'::jsonb
            )
            FROM per_channel AS row
            WHERE row.channel = scope.channel
          )
        )
        ORDER BY scope.sort
      )
      FROM (SELECT DISTINCT channel, label, sort FROM per_channel) AS scope
      WHERE scope.channel <> 'all'
    ), '[]'::jsonb),
    'totals', COALESCE((
      SELECT jsonb_object_agg(
        row.period,
        jsonb_build_object(
          'transactions', row.transactions,
          'gross_sales', row.gross_sales,
          'platform_revenue', row.platform_revenue,
          'profit_revenue', row.profit_revenue,
          'api_cost', row.api_cost,
          'gain', row.gain,
          'missing_api_cost_orders', row.missing_api_cost_orders,
          'platform_fees', row.platform_fees,
          'paystack_charge', row.paystack_charge
        )
      )
      FROM per_channel AS row
      WHERE row.channel = 'all'
    ), '{}'::jsonb),
    'includes_daily_gross_sales', include_daily_gross_sales,
    'daily_trend', COALESCE((
      SELECT jsonb_agg(to_jsonb(trend_row) ORDER BY trend_row.day)
      FROM daily_trend AS trend_row
    ), '[]'::jsonb)
  )
  INTO result;

  RETURN result;
END;
$$;

create or replace function public.mysti_partner_profit_insights(p_all_days boolean)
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
        sum(price_pesewas - provider_cost_pesewas) / 100.0 as partner_api,
        sum(price_pesewas) / 100.0 as partner_gross_sales,
        count(*) as partner_orders,
        count(*) filter (where provider_cost_pesewas is null) as partner_missing_costs
      from orders
      where p_all_days or created_at >= date_trunc('day', now(), 'UTC') - interval '13 days'
      group by 1
    )
    select jsonb_build_object(
      'periods', (select jsonb_object_agg(key, metrics) from totals),
      'includes_daily_gross_sales', true,
      'daily_trend', coalesce((select jsonb_agg(to_jsonb(trend)) from trend), '[]'::jsonb)
    )
  );
end;
$$;

create or replace function public.mysti_store_profit_insights(p_all_days boolean) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null or public.mysti_store_is_admin() is not true then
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
      select (created_at at time zone 'UTC')::date as day, sum(gain) / 100 as storefront,
        sum(amount + checkout_charge_pesewas) / 100.0 as storefront_gross_sales,
        count(*) as storefront_orders,
        count(*) filter (where gain is null) as storefront_missing_costs
      from orders
      where p_all_days or created_at >= date_trunc('day', now(), 'UTC') - interval '13 days'
      group by 1
    )
    select jsonb_build_object(
      'periods', (select jsonb_object_agg(key, metrics) from totals),
      'includes_daily_gross_sales', true,
      'daily_trend', coalesce((select jsonb_agg(to_jsonb(trend)) from trend), '[]'::jsonb)
    )
  );
end;
$$;


revoke all on function public.get_admin_channel_revenue_analytics(boolean) from public, anon;
grant execute on function public.get_admin_channel_revenue_analytics(boolean) to authenticated;

create or replace function public.get_admin_channel_revenue_analytics()
returns jsonb language sql security definer set search_path = '' as $$
  select public.get_admin_channel_revenue_analytics(false);
$$;

revoke all on function public.mysti_partner_profit_insights(boolean) from public, anon;
grant execute on function public.mysti_partner_profit_insights(boolean) to authenticated;

create or replace function public.mysti_partner_profit_insights()
returns jsonb language sql stable security definer set search_path = '' as $$
  select public.mysti_partner_profit_insights(false);
$$;

revoke all on function public.mysti_store_profit_insights(boolean) from public, anon;
grant execute on function public.mysti_store_profit_insights(boolean) to authenticated;

create or replace function public.mysti_store_profit_insights()
returns jsonb language sql stable security definer set search_path = '' as $$
  select public.mysti_store_profit_insights(false);
$$;

commit;
