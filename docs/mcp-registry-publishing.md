# MCP release checklist

Follow the [official publishing quickstart](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/quickstart.mdx). The candidate name is `io.github.ispro02/mcp-entreprises-fr`. Confirm ownership and version availability with the GitHub owner before submission. A passing fixture does not establish ownership or service availability.

## Staging

1. Use a dedicated test database, run `npm run db:migrate` and check readiness. Keep live Stripe keys, mainnet, wallet keys and automatic signing out of this deployment. Use a dedicated API key with only `company:read` and a small test credit grant.
2. Enable `MCP_HTTP_ENABLED=true` on staging behind HTTPS. Set `CORS_ALLOWED_ORIGINS` to exact trusted browser origins. Server clients may omit Origin. Restrict hosts, body size, connection timeouts and forwarded headers at the proxy. Use one process until shared concurrency controls are in place.
3. POST JSON-RPC to `/mcp` with either X-API-Key or Authorization Bearer. Send Accept with both application/json and text/event-stream. Each POST authenticates independently. No session ID, query string, batch, payment signature or remote wallet is needed. The service limits bodies to 16 KiB, concurrent calls to four per account and 32 per process. The REST company rate limit is shared. Local `npm run mcp` remains stdio.
4. Search previews are free. Each successful full lookup spends the configured credits from the same PostgreSQL account as REST. A repeat can spend again. Reconcile ambiguous disconnects before retrying. Investigate every pending refund by operation ID in the ledger.
5. Check migrations, restore, Stripe sandbox payment/refund and signed webhook delivery. For the release candidate on the refonte branch include `[sepolia]` in the commit message. Inspect the settlement step itself. A skipped step is insufficient. The probe consumes one test faucet claim and checks the test USDC transfer receipt independently of the REST endpoint.
6. Run a staging load test with test accounts, inspect errors, account isolation and latency from US and EU clients. Check privacy and international data transfer requirements, dependency results, security findings, main drift and deployment triggers before merging. Record evidence against the exact SHA. Never activate live payment settings as part of this check.

## Local automatic payments

Only the opt-in stdio signer can sign. Its cumulative USDC cap persists across restarts in `~/.mcp-entreprises-fr/<chainId>-<payer>.spent` in atomic units. Every local client for the same payer must share one persistent private home on a local disk. Do not copy the same wallet to other machines or ephemeral containers. Keep this directory private and backed up. A fresh home or deletion loses the counter. Increasing the configured cap raises the lifetime allowance. A failed network response still counts.

If a lock remains, stop all local signers and reconcile the wallet transactions, outstanding authorizations and any pending counter file before recovering the lock. Never reset a budget on an ambiguous payment. Remote API credit balances remain in PostgreSQL.

## Validate metadata

CI generates a temporary manifest under a reserved invalid domain, checks the publisher download digest and runs `mcp-publisher validate`. It never logs in or publishes.

After verifying DNS, TLS and control of the final public host, provide `MCP_PUBLIC_URL` (full HTTPS URL ending in /mcp), `MCP_APPROVED_ORIGIN` (independently approved HTTPS origin without a trailing slash) and `MCP_PROBE_KEY` through a secure environment. Use a clean checkout with no existing server.json. The script checks anonymous denial, initialize, initialized and tools/list without spending credits.

```sh
node scripts/prepare-registry.js
unset MCP_PROBE_KEY
mcp-publisher validate
```

Review server.json for the intended host, repository, version, required header and absence of secrets. Stop if the probe, validation or any other release gate fails. On rollback disable MCP_HTTP_ENABLED, revoke the probe key, preserve the ledger and restore the previously verified application revision.

## Separate public release

Only after release approval and public availability, the repository owner can run `mcp-publisher login github` privately, then `mcp-publisher publish`. Verify the published version via the registry API and repeat the authenticated handshake. Never send tokens or device codes in chat. Remote registration does not require publishing an npm package.
