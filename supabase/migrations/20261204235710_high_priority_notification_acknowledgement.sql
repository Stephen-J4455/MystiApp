begin;

alter table public.notifications
  add column if not exists acknowledged_at timestamptz;

create index if not exists notifications_pending_priority_idx
  on public.notifications (user_id, created_at, id)
  where type = 'high_priority' and acknowledged_at is null;

do $$
begin
  if exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime')
    and not exists (
      select 1 from pg_catalog.pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notifications'
    ) then
    alter publication supabase_realtime add table public.notifications;
  end if;
end;
$$;

commit;
