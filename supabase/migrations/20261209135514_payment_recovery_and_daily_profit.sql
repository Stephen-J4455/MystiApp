begin;

create table public.mysti_payment_recovery (
  reference text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('order', 'topup')),
  is_test boolean not null,
  checkout jsonb not null default '{}',
  proof jsonb,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create index on public.mysti_payment_recovery (user_id, is_test, created_at desc)
  where completed_at is null;
alter table public.mysti_payment_recovery enable row level security;
revoke all on public.mysti_payment_recovery from public, anon, authenticated;
grant select (reference, user_id, kind, is_test, created_at, completed_at)
  on public.mysti_payment_recovery to authenticated;
grant all on public.mysti_payment_recovery to service_role;
create policy payment_recovery_owner on public.mysti_payment_recovery
  for select to authenticated using (user_id = (select auth.uid()));

-- Both order tables consume the same reference inside the insert transaction.
create function public.mysti_consume_order_payment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  payer uuid := case when tg_table_name = 'agent_orders'
    then (to_jsonb(new)->>'agent_id')::uuid else (to_jsonb(new)->>'user_id')::uuid end;
begin
  if new.payment_reference is null or new.payment_reference ~ '^wallet_' then return new; end if;
  update public.mysti_payment_recovery
    set completed_at = now()
    where reference = new.payment_reference and user_id = payer
      and kind = 'order' and proof is not null and completed_at is null
      and current_setting('role', true) = 'service_role';
  if not found and exists (
    select 1 from public.mysti_payment_recovery where reference = new.payment_reference
  ) then
    raise exception 'Payment reference cannot be consumed' using errcode = '23505';
  end if;
  return new;
end;
$$;
revoke all on function public.mysti_consume_order_payment() from public, anon, authenticated;
create trigger mysti_consume_order_payment before insert on public.orders
  for each row execute function public.mysti_consume_order_payment();
create trigger mysti_consume_order_payment before insert on public.agent_orders
  for each row execute function public.mysti_consume_order_payment();

create function public.mysti_confirm_wallet_topup(
  p_reference text, p_payer uuid, p_owner uuid, p_role text, p_details jsonb
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  topup public.wallet_topups%rowtype;
  details public.wallet_topups%rowtype;
  owner_credit jsonb;
  payer_credit jsonb;
  owner_reason text := case when p_payer = p_owner then 'wallet_topup'
    else 'sub_agent_wallet_topup_super_agent_side' end;
  payer_reason text := 'sub_agent_wallet_topup_sub_agent_side';
  credit_metadata jsonb;
begin
  select * into strict topup from public.wallet_topups
    where reference = p_reference and agent_id = p_payer for update;
  if topup.status = 'success' then
    return jsonb_build_object('already_processed', true);
  end if;
  details := jsonb_populate_record(null::public.wallet_topups, p_details);
  credit_metadata := jsonb_build_object('topup_id', topup.id, 'funded_by', p_payer,
    'funded_by_role', p_role, 'paystack_transaction_id', details.paystack_transaction_id);
  owner_credit := public.credit_super_agent_wallet(p_owner, topup.amount,
    'wallet-topup-' || topup.id, owner_reason, credit_metadata || jsonb_build_object('wallet_side', owner_reason));
  if owner_credit->>'success' is distinct from 'true' then raise exception 'Owner credit failed'; end if;
  if p_payer <> p_owner then
    payer_credit := public.credit_super_agent_wallet(p_payer, topup.amount,
      'wallet-topup-' || topup.id || ':sub:' || p_payer, payer_reason,
      credit_metadata || jsonb_build_object('wallet_side', payer_reason));
    if payer_credit->>'success' is distinct from 'true' then raise exception 'Payer credit failed'; end if;
  end if;
  update public.wallet_topups set status = 'success',
    paystack_transaction_id = details.paystack_transaction_id,
    paystack_transaction_status = details.paystack_transaction_status,
    paid_at = details.paid_at, channel = details.channel, bank = details.bank,
    gross_amount = details.gross_amount, charge_amount = details.charge_amount,
    charge_percent = details.charge_percent, funder_user_id = p_payer, wallet_owner_id = p_owner,
    paystack_subaccount_code = details.paystack_subaccount_code
    where id = topup.id;
  update public.mysti_payment_recovery set completed_at = now()
    where reference = p_reference and user_id = p_payer and kind = 'topup';
  return jsonb_build_object('already_processed', false, 'new_balance', owner_credit->'balance',
    'sub_agent_balance', payer_credit->'balance');
end;
$$;
revoke all on function public.mysti_confirm_wallet_topup(text, uuid, uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.mysti_confirm_wallet_topup(text, uuid, uuid, text, jsonb)
  to service_role;

commit;
