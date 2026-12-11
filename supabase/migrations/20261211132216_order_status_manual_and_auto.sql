begin;

create or replace function public.mysti_store_lookup_orders(p_slug text, p_phone text, p_email text, p_test boolean)
returns table(network text, bundle text, price_pesewas integer, status text, created_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select o.network, o.bundle, p.amount + p.checkout_charge_pesewas,
    case
      when o.status in ('awaiting_payment', 'test_paid') then o.status
      when d.source = 'provider' and o.status = 'sent_to_provider' and o.provider_status is not null then o.provider_status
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

commit;
