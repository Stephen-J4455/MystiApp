begin;

create extension if not exists pg_cron;
create schema if not exists mysti_reporting_private;
revoke all on schema mysti_reporting_private from public, anon, authenticated;

create table mysti_reporting_private.daily_profit (
  day date primary key,
  purchase_total numeric not null,
  profit numeric not null,
  purchase_count bigint not null,
  missing_cost_count bigint not null,
  recorded_at timestamptz not null default now()
);

-- Match Business Analytics: preserve admin base revenue for sub-agent sales
-- and remove Paystack charges or fees where applicable.
create function mysti_reporting_private.calculate_daily_profit(p_from date, p_until date)
returns table(day date, purchase_total numeric, profit numeric, purchase_count bigint, missing_cost_count bigint)
language sql stable set search_path = '' as $$
  with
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
    WHERE pt.created_at >= (p_from::timestamp at time zone 'UTC')
      AND pt.created_at < (p_until::timestamp at time zone 'UTC')
      AND pt.status::text = 'success'
      AND NOT EXISTS (select 1 from public.mysti_payment_recovery r where r.reference = pt.payment_reference and r.is_test)
      AND CASE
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
  purchases as (
    select created_at, gross_amount as amount, platform_revenue - effective_cost as margin
    from channel_tx
    union all
    select created_at, price_pesewas / 100.0, (price_pesewas - provider_cost_pesewas) / 100.0
    from public.mysti_partner_orders
    where not is_test and status in ('submitted', 'delivered')
      and created_at >= (p_from::timestamp at time zone 'UTC')
      and created_at < (p_until::timestamp at time zone 'UTC')
    union all
    select p.created_at, (p.amount + p.checkout_charge_pesewas) / 100.0,
      (p.admin_base_pesewas + p.checkout_charge_pesewas - p.paystack_fee -
        case when p.package->>'cost' ~ '^[0-9]{1,8}([.][0-9]{1,4})?$'
          then (p.package->>'cost')::numeric end) / 100.0
    from public.mysti_store_payments p
    left join public.mysti_store_orders o on o.id = p.order_id
    left join public.mysti_store_commissions c on c.order_id = p.order_id
    where not p.is_test and p.transaction_id is not null
      and (p.status = 'sent_to_provider' or o.admin_status in ('completed', 'delivered'))
      and c.reversed_at is null
      and not coalesce(mysti_store_private.order_failed(o.status, o.admin_status, o.provider_status), false)
      and p.created_at >= (p_from::timestamp at time zone 'UTC')
      and p.created_at < (p_until::timestamp at time zone 'UTC')
  ), totals as (
    select (created_at at time zone 'UTC')::date as day,
      sum(amount) as purchase_total, sum(margin) as profit, count(*) as purchase_count,
      count(*) filter (where margin is null) as missing_cost_count
    from purchases group by 1
  )
  select (p_from + n)::date, coalesce(t.purchase_total, 0), coalesce(t.profit, 0),
    coalesce(t.purchase_count, 0), coalesce(t.missing_cost_count, 0)
  from generate_series(0, p_until - p_from - 1) as days(n)
  left join totals t on t.day = p_from + n;
$$;

create function mysti_reporting_private.record_daily_profit()
returns void language sql set search_path = '' as $$
  with cutoff as (select (now() at time zone 'UTC')::date as today),
  origin as (
    select least(
      (select min(created_at) from public.payment_transactions),
      (select min(created_at) from public.mysti_partner_orders where not is_test),
      (select min(created_at) from public.mysti_store_payments where not is_test)
    ) as first_sale
  )
  insert into mysti_reporting_private.daily_profit
    (day, purchase_total, profit, purchase_count, missing_cost_count)
  select result.*
  from cutoff cross join origin
  cross join lateral mysti_reporting_private.calculate_daily_profit(
    coalesce((select max(day) + 1 from mysti_reporting_private.daily_profit),
      least((first_sale at time zone 'UTC')::date, today - 6)), today
  ) result
  on conflict (day) do nothing;
$$;

create function public.mysti_admin_daily_profit(p_limit integer default 30, p_before date default null)
returns table(day date, purchase_total numeric, profit numeric, purchase_count bigint, missing_cost_count bigint)
language plpgsql stable security definer set search_path = '' as $$
declare
  today date := (now() at time zone 'UTC')::date;
begin
  if not exists (select 1 from public.user_profiles p where p.id = (select auth.uid())
      and lower(trim(p.role::text)) = 'admin') then
    raise exception 'Dashboard access required' using errcode = '42501';
  end if;
  if p_before is null then
    return query select * from mysti_reporting_private.calculate_daily_profit(today, today + 1);
  end if;
  return query
    select d.day, d.purchase_total, d.profit, d.purchase_count, d.missing_cost_count
    from mysti_reporting_private.daily_profit d where d.day < p_before
    order by d.day desc limit greatest(1, least(coalesce(p_limit, 30), 90));
end;
$$;

revoke all on function mysti_reporting_private.calculate_daily_profit(date,date),
  mysti_reporting_private.record_daily_profit() from public, anon, authenticated;
revoke all on function public.mysti_admin_daily_profit(integer,date) from public, anon, authenticated;
grant execute on function public.mysti_admin_daily_profit(integer,date) to authenticated;

select mysti_reporting_private.record_daily_profit();
select cron.schedule('mysti-daily-profit', '0 0 * * *',
  'select mysti_reporting_private.record_daily_profit()');

commit;
