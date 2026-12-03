begin;

alter table public.mysti_store_orders
  add column admin_status text
  check (admin_status in ('pending', 'processing', 'completed', 'delivered', 'failed', 'cancelled'));

create schema if not exists mysti_store_private;
revoke all on schema mysti_store_private from public, anon, authenticated;
grant usage on schema mysti_store_private to authenticated;

create function mysti_store_private.set_order_status(
  p_order_id uuid, p_status text, p_previous_status text
)
returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  if auth.uid() is null or not public.mysti_store_is_admin() then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  update public.mysti_store_orders
     set admin_status = p_status
   where id = p_order_id
     and status not in ('awaiting_payment', 'test_paid')
     and admin_status is not distinct from p_previous_status;
  return found;
end;
$$;

revoke all on function mysti_store_private.set_order_status(uuid,text,text) from public, anon, authenticated;
grant execute on function mysti_store_private.set_order_status(uuid,text,text) to authenticated;

create function public.mysti_store_set_order_status(
  p_order_id uuid, p_status text, p_previous_status text
)
returns boolean
language sql security invoker set search_path = ''
as $$
  select mysti_store_private.set_order_status(p_order_id, p_status, p_previous_status);
$$;

revoke all on function public.mysti_store_set_order_status(uuid,text,text) from public, anon, authenticated;
grant execute on function public.mysti_store_set_order_status(uuid,text,text) to authenticated;

create function mysti_store_private.order_owner_names(p_order_ids uuid[])
returns table(owner_id uuid, owner_name text)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if auth.uid() is null or not public.mysti_store_is_admin() then
    raise exception 'Admin access required' using errcode = '42501';
  end if;
  if coalesce(cardinality(p_order_ids), 0) > 50 then
    raise exception 'Too many order IDs' using errcode = '22023';
  end if;

  return query
    select distinct o.owner_id, coalesce(nullif(trim(p.full_name), ''), nullif(trim(p.business_name), ''))
    from public.mysti_store_orders o
    join public.user_profiles p on p.id = o.owner_id
    where o.id = any(p_order_ids);
end;
$$;

revoke all on function mysti_store_private.order_owner_names(uuid[]) from public, anon, authenticated;
grant execute on function mysti_store_private.order_owner_names(uuid[]) to authenticated;

create function public.mysti_store_order_owner_names(p_order_ids uuid[])
returns table(owner_id uuid, owner_name text)
language sql stable security invoker set search_path = ''
as $$
  select * from mysti_store_private.order_owner_names(p_order_ids);
$$;

revoke all on function public.mysti_store_order_owner_names(uuid[]) from public, anon, authenticated;
grant execute on function public.mysti_store_order_owner_names(uuid[]) to authenticated;

commit;
