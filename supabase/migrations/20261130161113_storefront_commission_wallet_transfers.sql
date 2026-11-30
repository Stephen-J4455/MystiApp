begin;

create table public.mysti_store_commission_transfers (
  seller_id uuid not null,
  request_key text not null,
  amount_pesewas integer not null check (amount_pesewas > 0),
  created_at timestamptz not null default now(),
  primary key (seller_id, request_key)
);
create index mysti_store_commission_transfer_history
  on public.mysti_store_commission_transfers (seller_id, created_at desc);

alter table public.mysti_store_commission_transfers enable row level security;
revoke all on public.mysti_store_commission_transfers from public, anon, authenticated;
grant select on public.mysti_store_commission_transfers to authenticated;
create policy mysti_store_commission_transfer_owner on public.mysti_store_commission_transfers
  for select to authenticated
  using (seller_id = (select auth.uid()) and (select public.mysti_store_is_seller()));

create or replace function public.mysti_store_commission_wallet()
returns table(available_pesewas bigint, minimum_pesewas integer)
language sql stable security invoker set search_path = '' as $$
  select
    (select coalesce(sum(c.amount_pesewas), 0) from public.mysti_store_commissions c
     where c.seller_id = (select auth.uid()))
    - (select coalesce(sum(w.amount_pesewas), 0) from public.mysti_store_withdrawals w
       where w.seller_id = (select auth.uid()) and w.status in ('pending', 'paid'))
    - (select coalesce(sum(t.amount_pesewas), 0) from public.mysti_store_commission_transfers t
       where t.seller_id = (select auth.uid())),
    s.minimum_pesewas
  from public.mysti_store_commission_settings s where s.id;
$$;

create function public.mysti_store_transfer_commission(p_amount integer, p_request_key text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  seller uuid := auth.uid();
  seller_role text;
  wallet_owner uuid;
  available bigint;
  previous_amount integer;
  reference text;
  amount_cedis numeric;
begin
  if seller is null then raise exception 'Seller access required' using errcode = '42501'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Enter an amount greater than zero'; end if;
  if p_request_key is null or p_request_key !~ '^[a-z0-9-]{16,80}$' then
    raise exception 'Invalid transfer reference';
  end if;

  -- Withdrawals and transfers reserve the same commission balance.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(seller::text, 4139));
  select t.amount_pesewas into previous_amount from public.mysti_store_commission_transfers t
    where t.seller_id = seller and t.request_key = p_request_key;
  if found then
    if previous_amount <> p_amount then raise exception 'Transfer amount differs from the original request'; end if;
    return;
  end if;

  select lower(trim(p.role::text)), p.super_agent_id into seller_role, wallet_owner
    from public.user_profiles p where p.id = seller for share;
  if seller_role in ('super_agent', 'superagent') then
    wallet_owner := seller;
  elsif seller_role in ('agent', 'sub_agent', 'subagent') then
    if wallet_owner is null or wallet_owner = seller then
      raise exception 'An assigned super agent is required to fund your purchase wallet';
    end if;
    perform 1 from public.user_profiles p where p.id = wallet_owner
      and lower(trim(p.role::text)) in ('super_agent', 'superagent') for share;
    if not found then raise exception 'Your assigned super agent is unavailable'; end if;
  else
    raise exception 'Seller access required' using errcode = '42501';
  end if;

  select w.available_pesewas into available from public.mysti_store_commission_wallet() w;
  if available is null or available < p_amount then raise exception 'Insufficient commission balance'; end if;

  insert into public.mysti_store_commission_transfers (seller_id, request_key, amount_pesewas)
    values (seller, p_request_key, p_amount);

  -- Match the ordered wallet locks used for adjustments of mirrored balances.
  insert into public.super_agent_wallets (super_agent_id)
    select id from (select distinct unnest(array[seller, wallet_owner]) as id) wallets
    order by id on conflict (super_agent_id) do nothing;
  perform 1 from public.super_agent_wallets w where w.super_agent_id in (seller, wallet_owner)
    order by w.super_agent_id for update;

  reference := 'store-commission:' || seller::text || ':' || p_request_key;
  amount_cedis := p_amount::numeric / 100;
  perform public.credit_super_agent_wallet(wallet_owner, amount_cedis, reference,
    'storefront_commission_transfer', jsonb_build_object('seller_id', seller));

  -- A sub-agent spends against the owner's backing balance and their own quota.
  if wallet_owner <> seller then
    perform public.credit_super_agent_wallet(seller, amount_cedis, reference || ':sub',
      'storefront_commission_transfer', jsonb_build_object('seller_id', seller, 'wallet_owner_id', wallet_owner));
  end if;
end;
$$;
revoke all on function public.mysti_store_transfer_commission(integer,text) from public, anon, authenticated;
grant execute on function public.mysti_store_transfer_commission(integer,text) to authenticated;

commit;
