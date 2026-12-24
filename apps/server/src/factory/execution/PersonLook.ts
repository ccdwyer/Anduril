import { parsePersonLook } from "@t3tools/contracts/factoryIdeation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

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

/** A recorded judgment counts only when it names exactly the sentences this build has. */
export const judgesLook = (judged: string | null, ids: ReadonlyArray<string>) =>
  judged === encodeIds(ids);

/** The builds among these whose page opened while a person judges the change, and who has. */
export const personLooks = Effect.fn("PersonLook.builds")(function* (
  sql: SqlClient.SqlClient,
  candidateIds: ReadonlyArray<string>,
) {
  if (!candidateIds.length) return new Map<string, string | null>();
  const rows = yield* sql<{
    id: string;
    criterionId: string;
    expectation: string;
    actor: string | null;
    judged: string | null;
  }>`
    SELECT m.candidate_id AS id,c.criterion_id AS criterionId,c.expectation_text AS expectation,
      d.actor,d.criteria AS judged FROM json_each(${encodeIds(candidateIds)}) i
    JOIN factory_candidate_manifests m ON m.candidate_id=i.value
    JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id AND j.status='project_checks_passed'
    JOIN factory_evidence_criteria c ON c.request_id=m.request_id
      AND c.intent_revision=j.intent_revision AND c.platform='web'
    LEFT JOIN factory_project_judgments d ON d.candidate_id=m.candidate_id
    ORDER BY c.criterion_id`;
  const looks = rows.filter((row) => parsePersonLook(row.expectation) !== null);
  return new Map(
    [...Map.groupBy(looks, (row) => row.id)].map(([id, criteria]) => {
      const [{ actor, judged }] = criteria as [(typeof criteria)[number]];
      const ids = criteria.map((criterion) => criterion.criterionId);
      return [id, judgesLook(judged, ids) ? actor : null];
    }),
  );
});
