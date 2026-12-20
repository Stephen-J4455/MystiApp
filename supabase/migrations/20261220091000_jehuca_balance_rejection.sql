begin;
set local lock_timeout = '3s';

-- Older dispatch clients classify Jehuca's 404 balance response as unknown.
-- Normalize before track_dispatch so the attempt closes as deferred.
create function mysti_order_private.jehuca_balance_rejection()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.provider_name='jehuca' and new.status in ('pending','processing')
     and new.provider_deferred_reason='provider_outcome_unknown'
     and new.jehuca_order_id is null and new.provider_order_id is null
     and new.jehuca_response->>'statusCode'='404'
     and new.jehuca_response->>'message' like 'Insufficient balance and overdraft limit exceeded.%'
     and new.jehuca_response::jsonb - array['message','error','statusCode'] = '{}'::jsonb
     and exists (select from mysti_order_private.dispatches d
       where d.channel=tg_table_name and d.key=new.id::text and d.decision is null
         and d.receipt is null and d.provider='jehuca' for update)
  then
    new.provider_deferred_reason:='insufficient_api_balance';
    new.status:='pending';
  end if;
  return new;
end;
$$;
revoke all on function mysti_order_private.jehuca_balance_rejection() from public,anon,authenticated;
create trigger classify_jehuca_rejection before update of provider_deferred_reason on public.orders
for each row execute function mysti_order_private.jehuca_balance_rejection();
create trigger classify_jehuca_rejection before update of provider_deferred_reason on public.agent_orders
for each row execute function mysti_order_private.jehuca_balance_rejection();

update public.orders set provider_deferred_reason='provider_outcome_unknown'
where provider_name='jehuca' and status='processing' and provider_deferred_reason='provider_outcome_unknown'
  and jehuca_order_id is null and provider_order_id is null and jehuca_response->>'statusCode'='404'
  and jehuca_response->>'message' like 'Insufficient balance and overdraft limit exceeded.%';
update public.agent_orders set provider_deferred_reason='provider_outcome_unknown'
where provider_name='jehuca' and status='processing' and provider_deferred_reason='provider_outcome_unknown'
  and jehuca_order_id is null and provider_order_id is null and jehuca_response->>'statusCode'='404'
  and jehuca_response->>'message' like 'Insufficient balance and overdraft limit exceeded.%';
commit;
