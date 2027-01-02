#!/usr/bin/env bash
# Run from the old checkout with a separate, trusted checkout for the candidate.
set -euo pipefail
umask 077
next=${1:?Supply the target checkout}
expected=${2:?Supply the reviewed 40-character commit}
backup=${3:?Supply a new absolute backup path}
[[ "$expected" =~ ^[0-9a-f]{40}$ && "$backup" == /* ]]
[[ -z "${COMPOSE_FILE:-}" && -z "${COMPOSE_ENV_FILES:-}" ]]
old=$(git rev-parse --verify HEAD)
next=$(realpath "$next")
[[ "$(realpath -m -- "$backup")" != "$next"/* ]]
for checkout in "$PWD" "$next"; do
  test "$(git -C "$checkout" rev-parse --show-toplevel)" = "$checkout"
  test -z "$(git -C "$checkout" status --porcelain --untracked-files=all)"
  test ! -e "$checkout/.env"
done
test "$(git -C "$next" rev-parse --verify HEAD)" = "$expected"
git -C "$next" merge-base --is-ancestor "$old" "$expected"
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-entreprises-business}"
export COMPOSE_FILE=compose.yaml
test -n "$(docker compose ps -q api)"
(cd "$next" && docker compose config -q && docker compose build init)
bash scripts/business-backup.sh "$backup"
test "$(cat "$backup/revision")" = "$old"
docker compose stop api
cd "$next"
docker compose up --force-recreate -d --wait --wait-timeout 120 api
echo 'Services ready. Test an authenticated lookup and retain the prior backup.'
