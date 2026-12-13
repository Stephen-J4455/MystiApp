begin;

-- Buyer type is captured at purchase. Never infer it from the current caller.
create or replace function public.mysti_sync_auto_order_status()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  reported text;
  buyer text;
begin
  -- Only trusted backend writes can drive the internal lifecycle.
  if current_user not in ('service_role', 'postgres', 'supabase_admin')
     or new.status is null or new.status not in ('pending','processing','completed','failed')
     or new.provider_name not in ('jehuca','bisdel') or new.provider_name is null
     or coalesce(nullif(new.jehuca_order_id,''), nullif(new.provider_order_id,'')) is null
  then return new; end if;

  reported := lower(btrim(case new.provider_name when 'bisdel' then new.bisdel_order_status
                            else new.jehuca_order_status end));
  -- Never regress a successful order or reopen a failure on an interim report.
  -- Cancellation/refund must go through the wallet-aware procedures.
  if reported = 'accepted' then reported := 'processing'; end if;
  if reported is null or reported not in ('processing','completed','delivered','failed')
     or (new.status = 'completed' and reported <> 'delivered')
     or (new.status = 'failed' and reported not in ('completed','delivered'))
  then return new; end if;

  buyer := case lower(btrim(new.buyer_type))
    when 'normal_user' then 'customer'
    when 'super_agent' then 'super_agent'
    when 'sub_agent' then 'agent'
    else case when tg_table_name = 'agent_orders' then 'agent'
              when left(new.payment_reference,7) = 'wallet_' then 'super_agent'
              else 'customer' end
  end;
  if exists (select from public.mysti_order_status_display d
             where d.provider = new.provider_name and d.audience = buyer and d.source = 'provider')
  then new.status := reported; end if;
  return new;
end;
$$;
revoke all on function public.mysti_sync_auto_order_status() from public, anon, authenticated;

create or replace trigger mysti_sync_auto_order_status
before insert or update of bisdel_order_status, jehuca_order_status on public.orders
for each row execute function public.mysti_sync_auto_order_status();
create or replace trigger mysti_sync_auto_order_status
before insert or update of bisdel_order_status, jehuca_order_status on public.agent_orders
for each row execute function public.mysti_sync_auto_order_status();

-- Polling skips unchanged reports. Reconcile active orders when Auto is enabled.
create or replace function public.mysti_activate_auto_order_status()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  target text;
begin
  foreach target in array array['orders','agent_orders'] loop
    execute format($query$
      update public.%I set bisdel_order_status = bisdel_order_status,
                           jehuca_order_status = jehuca_order_status
       where provider_name = $1 and status in ('pending','processing')
         and case lower(btrim(buyer_type))
           when 'normal_user' then 'customer'
           when 'super_agent' then 'super_agent'
           when 'sub_agent' then 'agent'
           else case when $3 = 'agent_orders' then 'agent'
                     when left(payment_reference,7) = 'wallet_' then 'super_agent'
                     else 'customer' end
         end = $2
         and lower(btrim(case when $1 = 'bisdel' then bisdel_order_status else jehuca_order_status end))
             in ('accepted','processing','completed','delivered','failed')
    $query$, target) using new.provider, new.audience, target;
  end loop;
  return new;
end;
$$;
revoke all on function public.mysti_activate_auto_order_status() from public, anon, authenticated;
create or replace trigger mysti_activate_auto_order_status
after update of source on public.mysti_order_status_display
for each row when (new.source = 'provider' and old.source is distinct from new.source
                   and new.audience in ('customer','agent','super_agent'))
execute function public.mysti_activate_auto_order_status();

-- Replay only confirmed Bisdel completions through the same Auto checks.
update public.orders set bisdel_order_status = bisdel_order_status
where status = 'processing' and provider_name = 'bisdel'
  and lower(btrim(bisdel_order_status)) in ('completed','delivered');

commit;
