#!/usr/bin/env bash
# A-10 reproduction: run the pinned verifier against two disposable fixtures (a React web app and an
# Expo iOS app) and check that each run stops at the blocker recorded in README.md.
#
#   DC=/path/to/verifier/clone WORK=/path/to/empty/dir docs/factory/baseline/transfer/reproduce.sh
#
# It reads the verifier repository only through `git archive` of the pinned commit. It creates one disposable iOS
# simulator, because the verifier erases its device, and deletes it on exit. It publishes nothing, needs no EAS or
# dev-backend credential, and sends the dev-backend request only to a `.invalid` host, which never resolves.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
DC=${DC:?set DC to a read-only clone of the verifier repository}
PIN=fbde01e1ae027b5a2e7618efc568993c8444741e
WORK=${WORK:?set WORK to an empty directory}
DEVICE=${DEVICE:-iPhone 17}
RUNTIME=${RUNTIME:-com.apple.CoreSimulator.SimRuntime.iOS-26-5}
PORT=${PORT:-4173}
HOST_TOOLS=/Users/Shared/factory-tools/bin   # hard-coded in the verifier (blocker X6)
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8   # CocoaPods 1.16 fails under a non-UTF-8 locale

die() { echo "reproduce: $*" >&2; exit 1; }

for c in git node npx pod xcodebuild xcrun python3 curl; do
  command -v "$c" >/dev/null || die "missing $c"
done
git -C "$DC" cat-file -e "$PIN^{commit}" 2>/dev/null || die "$DC does not have $PIN"
for t in argent claude; do
  [ -x "$HOST_TOOLS/$t" ] || die "$HOST_TOOLS/$t is missing: runs r3 to r5 need it (blocker X6)"
done
# r1 expects the fixed dev-mode home to exist and belong to another user (X1); r3 to r5 run simctl with the
# fixed mirror root as working directory (X6).
[ -e /Users/factory-agent ] && [ "$(stat -f %u /Users/factory-agent)" != "$(id -u)" ] \
  || die "/Users/factory-agent must exist and belong to another user for r1 (blocker X1)"
[ -d /Users/Shared/factory-mirror ] || die "/Users/Shared/factory-mirror is missing: runs r3 to r5 need it (blocker X6)"
mkdir -p "$WORK"
[ -z "$(ls -A "$WORK")" ] || die "$WORK is not empty"
WORK=$(cd "$WORK" && pwd -P)
SRC=$WORK/dc-src
AGENT_HOME=$WORK/agent-home
RUNS=$WORK/runs
CFG=$WORK/cfg
mkdir -p "$SRC" "$RUNS" "$CFG"
mkdir -m 700 "$AGENT_HOME"

UDID=""
PREVIEW_PID=""
cleanup() {
  if [ -n "$PREVIEW_PID" ]; then kill "$PREVIEW_PID" 2>/dev/null || true; fi
  if [ -n "$UDID" ]; then
    xcrun simctl shutdown "$UDID" 2>/dev/null || true
    xcrun simctl delete "$UDID" && echo "reproduce: deleted simulator $UDID"
  fi
}
trap cleanup EXIT

echo "== 1. pinned verifier source ($PIN)"
git -C "$DC" archive "$PIN" | tar -x -C "$SRC"

echo "== 2. React web fixture (create-vite 9.4.0, react-ts)"
(cd "$WORK" && npx --yes create-vite@9.4.0 web-fixture --template react-ts --no-interactive) > "$WORK/web-create.log" 2>&1
(cd "$WORK/web-fixture" && npm install && npm run build) > "$WORK/web-build.log" 2>&1

echo "== 3. Expo fixture (create-expo-app 5.0.0, blank-typescript, SDK 58), Release build for the simulator"
(cd "$WORK" && npx --yes create-expo-app@5.0.0 expo-fixture --template blank-typescript@sdk-58 --no-install) \
  > "$WORK/expo-create.log" 2>&1
(cd "$WORK/expo-fixture" && npm install) > "$WORK/expo-install.log" 2>&1
python3 -I - "$WORK/expo-fixture/app.json" <<'EOF'
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["expo"]["scheme"] = "a10fixture"
d["expo"].setdefault("ios", {})["bundleIdentifier"] = "dev.example.a10fixture"
json.dump(d, open(p, "w"), indent=2)
EOF
(cd "$WORK/expo-fixture" && CI=1 npx expo prebuild -p ios --no-install) > "$WORK/expo-prebuild.log" 2>&1
(cd "$WORK/expo-fixture/ios" && pod install) > "$WORK/expo-pod.log" 2>&1
(cd "$WORK/expo-fixture/ios" && xcodebuild -workspace expofixture.xcworkspace -scheme expofixture \
  -configuration Release -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$WORK/expo-dd" CODE_SIGNING_ALLOWED=NO build) > "$WORK/expo-xcodebuild.log" 2>&1
APP=$WORK/expo-dd/Build/Products/Release-iphonesimulator/expofixture.app
[ -d "$APP" ] || die "no simulator app at $APP"

echo "== 4. disposable simulator ($DEVICE, $RUNTIME): the verifier erases its device"
UDID=$(xcrun simctl create a10-transfer-disposable "$DEVICE" "$RUNTIME")
echo "simulator $UDID"

echo "== 5. configurations"
cp "$HERE"/fixtures/*.json "$CFG/"
python3 -I - "$CFG" "$UDID" <<'EOF'
import json, os, sys
cfg, udid = sys.argv[1], sys.argv[2]
for name in ("board-expo.json", "board-web.json"):
    p = os.path.join(cfg, name)
    d = json.load(open(p))
    d["verifier"]["udid"] = udid
    json.dump(d, open(p, "w"), indent=2)
d = json.load(open(os.path.join(cfg, "board-expo.json")))
d["dev_backend"] = {"base_url": "https://dev-a10.invalid", "hosts": ["dev-a10.invalid"]}
json.dump(d, open(os.path.join(cfg, "board-expo-devhost.json"), "w"), indent=2)
# r5 probes only whether the model session can sign in. Dev mode uses the operator's own Claude login, so on a
# host where that works the model would run. An empty verifier_tools leaves only the Read rule in --allowedTools;
# the session runs with --permission-mode dontAsk (session.py:208-215), so every Argent call is denied. Small budget.
d = json.load(open(os.path.join(cfg, "board-expo.json")))
d["verifier_tools"] = []
d["budgets_usd"]["verifier_session"] = 0.5
json.dump(d, open(os.path.join(cfg, "board-expo-auth-probe.json"), "w"), indent=2)
EOF

echo "== 6. web preview on 127.0.0.1:$PORT"
(cd "$WORK/web-fixture" && exec ./node_modules/.bin/vite preview --port "$PORT" --strictPort --host 127.0.0.1) \
  > "$WORK/web-preview.log" 2>&1 &
PREVIEW_PID=$!
for _ in $(seq 1 30); do
  curl -sf -o /dev/null "http://127.0.0.1:$PORT/" && break
  sleep 1
done
curl -sf "http://127.0.0.1:$PORT/" | grep -q '<div id="root">' || die "the web fixture is not serving"

echo "== 7. verifier runs"
FAILS=0
# expect <name> <text that the run's output must contain> <command...>
expect() {
  local name=$1 want=$2 rc=0
  shift 2
  (cd "$SRC" && PYTHONDONTWRITEBYTECODE=1 "$@") > "$RUNS/$name.stdout" 2> "$RUNS/$name.stderr" || rc=$?
  echo "$rc" > "$RUNS/$name.exit"
  if grep -qF -- "$want" "$RUNS/$name.stdout" "$RUNS/$name.stderr"; then
    echo "  $name: exit $rc, matched: $want"
  else
    echo "  $name: exit $rc, MISSING: $want" >&2
    FAILS=$((FAILS + 1))
  fi
}
SMOKE=(--smoke --account free)
EXPO=(--scenario-file "$CFG/expo-scenario.json" --app "$APP" --bundle-id dev.example.a10fixture
      --launch-url a10fixture://)
WEB=(--scenario-file "$CFG/web-scenario.json" --bundle-id com.apple.mobilesafari
     --launch-url "http://127.0.0.1:$PORT/")
VERIFY=(python3 -m factory.workers.verify)
SEAM=(python3 "$HERE/harness/seam_run.py" "$SRC" "$AGENT_HOME")
STUB=(python3 "$HERE/harness/seam_run_stub_user.py" "$SRC" "$AGENT_HOME")
PLACEHOLDER_ENV=(env FACTORY_DEV_API_CLIENT_ID=placeholder FACTORY_DEV_API_USER=placeholder
                 FACTORY_DEV_API_PASSWORD=placeholder FACTORY_E2E_PASSWORD=placeholder)

expect r0 "KeyError: 'asana'" \
  "${VERIFY[@]}" "${SMOKE[@]}" --dev-sandbox --board "$CFG/board-min.json" "${EXPO[@]}" --out "$RUNS/r0"
expect r1 "dev_mode requires home owned by the current user" \
  "${VERIFY[@]}" "${SMOKE[@]}" --dev-sandbox --board "$CFG/board-expo.json" "${EXPO[@]}" --out "$RUNS/r1"
expect r2 "the board has no dev_backend block with base_url and hosts" \
  "${SEAM[@]}" "${SMOKE[@]}" --board "$CFG/board-expo.json" "${EXPO[@]}" --out "$RUNS/r2"
expect r3 "(mint): dev API 0: POST /auth/token: URLError" \
  "${PLACEHOLDER_ENV[@]}" "${SEAM[@]}" "${SMOKE[@]}" --board "$CFG/board-expo-devhost.json" "${EXPO[@]}" \
  --out "$RUNS/r3"
expect r4 "verify: fixture none: RuntimeError" \
  env FACTORY_E2E_PASSWORD=placeholder "${STUB[@]}" "${SMOKE[@]}" --board "$CFG/board-expo.json" "${EXPO[@]}" \
  --out "$RUNS/r4"
expect r5 '"outcome": "verifier_error"' \
  env FACTORY_E2E_PASSWORD=placeholder A10_STUB_FIXTURE=1 "${STUB[@]}" "${SMOKE[@]}" \
  --board "$CFG/board-expo-auth-probe.json" "${EXPO[@]}" --out "$RUNS/r5"
if grep -qF "Not logged in" "$RUNS"/r5/transcripts/*.jsonl; then
  echo "  r5: the model session transcript says: Not logged in"
else
  echo "  r5: MISSING: Not logged in in the session transcript" >&2
  FAILS=$((FAILS + 1))
fi
expect w1 "not an app launch URL: 'http://127.0.0.1:$PORT/'" \
  "${VERIFY[@]}" "${SMOKE[@]}" --dev-sandbox --board "$CFG/board-web.json" "${WEB[@]}" \
  --app /Applications/Safari.app --out "$RUNS/w1"
expect w2 "verify: --smoke needs --app" \
  "${VERIFY[@]}" "${SMOKE[@]}" --dev-sandbox --board "$CFG/board-web.json" "${WEB[@]}" --out "$RUNS/w2"
expect w3 "not an app launch URL: 'http://127.0.0.1:$PORT/'" \
  env FACTORY_E2E_PASSWORD=placeholder A10_STUB_FIXTURE=1 "${STUB[@]}" "${SMOKE[@]}" --board "$CFG/board-web.json" \
  "${WEB[@]}" --app /Applications/Safari.app --out "$RUNS/w3"

if [ "$FAILS" -ne 0 ]; then
  die "$FAILS run(s) did not stop at the recorded blocker; see $RUNS"
fi
echo "reproduce: every run stopped at its recorded blocker; outputs in $RUNS"
