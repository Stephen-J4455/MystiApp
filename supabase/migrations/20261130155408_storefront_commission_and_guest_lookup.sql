begin;

create function public.mysti_store_is_admin() returns boolean
language sql stable security invoker set search_path = '' as $$
  select exists (select 1 from public.user_profiles
    where id = (select auth.uid()) and lower(trim(role::text)) = 'admin');
$$;
revoke all on function public.mysti_store_is_admin() from public, anon;
grant execute on function public.mysti_store_is_admin() to authenticated;

create policy mysti_store_order_admin_read on public.mysti_store_orders
  for select to authenticated using ((select public.mysti_store_is_admin()));
create index mysti_store_order_admin_latest on public.mysti_store_orders (created_at desc, id desc);

alter table public.mysti_store_payments add column seller_id uuid,
  add column paystack_fee integer check (paystack_fee between 0 and amount);
update public.mysti_store_payments p set seller_id = o.owner_id
from public.mysti_store_orders o where o.id = p.order_id;

create function public.mysti_store_snapshot_seller() returns trigger
language plpgsql set search_path = '' as $$
begin
  select owner_id into strict new.seller_id from public.mysti_store_orders where id = new.order_id;
  return new;
end;
$$;
create trigger mysti_store_snapshot_seller before insert on public.mysti_store_payments
for each row execute function public.mysti_store_snapshot_seller();

create index mysti_store_lookup_idx on public.mysti_store_payments
  (seller_id, phone, email, is_test, created_at desc);

create function public.mysti_store_lookup_orders(p_slug text, p_phone text, p_email text, p_test boolean)
returns table(network text, bundle text, price_pesewas integer, status text, created_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select o.network, o.bundle, o.price_pesewas,
    case when p.status = 'dispatching' and p.updated_at < now() - interval '2 minutes'
      then 'provider_review' else o.status end, o.created_at
  from public.mysti_stores s
  join public.user_profiles u on u.id = s.owner_id
  join public.mysti_store_payments p on p.seller_id = s.owner_id
  join public.mysti_store_orders o on o.id = p.order_id and o.owner_id = s.owner_id
  where s.slug = p_slug and s.published
    and lower(trim(u.role::text)) in ('agent', 'subagent', 'sub_agent', 'superagent', 'super_agent')
    and p.phone = p_phone and p.email = p_email and p.is_test = p_test
  order by p.created_at desc, p.order_id desc limit 20;
$$;
revoke all on function public.mysti_store_lookup_orders(text,text,text,boolean) from public, anon, authenticated;
grant execute on function public.mysti_store_lookup_orders(text,text,text,boolean) to service_role;

create table public.mysti_store_commission_settings (
  id boolean primary key default true check (id),
  minimum_pesewas integer check (minimum_pesewas > 0)
);
insert into public.mysti_store_commission_settings (id) values (true);

create table public.mysti_store_commissions (
  order_id uuid primary key,
  seller_id uuid not null,
  amount_pesewas integer not null check (amount_pesewas > 0),
  created_at timestamptz not null default now()
);
create index mysti_store_commissions_seller on public.mysti_store_commissions (seller_id);

create table public.mysti_store_withdrawals (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null,
  amount_pesewas integer not null check (amount_pesewas > 0),
  payout_phone text not null check (payout_phone ~ '^0[235][0-9]{8}$'),
  status text not null default 'pending' check (status in ('pending', 'paid', 'declined')),
  payout_reference text unique,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index mysti_store_withdrawals_seller on public.mysti_store_withdrawals (seller_id, created_at desc);
create index mysti_store_withdrawals_pending on public.mysti_store_withdrawals (created_at, id)
  where status = 'pending';

alter table public.mysti_store_commission_settings enable row level security;
alter table public.mysti_store_commissions enable row level security;
alter table public.mysti_store_withdrawals enable row level security;
revoke all on public.mysti_store_commission_settings, public.mysti_store_commissions,
  public.mysti_store_withdrawals from public, anon, authenticated;
grant select on public.mysti_store_commission_settings, public.mysti_store_commissions,
  public.mysti_store_withdrawals to authenticated;
grant update (minimum_pesewas) on public.mysti_store_commission_settings to authenticated;
grant insert on public.mysti_store_commissions to service_role;
grant select (order_id) on public.mysti_store_commissions to service_role;

create policy mysti_store_settings_read on public.mysti_store_commission_settings
  for select to authenticated using ((select public.mysti_store_is_seller()) or (select public.mysti_store_is_admin()));
create policy mysti_store_settings_admin on public.mysti_store_commission_settings
  for update to authenticated using ((select public.mysti_store_is_admin()))
  with check ((select public.mysti_store_is_admin()));
create policy mysti_store_commissions_owner on public.mysti_store_commissions
  for select to authenticated using (seller_id = (select auth.uid()) and (select public.mysti_store_is_seller()));
create policy mysti_store_withdrawals_read on public.mysti_store_withdrawals
  for select to authenticated using ((select public.mysti_store_is_admin())
    or (seller_id = (select auth.uid()) and (select public.mysti_store_is_seller())));

create function public.mysti_store_credit_commission() returns trigger
language plpgsql set search_path = '' as $$
declare
  margin integer;
begin
  if new.is_test or new.seller_id is null or new.paystack_fee is null
    or new.transaction_id is null or new.provider_order_id is null
    or new.status <> 'sent_to_provider' or old.status = new.status then return new; end if;
  if coalesce(new.package->>'cost', '') !~ '^[0-9]{1,8}$' then return new; end if;
  margin := new.amount - (new.package->>'cost')::integer - new.paystack_fee;
  if margin > 0 then
    insert into public.mysti_store_commissions (order_id, seller_id, amount_pesewas)
    values (new.order_id, new.seller_id, margin) on conflict (order_id) do nothing;
  end if;
  return new;
end;
$$;
create trigger mysti_store_credit_commission after update of status on public.mysti_store_payments
for each row execute function public.mysti_store_credit_commission();

create function public.mysti_store_claim_payment(p_reference text, p_transaction_id text, p_paystack_fee integer)
returns setof public.mysti_store_payments
language plpgsql security invoker set search_path = '' as $$
begin
  return query
    with claimed as (
      select * from public.mysti_store_claim_payment(p_reference, p_transaction_id)
    )
    select * from claimed;
  if found then
    update public.mysti_store_payments set paystack_fee = p_paystack_fee where reference = p_reference;
  end if;
end;
$$;
revoke all on function public.mysti_store_claim_payment(text,text,integer) from public, anon, authenticated;
grant execute on function public.mysti_store_claim_payment(text,text,integer) to service_role;

create function public.mysti_store_commission_wallet()
returns table(available_pesewas bigint, minimum_pesewas integer)
language sql stable security invoker set search_path = '' as $$
  select
    (select coalesce(sum(c.amount_pesewas), 0) from public.mysti_store_commissions c
     where c.seller_id = (select auth.uid()))
    - (select coalesce(sum(w.amount_pesewas), 0) from public.mysti_store_withdrawals w
       where w.seller_id = (select auth.uid()) and w.status in ('pending', 'paid')),
    s.minimum_pesewas
  from public.mysti_store_commission_settings s where s.id;
$$;

create function public.mysti_store_request_withdrawal(p_amount integer, p_phone text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  seller uuid := auth.uid();
  available bigint;
  minimum integer;
  request_id uuid;
begin
  if seller is null or not public.mysti_store_is_seller() then raise exception 'Seller access required'; end if;
  if p_phone is null or p_phone !~ '^0[235][0-9]{8}$' then raise exception 'Enter a valid payout number'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(seller::text, 4139));
  select s.minimum_pesewas into minimum from public.mysti_store_commission_settings s
    where s.id for share;
  if minimum is null then raise exception 'Withdrawal minimum has not been set'; end if;
  if p_amount is null or p_amount < minimum then raise exception 'Amount is below the withdrawal minimum'; end if;
  select wallet.available_pesewas into available from public.mysti_store_commission_wallet() wallet;
  if p_amount > available then raise exception 'Insufficient commission balance'; end if;
  insert into public.mysti_store_withdrawals (seller_id, amount_pesewas, payout_phone)
    values (seller, p_amount, p_phone) returning id into request_id;
  return request_id;
end;
$$;

create function public.mysti_store_resolve_withdrawal(p_id uuid, p_status text, p_reference text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.mysti_store_is_admin() then raise exception 'Admin access required'; end if;
  if p_status is null or p_status not in ('paid', 'declined') then raise exception 'Invalid resolution'; end if;
  if p_status = 'paid' and (p_reference is null or length(trim(p_reference)) not between 3 and 120)
    then raise exception 'Enter the payout reference'; end if;
  update public.mysti_store_withdrawals set status = p_status, resolved_at = now(),
    payout_reference = case when p_status = 'paid' then trim(p_reference) end
  where id = p_id and status = 'pending';
  return found;
end;
$$;

revoke all on function public.mysti_store_commission_wallet(), public.mysti_store_request_withdrawal(integer,text),
  public.mysti_store_resolve_withdrawal(uuid,text,text) from public, anon, authenticated;
grant execute on function public.mysti_store_commission_wallet(), public.mysti_store_request_withdrawal(integer,text),
  public.mysti_store_resolve_withdrawal(uuid,text,text) to authenticated;
commit;
