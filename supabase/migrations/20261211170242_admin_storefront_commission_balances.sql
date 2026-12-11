begin;

grant usage on schema mysti_store_private to authenticated;

create function mysti_store_private.admin_commission_balances(p_search text, p_offset integer)
returns table(owner_id uuid, owner_name text, store_name text, slug text, published boolean, available_pesewas bigint)
language plpgsql stable security definer set search_path = '' as $$
declare
  search_text text := lower(left(btrim(coalesce(p_search, '')), 120));
begin
  if auth.uid() is null or not public.mysti_store_is_admin() then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  return query
    with stores as (
      select s.owner_id, s.name, s.slug, s.published,
        coalesce(nullif(btrim(p.full_name), ''), nullif(btrim(p.business_name), ''), s.name) as owner_name
      from public.mysti_stores s
      join public.user_profiles p on p.id = s.owner_id
      where search_text = ''
        or strpos(lower(s.name), search_text) > 0
        or strpos(lower(s.slug), search_text) > 0
        or strpos(lower(p.full_name), search_text) > 0
        or strpos(lower(p.business_name), search_text) > 0
      order by s.slug
      limit 26 offset greatest(coalesce(p_offset, 0), 0)
    )
    select s.owner_id, s.owner_name, s.name, s.slug, s.published,
      -- Same available balance as public.mysti_store_commission_wallet().
      (select coalesce(sum(c.amount_pesewas), 0) from public.mysti_store_commissions c
       where c.seller_id = s.owner_id and c.reversed_at is null)
      - (select coalesce(sum(w.amount_pesewas), 0) from public.mysti_store_withdrawals w
         where w.seller_id = s.owner_id and w.status in ('pending', 'paid'))
      - (select coalesce(sum(t.amount_pesewas), 0) from public.mysti_store_commission_transfers t
         where t.seller_id = s.owner_id)
    from stores s
    order by s.slug;
end;
$$;

revoke all on function mysti_store_private.admin_commission_balances(text, integer) from public, anon, authenticated;
grant execute on function mysti_store_private.admin_commission_balances(text, integer) to authenticated;

create function public.mysti_store_admin_commission_balances(p_search text, p_offset integer)
returns table(owner_id uuid, owner_name text, store_name text, slug text, published boolean, available_pesewas bigint)
language sql stable security invoker set search_path = '' as $$
  select * from mysti_store_private.admin_commission_balances(p_search, p_offset);
$$;

revoke all on function public.mysti_store_admin_commission_balances(text, integer) from public, anon, authenticated;
grant execute on function public.mysti_store_admin_commission_balances(text, integer) to authenticated;

commit;
