begin;

grant usage on schema mysti_store_private to service_role;

create or replace function mysti_store_private.credit_commission(p_order_id uuid)
returns void language sql security invoker set search_path = '' as $$
  insert into public.mysti_store_commissions (order_id, seller_id, amount_pesewas)
  select p.order_id, p.seller_id, margin.amount
  from public.mysti_store_payments p
  cross join lateral (
    select p.amount - p.paystack_fee - case when p.package->>'cost' ~ '^[0-9]{1,8}$'
      then (p.package->>'cost')::integer end as amount
  ) margin
  where p.order_id = p_order_id and not p.is_test and p.seller_id is not null
    and p.transaction_id is not null and margin.amount > 0
    and (
      (p.status = 'sent_to_provider' and nullif(btrim(p.provider_order_id), '') is not null)
      or (p.status = 'provider_review' and exists (
        select 1 from public.mysti_store_orders o where o.id = p.order_id
          and o.owner_id = p.seller_id and o.admin_status in ('completed', 'delivered')
      ))
    )
  on conflict (order_id) do nothing;
$$;
revoke all on function mysti_store_private.credit_commission(uuid) from public, anon, authenticated;
grant execute on function mysti_store_private.credit_commission(uuid) to service_role;

create or replace function public.mysti_store_credit_commission() returns trigger
language plpgsql set search_path = '' as $$
begin
  perform mysti_store_private.credit_commission(new.order_id);
  return new;
end;
$$;

drop trigger if exists mysti_store_credit_commission on public.mysti_store_payments;
create trigger mysti_store_credit_commission
after update of status, paystack_fee on public.mysti_store_payments
for each row execute function public.mysti_store_credit_commission();

create or replace function mysti_store_private.set_order_status(
  p_order_id uuid, p_status text, p_previous_status text
)
returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.mysti_store_is_admin() then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  -- Payment verification also locks the payment before it updates the order.
  perform 1 from public.mysti_store_payments where order_id = p_order_id for no key update;
  update public.mysti_store_orders
     set admin_status = p_status
   where id = p_order_id
     and status not in ('awaiting_payment', 'test_paid')
     and admin_status is not distinct from p_previous_status;
  if not found then return false; end if;
  if p_status in ('completed', 'delivered') then
    perform mysti_store_private.credit_commission(p_order_id);
  end if;
  return true;
end;
$$;

create or replace function public.mysti_store_claim_payment(
  p_reference text, p_transaction_id text, p_paystack_fee integer
)
returns setof public.mysti_store_payments
language plpgsql security invoker set search_path = '' as $$
begin
  return query select * from public.mysti_store_claim_payment(p_reference, p_transaction_id);

  -- A repeated verification can fill in a missing fee without claiming a second dispatch.
  update public.mysti_store_payments
     set paystack_fee = p_paystack_fee
   where reference = p_reference and transaction_id = p_transaction_id
     and paystack_fee is null and p_paystack_fee between 0 and amount;
end;
$$;

-- Backfill existing payments with enough verified information to credit commission.
do $$
begin
  perform mysti_store_private.credit_commission(p.order_id)
  from public.mysti_store_payments p
  where not p.is_test and p.status in ('sent_to_provider', 'provider_review')
    and p.paystack_fee is not null
    and not exists (select 1 from public.mysti_store_commissions c where c.order_id = p.order_id);
end;
$$;

commit;
