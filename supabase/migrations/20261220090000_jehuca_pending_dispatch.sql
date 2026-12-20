begin;
set local lock_timeout = '3s';

-- Run after track_dispatch so its open attempt and receipt protections remain
-- intact. Pending here includes orders awaiting manual reconciliation.
create function mysti_order_private.queue_unconfirmed_jehuca()
returns trigger language plpgsql set search_path = '' as $$
begin
  if coalesce(new.provider_name, 'jehuca') = 'jehuca'
     and new.status = 'processing'
     and nullif(trim(new.jehuca_order_id::text), '') is null
     and nullif(trim(new.provider_order_id::text), '') is null
     and (tg_op = 'INSERT' or new.provider_deferred_reason in (
       'provider_submission_started','provider_rejected','provider_outcome_unknown',
       'provider_response_missing_order_id','balance_check_failed','insufficient_api_balance'
     ))
  then
    new.status := 'pending';
    if new.provider_deferred_reason = 'provider_response_missing_order_id' then
      new.jehuca_order_status := null;
    end if;
  end if;
  return new;
end;
$$;

create trigger zz_queue_unconfirmed_jehuca before insert or update of status,provider_deferred_reason
on public.orders for each row execute function mysti_order_private.queue_unconfirmed_jehuca();
create trigger zz_queue_unconfirmed_jehuca before insert or update of status,provider_deferred_reason
on public.agent_orders for each row execute function mysti_order_private.queue_unconfirmed_jehuca();

-- Repair unsubmitted purchases and ambiguous outcomes without resending.
do $$
declare t text;
begin
  foreach t in array array['orders','agent_orders'] loop
    execute format($query$
      update public.%I o set status='pending'
      where provider_name='jehuca' and status='processing'
        and jehuca_order_id is null and provider_order_id is null
        and jehuca_order_status is null and jehuca_response is null
        and (provider_deferred_reason is null or provider_deferred_reason='provider_outcome_unknown')
        and not exists (select from mysti_order_private.dispatches d
          where d.channel=$1 and d.key=o.id::text and (d.receipt is not null
            or (d.decision is null and o.provider_deferred_reason is null)))
    $query$,t) using t;
  end loop;
end;
$$;
commit;
