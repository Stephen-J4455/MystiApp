begin;

-- Hand a paid, unsent order to the existing manual fulfilment flow.
-- Lock the payment first, just as retry and cancellation do.
create function public.mysti_store_set_queued_status(
  p_order_id uuid, p_status text, p_seen_at timestamptz
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  payment_reference text;
begin
  if auth.uid() is null or public.mysti_store_is_admin() is not true then
    raise exception 'Admin access required' using errcode='42501';
  end if;
  if p_status is null or p_status not in ('processing','completed','delivered','failed') then
    raise exception 'Invalid manual status for a queued order';
  end if;

  select p.reference into payment_reference from public.mysti_store_payments p
    join public.mysti_store_orders o on o.id=p.order_id
    where p.order_id=p_order_id and p.status='queued' and o.status='queued'
      and p.transaction_id is not null and not p.is_test
      and p.provider_order_id is null and o.provider_order_id is null
      and o.payment_updated_at=p_seen_at and coalesce(o.admin_status,'pending')='pending'
      and not exists (select from mysti_order_private.dispatches d
        where d.channel='mysti_store_payments' and d.key=p.reference
          and (d.decision is null or d.receipt is not null))
    for update of p,o;
  if not found then return false; end if;

  update public.mysti_store_payments set status='provider_review',updated_at=now()
    where reference=payment_reference;
  update public.mysti_store_orders
    set status='provider_review',admin_status=p_status,payment_updated_at=now()
    where id=p_order_id;
  if p_status in ('completed','delivered') then
    perform mysti_store_private.credit_commission(p_order_id);
  end if;
  return true;
end;
$$;
revoke all on function public.mysti_store_set_queued_status(uuid,text,timestamptz) from public,anon;
grant execute on function public.mysti_store_set_queued_status(uuid,text,timestamptz) to authenticated;
commit;
