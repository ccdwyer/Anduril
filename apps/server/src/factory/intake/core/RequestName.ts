import { CommandId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryWorkItem } from "@t3tools/contracts/factoryIntake";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { redactPayload } from "../redaction/PayloadRedactor.ts";

const MAX_CHARACTERS = 60;
// One visible character can carry any number of combining marks.
const MAX_UNITS = 600;
const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Hidden characters go, except the joiners that emoji, Arabic and Indic scripts are written with. */
const withoutHidden = (text: string) =>
  text.replace(
    /((?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{M}\p{Script=Arabic}\uFE0F])[\u200C\u200D](?=[\p{Extended_Pictographic}\p{L}])|(?<=\p{Emoji})\uFE0F)|[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu,
    "$1",
  );

/** The first line of a request as a chat name; null when it has no letter or number. */
export function requestName(text: string): string | null {
  // Redact the whole text first: a cut could leave part of a secret that no rule recognizes.
  const { redactedSummary } = redactPayload({
    summary: withoutHidden(text),
    sourceRecordUrl: null,
    vendorEventId: null,
    rawPayload: {},
  });
  const line = redactedSummary
    .trim()
    .split(/[\n\v\f\r\u0085\u2028\u2029]/u, 1)[0]!
    .replace(/[\p{Cc}\p{Z}\u2800]+/gu, " ")
    .trim();
  const readable = (name: string) => (/[\p{L}\p{N}]/u.test(name) ? name : null);
  let kept = "";
  let count = 0;
  for (const { segment } of characters.segment(line)) {
    if (++count > MAX_CHARACTERS || kept.length + segment.length > MAX_UNITS) {
      const space = kept.lastIndexOf(" ");
      // Languages written without spaces, and very long words, are cut between two characters.
      const cut = readable(space > kept.length / 2 ? kept.slice(0, space) : kept);
      return cut && `${cut.replace(/[\s:;,]+$/u, "")}…`;
    }
    kept += segment;
  }
  return readable(line);
}

/** Manual intake stores "[platforms] title: summary"; other sources store their own text. */
const storedText = (source: string, summary: string) =>
  source === "manual" ? summary.replace(/^\[[^\]]+\] /, "") : summary;

/** The redacted text on the request's card. A ticket without its own card shows its feature's. */
export const readStoredText = Effect.fn("RequestName.readStoredText")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  requestId: string,
) {
  const textOf = Effect.fnUntraced(function* (request: string) {
    const [item] = yield* sql<{ source: string; summary: string }>`
      SELECT source,redacted_summary AS summary FROM factory_work_items
      WHERE request_id=${request} AND project_id=${projectId} ORDER BY updated_at_ms DESC LIMIT 1`;
    return item ? storedText(item.source, item.summary) : null;
  });
  const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type='table'
    AND name IN ('factory_work_items','factory_feature_children','factory_feature_runs')`;
  if (!tables.some((table) => table.name === "factory_work_items")) return null;
  const own = yield* textOf(requestId);
  if (own !== null || tables.length < 3) return own;
  const [feature] = yield* sql<{ request: string }>`SELECT f.request_id AS request
    FROM factory_feature_children c JOIN factory_feature_runs f ON f.feature_id=c.feature_id
    WHERE c.project_id=${projectId} AND c.request_id=${requestId} LIMIT 1`;
  return feature ? yield* textOf(feature.request) : null;
});

/**
 * The person's own words for a request. The queued text of a feature starts with its first ticket,
 * so the approved request comes first; a ticket has no such request and uses its own title.
 */
export const readRequestName = Effect.fn("RequestName.read")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  requestId: string,
) {
  const [own] = yield* sql<{ text: string }>`SELECT q.why_it_matters AS text
    FROM factory_ideation_sessions s JOIN factory_ideation_questions q
      ON q.session_id=s.session_id AND q.question_id IN ('visible-web-'||s.intent_revision,
        'visible-ios-'||s.intent_revision,'visible-android-'||s.intent_revision)
    WHERE s.project_id=${projectId} AND s.request_id=${requestId} LIMIT 1`;
  if (own?.text) return requestName(own.text);
  const [ticket] = yield* sql<{ text: string }>`SELECT c.title AS text
    FROM factory_feature_children f JOIN factory_evidence_criteria c ON c.request_id=f.request_id
    WHERE f.project_id=${projectId} AND f.request_id=${requestId}
    ORDER BY c.criterion_id LIMIT 1`;
  if (ticket) return requestName(ticket.text);
  return requestName((yield* readStoredText(sql, projectId, requestId)) ?? "");
});

const encodeKeys = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
type NamedItem = Pick<FactoryWorkItem, "idempotencyKey" | "source" | "redactedSummary">;

/**
 * Adds the person's own words to each item, with one read for the whole list: boards ask often.
 * They come from the revision that was queued, never from a newer draft nobody has approved.
 */
export const nameWorkItems = Effect.fn("RequestName.nameWorkItems")(function* <T extends NamedItem>(
  sql: SqlClient.SqlClient,
  items: ReadonlyArray<T>,
) {
  const queued = yield* sql<{ key: string; text: string }>`
    SELECT o.idempotency_key AS key,q.why_it_matters AS text
    FROM factory_intake_outbox o CROSS JOIN factory_ideation_questions q
      ON q.session_id=o.payload_json->>'$.specId' AND q.question_id IN (
        'visible-web-'||(o.payload_json->>'$.intentRevision'),
        'visible-ios-'||(o.payload_json->>'$.intentRevision'),
        'visible-android-'||(o.payload_json->>'$.intentRevision'))
    WHERE o.idempotency_key IN
      (SELECT value FROM json_each(${encodeKeys(items.map((item) => item.idempotencyKey))}))
      AND q.why_it_matters<>''`.pipe(
    Effect.catch((cause) =>
      Effect.as(Effect.logWarning("Could not read the names of requests", { cause }), []),
    ),
  );
  const words = new Map(queued.map(({ key, text }) => [key, text]));
  return items.map((item): T & { readonly name?: string } => {
    const name =
      requestName(words.get(item.idempotencyKey) ?? "") ??
      requestName(storedText(item.source, item.redactedSummary));
    return name === null ? item : { ...item, name };
  });
});

/** Names a chat after its first request. A name somebody chose stays, and queuing never waits on it. */
export const nameRequestChat = Effect.fn("RequestName.nameChat")(
  function* (
    sql: SqlClient.SqlClient,
    threads: ThreadManagementService["Service"],
    projectId: ProjectId,
    requestId: FactoryRequestId,
  ) {
    const threadId = ThreadId.make(requestId);
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    if (thread.titleRenamed === true) return;
    const title = yield* readRequestName(sql, projectId, requestId);
    if (title === null) return;
    yield* threads.dispatch({
      type: "thread.metadata.update",
      // The receipt of this fixed ID keeps the first name when the chat queues another request.
      commandId: CommandId.make(`factory-request-name:${requestId}`),
      threadId,
      title,
    });
  },
  (effect, _sql, _threads, _projectId, requestId) =>
    effect.pipe(
      Effect.timeout("5 seconds"),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not name a request chat", { requestId, cause }),
      ),
    ),
);
