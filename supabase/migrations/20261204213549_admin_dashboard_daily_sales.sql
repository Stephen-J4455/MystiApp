begin;

create or replace function public.admin_dashboard_daily_sales()
returns table(day date, total_sales numeric)
language plpgsql stable security invoker set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.user_profiles p
    where p.id = (select auth.uid())
      and lower(trim(p.role::text)) in ('admin', 'super_agent', 'superagent')
  ) then
    raise exception 'Dashboard access required' using errcode = '42501';
  end if;

  return query
  with days as (
    select generate_series(
      date_trunc('day', now() at time zone 'UTC') - interval '6 days',
      date_trunc('day', now() at time zone 'UTC'),
      interval '1 day'
    ) as bucket
  ),
  sales as (
    select (pt.created_at at time zone 'UTC')::date as paid_day,
      sum(pt.gross_amount)::numeric as gross_sales
    from public.payment_transactions pt
    left join public.orders o on pt.order_type = 'regular' and o.id = pt.order_id
    left join public.agent_orders a on pt.order_type = 'agent' and a.id = pt.order_id
    where pt.created_at >= date_trunc('day', now(), 'UTC') - interval '144 hours'
      and pt.created_at < date_trunc('day', now(), 'UTC') + interval '24 hours'
      and (
        (o.id is not null and coalesce(o.status::text, '') not in ('cancelled', 'failed'))
        or (a.id is not null and coalesce(a.status::text, '') not in ('cancelled', 'failed'))
      )
    group by 1
  )
  select d.bucket::date, coalesce(s.gross_sales, 0)
  from days d
  left join sales s on s.paid_day = d.bucket::date
  order by d.bucket;
end;
$$;

revoke all on function public.admin_dashboard_daily_sales() from public, anon, authenticated;
grant execute on function public.admin_dashboard_daily_sales() to authenticated;

commit;
