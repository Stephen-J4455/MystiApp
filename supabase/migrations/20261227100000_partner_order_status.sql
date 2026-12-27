begin;

-- Display overrides never change dispatch or wallet accounting.
alter table public.mysti_partner_orders add column admin_status text
  check (admin_status in ('pending','processing','completed','delivered','failed','cancelled'));

-- Compute the status before pagination so filtered lists cannot lose orders.
create view public.mysti_partner_admin_orders with (security_invoker=true) as
select o.order_id,o.owner_id,o.package_id,o.is_test,o.phone,o.new_number,o.price_pesewas,
  o.status,o.admin_status,o.provider_order_id,o.provider_status,o.provider_status_checked_at,o.created_at,
  jsonb_build_object('business_name',u.business_name,'full_name',u.full_name) as user_profiles,
  case when p.id is not null then jsonb_build_object('id',p.id,'provider',p.provider,
    'network',p.network,'bundle',p.bundle) end as package,
  coalesce(not o.is_test and d.source='provider',false) as auto_enabled,
  case
    when o.status in ('refunded','delivered') then o.status
    when o.admin_status is not null then o.admin_status
    when nullif(trim(o.provider_order_id),'') is null then 'pending'
    when not o.is_test and d.source='provider' and o.provider_status is not null
      then case when o.provider_status='refunded' then 'failed' else o.provider_status end
    else 'processing'
  end as display_status
from public.mysti_partner_orders o
join public.user_profiles u on u.id=o.owner_id
left join public.mysti_partner_packages p on p.id=o.package_id and p.is_test=o.is_test
left join public.mysti_order_status_display d on d.provider=p.provider and d.audience='api';

revoke all on public.mysti_partner_admin_orders from public,anon,authenticated;
grant select on public.mysti_partner_admin_orders to service_role;
notify pgrst,'reload schema';
commit;
