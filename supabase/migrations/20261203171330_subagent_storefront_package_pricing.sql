begin;

create table public.mysti_store_package_prices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.mysti_stores(owner_id) on delete cascade,
  catalog_key text check (length(catalog_key) between 1 and 200),
  network text not null check (network in ('MTN', 'Telecel', 'AT')),
  bundle text not null check (length(trim(bundle)) between 1 and 60),
  price_pesewas integer not null check (price_pesewas between 1 and 10000000),
  active boolean not null default true,
  legacy_duplicate boolean not null default false
);
create unique index mysti_store_package_price_catalog_idx
  on public.mysti_store_package_prices (owner_id, catalog_key) where not legacy_duplicate;

alter table public.mysti_store_package_prices enable row level security;
revoke all on public.mysti_store_package_prices from public, anon, authenticated;
grant select on public.mysti_store_package_prices to authenticated;
grant insert (owner_id, catalog_key, network, bundle, price_pesewas, active) on public.mysti_store_package_prices to authenticated;
grant update (price_pesewas, active) on public.mysti_store_package_prices to authenticated;
grant select on public.mysti_store_package_prices to service_role;

create policy mysti_store_package_price_owner on public.mysti_store_package_prices
for all to authenticated
using (
  owner_id = (select auth.uid())
  and exists (
    select 1 from public.user_profiles p where p.id = (select auth.uid())
      and lower(trim(p.role::text)) in ('agent', 'subagent', 'sub_agent')
  )
)
with check (
  owner_id = (select auth.uid())
  and exists (
    select 1 from public.user_profiles p where p.id = (select auth.uid())
      and lower(trim(p.role::text)) in ('agent', 'subagent', 'sub_agent')
  )
);

-- Keep the listing UUIDs used by existing checkout links and payment records.
insert into public.mysti_store_package_prices (id, owner_id, catalog_key, network, bundle, price_pesewas, active)
select md5('mysti-store-tier:' || s.owner_id::text || ':' || i.id::text)::uuid,
  s.owner_id, i.catalog_key, i.network, i.bundle, i.price_pesewas, t.active and i.active
from public.mysti_stores s
join public.user_profiles p on p.id = s.owner_id
join public.mysti_store_tiers t on t.owner_id = s.owner_id and t.id = s.selected_tier_id
join public.mysti_store_tier_items i on i.owner_id = t.owner_id and i.tier_id = t.id
where lower(trim(p.role::text)) in ('agent', 'subagent', 'sub_agent');

-- Older stores may have individual offers instead of a selected tier.
insert into public.mysti_store_package_prices (id, owner_id, catalog_key, network, bundle, price_pesewas, active, legacy_duplicate)
select o.id, o.owner_id, i.catalog_key, o.network, o.bundle, o.price_pesewas, o.available,
  row_number() over (
    partition by o.owner_id, i.catalog_key order by o.available desc, o.id
  ) > 1
from public.mysti_store_catalog_offers o
join public.mysti_stores s on s.owner_id = o.owner_id
join public.user_profiles p on p.id = s.owner_id
join public.mysti_store_tier_items i on i.owner_id = o.owner_id and i.id = o.tier_item_id
where s.selected_tier_id is null and s.selected_super_tier_id is null
  and lower(trim(p.role::text)) in ('agent', 'subagent', 'sub_agent');

create or replace view public.mysti_store_published_bundles with (security_invoker = true) as
select i.id, i.owner_id, i.network, i.bundle, i.price_pesewas
from public.mysti_store_package_prices i
join public.user_profiles p on p.id = i.owner_id
where i.active and lower(trim(p.role::text)) in ('agent', 'subagent', 'sub_agent')
union all
select o.id, o.owner_id, o.network, o.bundle, o.price_pesewas
from public.mysti_store_catalog_offers o
join public.mysti_stores s on s.owner_id = o.owner_id
join public.user_profiles p on p.id = s.owner_id
where s.selected_tier_id is null and s.selected_super_tier_id is null and o.available
  and lower(trim(p.role::text)) in ('superagent', 'super_agent')
union all
select md5('mysti-store-tier:' || s.owner_id::text || ':' || i.id::text)::uuid,
  s.owner_id, i.network, i.bundle, i.price_pesewas
from public.mysti_stores s
join public.user_profiles p on p.id = s.owner_id
join public.mysti_store_tiers t on t.owner_id = s.owner_id and t.id = s.selected_tier_id
join public.mysti_store_tier_items i on i.owner_id = t.owner_id and i.tier_id = t.id
where t.active and i.active and lower(trim(p.role::text)) in ('superagent', 'super_agent')
union all
select md5('mysti-store-super-tier:' || s.owner_id::text || ':' || b.tier_id::text || ':' || b.offer_id::text)::uuid,
  s.owner_id, b.network, b.bundle, b.price_pesewas
from public.mysti_stores s
join public.mysti_store_super_tier_bundles b on b.owner_id = s.owner_id and b.tier_id = s.selected_super_tier_id;

create or replace view public.mysti_store_payment_catalog with (security_invoker = true) as
with legacy_source as (
  select o.id, o.owner_id, o.tier_item_id, o.super_offer_id
  from public.mysti_store_offers o
  join public.mysti_stores s on s.owner_id = o.owner_id
  where s.selected_tier_id is null and s.selected_super_tier_id is null
  union all
  select md5('mysti-store-tier:' || s.owner_id::text || ':' || i.id::text)::uuid,
    s.owner_id, i.id, null::bigint
  from public.mysti_stores s join public.mysti_store_tier_items i
    on i.owner_id = s.owner_id and i.tier_id = s.selected_tier_id
  union all
  select md5('mysti-store-super-tier:' || s.owner_id::text || ':' || b.tier_id::text || ':' || b.offer_id::text)::uuid,
    s.owner_id, null::uuid, b.offer_id
  from public.mysti_stores s join public.mysti_store_super_tier_bundles b
    on b.owner_id = s.owner_id and b.tier_id = s.selected_super_tier_id
)
select s.slug, b.id, b.network, b.bundle, b.price_pesewas,
  coalesce(i.catalog_key, legacy_item.catalog_key) as catalog_key,
  o.provider, o.data_value
from public.mysti_store_published_bundles b
join public.mysti_stores s on s.owner_id = b.owner_id and s.published
join public.user_profiles p on p.id = s.owner_id
left join public.mysti_store_package_prices i on i.id = b.id and i.owner_id = b.owner_id
  and lower(trim(p.role::text)) in ('agent', 'subagent', 'sub_agent')
left join legacy_source legacy on legacy.id = b.id and legacy.owner_id = b.owner_id
  and lower(trim(p.role::text)) in ('superagent', 'super_agent')
left join public.mysti_store_tier_items legacy_item on legacy_item.id = legacy.tier_item_id and legacy_item.owner_id = b.owner_id
left join public.super_agent_offers o on o.super_agent_id = b.owner_id and o.id = legacy.super_offer_id;

commit;
