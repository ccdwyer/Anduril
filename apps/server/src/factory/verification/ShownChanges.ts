import type {
  FactoryCheckComparison,
  FactoryUnprovenChange,
} from "@t3tools/contracts/factoryIntake";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const Ids = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeIds = Schema.encodeSync(Ids);
const decodeIds = Schema.decodeSync(Ids);

/** After this long since the page check passed, an unfinished comparison counts as not possible. */
export const COMPARISON_LIMIT_MS = 10 * 60_000;

/**
 * For each verified build, whether its passing website checks show a change. A check that also passed
 * before the build proves nothing, so approval then needs a person's tick. A proven bug fix has its
 * own proof, and a feature is judged by its whole-feature sentence.
 */
export const shownChanges = Effect.fn("ShownChanges.read")(function* (
  sql: SqlClient.SqlClient,
  candidateIds: ReadonlyArray<string>,
) {
  const builds = new Map<
    string,
    { comparisons: FactoryCheckComparison[]; unproven?: FactoryUnprovenChange }
  >();
  if (!candidateIds.length) return builds;
  const tables = new Set(
    (yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type='table' AND name IN
      ('factory_candidate_verifier_presets','factory_bugfix_proofs','factory_feature_runs','factory_feature_children')`).map(
      (table) => table.name,
    ),
  );
  // Without recorded verifier settings no comparison is ever made.
  if (!tables.has("factory_candidate_verifier_presets")) return builds;
  const inFeature = tables.has("factory_feature_children")
    ? sql`EXISTS (SELECT 1 FROM factory_feature_children t WHERE t.request_id=m.request_id)`
    : sql`FALSE`;
  const wholeFeature = sql`(${
    tables.has("factory_feature_runs")
      ? sql`EXISTS (SELECT 1 FROM factory_feature_runs f WHERE f.request_id=m.request_id)`
      : sql`FALSE`
  } OR ${
    tables.has("factory_feature_children")
      ? sql`EXISTS (SELECT 1 FROM factory_feature_children t WHERE t.parent_request_id=m.request_id)`
      : sql`FALSE`
  })`;
  const bugfix = tables.has("factory_bugfix_proofs")
    ? sql`EXISTS (SELECT 1 FROM factory_bugfix_proofs b WHERE b.candidate_id=m.candidate_id
        AND b.outcome='proven' AND b.head_sha=m.head_sha)`
    : sql`FALSE`;
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* sql<{
    candidateId: string;
    criterionId: string;
    passedAtMs: number;
    state: FactoryCheckComparison["state"] | null;
    reason: FactoryCheckComparison["reason"] | null;
    actor: string | null;
    judged: string | null;
    judgedAtMs: number | null;
  }>`
    SELECT m.candidate_id AS candidateId,v.criterion_id AS criterionId,v.recorded_at_ms AS passedAtMs,
      a.state,a.reason,d.actor,d.criteria AS judged,d.at_ms AS judgedAtMs
    FROM json_each(${encodeIds(candidateIds)}) i JOIN factory_candidate_manifests m ON m.candidate_id=i.value
    JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id AND j.status='verified'
    JOIN factory_evidence_verdicts v ON v.request_id=m.request_id AND v.run_id=m.run_id
      AND v.attempt_id=m.attempt_id AND v.head_revision=m.head_sha AND v.build_id=m.build_id
      AND v.intent_revision=j.intent_revision
    JOIN factory_evidence_criteria k ON k.criterion_id=v.criterion_id AND k.request_id=m.request_id
      AND k.platform='web'
    JOIN factory_candidate_verifier_presets p ON p.candidate_id=m.candidate_id AND p.platform='web'
      AND p.project_id=m.project_id
    LEFT JOIN factory_check_comparisons a ON a.candidate_id=m.candidate_id
      AND a.criterion_id=v.criterion_id AND a.verdict_id=v.verdict_id AND a.preset=p.digest
    LEFT JOIN factory_project_judgments d ON d.candidate_id=m.candidate_id
    WHERE v.verdict='pass' AND v.executed=1 AND v.invalidated_at_ms IS NULL
      AND v.generation=(SELECT MAX(generation) FROM factory_evidence_verdicts
        WHERE criterion_id=v.criterion_id AND run_id=v.run_id)
      AND NOT ${inFeature} AND NOT ${bugfix}
      AND (NOT ${wholeFeature} OR EXISTS (SELECT 1 FROM json_each(k.scope_step_ids_json) WHERE value='whole-feature'))
    ORDER BY v.criterion_id`;
  for (const [candidateId, checks] of Map.groupBy(rows, (row) => row.candidateId)) {
    const comparisons = checks.map(
      ({ criterionId, passedAtMs, state, reason }): FactoryCheckComparison =>
        state && state !== "comparing"
          ? { criterionId, state, ...(reason ? { reason } : {}) }
          : now - passedAtMs >= COMPARISON_LIMIT_MS
            ? { criterionId, state: "not_compared", reason: "timeout" }
            : { criterionId, state: "comparing" },
    );
    const open = comparisons.flatMap(({ criterionId, state }) =>
      state === "already_true" || state === "comparing"
        ? [{ criterionId, alreadyTrue: state === "already_true" }]
        : [],
    );
    const judge = checks[0]?.actor;
    // A tick from before the current pass was for an earlier look at this build.
    const judged = decodeIds(checks[0]?.judged ?? "[]").filter((id) =>
      checks.some((c) => c.criterionId === id && (c.judgedAtMs ?? 0) >= c.passedAtMs),
    );
    builds.set(candidateId, {
      comparisons,
      ...(open.length
        ? {
            unproven: {
              candidateId,
              checks: open,
              ...(judge && open.every((check) => judged.includes(check.criterionId))
                ? { judgedBy: judge }
                : {}),
            },
          }
        : {}),
    });
  }
  return builds;
});
