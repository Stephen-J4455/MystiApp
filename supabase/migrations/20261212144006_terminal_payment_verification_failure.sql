begin;

alter table public.mysti_payment_recovery add column failed_at timestamptz,
  add constraint mysti_payment_recovery_failed_unverified
    check (failed_at is null or (proof is null and completed_at is null));
grant select (failed_at) on public.mysti_payment_recovery to authenticated;

create function public.mysti_fail_app_payment(p_reference text, p_user uuid, p_test boolean, p_kind text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  topup_status text;
begin
  if p_kind = 'topup' then
    select status::text into topup_status from public.wallet_topups
      where reference = p_reference and agent_id = p_user for update;
    if topup_status is distinct from 'pending' then return false; end if;
  end if;

  update public.mysti_payment_recovery set failed_at = now()
    where reference = p_reference and user_id = p_user and is_test = p_test
      and kind = p_kind and proof is null and completed_at is null and failed_at is null;
  if not found then return false; end if;

  if p_kind = 'topup' then
    update public.wallet_topups set status = 'failed' where reference = p_reference and agent_id = p_user;
  end if;
  return true;
end;
$$;

alter table public.mysti_store_orders
  drop constraint mysti_store_orders_status_check,
  add constraint mysti_store_orders_status_check check (status in (
    'pending', 'fulfilled', 'declined', 'awaiting_payment', 'dispatching', 'sent_to_provider',
    'provider_review', 'test_paid', 'queued', 'unpaid', 'cancelled', 'refunded', 'failed'
  ));

alter table public.mysti_store_payments
  drop constraint mysti_store_payments_status_check,
  add constraint mysti_store_payments_status_check check (status in (
    'awaiting_payment', 'dispatching', 'sent_to_provider', 'provider_review', 'test_paid',
    'queued', 'unpaid', 'cancelled', 'refunded', 'failed'
  ));

create function public.mysti_store_fail_payment(p_reference text)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  payment public.mysti_store_payments%rowtype;
begin
  update public.mysti_store_payments set status = 'failed', updated_at = now()
    where reference = p_reference and status = 'awaiting_payment' and transaction_id is null
    returning * into payment;
  if not found then
    return (select status from public.mysti_store_payments where reference = p_reference);
  end if;
  update public.mysti_store_orders set status = 'failed', admin_status = null, payment_updated_at = now()
    where id = payment.order_id;
  return 'failed';
end;
$$;

revoke all on function public.mysti_fail_app_payment(text,uuid,boolean,text),
  public.mysti_store_fail_payment(text) from public, anon, authenticated;
grant execute on function public.mysti_fail_app_payment(text,uuid,boolean,text),
  public.mysti_store_fail_payment(text) to service_role;

create or replace function public.mysti_confirm_wallet_topup(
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
  if topup.status = 'failed' then raise exception 'Wallet top-up payment failed'; end if;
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
create or replace function public.mysti_store_lookup_orders(p_slug text, p_phone text, p_email text, p_test boolean)
returns table(network text, bundle text, price_pesewas integer, status text, created_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select o.network, o.bundle, p.amount + p.checkout_charge_pesewas,
    case
      when o.status in ('test_paid', 'awaiting_payment', 'queued', 'unpaid', 'cancelled', 'refunded', 'failed') then o.status
      when d.source = 'provider' and o.status = 'sent_to_provider'
        then coalesce(o.provider_status, nullif(o.admin_status, 'pending'), o.status)
      when o.admin_status is not null then o.admin_status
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

commit;
