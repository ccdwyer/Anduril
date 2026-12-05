#!/usr/bin/env bash
# run-trial.sh <home> <scenario.jsonl> <instanceId> <model> <out-prefix> [delayMs]
# Runs one scenario against the disposable server that owns <home>, then writes
# <out-prefix>.trace.jsonl (driver timeline) and <out-prefix>.extract.json (database facts).
set -euo pipefail
driver=0
home="$1" scenario="$2" instance="$3" model="$4" out="$5" delay="${6:-0}"
mkdir -p "$(dirname "$out")"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
project="$(sqlite3 "file:$home/userdata/statev2.sqlite?mode=ro" \
  "select project_id from projection_projects where deleted_at is null order by created_at limit 1")"
sed -e "s|%PROJECT%|$project|g" -e "s|%INSTANCE%|$instance|g" -e "s|%MODEL%|$model|g" \
  -e "s|%DELAY%|$delay|g" "$scenario" |
  env -i HOME="$HOME" PATH="$PATH" DO_NOT_TRACK=1 \
    node --no-warnings "$here/mcp-driver.ts" "$home" >"$out.trace.jsonl" || driver=$?
thread="$(python3 -I -c 'import json,sys
for line in open(sys.argv[1]):
    r = json.loads(line)
    if r.get("tool") == "t3_thread_launch" and r.get("ok"):
        print(r["value"]["threadId"]); break' "$out.trace.jsonl")"
python3 -I "$here/extract.py" "$home/userdata/statev2.sqlite" "$thread" >"$out.extract.json"
echo "$thread"
# A failed wait still leaves its trace and extract for diagnosis, then fails the trial.
exit "$driver"
