begin;

create or replace function public.mysti_store_lookup_orders(p_slug text, p_phone text, p_email text, p_test boolean)
returns table(network text, bundle text, price_pesewas integer, status text, created_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select o.network, o.bundle, p.amount + p.checkout_charge_pesewas,
    case
      when o.status in ('test_paid', 'awaiting_payment', 'queued', 'unpaid', 'cancelled', 'refunded', 'failed') then o.status
      when o.status = 'sent_to_provider' then coalesce(
        case when d.source = 'provider' then nullif(o.provider_status, 'pending') end,
        nullif(o.admin_status, 'pending'), 'processing'
      )
      when o.admin_status is not null then o.admin_status
      when o.status in ('dispatching', 'provider_review') then case
        when nullif(trim(o.provider_order_id::text), '') is not null then 'processing'
        when o.status = 'provider_review' and o.new_number then 'queued'
        else 'pending'
      end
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

commit;
