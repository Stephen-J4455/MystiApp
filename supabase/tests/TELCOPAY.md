# Telco Pay rollout

The customer app offers Telco Pay on wallet top-ups and regular customer bundle purchases. The public shop has its own checkout. Agent direct bundle settlement still uses the existing subaccount flow. Admin → Tools & settings → Telco Pay payouts sends merchant funds directly. It does not debit an agent balance or mark a withdrawal paid.

## Configuration

1. Rotate the test API key and webhook secret shared in chat. Keep replacements server-side. Add individual secrets in the Supabase dashboard without replacing the project's existing secrets.
2. Review and apply only `supabase/migrations/20261226090000_telcopay.sql` through the SQL editor. Sandbox and live share this database. Do not run db push. Check the result with the query below.
3. Set `TEST_TELCOPAY_KEY` and `TEST_TELCOPAY_WEBHOOK_SECRET` in Supabase. Generate a long random `TELCOPAY_STOREFRONT_TOKEN` shared by Supabase and the Next.js server. Set `STOREFRONT_USE_TEST_FUNCTION=true` on the sandbox storefront. Keep the token out of public client variables. To enable sandbox admin payouts set `TEST_TELCOPAY_PAYOUTS=enabled`.
4. From MystiApp run `npm run functions:deploy:test -- -OnlyFunctions telcopay -SkipLink` with an account authorized for sffgznknlmqxtikkyhwu. The handler verifies app tokens, store token or signed webhooks internally. The deploy scripts disable gateway JWT verification for this function.
5. Register `https://sffgznknlmqxtikkyhwu.supabase.co/functions/v1/telcopay-test` in Telco Pay for both successful and failed collection and disbursement events. Use development app builds that report test=true.
6. Production deployment belongs to the project owner. The live function uses the unsuffixed URL, `TELCOPAY_KEY` with a tpk_live_ prefix, `TELCOPAY_WEBHOOK_SECRET` and the server token. Live payouts require a separate `TELCOPAY_PAYOUTS=enabled`. Confirm merchant access, limits, settlement fees and the actual sandbox response shapes before enabling live payments.

```sql
select to_regclass('public.telcopay_intents'),
       to_regprocedure('public.telcopay_finish(uuid,text,text,integer)'),
       has_table_privilege('anon','public.telcopay_intents','select') as should_be_false,
       has_function_privilege('authenticated','public.telcopay_finish(uuid,text,text,integer)','execute') as should_be_false;
```

## Checks

- Run `deno test --allow-env supabase/tests/telcopay_test.ts` from MystiApp. For an isolated accounting fixture install @electric-sql/pglite 0.6.4 in a temporary directory, copy telcopay_settlement.mjs there and run it with Node from MystiApp. The fixture uses stub wallet and store functions.
- Compare [Telco Pay API docs](https://telco-pay.com/docs) with sandbox responses. The integration expects data.reference on creation, data.account_name or data.name on lookup and reference, amount in cedis, currency GHS and status under data on polling. Use the merchant bank code for bank payouts. Verify the displayed name before confirming.
- Test MTN, Telecel and AT, both payout channels, decline, timeout, app restart and a webhook racing a poll. Sandbox storefront orders can reach test_paid. Sandbox payments must never generate real wallet credit, bundle delivery or commissions. The app uses existing wallet and normal customer fee percentages. Storefront uses its configured checkout charge.
- A review expires after ten minutes. Five collection reviews per paying number per ten minutes are allowed per environment. One sending or pending payout is allowed per admin per environment. The same request ID always reuses the same provider idempotency key.

## Reconciliation

Use the query below in the restricted SQL editor. If a request remains sending after a timeout, retry only that request within ten minutes. After that, reconcile the merchant dashboard by narration and request ID before authorizing any new payment. A lost response without a saved reference needs manual reconciliation. Never infer success from a customer screenshot. Reversals after a recorded success need manual accounting review. A paid order with a dispatch failure needs a provider status check before any retry. The settlement lock prevents a second webhook from sending the same order again.

```sql
select id, sandbox, kind, reference, status, amount, fee, created_at, updated_at
from public.telcopay_intents order by created_at desc limit 30;
```

Amounts and fees in the query are in pesewas. Payloads contain sensitive account details. Restrict access and apply the merchant's retention rules.
