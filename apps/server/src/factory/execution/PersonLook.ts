import { lookSentence, parsePersonLook } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** The state of a website build whose page opened while the change itself waits for a person. */
export const LOOK_WAITS = "The page opens without errors. Nobody has checked the change yet.";

/** The frozen sentences of a website request that only a person can judge. */
export const personLookCriteria = Effect.fn("PersonLook.criteria")(function* (
  sql: SqlClient.SqlClient,
  requestId: string,
  revision: number | null,
) {
  const frozen = yield* sql<{ id: string; title: string; expectation: string }>`
    SELECT criterion_id AS id,title,expectation_text AS expectation FROM factory_evidence_criteria
    WHERE request_id=${requestId} AND intent_revision=${revision} AND platform='web'
    ORDER BY criterion_id`;
  return frozen.filter((criterion) => parsePersonLook(criterion.expectation) !== null);
});

/** The builds among these whose page opened while a person judges the change, and who has. */
export const personLooks = Effect.fn("PersonLook.builds")(function* (
  sql: SqlClient.SqlClient,
  candidateIds: ReadonlyArray<string>,
) {
  if (!candidateIds.length) return new Map<string, string | null>();
  const rows = yield* sql<{ id: string; judgedBy: string | null }>`
    SELECT m.candidate_id AS id,d.actor AS judgedBy FROM json_each(${encodeIds(candidateIds)}) i
    JOIN factory_candidate_manifests m ON m.candidate_id=i.value
    JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id AND j.status='project_checks_passed'
    LEFT JOIN factory_project_judgments d ON d.candidate_id=m.candidate_id
    WHERE EXISTS (SELECT 1 FROM factory_evidence_criteria c WHERE c.request_id=m.request_id
      AND c.intent_revision=j.intent_revision AND c.platform='web'
      AND instr(c.expectation_text,${lookSentence})=1)`;
  return new Map(rows.map((row) => [row.id, row.judgedBy]));
});
