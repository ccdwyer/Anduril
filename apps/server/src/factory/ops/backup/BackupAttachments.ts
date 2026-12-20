// oxlint-disable effecttsgo/node-builtin-import -- Enumerate committed attachment references in a standalone database snapshot.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { attachmentStoragePaths } from "../../../attachmentPaths.ts";
import {
  resolveAttachmentPathById,
  threadHtmlRenderAttachmentIds,
} from "../../../attachmentStore.ts";
import { hasTable } from "./BackupCompatibility.ts";
import { storagePath } from "./StoragePath.ts";

export const attachmentName =
  /^attachments\/[a-z0-9_-]{1,128}\.[a-z0-9]{1,10}(?:-v\d+)?(?:\.txt)?$/i;

export function referencedAttachments(db: NodeSqlite.DatabaseSync, state: string) {
  const names = new Set<string>();
  const attachmentsDir = NodePath.join(state, "attachments");
  function include(id: string) {
    const path = resolveAttachmentPathById({ attachmentId: id, attachmentsDir });
    if (!path) throw new Error("Missing attachment");
    for (const file of attachmentStoragePaths(path)) {
      const name = "attachments/" + NodePath.basename(file);
      if (!attachmentName.test(name)) throw new Error("Invalid attachment name");
      if (NodeFS.existsSync(storagePath(state, name))) names.add(name);
    }
  }
  const read = (query: string) => {
    for (const row of db.prepare(query).iterate()) include(String(row.id));
  };
  if (hasTable(db, "projection_thread_messages"))
    read(
      "SELECT json_extract(a.value,'$.id') id FROM projection_thread_messages m,json_each(m.attachments_json) a",
    );
  if (hasTable(db, "orchestration_v2_projection_messages"))
    read(
      "SELECT json_extract(a.value,'$.id') id FROM orchestration_v2_projection_messages m,json_each(m.payload_json,'$.attachments') a",
    );
  if (hasTable(db, "orchestration_v2_projection_turn_items")) {
    read(
      "SELECT json_extract(a.value,'$.id') id FROM orchestration_v2_projection_turn_items t,json_each(t.payload_json,'$.attachments') a",
    );
    read(
      "SELECT json_extract(a.value,'$.id') id FROM orchestration_v2_projection_turn_items t,json_each(t.payload_json,'$.questionAnswer.attachmentsByQuestionId') q,json_each(q.value) a WHERE t.type='user_input_request'",
    );
    for (const row of db
      .prepare(
        "SELECT thread_id,json_extract(payload_json,'$.toolName') tool,json_extract(payload_json,'$.output') output FROM orchestration_v2_projection_turn_items WHERE type='dynamic_tool' AND payload_json LIKE '%attachmentId%' AND json_type(payload_json,'$.output')='object'",
      )
      .iterate()) {
      for (const id of threadHtmlRenderAttachmentIds(String(row.thread_id), [
        { toolName: String(row.tool), output: JSON.parse(String(row.output)) },
      ]))
        include(id);
    }
  }
  return names;
}
