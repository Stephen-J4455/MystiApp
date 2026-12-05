begin;

-- The seller confirmed this order's GH₵5.00 sale had a GH₵0.80 margin.
-- Its original credit predates the upstream-price snapshot.
with corrected_payment as (
  update public.mysti_store_payments p
     set commission_base_pesewas = 420
   where p.order_id = '106061f3-cba9-41af-8672-9abe93da5d08'
     and p.amount = 500 and not p.is_test and p.transaction_id is not null
     and (p.commission_base_pesewas is null or p.commission_base_pesewas = 420)
     and exists (
       select 1 from public.mysti_store_commissions c
       where c.order_id = p.order_id and c.seller_id = p.seller_id and c.amount_pesewas = 100
     )
   returning p.order_id, p.seller_id, p.amount - p.commission_base_pesewas as margin
)
update public.mysti_store_commissions c
   set amount_pesewas = p.margin
  from corrected_payment p
 where c.order_id = p.order_id and c.seller_id = p.seller_id and c.amount_pesewas = 100;

commit;
