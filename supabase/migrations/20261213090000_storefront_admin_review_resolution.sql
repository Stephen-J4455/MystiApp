begin;

-- A final admin decision on a paid storefront order can also resolve a
-- missing receipt. Keep the payment state intact for commission accounting.
create or replace function mysti_order_private.guard_store_review()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  attempt mysti_order_private.dispatches;
  payment public.mysti_store_payments;
begin
  if new.admin_status is not distinct from old.admin_status then return new; end if;

  select p.* into payment from public.mysti_store_payments p
    where p.order_id = new.id;
  select d.* into attempt from mysti_order_private.dispatches d
    where d.channel = 'mysti_store_payments' and d.key = payment.reference
      and d.decision is null for update nowait;
  if not found then return new; end if;

  if auth.uid() is null or public.mysti_store_is_admin() is not true then
    raise exception 'Admin access required' using errcode = '42501';
  end if;
  if old.status is distinct from 'provider_review' or payment.status is distinct from 'provider_review'
    or payment.is_test is not false or payment.transaction_id is null then
    raise exception 'Payment or dispatch is still unresolved. Refresh the order before updating it.';
  end if;
  if new.admin_status in ('pending', 'processing') then return new; end if;
  if attempt.receipt is not null or payment.provider_order_id is not null or old.provider_order_id is not null then
    raise exception 'A provider reference is waiting to be linked. Check Needs reconciliation before changing the outcome.';
  end if;
  if new.admin_status is null or new.admin_status not in ('completed','delivered','failed','cancelled') then
    raise exception 'Choose a final order status';
  end if;
  update mysti_order_private.dispatches
     set decision = new.admin_status, reviewer = auth.uid()
   where id = attempt.id;
  return new;
end;
$$;
revoke all on function mysti_order_private.guard_store_review() from public, anon, authenticated;
commit;
