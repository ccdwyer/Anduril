"""Read-only summary of one thread in a disposable T3 home's statev2.sqlite.

    python3 -I extract.py <statev2.sqlite> <threadId>

Prints JSON: runs, provider turns, user-message items with every status change,
steer/turn outbox effects, the last assistant text of each run, every turn item, and
the item/run event timeline with command ids (no payload text).
"""

import json
import sqlite3
import sys

db_path, thread_id = sys.argv[1], sys.argv[2]
db = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
db.row_factory = sqlite3.Row
q = lambda sql, *a: [dict(r) for r in db.execute(sql, a)]

runs = q(
    "select run_id, ordinal, status, requested_at, completed_at, payload_json "
    "from orchestration_v2_projection_runs where thread_id=? order by ordinal",
    thread_id,
)
for run in runs:
    payload = json.loads(run.pop("payload_json"))
    run["userMessageId"] = payload.get("userMessageId")
    run["startedAt"] = payload.get("startedAt")

turns = q(
    "select provider_turn_id, run_attempt_id, ordinal, status, started_at, completed_at "
    "from orchestration_v2_projection_provider_turns where thread_id=? order by started_at",
    thread_id,
)

messages = []
for item in q(
    "select turn_item_id, run_id, status, updated_at, payload_json from "
    "orchestration_v2_projection_turn_items where thread_id=? and type='user_message' "
    "order by ordinal",
    thread_id,
):
    payload = json.loads(item["payload_json"])
    history = [
        {"seq": e["sequence"], "at": e["occurred_at"], "status": json.loads(e["payload_json"]).get("status"),
         "runId": json.loads(e["payload_json"]).get("runId")}
        for e in q(
            "select sequence, occurred_at, payload_json from orchestration_events "
            "where event_type='turn-item.updated' and json_extract(payload_json,'$.id')=? order by sequence",
            item["turn_item_id"],
        )
    ]
    messages.append(
        {
            "messageId": payload.get("messageId"),
            "runId": item["run_id"],
            "status": item["status"],
            "text": (payload.get("text") or "")[:120],
            "history": history,
        }
    )

effects = q(
    "select effect_type, status, attempt_count, created_at, completed_at, last_error, payload_json "
    "from orchestration_v2_effect_outbox where thread_id=? and effect_type like 'provider-turn.%' "
    "order by created_at",
    thread_id,
)
for effect in effects:
    payload = json.loads(effect.pop("payload_json"))
    effect["messageId"] = payload.get("messageId")
    effect["error"] = (effect.pop("last_error") or "")[:300]

replies = {}
for item in q(
    "select run_id, payload_json from orchestration_v2_projection_turn_items "
    "where thread_id=? and type='assistant_message' order by ordinal",
    thread_id,
):
    replies[item["run_id"]] = (json.loads(item["payload_json"]).get("text") or "")[:200]

# Every turn item, minus the user's own MCP sign-in notices (they name personal integrations).
items = []
for item in q(
    "select ordinal, run_id, type, status, updated_at, payload_json "
    "from orchestration_v2_projection_turn_items where thread_id=? order by ordinal",
    thread_id,
):
    payload = json.loads(item.pop("payload_json"))
    title = payload.get("title") or ""
    if item["type"] == "system_notice" and title.startswith("MCP server"):
        continue
    item["title"] = title
    item["text"] = (payload.get("text") or payload.get("message") or payload.get("summary") or "")[:160]
    if item["type"] == "command_execution":
        item["input"] = (payload.get("input") or "")[:160]
        item["output"] = (payload.get("output") or "")[:160]
        item["startedAt"] = payload.get("startedAt")
        item["completedAt"] = payload.get("completedAt")
    items.append(item)

# Event timeline without payload text: what changed, when, and which command caused it.
events = q(
    "select sequence, occurred_at, event_type, command_id, "
    "json_extract(payload_json,'$.type') as item_type, json_extract(payload_json,'$.status') as status, "
    "json_extract(payload_json,'$.runId') as run_id, json_extract(payload_json,'$.id') as id "
    "from orchestration_events where json_extract(payload_json,'$.threadId')=? "
    "and event_type in ('turn-item.updated','run.created','run.updated') order by sequence",
    thread_id,
)
events = [
    e for e in events
    if not (e["item_type"] == "system_notice" and "mcp-sign-in" in (e["id"] or ""))
]

print(json.dumps({"runs": runs, "providerTurns": turns, "userMessages": messages,
                  "effects": effects, "lastReplyByRun": replies, "items": items,
                  "events": events}, indent=1))
