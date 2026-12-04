begin;

alter table public.mysti_partner_keys
  drop constraint mysti_partner_keys_owner_id_fkey,
  add constraint mysti_partner_keys_owner_id_fkey
    foreign key (owner_id) references public.user_profiles(id) on delete cascade;

create table public.mysti_partner_packages (
  id uuid primary key default gen_random_uuid(),
  is_test boolean not null,
  provider text not null check (provider in ('jehuca', 'bisdel')),
  product_id text not null,
  provider_network text not null,
  network text not null check (network in ('MTN', 'Telecel', 'AT')),
  bundle text not null,
  price_pesewas integer not null check (price_pesewas between 1 and 10000000),
  active boolean not null default true,
  unique (is_test, provider, provider_network, product_id)
);

alter table public.mysti_partner_packages enable row level security;
revoke all on public.mysti_partner_packages from public, anon, authenticated;
grant select, insert, update on public.mysti_partner_packages to service_role;

drop function public.mysti_partner_authorize(text, boolean);
create function public.mysti_partner_authorize(p_digest text, p_test boolean)
returns table(owner_id uuid, rate_limited boolean)
language sql set search_path = ''
as $$
  with authorized as (
    update public.mysti_partner_keys k
    set rate_count = case when k.rate_minute = date_trunc('minute', statement_timestamp())
        then least(k.rate_count + 1, 61) else 1 end,
        rate_minute = date_trunc('minute', statement_timestamp())
    from public.user_profiles p
    where k.key_digest = p_digest and k.is_test = p_test and k.revoked_at is null
      and p.id = k.owner_id
      and replace(replace(lower(trim(p.role::text)), '_', ''), ' ', '')
        in ('agent', 'subagent', 'superagent')
    returning k.owner_id, k.rate_count
  )
  select a.owner_id, a.rate_count > 60 from authorized a;
$$;
revoke all on function public.mysti_partner_authorize(text, boolean) from public, anon, authenticated;
grant execute on function public.mysti_partner_authorize(text, boolean) to service_role;

create or replace function public.mysti_partner_purchase(
  p_owner uuid, p_test boolean, p_key text, p_digest text, p_package uuid, p_phone text, p_price integer
)
returns jsonb
language plpgsql set search_path = ''
as $$
declare
  existing public.mysti_partner_orders;
  new_id uuid;
  current_price integer;
begin
  insert into public.mysti_partner_wallets (owner_id, is_test)
    values (p_owner, p_test) on conflict do nothing;
  perform 1 from public.mysti_partner_wallets
    where owner_id = p_owner and is_test = p_test for update;

  select * into existing from public.mysti_partner_orders
    where owner_id = p_owner and is_test = p_test and idempotency_key = p_key;
  if found then
    return case when existing.payload_digest = p_digest
      then jsonb_build_object('result', 'replay', 'order_id', existing.order_id)
      else jsonb_build_object('result', 'idempotency_conflict') end;
  end if;

  select price_pesewas into current_price from public.mysti_partner_packages
    where id = p_package and is_test = p_test and active for share;
  if not found or current_price is distinct from p_price then
    return jsonb_build_object('result', 'price_changed');
  end if;

  update public.mysti_partner_wallets set balance_pesewas = balance_pesewas - p_price
    where owner_id = p_owner and is_test = p_test and balance_pesewas >= p_price;
  if not found then return jsonb_build_object('result', 'insufficient_balance'); end if;

  insert into public.mysti_partner_orders (owner_id, is_test, idempotency_key, payload_digest,
      package_id, phone, price_pesewas, status)
    values (p_owner, p_test, p_key, p_digest, p_package, p_phone, p_price,
      case when p_test then 'delivered' else 'dispatching' end)
    returning order_id into new_id;
  return jsonb_build_object('result', 'created', 'order_id', new_id);
end;
$$;

commit;
