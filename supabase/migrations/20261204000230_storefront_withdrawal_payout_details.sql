begin;

alter table public.mysti_store_withdrawals
  add column payout_network text,
  add column payout_name text,
  add column request_key text,
  add constraint mysti_store_withdrawal_payout_details_check check (
    (payout_network is null and payout_name is null and request_key is null)
    or (
      payout_network is not null and payout_network in ('mtn', 'telecel', 'airteltigo')
      and payout_name is not null and char_length(payout_name) between 2 and 100
      and payout_name !~ '[[:cntrl:]]'
      and request_key is not null and request_key ~ '^[a-z0-9-]{16,80}$'
    )
  ),
  add constraint mysti_store_withdrawal_request_key_unique unique (seller_id, request_key);

create schema if not exists mysti_store_private;
revoke all on schema mysti_store_private from public, anon, authenticated;
grant usage on schema mysti_store_private to authenticated;

create function mysti_store_private.request_withdrawal(
  p_amount integer, p_phone text, p_network text, p_name text, p_request_key text
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  seller uuid := auth.uid();
  payout_name text := trim(p_name);
  available bigint;
  minimum integer;
  previous public.mysti_store_withdrawals%rowtype;
  request_id uuid;
begin
  if seller is null or not public.mysti_store_is_seller() then
    raise exception 'Seller access required' using errcode = '42501';
  end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Enter an amount greater than zero'; end if;
  if p_phone is null or p_phone !~ '^0[235][0-9]{8}$' then raise exception 'Enter a valid payout number'; end if;
  if p_network is null or p_network not in ('mtn', 'telecel', 'airteltigo') then
    raise exception 'Choose a mobile money network';
  end if;
  if payout_name is null or char_length(payout_name) not between 2 and 100 or payout_name ~ '[[:cntrl:]]' then
    raise exception 'Enter the registered mobile money name';
  end if;
  if p_request_key is null or p_request_key !~ '^[a-z0-9-]{16,80}$' then
    raise exception 'Invalid withdrawal reference';
  end if;

  -- Share the lock used by purchase-wallet transfers.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(seller::text, 4139));
  select * into previous from public.mysti_store_withdrawals w
    where w.seller_id = seller and w.request_key = p_request_key;
  if found then
    if (previous.amount_pesewas, previous.payout_phone, previous.payout_network, previous.payout_name)
      is distinct from (p_amount, p_phone, p_network, payout_name) then
      raise exception 'Withdrawal details differ from the original request';
    end if;
    return previous.id;
  end if;

  select s.minimum_pesewas into minimum from public.mysti_store_commission_settings s
    where s.id for share;
  if minimum is null then raise exception 'Withdrawal minimum has not been set'; end if;
  if p_amount < minimum then raise exception 'Amount is below the withdrawal minimum'; end if;
  select wallet.available_pesewas into available from public.mysti_store_commission_wallet() wallet;
  if available is null or p_amount > available then raise exception 'Insufficient commission balance'; end if;

  insert into public.mysti_store_withdrawals
    (seller_id, amount_pesewas, payout_phone, payout_network, payout_name, request_key)
  values (seller, p_amount, p_phone, p_network, payout_name, p_request_key)
  returning id into request_id;
  return request_id;
end;
$$;

revoke all on function mysti_store_private.request_withdrawal(integer,text,text,text,text) from public, anon, authenticated;
grant execute on function mysti_store_private.request_withdrawal(integer,text,text,text,text) to authenticated;

create function public.mysti_store_request_withdrawal(
  p_amount integer, p_phone text, p_network text, p_name text, p_request_key text
)
returns uuid language sql security invoker set search_path = '' as $$
  select mysti_store_private.request_withdrawal(p_amount, p_phone, p_network, p_name, p_request_key);
$$;

revoke all on function public.mysti_store_request_withdrawal(integer,text,text,text,text) from public, anon, authenticated;
grant execute on function public.mysti_store_request_withdrawal(integer,text,text,text,text) to authenticated;
revoke execute on function public.mysti_store_request_withdrawal(integer,text) from public, anon, authenticated;

commit;
