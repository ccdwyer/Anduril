// oxlint-disable effecttsgo/node-builtin-import -- A one-shot export script; synchronous Node APIs keep it small.
/**
 * A-8: exports one thread's event log as a sanitized live trace. Only structural fields leave the
 * database; content, titles, ids and paths never do.
 * Usage: node export-live-trace.ts <statev2.sqlite> <thread-id> <out.json> <note>
 */
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import type { LiveTrace, LiveTraceEvent } from "./live.ts";

export function sanitizeRow(
  row: { sequence: number; event_type: string; occurred_at: string; payload_json: string },
  startMs: number,
  itemRefs: Map<string, number>,
): LiveTraceEvent {
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  const itemType = row.event_type === "turn-item.updated" ? payload.type : undefined;
  const itemId =
    typeof itemType === "string" && typeof payload.id === "string" ? payload.id : undefined;
  const itemRef = itemId === undefined ? undefined : (itemRefs.get(itemId) ?? itemRefs.size + 1);
  if (itemId !== undefined && itemRef !== undefined) itemRefs.set(itemId, itemRef);
  const text = payload.text;
  return {
    seq: row.sequence,
    t_ms: Date.parse(row.occurred_at) - startMs,
    type: row.event_type,
    ...(typeof itemType === "string" ? { item_type: itemType } : {}),
    ...(itemRef !== undefined ? { item_ref: itemRef } : {}),
    ...(typeof itemType === "string" && typeof payload.status === "string"
      ? { item_status: payload.status }
      : {}),
    ...(typeof text === "string" ? { text_length: text.length } : {}),
    ...(typeof payload.streaming === "boolean" ? { streaming: payload.streaming } : {}),
  };
}

function main([database, threadId, out, note]: ReadonlyArray<string | undefined>) {
  if (!database || !threadId || !out || !note) {
    throw new Error("usage: export-live-trace.ts <statev2.sqlite> <thread-id> <out.json> <note>");
  }
  const db = new NodeSqlite.DatabaseSync(database, { readOnly: true });
  const rows = db
    .prepare(
      "SELECT sequence, event_type, occurred_at, payload_json FROM orchestration_events WHERE stream_id = ? ORDER BY sequence",
    )
    .all(threadId) as Array<{
    sequence: number;
    event_type: string;
    occurred_at: string;
    payload_json: string;
  }>;
  db.close();
  const first = rows[0];
  if (first === undefined) throw new Error(`no events for thread ${threadId}`);
  const startMs = Date.parse(first.occurred_at);
  const itemRefs = new Map<string, number>();
  const trace: LiveTrace = {
    provenance: "live",
    note,
    events: rows.map((row) => sanitizeRow(row, startMs, itemRefs)),
  };
  NodeFS.writeFileSync(out, `${JSON.stringify(trace, null, 1)}\n`);
}

if (import.meta.main) main(process.argv.slice(2));
