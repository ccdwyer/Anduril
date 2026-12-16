import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const DEFAULT_MAX_REPAIR_ROUNDS = 3;

/** Records that a PR head drew review or CI findings. Repeat reports of one head count once. */
export const recordRepairFindings = Effect.fn("RepairRounds.record")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly correlationId: string;
    readonly intentRevision: number;
    readonly headSha: string;
    readonly source: "changes_requested" | "ci_failed";
    readonly nowMs: number;
  },
) {
  yield* sql`
    INSERT INTO factory_repair_findings
      (correlation_id, intent_revision, head_sha, source, recorded_at_ms)
    VALUES (${input.correlationId}, ${input.intentRevision}, ${input.headSha},
      ${input.source}, ${input.nowMs})
    ON CONFLICT DO NOTHING
  `;
});

/**
 * How many versions of this request, at this revision, drew findings: PR heads with review or
 * CI findings and candidates whose verification failed. A new revision starts again at zero.
 */
export const countRepairRounds = Effect.fn("RepairRounds.count")(function* (
  sql: SqlClient.SqlClient,
  correlationId: string,
  intentRevision: number,
) {
  const [row] = yield* sql<{ readonly rounds: number }>`
    SELECT COUNT(DISTINCT head_sha) AS rounds FROM (
      SELECT head_sha FROM factory_repair_findings
      WHERE correlation_id = ${correlationId} AND intent_revision = ${intentRevision}
      UNION
      SELECT m.head_sha FROM factory_candidate_manifests m
      JOIN factory_candidate_jobs j ON j.candidate_id = m.candidate_id
      WHERE m.correlation_id = ${correlationId} AND j.intent_revision = ${intentRevision}
        AND j.status = 'failed'
    )
  `;
  return row?.rounds ?? 0;
});

export const repairLimitRefusal = (rounds: number) =>
  `Earlier versions of this work drew review or verifier findings ${rounds} times, so Factory stopped patching it and started no builder turn. A person needs to decide what happens next: rethink the approach, or revise the request, which starts a new count.`;
