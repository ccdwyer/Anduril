import type {
  FactoryCheckComparison,
  FactoryUnprovenChange,
  FactoryWorkItemOperation,
} from "@t3tools/contracts/factoryIntake";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const encodeIds = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
);

type Operation = Pick<FactoryWorkItemOperation, "feature" | "verification" | "projectId"> & {
  reviewCandidateId: string | null;
  finished?: boolean;
};

export const boardComparisons = Effect.fn("Intake.boardComparisons")(
  function* (sql: SqlClient.SqlClient, items: readonly Operation[]) {
    const ids = items.flatMap((op) =>
      [op.reviewCandidateId, ...(op.feature?.tickets.map((t) => t.candidateId) ?? [])].flatMap(
        (id) => (id ? [[op.projectId, id]] : []),
      ),
    );
    if (!ids.length) return new Map<string, FactoryCheckComparison[]>();
    const rows = yield* sql<FactoryCheckComparison & { candidateId: string }>`
    SELECT a.candidate_id AS candidateId,a.criterion_id AS criterionId,a.state,a.reason
    FROM json_each(${encodeIds(ids)}) i JOIN factory_candidate_manifests m
      ON m.project_id=i.value->>0 AND m.candidate_id=i.value->>1
    JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id AND j.status='verified'
    JOIN factory_check_comparisons a ON a.candidate_id=m.candidate_id
    JOIN factory_evidence_verdicts v ON v.verdict_id=a.verdict_id AND v.invalidated_at_ms IS NULL
    JOIN factory_candidate_verifier_presets p ON p.candidate_id=m.candidate_id AND p.digest=a.preset
    WHERE m.candidate_id=(SELECT candidate_id FROM factory_candidate_manifests WHERE correlation_id=m.correlation_id
      ORDER BY created_at_ms DESC,candidate_id DESC LIMIT 1)
    AND v.generation=(SELECT MAX(generation) FROM factory_evidence_verdicts WHERE criterion_id=v.criterion_id AND run_id=v.run_id)`;
    const map = new Map<string, FactoryCheckComparison[]>();
    for (const { candidateId, criterionId, state, reason } of rows) {
      const list = map.get(candidateId) ?? [];
      list.push({ criterionId, state, ...(reason && { reason }) });
      map.set(candidateId, list);
    }
    return map;
  },
  Effect.orElseSucceed(() => new Map<string, FactoryCheckComparison[]>()),
);

export function withComparisons(
  op: Operation,
  comparisons: ReadonlyMap<string, FactoryCheckComparison[]>,
  shown?: { comparisons: readonly FactoryCheckComparison[]; unproven?: FactoryUnprovenChange },
) {
  const saved =
    op.reviewCandidateId && op.verification === "verified" && comparisons.get(op.reviewCandidateId);
  // `shown` also covers a comparison that has not started or ran out of time. Older builds that
  // ended without one keep saying nothing about it. A server that stopped while comparing leaves a
  // row that nothing finishes once the build is merged, so `shown` decides what that one means.
  const own =
    shown?.comparisons.length && !op.finished
      ? [
          ...shown.comparisons,
          ...(saved || []).filter(
            (row) => !shown.comparisons.some((c) => c.criterionId === row.criterionId),
          ),
        ]
      : saved &&
        saved.flatMap((row) =>
          op.finished && row.state === "comparing"
            ? (shown?.comparisons.find((c) => c.criterionId === row.criterionId) ?? [])
            : row,
        );
  const feature = op.feature;
  return {
    ...(own &&
      op.reviewCandidateId && { comparisonCandidateId: op.reviewCandidateId, comparisons: own }),
    ...(shown?.unproven && { unprovenChange: shown.unproven }),
    ...(feature && {
      feature: {
        ...feature,
        tickets: feature.tickets.map((ticket) => {
          const rows = ticket.candidateId && comparisons.get(ticket.candidateId);
          if (!rows || !ticket.checks || ticket.state !== "verified") return ticket;
          return {
            ...ticket,
            checks: ticket.checks.map((check) => {
              const comparison = rows.find(
                (row) => row.criterionId === ticket.requestId + ":" + check.criterionId,
              );
              return comparison && check.result === "pass" ? { ...check, comparison } : check;
            }),
          };
        }),
      },
    }),
  };
}
