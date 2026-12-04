begin;

create table public.mysti_partner_keys (
  owner_id uuid not null references public.mysti_stores(owner_id) on delete cascade,
  is_test boolean not null,
  key_digest text not null unique check (key_digest ~ '^[0-9a-f]{64}$'),
  key_hint text not null,
  issued_at timestamptz not null default now(),
  revoked_at timestamptz,
  rate_minute timestamptz not null default date_trunc('minute', now()),
  rate_count integer not null default 0,
  primary key (owner_id, is_test)
);

create table public.mysti_partner_wallets (
  owner_id uuid not null references public.user_profiles(id),
  is_test boolean not null,
  balance_pesewas bigint not null default 0 check (balance_pesewas >= 0),
  primary key (owner_id, is_test)
);

create table public.mysti_partner_topups (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.user_profiles(id),
  is_test boolean not null,
  amount_pesewas integer not null check (amount_pesewas between 100 and 1000000),
  email text not null,
  idempotency_key text not null,
  checkout_url text,
  transaction_id text,
  credited_at timestamptz,
  unique (is_test, transaction_id),
  unique (owner_id, is_test, idempotency_key)
);

create table public.mysti_partner_orders (
  owner_id uuid not null references public.user_profiles(id),
  is_test boolean not null,
  idempotency_key text not null,
  payload_digest text not null,
  order_id uuid not null unique default gen_random_uuid(),
  package_id uuid not null,
  phone text not null,
  price_pesewas integer not null check (price_pesewas > 0),
  status text not null check (status in ('dispatching', 'submitted', 'provider_review', 'delivered', 'refunded')),
  provider_order_id text,
  created_at timestamptz not null default now(),
  primary key (owner_id, is_test, idempotency_key)
);

create index mysti_partner_orders_admin_idx on public.mysti_partner_orders (is_test, created_at desc);

alter table public.mysti_partner_keys enable row level security;
alter table public.mysti_partner_wallets enable row level security;
alter table public.mysti_partner_topups enable row level security;
alter table public.mysti_partner_orders enable row level security;
revoke all on public.mysti_partner_keys, public.mysti_partner_wallets,
  public.mysti_partner_topups, public.mysti_partner_orders from public, anon, authenticated;
grant select, insert, update on public.mysti_partner_keys, public.mysti_partner_wallets,
  public.mysti_partner_topups, public.mysti_partner_orders to service_role;

create function public.mysti_partner_authorize(p_digest text, p_test boolean)
returns table(owner_id uuid, slug text, rate_limited boolean)
language sql
set search_path = ''
as $$
  with authorized as (
    update public.mysti_partner_keys k
    set rate_count = case when k.rate_minute = date_trunc('minute', statement_timestamp())
        then least(k.rate_count + 1, 61) else 1 end,
        rate_minute = date_trunc('minute', statement_timestamp())
    from public.mysti_stores s, public.user_profiles p
    where k.key_digest = p_digest and k.is_test = p_test and k.revoked_at is null
      and s.owner_id = k.owner_id and s.published and p.id = s.owner_id
      and lower(trim(p.role::text)) in ('agent', 'subagent', 'sub_agent', 'superagent', 'super_agent')
    returning k.owner_id, s.slug, k.rate_count
  )
  select a.owner_id, a.slug, a.rate_count > 60 from authorized a;
$$;

revoke all on function public.mysti_partner_authorize(text, boolean) from public, anon, authenticated;
grant execute on function public.mysti_partner_authorize(text, boolean) to service_role;

create function public.mysti_partner_credit(p_id uuid, p_owner uuid, p_test boolean, p_transaction text)
returns void
language plpgsql set search_path = ''
as $$
declare credited integer;
begin
  update public.mysti_partner_topups
  set credited_at = now(), transaction_id = p_transaction
  where id = p_id and owner_id = p_owner and is_test = p_test and credited_at is null
  returning amount_pesewas into credited;
  if found then
    insert into public.mysti_partner_wallets as w (owner_id, is_test, balance_pesewas)
    values (p_owner, p_test, credited)
    on conflict (owner_id, is_test) do update set balance_pesewas = w.balance_pesewas + excluded.balance_pesewas;
  end if;
end;
$$;

create function public.mysti_partner_purchase(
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

  select c.price_pesewas into current_price
    from public.mysti_store_payment_catalog c
    join public.mysti_stores s on s.slug = c.slug
    where s.owner_id = p_owner and c.id = p_package;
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

create function public.mysti_partner_resolve(p_id uuid, p_test boolean, p_status text)
returns boolean
language plpgsql set search_path = ''
as $$
declare resolved public.mysti_partner_orders;
begin
  update public.mysti_partner_orders set status = p_status
    where order_id = p_id and is_test = p_test
      and (status in ('submitted', 'provider_review')
        or (status = 'dispatching' and created_at < now() - interval '2 minutes'))
      and p_status in ('delivered', 'refunded')
    returning * into resolved;
  if not found then return false; end if;
  if p_status = 'refunded' then
    update public.mysti_partner_wallets set balance_pesewas = balance_pesewas + resolved.price_pesewas
      where owner_id = resolved.owner_id and is_test = resolved.is_test;
    if not found then raise exception 'Partner wallet missing'; end if;
  end if;
  return true;
end;
$$;

revoke all on function public.mysti_partner_credit(uuid, uuid, boolean, text),
  public.mysti_partner_purchase(uuid, boolean, text, text, uuid, text, integer),
  public.mysti_partner_resolve(uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.mysti_partner_credit(uuid, uuid, boolean, text),
  public.mysti_partner_purchase(uuid, boolean, text, text, uuid, text, integer),
  public.mysti_partner_resolve(uuid, boolean, text) to service_role;

commit;
