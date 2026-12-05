begin;

alter table public.mysti_store_payments
  add column commission_base_pesewas integer check (commission_base_pesewas > 0);

create function mysti_store_private.commission_base(
  seller uuid, product jsonb, historical_sale timestamptz default null
) returns integer
language sql stable security invoker set search_path = '' as $$
  with seller_profile as (
    select lower(trim(u.role::text)) as role, u.super_agent_id,
      case when a.raw_app_meta_data->'storefront_tier'->>'super_agent_id' = u.super_agent_id::text
        then coalesce(a.raw_app_meta_data->'storefront_tier'->>'name', '') end as tier
    from public.user_profiles u
    left join auth.users a on a.id = u.id
    where u.id = seller
  ), admin_price as (
    select round(p.base_price * 100)::integer as amount, p.updated_at
    from public.package_pricing p
    where p.is_active and p.provider = product->>'provider'
      and trim(p.package_id) = product->>'id'
      and regexp_replace(replace(replace(upper(trim(p.network)), 'VODAFONE', 'TELECEL'), 'VOD', 'TELECEL'), '^(AIRTELTIGO|AIRTEL)$', 'AT')
        = regexp_replace(replace(replace(upper(trim(product->>'network')), 'VODAFONE', 'TELECEL'), 'VOD', 'TELECEL'), '^(AIRTELTIGO|AIRTEL)$', 'AT')
      and p.base_price > 0 and p.base_price <= 100000
    order by p.updated_at desc nulls last, p.id desc
    limit 1
  ), parent_prices as (
    select case when o.uses_admin_base_price then a.amount
      when o.price > 0 and o.price <= 100000 then round(o.price * 100)::integer end as amount
    from seller_profile s
    join public.super_agent_offers o on o.super_agent_id = s.super_agent_id
    left join admin_price a on true
    -- Older deployments identify offers by data_value alone.
    cross join lateral (select nullif(trim(to_jsonb(o)->>'package_id'), '') as id) offer_package
    where historical_sale is null and o.is_active and o.provider = product->>'provider'
      and regexp_replace(replace(replace(upper(trim(o.network)), 'VODAFONE', 'TELECEL'), 'VOD', 'TELECEL'), '^(AIRTELTIGO|AIRTEL)$', 'AT')
        = regexp_replace(replace(replace(upper(trim(product->>'network')), 'VODAFONE', 'TELECEL'), 'VOD', 'TELECEL'), '^(AIRTELTIGO|AIRTEL)$', 'AT')
      and (
        offer_package.id = product->>'id'
        or (offer_package.id is null and
          regexp_replace(upper(o.data_value), '[^A-Z0-9.]', '', 'g') in (
            regexp_replace(upper(product->>'id'), '[^A-Z0-9.]', '', 'g'),
            regexp_replace(upper((product->>'type') || (product->>'size') || 'GB'), '[^A-Z0-9.]', '', 'g'),
            case when product->>'provider' = 'bisdel' then (product->>'size') || 'GB' end
          ))
      )
      and (s.tier is null or lower(trim(coalesce(nullif(trim(o.tier_name), ''), o.default_tier_name, ''))) = lower(trim(s.tier)))
  )
  select case
    when s.role in ('super_agent', 'superagent') then (
      select amount from admin_price where historical_sale is null or updated_at <= historical_sale
    )
    when s.role in ('agent', 'sub_agent', 'subagent') then (
      select min(amount) from parent_prices
      having count(*) = count(amount) and min(amount) = max(amount)
    )
  end
  from seller_profile s;
$$;
revoke all on function mysti_store_private.commission_base(uuid,jsonb,timestamptz) from public, anon, authenticated, service_role;

create function mysti_store_private.snapshot_commission_base() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.commission_base_pesewas := mysti_store_private.commission_base(new.seller_id, new.package);
  return new;
end;
$$;
revoke all on function mysti_store_private.snapshot_commission_base() from public, anon, authenticated, service_role;

-- The existing seller snapshot trigger sorts before this trigger.
create trigger mysti_store_snapshot_upstream_price before insert on public.mysti_store_payments
for each row execute function mysti_store_private.snapshot_commission_base();

create or replace function mysti_store_private.credit_commission(p_order_id uuid)
returns void language sql security invoker set search_path = '' as $$
  insert into public.mysti_store_commissions (order_id, seller_id, amount_pesewas)
  select p.order_id, p.seller_id, p.amount - p.commission_base_pesewas
  from public.mysti_store_payments p
  where p.order_id = p_order_id and not p.is_test and p.seller_id is not null
    and p.transaction_id is not null and p.amount > p.commission_base_pesewas
    and (
      (p.status = 'sent_to_provider' and nullif(btrim(p.provider_order_id), '') is not null)
      or (p.status = 'provider_review' and exists (
        select 1 from public.mysti_store_orders o where o.id = p.order_id
          and o.owner_id = p.seller_id and o.admin_status in ('completed', 'delivered')
      ))
    )
  on conflict (order_id) do nothing;
$$;

-- Recover uncredited historical sales when the latest admin rate predates checkout.
-- Existing ledger entries may already have funded withdrawals or wallet transfers.
do $$
begin
  update public.mysti_store_payments p
     set commission_base_pesewas = mysti_store_private.commission_base(p.seller_id, p.package, p.created_at)
   where not p.is_test and p.commission_base_pesewas is null
     and not exists (select 1 from public.mysti_store_commissions c where c.order_id = p.order_id);

  perform mysti_store_private.credit_commission(p.order_id)
  from public.mysti_store_payments p
  where not p.is_test and p.amount > p.commission_base_pesewas
    and not exists (select 1 from public.mysti_store_commissions c where c.order_id = p.order_id);
end;
$$;

commit;
