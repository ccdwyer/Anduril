#!/usr/bin/env bash
# B1-19 sanitized representative workload: a small, fully fabricated JavaScript project with a
# quiet CPU-bound build and a fast test suite. No dependencies to install, no network, no real
# names or data. Usage: make-workload.sh <pilot-home>/workload (pilot_setup calls it).
set -euo pipefail

dir="${1:?usage: make-workload.sh <pilot-home>/workload}"
# Only inside a home pilot_setup created (pilot.sh), never a path the operator typed.
# shellcheck source=pilot.sh
source "$(dirname "$0")/pilot.sh"
if [ "$(basename "$dir")" != workload ] || ! pilot_home_ok "$(dirname "$dir")"; then
  echo "make-workload: $dir is not <pilot-home>/workload" >&2
  exit 1
fi
# The fixture's git ignores the operator's config, hooks and templates (no signing, no hooks),
# and no inherited GIT_* variable (GIT_DIR, GIT_WORK_TREE, ...) can point it somewhere else.
for name in $(compgen -e); do
  case "$name" in GIT_*) unset "$name" ;; esac
done
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
# A directory ls cannot read counts as not empty: it could hold a link into ~/.t3.
if [ -e "$dir" ] && { ! entries="$(ls -A "$dir")" || [ -n "$entries" ]; }; then
  echo "make-workload: $dir is not empty or could not be read" >&2
  exit 1
fi
mkdir -p "$dir/src" "$dir/test" "$dir/scripts"

cat >"$dir/package.json" <<'EOF'
{
  "name": "item-ledger-fixture",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "node scripts/build.mjs",
    "test": "node --test"
  }
}
EOF

cat >"$dir/README.md" <<'EOF'
# item-ledger-fixture

A fabricated ledger of stock items, used as a factory test workload. Every name and number here is
invented.

- `npm run build` checks the sources and writes `dist/`. It prints nothing until it finishes.
- `npm test` runs the unit tests.
EOF

cat >"$dir/src/ledger.mjs" <<'EOF'
/** A ledger entry: { label, year, units }. All data in this project is fabricated. */

export function totalUnits(entries) {
  return entries.reduce((sum, entry) => sum + entry.units, 0);
}

export function oldestYear(entries) {
  if (entries.length === 0) return null;
  return Math.min(...entries.map((entry) => entry.year));
}
EOF

cat >"$dir/test/ledger.test.mjs" <<'EOF'
import assert from "node:assert/strict";
import { test } from "node:test";

import { oldestYear, totalUnits } from "../src/ledger.mjs";

const entries = [
  { label: "Example Item A", year: 2014, units: 6 },
  { label: "Example Item B", year: 2019, units: 3 },
  { label: "Example Item C", year: 1998, units: 2 },
];

test("totalUnits adds every entry", () => {
  assert.equal(totalUnits(entries), 11);
});

test("oldestYear finds the earliest year", () => {
  assert.equal(oldestYear(entries), 1998);
  assert.equal(oldestYear([]), null);
});
EOF

# The build is the quiet phase: CPU-bound for BUILD_SECONDS (default 40) with no output, then one
# line. It stands in for a compile that prints nothing until it is done.
cat >"$dir/scripts/build.mjs" <<'EOF'
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";

const seconds = Number(process.env.BUILD_SECONDS ?? 40);
const until = Date.now() + seconds * 1000;
let checksum = 0;
while (Date.now() < until) {
  for (let i = 0; i < 100_000; i++) checksum = (checksum * 31 + i) % 1_000_003;
}
mkdirSync("dist", { recursive: true });
for (const file of readdirSync("src")) copyFileSync(`src/${file}`, `dist/${file}`);
console.log(`built ${readdirSync("dist").length} file(s), checksum ${checksum}`);
EOF

cat >"$dir/.gitignore" <<'EOF'
dist/
node_modules/
EOF

git -C "$dir" init -q -b main --template=
git -C "$dir" -c user.name="Fixture" -c user.email="fixture@example.invalid" add -A
git -C "$dir" -c user.name="Fixture" -c user.email="fixture@example.invalid" \
  commit -q -m "Fabricated ledger fixture"
echo "make-workload: created $dir"
