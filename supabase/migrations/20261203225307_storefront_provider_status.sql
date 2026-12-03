alter table public.mysti_store_orders
  add column provider_status text
  check (provider_status in ('processing', 'completed', 'delivered', 'failed', 'cancelled', 'refunded'));
