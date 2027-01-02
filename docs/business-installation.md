# Business installation

Run one private Compose project for each customer. Use a dedicated Linux host or VM with current security updates, Docker Engine 28 or newer, the Compose v2 plugin with `--wait`, Bash, Git, curl and GNU coreutils. Docker administrators control all data and secrets on that host. Use encrypted storage and limit shell and Docker access to operators.

The API listens on host loopback only. PostgreSQL 16 uses a private Unix socket, SCRAM authentication and no network interface. Only the API needs outbound access to the French public data service after installation. No vendor account, public domain, payment credential or crypto wallet is required to run this stack.

## Start a private instance

Work from the root of a clean checkout of the exact reviewed commit. Keep a record of the commit and the Docker image digests. Do not copy `.env.example` into this checkout, supply Compose overrides from unrelated projects or share volumes with Cloud. Confirm the Docker context points at the intended host.

```bash
git rev-parse HEAD
docker context show
docker compose version
export COMPOSE_PROJECT_NAME=entreprises-business
export BUSINESS_PORT=3000
docker compose config -q
docker compose build --pull init
docker compose up -d --wait --wait-timeout 120 api
docker compose port api 3000
curl -fsS http://127.0.0.1:3000/ready
```

Expect `127.0.0.1:3000` and `"database":"ok"`. The initialization and migration containers should exit successfully. They are one-shot jobs. The API runs without root privileges, with a read-only filesystem and a database role limited to authentication columns, key last-use timestamps and usage inserts. The API has no database owner password. The installer generates two database passwords and a key hashing secret in private Docker volumes. Preserve these volumes across restarts.

Use the same project name, port and MCP setting in every operator shell. For another independent customer use a different project, a different port and preferably a separate host. Never expose the database or change the port binding to a wildcard. For other machines use an authenticated private network and a customer-controlled TLS gateway. Review proxy trust, forwarding headers, origin rules, log redaction and certificate renewal before enabling that path.

## Issue a read key and verify the API

Use a distinct service identity for each application. Replace the reserved example email. The administration command returns a new key once on standard output. The prefix identifies a local API key, independent of Stripe. Use an operator-only terminal with shell tracing disabled.

```bash
set -euo pipefail
umask 077
private_dir=$(mktemp -d)
identity=reader@example.invalid
admin_key() {
  docker compose run --rm --no-deps -T migrate node scripts/business-admin.js "$1" "$identity"
}
admin_key issue > "$private_dir/reader.token"
company_get() {
  printf 'X-API-Key: %s\n' "$(cat "$private_dir/reader.token")" |
    curl -fsS -H @- "http://127.0.0.1:$BUSINESS_PORT$1"
}
company_get '/api/companies/search?q=danone&limit=5'
company_get '/api/company?q=552032534'
```

Store the key in the customer's secret manager, then remove temporary copies when no longer needed. These two examples query public data. A successful response for an authorized lookup does not depend on a credit balance. Payment configuration is rejected and billing routes are absent. The common database schema retains its Cloud tables for migration compatibility.

To replace a key, run the following in the same shell during a maintenance window. Rotation invalidates all existing keys for this account in the same transaction. Update the consuming application immediately.

```bash
admin_key rotate > "$private_dir/next.token"
mv "$private_dir/next.token" "$private_dir/reader.token"
```

For an incident use `admin_key revoke`. All existing keys on that account stop authorizing new requests. A deliberate `rotate` can grant fresh access later. Never send a key in email, logs, URLs, source files or a support ticket.

## Connect an MCP client

The HTTP transport is off by default. For a local server-to-server client, enable it explicitly and retain the same setting during maintenance.

```bash
export BUSINESS_MCP_HTTP=true
docker compose up -d --wait --wait-timeout 120 api
```

Use `http://127.0.0.1:3000/mcp` locally, a single read key header, `Content-Type: application/json` and `Accept: application/json, text/event-stream`. Each POST authenticates independently. No persistent session ID or wallet is needed. Browser origins are denied by default. Limit concurrent work to four requests per account and 32 across this process. A payment header or session identifier is rejected.

For stdio on the host use Node.js 22, run `npm ci --ignore-scripts` once in a clean checkout and launch the following from the MCP client. Supply the protected token file outside the repository. This client also works with the HTTP MCP route disabled.

```bash
API_EDITION=business API_KEY_FILE="$private_dir/reader.token" \
  API_BASE_URL="http://127.0.0.1:$BUSINESS_PORT" MCP_ALLOW_HTTP_LOCALHOST=true \
  node mcp-server.js
```

Use HTTPS and omit the loopback opt-in for a gateway. Only configure endpoints under your control. Both tools send the read key exclusively to the configured API. The API sends the search term to the government service without the customer's authentication header.

## Backup and recovery

Schedule backups according to the agreed recovery point. Freeze key administration during each backup and upgrade. Use an encrypted, access-controlled directory outside the checkout. The script creates the last directory itself. **The dump and pepper are sensitive.** The script does not encrypt them. Protect and transport them using the customer's backup system. Checksums detect accidental corruption. Authenticate the backup source separately.

```bash
bash scripts/business-backup.sh /secure/backups/entreprises-001
bash scripts/business-restore.sh /secure/backups/entreprises-001 restore-drill 3101
curl -fsS http://127.0.0.1:3101/ready
```

Use the Git revision recorded in `revision` and a fresh project name beginning with `restore-`. Recovery generates new database passwords and restores the original key hashing secret, users, permissions and data in a separate project. Keep the recovered instance isolated. A backup can predate a key revocation. Reapply later revocations and verify a valid and a revoked key before any cutover. Retain the old stack until acceptance. To stop the drill without destroying volumes use `docker compose -p restore-drill down`.

## Apply an approved update

Prepare a separate clean checkout with the full Git history of the candidate. Verify its origin, release notes, CI, dependency inventory and exact commit independently. Keep the previous checkout and images. Confirm the target database major version is unchanged. For major PostgreSQL upgrades plan a separate migration. Keep a maintenance window and take an independent backup first.

```bash
# From the current checkout, after setting APPROVED_SHA to the reviewed full commit
bash scripts/business-update.sh /srv/entreprises-next "$APPROVED_SHA" /secure/backups/before-update-002
```

The script checks the Git revision and ancestry, builds before interruption, takes another backup and recreates the stack using the existing project volumes. It permits a same-version reinstall. Verify readiness, an authorized lookup, denied access without a key and MCP if enabled. Operate from the new checkout after success. For a failed migration, stop incoming requests, inspect the failing stage and recover the pre-update backup in a new project from the old checkout. Avoid running older code against a newer schema.

## Troubleshooting

| Observation | Operator action |
| --- | --- |
| 401 or 403 | Check the selected instance, key status, single authorization header and read scope. |
| 429 or 503 | Respect `Retry-After`. Check per-account limits, database readiness and upstream status. |
| Migration or volume error | Check the project name and the matching backups. Never regenerate just one secret. |
| A backup refuses to restore | Check integrity, original Git revision, selected port and that the recovery name is unused. |

Use `docker compose ps -a` for diagnosis. Inspect restricted logs locally, redact IPs and request identifiers before sharing. Never delete persistent volumes as a troubleshooting shortcut.
