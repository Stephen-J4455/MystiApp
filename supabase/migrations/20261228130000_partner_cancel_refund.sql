begin;

-- Only the admin edge handler may attest a fresh provider result or a
-- staff-confirmed absence. Never infer absence from a missing reference.
create function public.mysti_partner_cancel_refund(
  p_id uuid, p_test boolean, p_actor uuid, p_previous text,
  p_ref text, p_provider text, p_outcome text
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  o public.mysti_partner_orders;
  d mysti_order_private.dispatches;
begin
  if not exists (select from public.user_profiles where id=p_actor and lower(trim(role::text))='admin')
    then return false; end if;

  -- Match the lock order used by reconciliation. Recheck the snapshot
  -- after provider I/O and before releasing the recipient.
  select * into d from mysti_order_private.dispatches
    where channel='mysti_partner_orders' and key=p_id::text
    order by started desc limit 1 for update;
  select * into o from public.mysti_partner_orders
    where order_id=p_id and is_test=p_test for update;
  if not found or o.admin_status is distinct from p_previous
    or o.provider_order_id is distinct from p_ref
    or o.status not in ('provider_review','submitted','dispatching')
    or o.provider_status in ('completed','delivered')
    or o.admin_status in ('completed','delivered')
    or p_outcome is null then return false; end if;

  if p_test then
    if p_outcome <> 'sandbox' then return false; end if;
  elsif p_ref is null then
    if p_outcome <> 'absent' or o.status='submitted' or d.id is null
      or d.receipt is not null or (d.decision is not null and d.decision not in ('absent','new_number'))
      or d.started is null or d.started >= now()-interval '2 minutes'
      then return false; end if;
    if d.decision is null then
      update mysti_order_private.dispatches set decision='absent', reviewer=p_actor where id=d.id;
    end if;
  else
    if o.status <> 'submitted' or p_outcome not in ('failed','cancelled','refunded')
      or p_provider is null or d.provider is distinct from p_provider
      or d.receipt is distinct from p_ref or d.decision is null
      or d.decision not in ('accepted','link') then return false; end if;
  end if;

  -- Use the existing wallet and ledger path. Any failure rolls back the
  -- dispatch decision too, including a lost race with another resolution.
  if public.mysti_partner_resolve(p_id,p_test,'refunded') is not true then
    raise exception 'Refund not applied';
  end if;
  update public.mysti_partner_orders set admin_status=null where order_id=p_id;
  return true;
end;
$$;
revoke all on function public.mysti_partner_cancel_refund(uuid,boolean,uuid,text,text,text,text)
  from public,anon,authenticated;
grant execute on function public.mysti_partner_cancel_refund(uuid,boolean,uuid,text,text,text,text)
  to service_role;
notify pgrst,'reload schema';
commit;
