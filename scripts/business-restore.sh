#!/usr/bin/env bash
# Recover only into an unused Compose project. Never drop or replace an existing database.
set -euo pipefail
umask 077
source_dir=${1:?Supply a trusted backup directory}
project=${2:?Supply a new recovery project name beginning with restore-}
port=${3:?Supply an unused local port}
[[ "$project" =~ ^restore-[a-z0-9-]+$ && "$port" =~ ^[1-9][0-9]{3,4}$ ]]
(( port <= 65535 ))
(cd "$source_dir" && sha256sum entreprises.dump pepper revision | cmp -s checksums -)
test "$(cat "$source_dir/revision")" = "$(git rev-parse --verify HEAD)"
export COMPOSE_PROJECT_NAME="$project" BUSINESS_PORT="$port"
existing=$(docker volume ls -q --filter "label=com.docker.compose.project=$project")
containers=$(docker ps -aq --filter "label=com.docker.compose.project=$project")
test -z "$existing$containers" || { echo 'Recovery project must be empty.' >&2; exit 1; }
for volume in data socket credentials owner; do
  if docker volume inspect "${project}_$volume" >/dev/null 2>&1; then exit 1; fi
done
docker compose build init
docker compose run --rm --no-deps -T init node scripts/business-init.js restore < "$source_dir/pepper"
docker compose up -d --wait --wait-timeout 90 db
docker compose exec -T db sh -ec '
  export PGPASSWORD="$(cat /run/owner/password)"
  pg_restore -h /var/run/postgresql -U postgres -d entreprises --no-owner --no-acl --exit-on-error --single-transaction
' < "$source_dir/entreprises.dump"
docker compose up -d --wait --wait-timeout 120 api
echo 'Recovery project ready on loopback. Verify records and key revocations before use.'
