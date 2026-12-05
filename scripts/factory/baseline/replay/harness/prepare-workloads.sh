#!/usr/bin/env bash
# A gate evidence: scaffold the disposable public workloads the live worker captures run on.
# The same public templates as A-10 (create-vite 9.4.0 react-ts, create-expo-app 5.0.0
# blank-typescript, SDK 58), plus fabricated test files. Nothing is installed here: installs,
# builds, lint and tests run inside the captures so they are measured.
#
#   scripts/factory/baseline/replay/harness/prepare-workloads.sh <empty-work-dir>
set -euo pipefail

WORK=${1:?usage: prepare-workloads.sh <empty-work-dir>}
mkdir -p "$WORK"
[ -z "$(ls -A "$WORK")" ] || { echo "work dir must be empty: $WORK" >&2; exit 1; }
cd "$WORK"
# Package code runs with no inherited variables and a disposable home, as in the captures.
mkdir -p home
clean() { env -i PATH="$PATH" HOME="$WORK/home" TMPDIR="${TMPDIR:-/tmp}" LANG=en_US.UTF-8 "$@"; }

clean npx --yes create-vite@9.4.0 web-fixture --template react-ts --no-interactive > create-web.log 2>&1
clean npx --yes create-expo-app@5.0.0 expo-fixture --template blank-typescript@sdk-58 --no-install > create-expo.log 2>&1

# The Expo fixture gets the A-10 scheme and bundle id so it builds for the simulator unchanged.
python3 -I - expo-fixture/app.json <<'EOF'
import json, sys
path = sys.argv[1]
d = json.load(open(path))
d["expo"]["scheme"] = "a10fixture"
d["expo"].setdefault("ios", {})["bundleIdentifier"] = "dev.example.a10fixture"
json.dump(d, open(path, "w"), indent=2)
EOF

# Vitest, pinned, and three fabricated test files: one passing suite, one with a fixed failure for
# the verify-build loop, and one that never settles for the hung worker.
python3 -I - web-fixture/package.json <<'EOF'
import json, sys
path = sys.argv[1]
d = json.load(open(path))
d.setdefault("devDependencies", {})["vitest"] = "5.1.1"
json.dump(d, open(path, "w"), indent=2)
EOF
mkdir -p web-fixture/tests
cat > web-fixture/tests/counter.test.ts <<'EOF'
import { describe, expect, it } from "vitest";

const step = (count: number) => count + 1;

describe("counter", () => {
  it("starts at zero", () => expect(step(-1)).toBe(0));
  it("counts up", () => expect([1, 2, 3].map(step)).toEqual([2, 3, 4]));
  it("counts many clicks", () => expect(Array.from({ length: 10_000 }, (_, i) => step(i)).at(-1)).toBe(10_000));
});
EOF
cat > web-fixture/tests/filters.test.ts <<'EOF'
import { expect, it } from "vitest";

// Fabricated defect: the filter selection is lost on reload, so this fails the same way every run.
const reload = (selected: string[]) => (selected.length > 0 ? [] : selected);

it("keeps the selected filters after a reload", () => {
  expect(reload(["red"])).toEqual(["red"]);
});
EOF
cat > web-fixture/tests/hang.test.ts <<'EOF'
import { it } from "vitest";

// Fabricated hang: a test waiting on an event that never comes, with no test timeout.
it("waits for a reply that never arrives", () => new Promise<void>(() => {}), 2_000_000_000);
EOF
echo "prepared $WORK"
