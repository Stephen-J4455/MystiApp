begin;

create table public.mysti_partner_ledger (
  entry_type text not null check (entry_type in ('wallet_funding', 'order_purchase', 'order_refund')),
  reference_id uuid not null,
  owner_id uuid not null references public.user_profiles(id),
  is_test boolean not null,
  amount_pesewas integer not null check (amount_pesewas > 0),
  occurred_at timestamptz,
  recorded_at timestamptz not null default now(),
  primary key (entry_type, reference_id)
);
create index mysti_partner_ledger_admin_idx
  on public.mysti_partner_ledger (is_test, recorded_at desc, reference_id desc, entry_type);
create index mysti_partner_ledger_owner_idx
  on public.mysti_partner_ledger (owner_id, is_test, recorded_at desc, reference_id desc, entry_type);

alter table public.mysti_partner_ledger enable row level security;
revoke all on public.mysti_partner_ledger from public, anon, authenticated;
grant select, insert on public.mysti_partner_ledger to service_role;

create function public.mysti_partner_record_ledger_entry()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_table_name = 'mysti_partner_topups' then
    if old.credited_at is null and new.credited_at is not null then
      insert into public.mysti_partner_ledger
        (entry_type, reference_id, owner_id, is_test, amount_pesewas, occurred_at, recorded_at)
      values ('wallet_funding', new.id, new.owner_id, new.is_test,
        new.amount_pesewas, new.credited_at, new.credited_at)
      on conflict do nothing;
    end if;
  elsif tg_op = 'INSERT' then
    insert into public.mysti_partner_ledger
      (entry_type, reference_id, owner_id, is_test, amount_pesewas, occurred_at, recorded_at)
    values ('order_purchase', new.order_id, new.owner_id, new.is_test,
      new.price_pesewas, new.created_at, new.created_at)
    on conflict do nothing;
  elsif old.status is distinct from 'refunded' and new.status = 'refunded' then
    insert into public.mysti_partner_ledger
      (entry_type, reference_id, owner_id, is_test, amount_pesewas, occurred_at)
    values ('order_refund', new.order_id, new.owner_id, new.is_test, new.price_pesewas, now())
    on conflict do nothing;
  end if;
  return null;
end;
$$;
revoke all on function public.mysti_partner_record_ledger_entry() from public, anon, authenticated;
grant execute on function public.mysti_partner_record_ledger_entry() to service_role;

create trigger mysti_partner_topups_ledger
after update of credited_at on public.mysti_partner_topups
for each row execute function public.mysti_partner_record_ledger_entry();

create trigger mysti_partner_orders_ledger
after insert or update of status on public.mysti_partner_orders
for each row execute function public.mysti_partner_record_ledger_entry();

insert into public.mysti_partner_ledger
  (entry_type, reference_id, owner_id, is_test, amount_pesewas, occurred_at, recorded_at)
select 'wallet_funding', id, owner_id, is_test, amount_pesewas, credited_at, credited_at
from public.mysti_partner_topups where credited_at is not null
on conflict do nothing;

insert into public.mysti_partner_ledger
  (entry_type, reference_id, owner_id, is_test, amount_pesewas, occurred_at, recorded_at)
select 'order_purchase', order_id, owner_id, is_test, price_pesewas, created_at, created_at
from public.mysti_partner_orders
on conflict do nothing;

-- Existing refund timestamps were never stored. Keep the original occurrence unknown.
insert into public.mysti_partner_ledger
  (entry_type, reference_id, owner_id, is_test, amount_pesewas)
select 'order_refund', order_id, owner_id, is_test, price_pesewas
from public.mysti_partner_orders where status = 'refunded'
on conflict do nothing;

create table public.mysti_partner_request_events (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null,
  is_test boolean not null,
  owner_id uuid,
  service text not null check (service in ('gateway', 'edge', 'database', 'auth', 'paystack', 'jehuca', 'bisdel')),
  operation text not null check (operation ~ '^[a-z0-9_/-]{1,100}$'),
  method text not null check (method in ('GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'OTHER')),
  status smallint not null check (status between 100 and 599),
  duration_ms integer not null check (duration_ms between 0 and 86400000),
  error_code text check (error_code ~ '^[A-Za-z0-9_]{1,64}$'),
  started_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index mysti_partner_request_events_recent_idx
  on public.mysti_partner_request_events (is_test, created_at desc, id desc);
create index mysti_partner_request_events_trace_idx
  on public.mysti_partner_request_events (is_test, request_id, started_at, id);

alter table public.mysti_partner_request_events enable row level security;
revoke all on public.mysti_partner_request_events from public, anon, authenticated;
grant select, insert on public.mysti_partner_request_events to service_role;

commit;
