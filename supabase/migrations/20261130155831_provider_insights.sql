begin;

create function public.mysti_provider_insights()
returns table(provider text, orders bigint, gross_sales numeric, provider_cost numeric,
  missing_provider_cost bigint, markup_profit numeric)
language plpgsql stable security definer set search_path = '' as $$
declare
  caller uuid := auth.uid();
  caller_role text;
  admin_scope boolean;
begin
  select lower(trim(p.role::text)) into caller_role from public.user_profiles p where p.id = caller;
  if caller_role is null or caller_role not in ('admin', 'super_agent', 'superagent') then
    raise exception 'Insights access required' using errcode = '42501';
  end if;
  admin_scope := caller_role = 'admin';

  return query
  with payment_rows as (
    select o.provider_name, o.api_cost, o.cost_source, pt.gross_amount, pt.base_amount, pt.transaction_fee
    from public.payment_transactions pt
    join public.agent_orders o on o.id = pt.order_id
    where pt.order_type = 'agent' and o.status not in ('cancelled', 'failed')
      and (admin_scope or pt.super_agent_id = caller)
    union all
    select o.provider_name, o.api_cost, o.cost_source, pt.gross_amount, pt.base_amount, pt.transaction_fee
    from public.payment_transactions pt
    join public.orders o on o.id = pt.order_id
    where pt.order_type = 'regular' and o.status not in ('cancelled', 'failed')
      and (admin_scope or (
        pt.super_agent_id = caller and exists (
          select 1 from public.super_agent_wallet_ledger mirror
          where mirror.order_id = pt.order_id and mirror.entry_type = 'debit'
            and mirror.reason = 'sub_agent_package_purchase'
        )
      ))
  ), provider_totals as (
    select r.provider_name, count(*) as total_orders,
      sum(r.gross_amount)::numeric as total_sales,
      sum(r.api_cost) filter (where r.cost_source is distinct from 'fallback')::numeric as known_cost,
      count(*) filter (where r.api_cost is null or r.cost_source = 'fallback') as unknown_cost,
      sum(r.gross_amount - coalesce(r.base_amount, 0) - coalesce(r.transaction_fee, 0))::numeric as total_markup
    from payment_rows r
    group by r.provider_name
  )
  select p.name, coalesce(t.total_orders, 0), coalesce(t.total_sales, 0),
    case when admin_scope then t.known_cost end,
    case when admin_scope then coalesce(t.unknown_cost, 0) end,
    case when not admin_scope then coalesce(t.total_markup, 0) end
  from (values ('jehuca'::text), ('bisdel'::text)) p(name)
  left join provider_totals t on t.provider_name = p.name
  order by p.name desc;
end;
$$;
revoke all on function public.mysti_provider_insights() from public, anon, authenticated;
grant execute on function public.mysti_provider_insights() to authenticated;

commit;
