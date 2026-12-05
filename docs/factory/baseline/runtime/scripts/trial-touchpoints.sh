#!/usr/bin/env bash
# trial-touchpoints.sh <old-base> <new-base>
# Simulates a fork that was cut at <old-base> and added one line at each shared-file anchor
# the factory plans to touch (A-4 "Where factory modules go"), then merges it with <new-base>
# using `git merge-tree`. Writes only loose objects: no branch, index or working tree changes.
set -euo pipefail
old="$1" new="$2"
GIT_INDEX_FILE="$(mktemp -d)/index"
export GIT_INDEX_FILE
git read-tree "$old"

# insert_after <file> <anchor regex> <line>: add <line> after the first match of <anchor>.
insert_after() {
  local file="$1" anchor="$2" line="$3" blob
  blob="$(git show "${old}:${file}" |
    awk -v a="$anchor" -v l="$line" '{ print } !done && $0 ~ a { print l; done = 1 }' |
    git hash-object -w --stdin)"
  git update-index --cacheinfo "100644,${blob},${file}"
}
# insert_before_close <file> <list-open prefix> <line>: add <line> as the list's last entry.
insert_before_close() {
  local file="$1" open="$2" line="$3" blob
  blob="$(git show "${old}:${file}" |
    awk -v o="$open" -v l="$line" 'index($0, o) == 1 { inside = 1 } inside && /^\]/ { print l; inside = 0 } { print }' |
    git hash-object -w --stdin)"
  git update-index --cacheinfo "100644,${blob},${file}"
}

insert_after packages/contracts/src/rpc.ts '^export const WS_METHODS = \{' '  factoryStatus: "factory.status",'
insert_after packages/contracts/src/clientRpcPermissions.ts '^export const CLIENT_GUARDED_RPC_SCOPES = \{' '  "factory.status": "factory:read",'
insert_after apps/server/src/auth/RpcAuthorization.ts '^export const RPC_REQUIRED_SCOPES = \{' '  "factory.status": ["factory:read"],'
# The rejected alternative: a factory row appended to the upstream migration list.
if [ "${WITH_MIGRATION_ROW:-0}" = 1 ]; then
  insert_before_close apps/server/src/persistence/Migrations.ts 'const migrationEntries = [' '  [9001, "Factory", MigrationFactory],'
fi

fork="$(git commit-tree "$(git write-tree)" -p "$old" -m "simulated factory touch points")"
echo "simulated fork commit: $fork"
git diff --stat "$old" "$fork"
started="$(date +%s)"
set +e
git merge-tree --write-tree --name-only --messages "$fork" "$new"
status=$?
set -e
echo "merge-tree exit=$status (0 clean, 1 conflicts) seconds=$(($(date +%s) - started))"
