# Mysti Partner API

Sign in as a subagent or super agent and open **Profile → Business → API Integrations → Generate API key**. Keep the key in your backend environment and send it as `X-Mysti-API-Key`. Issuing a replacement invalidates the previous key. Your wallet and order history carry over through rotation.

Use `https://mystiapi.vercel.app/sandbox/v1` for test calls and `https://mystiapi.vercel.app/v1` for live calls. Live API orders, verified top-ups, and refunds use the existing agent wallet. For subagents, available spend is capped by the assigned super agent's backing balance. Sandbox funds stay isolated and sandbox orders simulate delivery.

## Fund the wallet

```bash
curl "$MYSTI_BASE/wallet" -H "X-Mysti-API-Key: $MYSTI_KEY"

curl "$MYSTI_BASE/topups" \
  -H "X-Mysti-API-Key: $MYSTI_KEY" \
  -H "Idempotency-Key: funding-001" \
  -H "Content-Type: application/json" \
  -d '{"amount_pesewas":5000,"email":"billing@example.com"}'
```

Open the returned `checkout_url` and retain the top-up `id`. After payment, call verification from your backend. Repeat verification while the status is `awaiting_payment`, and stop when it is `credited`. A browser redirect alone does not update the wallet. The wallet receives the verified amount in pesewas.

```bash
curl -X POST "$MYSTI_BASE/topups/$TOPUP_ID/verify" \
  -H "X-Mysti-API-Key: $MYSTI_KEY"
```

## Place an order

Read the API catalog and use the current package ID and price. API prices are configured by Mysti staff. One cedi is 100 pesewas. If the price changed, fetch it again and confirm the new price before placing the order.

```bash
curl "$MYSTI_BASE/packages" -H "X-Mysti-API-Key: $MYSTI_KEY"

curl "$MYSTI_BASE/orders" \
  -H "X-Mysti-API-Key: $MYSTI_KEY" \
  -H "Idempotency-Key: order-001" \
  -H "Content-Type: application/json" \
  -d "{\"package_id\":\"$PACKAGE_ID\",\"recipient\":\"0240000000\",\"price_pesewas\":600}"

curl "$MYSTI_BASE/orders/$ORDER_ID" -H "X-Mysti-API-Key: $MYSTI_KEY"
```

Save the idempotency key before sending a request. Use the same key and payload after a timeout or server error. Reusing a key with a different payload returns `409`. An insufficient balance returns `402`. An API account is limited to 60 authenticated requests per minute per environment. Respect the `Retry-After` header on `429`.

By default, live order statuses are `dispatching`, `submitted`, `provider_review`, `delivered`, or `refunded`. Submitted means the provider accepted the request. If an admin selects provider status for Jehuca or Bisdel, live orders may also report `processing`, `completed`, `failed`, or `cancelled`. A `refunded` response confirms that Mysti returned funds to the partner wallet. Mysti staff can mark an order delivered or refund it after reconciliation.

Sandbox order placement and status checks use the sandbox order and wallet records. They never call Jehuca or Bisdel. The admin provider catalog can still read provider products when publishing packages for sandbox.

## Orders, ledger, and monitoring

- In the admin app, **Orders → All** includes API orders. **Orders → API** and **API Integrations → API orders** show only API orders, with the account and environment on each card.
- **Ledger → API wallet** shows API funding, purchases, and refunds. Agents can view their own entries under **API Integrations → API wallet activity**. The database records these entries in the same transaction as the underlying funding or order change.
- **API Integrations → Monitoring** shows the gateway, Edge Function, and downstream calls. Search for the response's `X-Request-Id` to see related events. Records include service, operation, HTTP status, timing, and the API account when identified. Request bodies, credentials, and recipient details are excluded. If database monitoring is unavailable, gateway and Edge Function events fall back to their platform logs.

## Deployment

Apply the outstanding Partner API migrations in order through the Supabase SQL editor:

1. `20261204012637_mysti_partner_api.sql`
2. `20261204014137_mysti_partner_api_independent_accounts.sql`
3. `20261204132134_partner_api_ledger_and_monitoring.sql`
4. `20261204211741_mysti_partner_api_profit.sql`
5. `20261204232617_partner_api_shared_wallet.sql`

The ledger migration backfills existing funding, purchases, and refunds. It preserves unknown dates for historical refunds. Redeploy the Vercel gateway and the corresponding Supabase Edge Function to enable correlated monitoring.

The shared-wallet migration transfers existing live balances for eligible accounts. It retains balances for accounts without an eligible wallet for reconciliation. Apply it before deploying the updated `partner-api` function.

Deploy the test function with `ONLY_FUNCTIONS=partner-api npm run functions:deploy:test` on Bash. Keep gateway JWT verification disabled for this function. Set the same server-only `MYSTI_API_GATEWAY_SECRET` in the Next.js project and the Supabase Edge Function secrets. Use the test-mode Paystack credentials already configured for Mysti.

In the admin app, open **More → All tools → API Integrations → Catalog**, choose a provider package, set an API price, and publish it. Test and live catalogs are managed independently. New catalogs start empty.

Download the request and response contract from `/openapi.yaml` on the `mystiapi` host, or open the [source specification](../../mystiapi/public/openapi.yaml).
