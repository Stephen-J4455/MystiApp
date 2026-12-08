begin;

create extension if not exists pg_cron;
create schema if not exists mysti_order_private;
revoke all on schema mysti_order_private from public, anon, authenticated;

create table mysti_order_private.status_jobs (
  id uuid primary key default gen_random_uuid(),
  created_by uuid not null,
  run_at timestamptz not null,
  target_status text not null,
  targets jsonb not null,
  finished_at timestamptz,
  failures jsonb
);

create index status_jobs_due on mysti_order_private.status_jobs (run_at, id)
  where finished_at is null;

create function public.mysti_schedule_order_status(p_status text, p_orders jsonb, p_delay_minutes integer)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  scheduled_at timestamptz;
  targets jsonb;
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_profiles where id = auth.uid()
      and regexp_replace(lower(trim(role::text)), '[[:space:]-]+', '_', 'g')
        in ('admin', 'administrator', 'superadmin', 'super_admin')
  ) then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  if p_status is null or p_status not in ('pending', 'processing', 'completed', 'delivered', 'refunded', 'failed', 'cancelled')
    then raise exception 'Invalid order status'; end if;
  if p_delay_minutes is null or p_delay_minutes not between 1 and 10080
    then raise exception 'Choose a delay from 1 minute to 7 days'; end if;
  if jsonb_typeof(p_orders) is distinct from 'array' then raise exception 'Select orders'; end if;
  if jsonb_array_length(p_orders) not between 1 and 200 then raise exception 'Select 1 to 200 orders'; end if;

  select jsonb_agg(to_jsonb(t)) into targets from (
    select distinct i.id, i.order_type, o.status::text as previous_status
    from jsonb_to_recordset(p_orders) as i(id bigint, order_type text)
    join public.orders o on o.id = i.id where i.order_type = 'regular'
    union
    select distinct i.id, i.order_type, o.status::text
    from jsonb_to_recordset(p_orders) as i(id bigint, order_type text)
    join public.agent_orders o on o.id = i.id where i.order_type = 'agent'
  ) t;
  if targets is null or jsonb_array_length(targets) <> jsonb_array_length(p_orders) then
    raise exception 'Some selected orders are unavailable. Refresh the list and try again';
  end if;

  scheduled_at := now() + make_interval(mins => p_delay_minutes);
  insert into mysti_order_private.status_jobs (created_by, run_at, target_status, targets)
  values (auth.uid(), scheduled_at, p_status, targets);
  return scheduled_at;
end;
$$;

revoke all on function public.mysti_schedule_order_status(text,jsonb,integer) from public, anon;
grant execute on function public.mysti_schedule_order_status(text,jsonb,integer) to authenticated;

create function mysti_order_private.run_status_jobs()
returns void language plpgsql set search_path = '' as $$
declare
  job record;
  target record;
  current_status text;
  job_failures jsonb;
  result jsonb;
begin
  for job in select * from mysti_order_private.status_jobs
     where finished_at is null and run_at <= now()
     order by run_at, id limit 5 for update skip locked
  loop
    job_failures := '[]'::jsonb;
    for target in select * from jsonb_to_recordset(job.targets)
      as t(id bigint, order_type text, previous_status text) order by order_type, id
    loop
      begin
        if target.order_type = 'agent' then
          select status::text into current_status from public.agent_orders where id = target.id for update;
        else
          select status::text into current_status from public.orders where id = target.id for update;
        end if;
        if not found or current_status is distinct from target.previous_status then
          raise exception 'Order disappeared or its status changed after scheduling';
        end if;

        if job.target_status = 'cancelled' then
          result := public.cancel_admin_order(case when target.order_type = 'agent' then 'agent' else 'normal' end, target.id);
          if result->>'success' is distinct from 'true' then
            raise exception '%', coalesce(result->>'error', result->>'reason', 'Cancellation failed');
          end if;
        elsif target.order_type = 'agent' then
          update public.agent_orders
            set status = (jsonb_populate_record(null::public.agent_orders, jsonb_build_object('status', job.target_status))).status
            where id = target.id;
        else
          update public.orders
            set status = (jsonb_populate_record(null::public.orders, jsonb_build_object('status', job.target_status))).status
            where id = target.id;
        end if;
      exception when others then
        job_failures := job_failures || jsonb_build_array(jsonb_build_object(
          'id', target.id, 'order_type', target.order_type, 'error', sqlerrm));
      end;
    end loop;

    update mysti_order_private.status_jobs set finished_at = clock_timestamp(), failures = job_failures
      where id = job.id;
  end loop;
end;
$$;

revoke all on function mysti_order_private.run_status_jobs() from public, anon, authenticated;
select cron.schedule('mysti-bulk-order-status', '* * * * *',
  'select mysti_order_private.run_status_jobs()');

commit;
