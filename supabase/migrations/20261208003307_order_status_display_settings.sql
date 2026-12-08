begin;

create table public.mysti_order_status_display (
  audience text not null check (audience in ('customer', 'agent', 'super_agent', 'storefront', 'api')),
  provider text not null check (provider in ('jehuca', 'bisdel')),
  source text not null default 'default' check (source in ('default', 'internal', 'provider')),
  primary key (audience, provider)
);
insert into public.mysti_order_status_display (audience, provider)
select audience, provider
from unnest(array['customer', 'agent', 'super_agent', 'storefront', 'api']) audience
cross join unnest(array['jehuca', 'bisdel']) provider;

alter table public.mysti_order_status_display enable row level security;
revoke all on public.mysti_order_status_display from public, anon, authenticated;
grant select on public.mysti_order_status_display to authenticated, service_role;
grant update (source) on public.mysti_order_status_display to authenticated;
create policy mysti_order_status_read on public.mysti_order_status_display
  for select to authenticated using (true);
create policy mysti_order_status_admin_update on public.mysti_order_status_display
  for update to authenticated using ((select public.mysti_store_is_admin()))
  with check ((select public.mysti_store_is_admin()));

create function public.mysti_save_order_status_display(p_rules jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  affected integer;
begin
  if not public.mysti_store_is_admin() then raise exception 'Admin access required' using errcode = '42501'; end if;
  if jsonb_typeof(p_rules) is distinct from 'array' then raise exception 'Expected status rules'; end if;
  if jsonb_array_length(p_rules) <> 10 then raise exception 'Expected ten status rules'; end if;
  update public.mysti_order_status_display d set source = rule.source
    from jsonb_to_recordset(p_rules) as rule(audience text, provider text, source text)
    where d.audience = rule.audience and d.provider = rule.provider;
  get diagnostics affected = row_count;
  if affected <> 10 then raise exception 'Expected one rule per audience and provider'; end if;
end;
$$;
revoke all on function public.mysti_save_order_status_display(jsonb) from public, anon;
grant execute on function public.mysti_save_order_status_display(jsonb) to authenticated;

alter table public.mysti_store_orders add column provider_name text check (provider_name in ('jehuca', 'bisdel'));
update public.mysti_store_orders o set provider_name = p.package->>'provider'
from public.mysti_store_payments p where p.order_id = o.id and p.package->>'provider' in ('jehuca', 'bisdel');

create function mysti_store_private.snapshot_order_provider() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.package->>'provider' in ('jehuca', 'bisdel') then
    update public.mysti_store_orders set provider_name = new.package->>'provider' where id = new.order_id;
  end if;
  return new;
end;
$$;
revoke all on function mysti_store_private.snapshot_order_provider() from public, anon, authenticated, service_role;
create trigger mysti_store_snapshot_order_provider after insert on public.mysti_store_payments
  for each row execute function mysti_store_private.snapshot_order_provider();

create or replace function public.mysti_store_lookup_orders(p_slug text, p_phone text, p_email text, p_test boolean)
returns table(network text, bundle text, price_pesewas integer, status text, created_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select o.network, o.bundle, o.price_pesewas,
    case
      when o.status in ('awaiting_payment', 'test_paid') then o.status
      when d.source = 'provider' and o.status = 'sent_to_provider' and o.provider_status is not null then o.provider_status
      when o.admin_status is not null then o.admin_status
      when d.source is distinct from 'internal' and o.status = 'sent_to_provider' and o.provider_status is not null then o.provider_status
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

alter table public.mysti_partner_orders
  add column provider_status text check (provider_status in ('processing', 'completed', 'delivered', 'failed', 'cancelled', 'refunded')),
  add column provider_status_checked_at timestamptz;

create function public.mysti_partner_status_provider(p_package uuid)
returns text language sql stable security invoker set search_path = '' as $$
  select p.provider
  from public.mysti_partner_packages p
  join public.mysti_order_status_display d on d.provider = p.provider and d.audience = 'api'
  where p.id = p_package and not p.is_test and d.source = 'provider';
$$;
revoke all on function public.mysti_partner_status_provider(uuid) from public, anon, authenticated;
grant execute on function public.mysti_partner_status_provider(uuid) to service_role;

commit;
