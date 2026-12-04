begin;

alter table public.mysti_partner_orders
  add column if not exists wallet_backing_id uuid;

create or replace function public.mysti_partner_wallet_backing(p_owner uuid)
returns uuid
language sql stable set search_path = ''
as $$
  select case
    when lower(replace(replace(trim(p.role::text), '_', ''), ' ', '')) = 'superagent' then p.id
    when lower(replace(replace(trim(p.role::text), '_', ''), ' ', '')) in ('agent', 'subagent') then
      (select s.id from public.user_profiles s
       where s.id = p.super_agent_id and s.id <> p.id
         and lower(replace(replace(trim(s.role::text), '_', ''), ' ', '')) = 'superagent')
  end
  from public.user_profiles p where p.id = p_owner;
$$;

create or replace function public.mysti_partner_balance(p_owner uuid, p_test boolean)
returns bigint
language sql stable set search_path = ''
as $$
  select case when p_test then coalesce((
    select balance_pesewas from public.mysti_partner_wallets
    where owner_id = p_owner and is_test
  ), 0) else coalesce((
    select floor(least(w.balance, b.balance) * 100)::bigint
    from public.super_agent_wallets w
    join public.super_agent_wallets b on b.super_agent_id = public.mysti_partner_wallet_backing(p_owner)
    where w.super_agent_id = p_owner
  ), 0) end;
$$;

create or replace function public.mysti_partner_lock_wallets(p_owner uuid, p_backing uuid)
returns void
language plpgsql set search_path = ''
as $$
begin
  insert into public.super_agent_wallets (super_agent_id)
    select distinct id from unnest(array[p_owner, p_backing]) as wallets(id)
    order by id on conflict (super_agent_id) do nothing;
  perform 1 from public.super_agent_wallets
    where super_agent_id in (p_owner, p_backing) order by super_agent_id for update;
end;
$$;

create or replace function public.mysti_partner_credit_shared(
  p_owner uuid, p_backing uuid, p_amount bigint, p_reference text, p_reason text
)
returns void
language plpgsql set search_path = ''
as $$
declare
  result jsonb;
  details jsonb := jsonb_build_object('partner_owner_id', p_owner, 'wallet_owner_id', p_backing);
begin
  perform public.mysti_partner_lock_wallets(p_owner, p_backing);
  result := public.credit_super_agent_wallet(p_backing, p_amount::numeric / 100, p_reference, p_reason, details);
  if result ->> 'success' is distinct from 'true' then raise exception 'Shared wallet credit failed'; end if;
  if p_owner <> p_backing then
    result := public.credit_super_agent_wallet(p_owner, p_amount::numeric / 100, p_reference || ':mirror', p_reason, details);
    if result ->> 'success' is distinct from 'true' then raise exception 'Shared mirror credit failed'; end if;
  end if;
end;
$$;

create or replace function public.mysti_partner_purchase(
  p_owner uuid, p_test boolean, p_key text, p_digest text, p_package uuid, p_phone text, p_price integer
)
returns jsonb
language plpgsql set search_path = ''
as $$
declare
  existing public.mysti_partner_orders;
  new_id uuid := gen_random_uuid();
  backing uuid;
  current_price integer;
  reference text := 'partner-api-purchase:' || new_id;
  result jsonb;
begin
  if p_test then
    insert into public.mysti_partner_wallets (owner_id, is_test)
      values (p_owner, true) on conflict do nothing;
    perform 1 from public.mysti_partner_wallets
      where owner_id = p_owner and is_test for update;
  else
    backing := public.mysti_partner_wallet_backing(p_owner);
    if backing is null then return jsonb_build_object('result', 'wallet_unavailable'); end if;
    perform public.mysti_partner_lock_wallets(p_owner, backing);
  end if;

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

  if p_test then
    update public.mysti_partner_wallets set balance_pesewas = balance_pesewas - p_price
      where owner_id = p_owner and is_test and balance_pesewas >= p_price;
    if not found then return jsonb_build_object('result', 'insufficient_balance'); end if;
  else
    if (select count(*) from public.super_agent_wallets
        where super_agent_id in (p_owner, backing) and balance >= p_price::numeric / 100)
        < (case when p_owner = backing then 1 else 2 end) then
      return jsonb_build_object('result', 'insufficient_balance');
    end if;
    result := public.debit_super_agent_wallet(backing, p_price::numeric / 100, reference, null, 'partner_api_purchase');
    if result ->> 'success' is distinct from 'true' then raise exception 'Shared wallet debit failed'; end if;
    if p_owner <> backing then
      result := public.debit_super_agent_wallet(p_owner, p_price::numeric / 100, reference || ':mirror', null, 'partner_api_purchase');
      if result ->> 'success' is distinct from 'true' then raise exception 'Shared mirror debit failed'; end if;
    end if;
  end if;

  insert into public.mysti_partner_orders (order_id, owner_id, is_test, idempotency_key,
      payload_digest, package_id, phone, price_pesewas, status, wallet_backing_id)
    values (new_id, p_owner, p_test, p_key, p_digest, p_package, p_phone, p_price,
      case when p_test then 'delivered' else 'dispatching' end, backing);
  return jsonb_build_object('result', 'created', 'order_id', new_id);
end;
$$;

create or replace function public.mysti_partner_credit(p_id uuid, p_owner uuid, p_test boolean, p_transaction text)
returns void
language plpgsql set search_path = ''
as $$
declare
  credited integer;
  backing uuid;
begin
  update public.mysti_partner_topups
    set credited_at = now(), transaction_id = p_transaction
    where id = p_id and owner_id = p_owner and is_test = p_test and credited_at is null
    returning amount_pesewas into credited;
  if not found then return; end if;
  if p_test then
    insert into public.mysti_partner_wallets as w (owner_id, is_test, balance_pesewas)
      values (p_owner, true, credited)
      on conflict (owner_id, is_test) do update set balance_pesewas = w.balance_pesewas + excluded.balance_pesewas;
  else
    backing := public.mysti_partner_wallet_backing(p_owner);
    if backing is null then raise exception 'Agent wallet unavailable for API funding'; end if;
    perform public.mysti_partner_credit_shared(p_owner, backing, credited,
      'partner-api-topup:' || p_id, 'partner_api_topup');
  end if;
end;
$$;

create or replace function public.mysti_partner_resolve(p_id uuid, p_test boolean, p_status text)
returns boolean
language plpgsql set search_path = ''
as $$
declare
  resolved public.mysti_partner_orders;
  backing uuid;
begin
  update public.mysti_partner_orders set status = p_status
    where order_id = p_id and is_test = p_test
      and (status in ('submitted', 'provider_review')
        or (status = 'dispatching' and created_at < now() - interval '2 minutes'))
      and p_status in ('delivered', 'refunded')
    returning * into resolved;
  if not found then return false; end if;
  if p_status = 'refunded' then
    backing := coalesce(resolved.wallet_backing_id, public.mysti_partner_wallet_backing(resolved.owner_id));
    if p_test or backing is null then
      insert into public.mysti_partner_wallets as w (owner_id, is_test, balance_pesewas)
        values (resolved.owner_id, p_test, resolved.price_pesewas)
        on conflict (owner_id, is_test) do update set balance_pesewas = w.balance_pesewas + excluded.balance_pesewas;
    else
      perform public.mysti_partner_credit_shared(resolved.owner_id, backing, resolved.price_pesewas,
        'partner-api-refund:' || p_id, 'partner_api_refund');
    end if;
  end if;
  return true;
end;
$$;

revoke all on function public.mysti_partner_wallet_backing(uuid),
  public.mysti_partner_balance(uuid, boolean), public.mysti_partner_lock_wallets(uuid, uuid),
  public.mysti_partner_credit_shared(uuid, uuid, bigint, text, text) from public, anon, authenticated;
grant execute on function public.mysti_partner_wallet_backing(uuid),
  public.mysti_partner_balance(uuid, boolean), public.mysti_partner_lock_wallets(uuid, uuid),
  public.mysti_partner_credit_shared(uuid, uuid, bigint, text, text) to service_role;

-- Transfer remaining live credits once. Unassigned or ineligible accounts keep
-- their legacy balance for reconciliation. Test credits stay isolated.
do $$
declare
  legacy record;
  backing uuid;
begin
  for legacy in select owner_id, balance_pesewas from public.mysti_partner_wallets
    where not is_test and balance_pesewas > 0 order by owner_id for update
  loop
    backing := public.mysti_partner_wallet_backing(legacy.owner_id);
    if backing is not null then
      perform public.mysti_partner_credit_shared(legacy.owner_id, backing, legacy.balance_pesewas,
        'partner-api-wallet-transfer:' || gen_random_uuid(), 'partner_api_wallet_transfer');
      update public.mysti_partner_wallets set balance_pesewas = 0 where owner_id = legacy.owner_id and not is_test;
    end if;
  end loop;
end;
$$;

commit;
