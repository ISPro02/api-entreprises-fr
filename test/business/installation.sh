#!/usr/bin/env bash
# Run only on a disposable GitHub runner. Never reuse a host project or credentials.
set -euo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ ]]
export COMPOSE_PROJECT_NAME="business-ci-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
export BUSINESS_PORT=18080
initial_project=$COMPOSE_PROJECT_NAME
restore="restore-$COMPOSE_PROJECT_NAME"
work=$(mktemp -d "$RUNNER_TEMP/business.XXXXXXXX")
cleanup() {
  docker compose -p "upgrade-$initial_project" down --volumes --remove-orphans >/dev/null 2>&1 || true
  docker compose -p "$restore" down --volumes --remove-orphans >/dev/null 2>&1 || true
  docker compose -p "$initial_project" down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
admin() {
  docker compose run -T --rm --no-deps migrate node scripts/business-admin.js "$@" reader@example.invalid
}
check() {
  local expected=$1
  shift
  local code
  code=$(curl -sS --max-time 10 -o "$work/body" -w '%{http_code}' "$@")
  if [[ "$code" != "$expected" ]]; then
    echo "Expected HTTP $expected, received $code" >&2
    exit 1
  fi
}
make_header() {
  admin "$1" > "$work/token"
  grep -Eq '^ak_live_[a-zA-Z0-9_-]{32}$' "$work/token"
  printf 'X-API-Key: %s\n' "$(cat "$work/token")" > "$work/$2"
}
base=http://127.0.0.1:18080
lookup=/api/company?q=552032534
docker compose config -q
docker compose build --pull init
docker compose up -d --wait --wait-timeout 120 api
docker image inspect "$(docker compose images -q db)" --format '{{index .RepoDigests 0}}'
docker compose exec -T api node <<'NODE'
const assert = require('node:assert/strict');
const packages = require('./business-dependencies.json');
assert.ok(packages.length > 10);
console.log('Business dependencies:', packages.length);
for (const item of packages) {
  assert.doesNotMatch(item.name, /^(?:stripe$|viem$|@x402\/|@coinbase\/)/);
  if (item.review.length) console.log('Review notice:', item.name, item.version, item.license, item.review.join(', '));
}
assert.equal(packages.filter((item) => item.review.length).length, 0, 'Review new license or missing notice');
for (const item of packages) {
  assert.ok(item.files.length && item.files.every((path) => require('node:fs').existsSync(path)));
}
console.log('Business package notice files verified');
require('./src/mcp/server').createMcpServerInstance({
  env: { API_EDITION: 'business', API_BASE_URL: 'https://business.example.invalid', API_KEY: 'fixture' },
});
NODE
test "$(docker compose port api 3000)" = '127.0.0.1:18080'
test "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$(docker compose ps -q db)")" = none
docker compose exec -T api sh -ec 'test "$(id -u)" != 0 && test ! -e /run/owner/password && test ! -w /app && test ! -e /app/.env'
check 200 "$base/ready"
check 200 "$base/"
grep -q '"edition":"business"' "$work/body"
check 401 "$base$lookup"
check 401 "$base/api/companies/search?q=danone"
check 404 -X POST "$base/api/stripe/checkout"
check 404 -X POST "$base/mcp"
make_header issue old
check 400 -H "@$work/old" "$base/api/company"
echo 'Fresh private install and API key issuance verified'
if [[ "${BUSINESS_SOURCE_CHECK:-false}" == true && "${GITHUB_EVENT_NAME:-}" == push &&
      "${GITHUB_REF:-}" == refs/heads/refonte/stripe-x402-validation ]]; then
  # Only a public corporate identifier goes to the official service. Do not log the response.
  check 200 -H "@$work/old" "$base$lookup"
  node - "$work/body" <<'NODE'
const result = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
if (result.siren !== '552032534' || result.meta?.exact_match !== true ||
    result.meta?.source !== 'recherche-entreprises.api.gouv.fr') process.exit(1);
console.log('Business lookup from the official company API verified');
NODE
fi
docker compose exec -T api node <<'NODE'
const assert = require('node:assert/strict');
const { loadConfig } = require('./src/config/env');
const { createPool } = require('./src/database/pool');
const pool = createPool(loadConfig());
(async () => {
  const { rows } = await pool.query("SELECT current_user, scopes FROM api_keys");
  assert.equal(rows[0].current_user, 'business_reader');
  assert.deepEqual(rows[0].scopes, ['company:read']);
  for (const sql of ['SELECT * FROM payment_transactions LIMIT 0', 'SELECT * FROM credit_ledger LIMIT 0',
    'UPDATE api_keys SET scopes=scopes WHERE false', 'DELETE FROM users WHERE false',
    'CREATE TABLE denied_check (id int)']) {
    await assert.rejects(pool.query(sql), { code: '42501' });
  }
})().catch(() => { console.error('Permission check failed'); process.exitCode = 1; })
  .finally(() => pool.end());
NODE
echo 'PostgreSQL role restrictions verified'

# Exercise release verification and a same-revision maintenance run without touching a branch.
if bash scripts/business-update.sh "$PWD" '0000000000000000000000000000000000000000' "$work/refused"; then exit 1; fi
test ! -e "$work/refused"
bash scripts/business-update.sh "$PWD" "$(git rev-parse HEAD)" "$work/update-backup"
check 400 -H "@$work/old" "$base/api/company"
echo 'Verified revision check, pre-update backup and service recreation'

# Recreate services against their existing volumes and verify both transports with a local fixture.
export COMPOSE_FILE=compose.yaml:test/business/ci.yaml BUSINESS_MCP_HTTP=true
docker compose down
docker compose up -d --wait --wait-timeout 120 api
check 200 -H "@$work/old" "$base$lookup"
grep -q '552032534' "$work/body"
check 200 -H "@$work/old" "$base/api/companies/search?q=danone"
check 200 -H "@$work/old" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"verify_french_company","arguments":{"query":"552032534"}}}' "$base/mcp"
grep -q '552032534' "$work/body"
docker compose exec -T db sh -ec '
  export PGPASSWORD="$(cat /run/owner/password)"
  psql -h /var/run/postgresql -U postgres -d entreprises -XAt -v ON_ERROR_STOP=1 \
    -c "SELECT count(*) >= 2 AND count(client_ip_hash) = 0 FROM api_usage"
' | grep -qx t
make_header rotate next
check 401 -H "@$work/old" "$base$lookup"
check 200 -H "@$work/next" "$base$lookup"
echo 'Restart, REST, MCP and atomic replacement verified'
bash scripts/business-backup.sh "$work/backup"
bash scripts/business-restore.sh "$work/backup" "$restore" 18081
check 401 -H "@$work/old" "http://127.0.0.1:18081$lookup"
check 200 -H "@$work/next" "http://127.0.0.1:18081$lookup"
if bash scripts/business-restore.sh "$work/backup" "$restore" 18081; then exit 1; fi
admin revoke
check 401 -H "@$work/next" "$base$lookup"
check 200 -H "@$work/next" "http://127.0.0.1:18081$lookup"
docker compose logs --no-color api db init > "$work/private-log"
if grep -Eq 'ak_live_[A-Za-z0-9_-]{32}' "$work/private-log" || grep -Fqf "$work/backup/pepper" "$work/private-log"; then
  echo 'Credential hygiene check failed' >&2
  exit 1
fi
echo 'Backup, independent restore, revocation, log privacy and overwrite refusal verified'

# A trusted push can exercise the upgrade path from the previous tested Compose release.
if [[ "${GITHUB_EVENT_NAME:-}" == push && "${GITHUB_REF:-}" == refs/heads/refonte/stripe-x402-validation ]]; then
  unset COMPOSE_FILE BUSINESS_MCP_HTTP
  original=$COMPOSE_PROJECT_NAME
  export COMPOSE_PROJECT_NAME="upgrade-$original" BUSINESS_PORT=18082
  baseline=d7e7a2e4c08e505258d402e245dc67b053e29db3
  root="$PWD"
  candidate=$(git rev-parse --verify HEAD)
  git merge-base --is-ancestor "$baseline" "$candidate"
  # The baseline image predates the fix for operator checkouts created with umask 077.
  (umask 022 && git worktree add --detach "$work/previous" "$baseline")
  (
    cd "$work/previous"
    docker compose build init
    docker compose run --rm --no-deps -T migrate node -e "require('node:fs').accessSync('scripts/business-admin.js', 4)"
    docker compose up -d --wait --wait-timeout 120 api
    make_header issue legacy
    bash scripts/business-update.sh "$root" "$candidate" "$work/prior-backup"
  )
  test "$(cat "$work/prior-backup/revision")" = "$baseline"
  check 400 -H "@$work/legacy" 'http://127.0.0.1:18082/api/company'
  admin revoke
  check 401 -H "@$work/legacy" 'http://127.0.0.1:18082/api/company'
  git worktree remove "$work/previous"
  docker compose down --volumes
  export COMPOSE_PROJECT_NAME="$original"
  echo "Upgrade from $baseline to $candidate verified"
fi
