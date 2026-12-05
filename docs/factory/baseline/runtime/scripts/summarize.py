"""One line per trial: what the send returned, how many runs, steer item status history,
steer effect outcome, and each run's reply.

    python3 -I summarize.py <out-prefix>...
"""

import json
import sys

for prefix in sys.argv[1:]:
    trace = [json.loads(line) for line in open(f"{prefix}.trace.jsonl")]
    extract = json.load(open(f"{prefix}.extract.json"))
    send = next((r for r in trace if r.get("tool") == "t3_thread_send"), None)
    tool = next((r for r in trace if r.get("op") == "waitItem"), None)
    if send is None:
        sent = "no send"
    else:
        # `wall` is written when the call returns; `at`/`done` are ms from the driver start.
        from datetime import datetime, timedelta
        returned = datetime.fromisoformat(send["wall"].replace("Z", "+00:00"))
        requested = returned - timedelta(milliseconds=send["done"] - send["at"])
        when = f"req {requested.strftime('%H:%M:%S.%f')[:12]} resp {returned.strftime('%H:%M:%S.%f')[:12]}"
        sent = f"{send['value'].get('delivery')} {when}" if send["ok"] else f"refused {when}: {send['value'][:90]}"
    steers = [m for m in extract["userMessages"][1:]]
    history = "; ".join(
        f"{m['runId'].rsplit(':', 1)[-1]}:" + ",".join(f"{h['status']}@{h['at'][17:23]}" for h in m["history"])
        for m in steers
    )
    effects = ", ".join(
        f"{e['effect_type'].split('.')[-1]}={e['status']}x{e['attempt_count']}"
        + (f" err={e['error'][:80]}" if e["error"] else "")
        for e in extract["effects"]
        if e["effect_type"] != "provider-turn.start"
    )
    turns = ", ".join(
        f"run{r['ordinal']} {(r['startedAt'] or '?')[17:23]}-{(r['completed_at'] or '?')[17:23]}" for r in extract["runs"]
    )
    replies = " | ".join(v.replace("\n", " ")[:40] for v in extract["lastReplyByRun"].values())
    print(f"{prefix.rsplit('/', 1)[-1]}: send={sent}; runs=[{turns}]; steerItem=[{history}]; "
          f"effects=[{effects}]; replies=[{replies}]"
          + (f"; waitItem hit={tool['hit']}" if tool else ""))
