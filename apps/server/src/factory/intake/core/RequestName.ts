import { CommandId, ThreadId, type FactoryRequestId, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { readRequestTitle } from "../../notifications/PersonWaits.ts";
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
      const cut = readable(space > kept.length / 2 ? kept.slice(0, space) : kept.trimEnd());
      return cut && `${cut}…`;
    }
    kept += segment;
  }
  return readable(line);
}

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
  return requestName((yield* readRequestTitle(sql, projectId, requestId)) ?? "");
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
