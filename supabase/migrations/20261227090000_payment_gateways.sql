begin;
create schema mysti_gateways;
revoke all on schema mysti_gateways from public;
grant usage on schema mysti_gateways to anon, authenticated, service_role;

create table mysti_gateways.rules (
  scope text primary key,
  paystack boolean not null,
  telcopay boolean not null,
  updated_at timestamptz not null default now()
);
alter table mysti_gateways.rules enable row level security;
revoke all on mysti_gateways.rules from public, anon, authenticated, service_role;
insert into mysti_gateways.rules(scope,paystack,telcopay) values
 ('global',true,true), ('super_agent',true,true), ('sub_agent',true,false),
 ('normal_user',true,false), ('store',true,false);

-- Only the service can request a different payer. Guests have the store policy.
create function mysti_gateways.methods(p_user uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  with payer as (
    select case when p_user is null then 'store' else
      (select role::text from public.user_profiles where id=p_user) end as audience
  )
  select jsonb_build_object(
    'paystack', g.paystack and coalesce(u.paystack,r.paystack,false),
    'telcopay', g.telcopay and coalesce(u.telcopay,r.telcopay,false),
    'audience', payer.audience)
  from payer join mysti_gateways.rules g on g.scope='global'
  left join mysti_gateways.rules r on r.scope=payer.audience
  left join mysti_gateways.rules u on u.scope=p_user::text and r.scope is not null
$$;
revoke all on function mysti_gateways.methods(uuid) from public,anon,authenticated;
grant execute on function mysti_gateways.methods(uuid) to service_role;

create function public.payment_gateways_for(p_user uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
  select mysti_gateways.methods(p_user)
$$;
revoke all on function public.payment_gateways_for(uuid) from public,anon,authenticated;
grant execute on function public.payment_gateways_for(uuid) to service_role;

create function mysti_gateways.mine() returns jsonb
language sql stable security definer set search_path='' as $$
  select mysti_gateways.methods(auth.uid())
$$;
create function public.my_payment_gateways() returns jsonb
language sql stable security invoker set search_path='' as $$
  select mysti_gateways.mine()
$$;
revoke all on function mysti_gateways.mine(), public.my_payment_gateways() from public;
grant execute on function mysti_gateways.mine(), public.my_payment_gateways() to authenticated,anon;

create function mysti_gateways.manage(p_scope text, p_email text, p_paystack boolean,
  p_telcopay boolean, p_reset boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  target text := p_scope;
  audience text := p_scope;
  result jsonb;
begin
  if not exists (
    select 1 from auth.users a join public.user_profiles p on p.id=a.id
    where a.id=auth.uid() and lower(a.email)='stevejupiter4@gmail.com'
      and a.email_confirmed_at is not null and p.role='admin'
  ) then raise exception 'Access denied' using errcode='42501'; end if;

  if p_scope='user' then
    select a.id::text,p.role::text into target,audience
    from auth.users a join public.user_profiles p on p.id=a.id
    where lower(a.email)=lower(trim(p_email)) and p.role::text in ('super_agent','sub_agent','normal_user');
    if target is null then raise exception 'Customer or agent account not found'; end if;
  elsif p_scope is null or p_scope not in ('global','super_agent','sub_agent','normal_user','store') then
    raise exception 'Invalid scope';
  end if;

  if p_reset then
    if p_scope <> 'user' then raise exception 'Only accounts can inherit'; end if;
    delete from mysti_gateways.rules where scope=target;
  elsif p_paystack is not null or p_telcopay is not null then
    insert into mysti_gateways.rules(scope,paystack,telcopay) values(target,p_paystack,p_telcopay)
    on conflict(scope) do update set paystack=excluded.paystack,telcopay=excluded.telcopay,updated_at=now();
  end if;

  select jsonb_build_object('audience',audience,'inherited',u.scope is null,
    'paystack',coalesce(u.paystack,r.paystack),'telcopay',coalesce(u.telcopay,r.telcopay),
    'globalPaystack',g.paystack,'globalTelcopay',g.telcopay) into result
  from mysti_gateways.rules r join mysti_gateways.rules g on g.scope='global'
  left join mysti_gateways.rules u on u.scope=target where r.scope=audience;
  return result;
end $$;
create function public.manage_payment_gateways(p_scope text, p_email text default null,
  p_paystack boolean default null, p_telcopay boolean default null, p_reset boolean default false)
returns jsonb language sql security invoker set search_path='' as $$
  select mysti_gateways.manage(p_scope,p_email,p_paystack,p_telcopay,p_reset)
$$;
revoke all on function mysti_gateways.manage(text,text,boolean,boolean,boolean),
 public.manage_payment_gateways(text,text,boolean,boolean,boolean) from public,anon;
grant execute on function mysti_gateways.manage(text,text,boolean,boolean,boolean),
 public.manage_payment_gateways(text,text,boolean,boolean,boolean) to authenticated;

-- Wallet checkout reserves a wt_ reference directly from the client.
-- Existing references, Telco settlements and manual credits remain valid.
create function mysti_gateways.check_wallet() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if (mysti_gateways.methods(new.agent_id)->>'paystack')::boolean is not true then
    raise exception 'Paystack unavailable' using errcode='42501';
  end if;
  return new;
end $$;
revoke all on function mysti_gateways.check_wallet() from public,anon,authenticated;
create trigger check_wallet_gateway before insert on public.wallet_topups
for each row when (left(new.reference,3)='wt_') execute function mysti_gateways.check_wallet();
notify pgrst,'reload schema';
commit;
