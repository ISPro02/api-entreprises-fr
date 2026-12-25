#!/usr/bin/env bash
# Run from the checkout. Use a new directory on an encrypted, access-controlled disk.
set -euo pipefail
umask 077
target=${1:?Supply an absolute path for a new backup directory}
[[ "$target" == /* ]]
target=$(realpath -m -- "$target")
[[ "$target" != "$(pwd -P)"/* ]]
mkdir -m 700 -- "$target"
docker compose exec -T db sh -ec '
  export PGPASSWORD="$(cat /run/owner/password)"
  pg_dump -h /var/run/postgresql -U postgres -d entreprises -Fc --no-acl --no-owner
' > "$target/entreprises.dump"
docker compose exec -T api cat /run/business/pepper > "$target/pepper"
test -s "$target/entreprises.dump"
grep -Eq '^[0-9a-f]{64}$' "$target/pepper"
git rev-parse --verify HEAD > "$target/revision"
(cd "$target" && sha256sum entreprises.dump pepper revision > checksums)
echo 'Backup complete. Keep the directory encrypted and private.'
