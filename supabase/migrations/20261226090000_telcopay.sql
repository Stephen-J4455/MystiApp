begin;
create table public.telcopay_intents (
  id uuid primary key default gen_random_uuid(),
  sandbox boolean not null,
  kind text not null check(kind in ('wallet','data','store','payout')),
  actor uuid references auth.users,
  amount integer not null check(amount>0),
  payload jsonb not null,
  details jsonb not null,
  reference text,
  status text not null default 'review' check(status in ('review','sending','pending','successful','failed','reversed')),
  fee integer,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(sandbox,reference),
  check((kind='store')=(actor is null))
);
alter table public.telcopay_intents enable row level security;
revoke all on public.telcopay_intents from public,anon,authenticated;
grant select,insert,update on public.telcopay_intents to service_role;
create unique index telcopay_one_open_payout on public.telcopay_intents(actor,sandbox)
  where kind='payout' and status in ('sending','pending');
create index telcopay_wallet_requests on public.telcopay_intents
  (sandbox,(payload->>'customer_msisdn'),created_at);

-- Limit prompts even when a caller changes the guest order or delivery number.
create function public.telcopay_limit_requests() returns trigger
language plpgsql security invoker set search_path='' as $$
declare
  phone text := new.payload->>'customer_msisdn';
begin
  if new.kind='payout' then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('telcopay:'||new.sandbox::text||phone,0));
  if (select count(*) from public.telcopay_intents
      where sandbox=new.sandbox and payload->>'customer_msisdn'=phone
        and created_at>now()-interval '10 minutes')>=5 then
    raise sqlstate 'PT429' using message='Too many payment requests';
  end if;
  return new;
end $$;
revoke all on function public.telcopay_limit_requests() from public,anon,authenticated;
create trigger telcopay_limit_requests before insert on public.telcopay_intents
for each row execute function public.telcopay_limit_requests();

-- The provider status is checked by the edge function. Serialize webhook and poll
-- completions here so all accounting writes commit together exactly once.
create function public.telcopay_finish(p_id uuid,p_reference text,p_status text,p_fee integer)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  t public.telcopay_intents;
  d jsonb;
  product jsonb;
  gross numeric;
  net numeric;
  ref text;
  oid bigint;
  claimed public.mysti_store_payments;
begin
  select * into strict t from public.telcopay_intents where id=p_id and reference=p_reference for update;
  if t.status <> 'pending' then return jsonb_build_object('status',t.status); end if;
  if p_status not in ('successful','failed','reversed') then raise exception 'Invalid outcome'; end if;
  d:=t.details;
  product:=d->'product';
  gross:=t.amount/100.0;
  net:=(d->>'net')::numeric/100;
  ref:='telco-'||t.id;
  update public.telcopay_intents set status=p_status,fee=p_fee,updated_at=now() where id=t.id;
  if t.kind='store' then
    if p_status='successful' then
      select * into strict claimed from public.mysti_store_claim_payment(d->>'storeRef',p_reference,p_fee);
      if claimed.is_test is distinct from t.sandbox then raise exception 'Environment mismatch'; end if;
      if not t.sandbox then return jsonb_build_object('status',p_status,'store',claimed); end if;
    elsif p_status in ('failed','reversed') then
      perform public.mysti_store_fail_payment(d->>'storeRef');
    end if;
  elsif not t.sandbox and p_status='successful' then
    if t.kind='wallet' then
      insert into public.wallet_topups(agent_id,amount,reference,status) values(t.actor,net,ref,'pending');
      perform public.mysti_confirm_wallet_topup(ref,t.actor,(d->>'owner')::uuid,d->>'role',
        jsonb_build_object('channel','telcopay','paid_at',now(),'gross_amount',gross,
          'charge_amount',gross-net,'charge_percent',d->'percent'));
    elsif t.kind='data' then
      insert into public.orders(user_id,user_name,user_email,phone,offer_title,amount,network,status,
        payment_reference,is_self,data_amount,buyer_type,provider_package_id,provider_type,provider_size,
        provider_name,base_amount,api_cost,cost_source,paid_at,country_code,channel)
      values(t.actor,d->>'name',d->>'email',d->>'phone',d->>'title',gross,product->>'network','pending',
        ref,(d->>'self')::boolean,d->>'title','normal_user',product->>'id',product->>'type',
        (product->>'size')::numeric,product->>'provider',gross,(product->>'cost')::numeric/100,
        'provider',now(),'GH','telcopay') returning id into oid;
      insert into public.payment_transactions(user_id,order_id,order_type,provider_name,payment_reference,
        buyer_type,gross_amount,base_amount,transaction_fee,main_account_amount,settlement_status,status,
        network,offer_title,recipient_phone,channel)
      values(t.actor,oid,'regular',product->>'provider',ref,'normal_user',gross,gross,gross-net,gross,
        'settled','success',product->>'network',d->>'title',d->>'phone','telcopay');
    end if;
  end if;
  return jsonb_build_object('status',p_status,'order',oid);
end $$;
revoke all on function public.telcopay_finish(uuid,text,text,integer) from public,anon,authenticated;
grant execute on function public.telcopay_finish(uuid,text,text,integer) to service_role;
commit;
