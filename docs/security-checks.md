# API security checks

Run `npm ci --ignore-scripts`, `npm run lint -- --max-warnings=0`, `npm run test:smoke` and `npm test`. For transactional tests use TEST_DATABASE_URL pointing to a disposable PostgreSQL 16 database ending in _test. The in-memory adapter does not prove rollback behavior. The CI restore test requires the job's isolated database service.

## Operating rules

- Keep TRUST_PROXY=false unless every inbound route passes through the configured number of trusted proxies. Remote PostgreSQL requires verified TLS. Production requires a persistent database. Use separate test and live databases, credentials and webhook signing secrets.
- Use one API key header or one payment method. Use GET /api/company exactly. A HEAD request cannot spend credits. Revoke a key in PostgreSQL to deny subsequent REST and MCP requests.
- Stripe Checkout must originate from this API. A signed paid event must agree with the stored order on account, amount, currency, pack, quantity and credits. Preserve pending orders when changing prices. Reconcile older sessions missing order metadata before enabling the new handler. For failed deliveries inspect the original order in Stripe test mode before retrying. Never manually issue a second grant.
- A failed REST refund returns X-Refund-Review after two attempts. Reconcile the original operation and its usage_refund entry before any manual adjustment. Check pending x402 rows against the facilitator receipt before recording settlement again. A database rollback cannot reverse an external transfer. Never resubmit the payment to repair local history.
- Run the release checks on the exact branch commit tagged [sepolia]. Confirm the transfer receipt step actually ran. Test webhook fixtures use local test signatures. Sandbox payment checks are separate from public webhook delivery.
- After a faucet HTTP 429, avoid repeated funding requests. For a new commit during the quota window use [sepolia-on-rerun]. The first run checks discovery only and cannot authorize a merge. After quota recovery re-run only that commit's trusted CDP job. Check the successful settlement step and transfer receipt in the new attempt. A later commit needs its own evidence. [source-check] additionally tests one Business lookup against the public French company API without logging the response.
- A passing suite is scoped to the tested code. Public endpoints, externally configured auto-deploys and service credentials require separate verification.

## Local MCP budget durability and recovery

The stdio signer records spending before releasing a signed authorization. The
v1 `maxAmountRequired` and v2 `amount` fields must match the signed amount;
conflicting dual fields, missing time limits and non-EIP-3009 transfer methods
are rejected. Server-declared extensions are not passed to the signer. The
resulting authorization must match the payer, recipient and reserved amount
before it is released. Manual payment mode remains separate. Use one
private, existing home directory on a local filesystem for every process using
the same payer and chain. Do not copy or reset the budget to work around limits.
On POSIX systems the signer synchronizes the parent directory and budget file
before returning a signature; the regression tests simulate parent-directory
sync failure. Windows skips directory fsync, so equivalent power-loss durability
has not been established there. Remote MCP uses the authenticated account ledger
instead, and must not use a shared signing key or this local store.

If an abandoned lock remains, stop all signers for that payer and chain and
preserve the budget file and lock contents offline. Reconcile any pending signed
authorizations and settlement receipts before resuming; never reduce the
recorded spend based solely on a missing response. If both the committed amount
and pending amount are valid, retain at least the larger amount. If either is
unreadable or the correct amount cannot be established, leave signing disabled
until manually reconciled. The lock deliberately fails closed; do not remove it
while any signer is running.
