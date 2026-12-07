#!/usr/bin/env bash
# Regression cases for the pilot home guard (Sol S4, S14–S24). Every case runs against fixture
# homes under /private/tmp and a fixture HOME with its own .t3; the real ~/.t3 is never touched.
# Usage: bash docs/factory/b1/pilot/test-guard.sh   (exits non-zero if any case fails)
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fixture_home="$(mktemp -d /private/tmp/t3-pilot-test.XXXXXXXX)"
made=("$fixture_home")
failures=0
cleanup() {
  for dir in "${made[@]}"; do
    [ -L "$dir" ] && rm -f "$dir" && continue
    chmod -R u+rwx "$dir" 2>/dev/null
    rm -rf -- "$dir"
  done
}
trap cleanup EXIT
mkdir "$fixture_home/.t3"

# Runs pilot.sh with the fixture HOME, so ~/.t3 means the fixture's .t3.
in_fixture() { HOME="$fixture_home" bash -c "source '$here/pilot.sh' && $1" _ "${@:2}" >/dev/null 2>&1; }
expect() { # expect <accept|reject> <name> <command> [args...]
  local want="$1" name="$2" got=reject
  shift 2
  in_fixture "$@" && got=accept
  if [ "$got" = "$want" ]; then echo "PASS $name"; else echo "FAIL $name (got $got)"; failures=$((failures + 1)); fi
}
# Sets $made_home (not echoed: a command substitution's subshell would lose the cleanup entry).
new_home() {
  made_home="$(mktemp -d /private/tmp/t3-pilot.XXXXXXXX)"
  made+=("$made_home")
  python3 -I -c 'import secrets; print(secrets.token_hex(16))' >"$made_home/pilot-marker"
}

new_home && home="$made_home"
expect accept "a home pilot_setup's way" 'pilot_home_ok "$1"' "$home"
bare="$(mktemp -d /private/tmp/t3-pilot.XXXXXXXX)" && made+=("$bare")
expect reject "no marker" 'pilot_home_ok "$1"' "$bare"
echo nope >"$bare/pilot-marker"
expect reject "a marker without a token" 'pilot_home_ok "$1"' "$bare"
expect reject "S4 a .. component" 'pilot_home_ok "$1"' "$home/../$(basename "$home")"
expect reject "the /tmp spelling" 'pilot_home_ok "$1"' "/tmp/$(basename "$home")"
expect reject "S22 a /System/Volumes/Data spelling" 'pilot_home_ok "$1"' "/System/Volumes/Data$home"
read -r dev ino < <(stat -f '%d %i' "$home")
expect reject "S23 a /.vol file-ID path" 'pilot_home_ok "$1"' "/.vol/$dev/$ino"
mkdir "$fixture_home/disposable"
expect reject "S24 a reused path the operator typed" 'pilot_home_ok "$1"' "$fixture_home/disposable"
expect reject "a path inside the fixture ~/.T3" 'pilot_home_ok "$1"' "$fixture_home/.T3/x"
link="/private/tmp/t3-pilot.$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 8)"
ln -s "$home" "$link" && made+=("$link")
expect reject "a home that is a symlink" 'pilot_home_ok "$1"' "$link"
for suffix in $'\xef\xbb\xbf' $'\xff' $'e\xcc\x81' ' x'; do
  expect reject "S16/S20/S21 a non-ASCII or spaced suffix" 'pilot_home_ok "$1"' "$home$suffix"
done

new_home && linked="$made_home"
mkdir "$linked/userdata" && ln -s "$fixture_home/.t3/settings.json" "$linked/userdata/settings.json"
expect reject "S14 a symlink inside the home" 'pilot_home_ok "$1"' "$linked"
new_home && hard="$made_home"
echo x >"$fixture_home/.t3/kept" && mkdir "$hard/userdata" && ln "$fixture_home/.t3/kept" "$hard/userdata/settings.json"
expect reject "S18 a hard-linked file inside the home" 'pilot_home_ok "$1"' "$hard"
new_home && locked="$made_home"
mkdir "$locked/userdata" && chmod 333 "$locked/userdata"
expect reject "S14 an unreadable directory inside the home" 'pilot_home_ok "$1"' "$locked"
new_home && target="$made_home"
mkdir "$target/userdata"
rm -rf -- "$fixture_home/.t3" && ln -s "$target/userdata" "$fixture_home/.t3"
expect reject "S15 a ~/.t3 symlink into the home" 'pilot_home_ok "$1"' "$target"
rm "$fixture_home/.t3" && mkdir "$fixture_home/.t3"

new_home && work="$made_home"
expect reject "S17 a workload outside <home>/workload" 'bash "$2/make-workload.sh" "$1/other"' "$work" "$here"
mkdir "$work/workload" && echo x >"$work/workload/kept"
expect reject "S17 a non-empty workload" 'bash "$2/make-workload.sh" "$1/workload"' "$work" "$here"
rm "$work/workload/kept" && chmod 333 "$work/workload"
expect reject "S17 an unreadable workload" 'bash "$2/make-workload.sh" "$1/workload"' "$work" "$here"
chmod 755 "$work/workload" && rmdir "$work/workload"
before="$(ls -A "$fixture_home/.t3")"
expect accept "S19 a workload with GIT_* pointing into ~/.t3" \
  'GIT_DIR="$HOME/.t3/repo" GIT_WORK_TREE="$HOME/.t3" bash "$2/make-workload.sh" "$1/workload"' "$work" "$here"
if [ "$(ls -A "$fixture_home/.t3")" = "$before" ] && [ -d "$work/workload/.git" ]; then
  echo "PASS S19 ~/.t3 unchanged, repo in the workload"
else
  echo "FAIL S19 ~/.t3 changed or repo missing"; failures=$((failures + 1))
fi

new_home && deep="$made_home"
mkdir -p "$deep/userdata/a/b" && ln -s "$fixture_home/.t3" "$deep/userdata/a/b/t3"
expect reject "a symlink deep inside the home" 'pilot_home_ok "$1"' "$deep"

# Fable 17:09 UTC: files the server removes mid-scan (SQLite journals, t3-write-* files) do not refuse
# the home. The old find scan refused about one check in three under this churn.
new_home && churn="$made_home"
mkdir -p "$churn/userdata/a" && for i in $(seq 1 300); do : >"$churn/userdata/a/f$i"; done
python3 -I -c '
import os, sys, time
d, end, i = sys.argv[1], time.time() + 60, 0
while time.time() < end and os.path.isdir(d):
    p = os.path.join(d, "t3-write-%d" % i); open(p, "w").close(); os.unlink(p)
    s = os.path.join(d, "sub%d" % (i % 50)); os.mkdir(s); open(os.path.join(s, "j"), "w").close()
    os.unlink(os.path.join(s, "j")); os.rmdir(s); i += 1
' "$churn/userdata/a" 2>/dev/null &
churner=$!
refused=0
for _ in $(seq 1 20); do in_fixture 'pilot_home_ok "$1"' "$churn" || refused=$((refused + 1)); done
kill "$churner" 2>/dev/null; wait "$churner" 2>/dev/null
if [ "$refused" -eq 0 ]; then echo "PASS files removed mid-scan (20 checks)"; else
  echo "FAIL files removed mid-scan ($refused of 20 refused)"; failures=$((failures + 1)); fi

expect reject "pilot_clean without the marker" 'pilot_clean "$1"' "$bare"
[ -d "$bare" ] && echo "PASS the unmarked home is still there" ||
  { echo "FAIL the unmarked home was removed"; failures=$((failures + 1)); }

echo "$failures failure(s)"
exit $((failures > 0))
