import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import { FactoryImprovementError } from "@t3tools/contracts/factoryImprovement";
import { type AttributableRunOutcome, RunOutcomeId } from "@t3tools/contracts/factoryOrg";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { FailureMiningPort } from "./FailureMiningPort.ts";
import {
  RunOutcomeLedger,
  layer as runOutcomeLedgerLayer,
} from "../../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../../org/policies/OrgPolicyMigrations.ts";
import { runFailureMiningMigrations } from "./FailureMiningMigrations.ts";
import {
  layer as failureSignatureClustererLayer,
  makeFailureSignatureClustererLayer,
  normalizeFailureSignature,
} from "./FailureSignatureClusterer.ts";

const isImprovementError = Schema.is(FactoryImprovementError);

const PROJECT_ALPHA = ProjectId.make("proj-alpha");
const PROJECT_BETA = ProjectId.make("proj-beta");

const makeOutcome = (params: {
  readonly id: string;
  readonly projectId: ProjectId;
  readonly failureSignatures: ReadonlyArray<string>;
  readonly completedAtMs: number;
  readonly failCount?: number;
}): AttributableRunOutcome => ({
  outcomeId: RunOutcomeId.make(`out-${params.id}`),
  runId: FactoryRunId.make(`run-${params.id}`),
  projectId: params.projectId,
  requestId: FactoryRequestId.make(`req-${params.id}`),
  workflowId: WorkflowDefId.make("wf-web-feature"),
  workflowVersion: 1,
  harnessFamily: "openai_codex",
  modelId: TrimmedNonEmptyString.make("gpt-5.4"),
  effortLevel: TrimmedNonEmptyString.make("medium"),
  verdictCounts: {
    pass: params.failCount === 0 ? 4 : 3,
    fail: params.failCount ?? (params.failureSignatures.length > 0 ? 1 : 0),
    blocked: 0,
    exception: 0,
  },
  totalCostUsd: 0.42,
  totalDurationMs: 14_500,
  failureSignatures: params.failureSignatures.map((sig) => TrimmedNonEmptyString.make(sig)),
  completedAtMs: params.completedAtMs,
});

describe("FailureSignatureClusterer", () => {
  it("normalizes canonical and noisy failure traces deterministically", () => {
    assert.strictEqual(
      normalizeFailureSignature("verifier.a11y.snackbar_missing_label"),
      "verifier.a11y.snackbar_missing_label",
    );
    assert.strictEqual(
      normalizeFailureSignature(
        "A11y check failed: Snackbar element missing aria-label at line 42",
      ),
      "verifier.a11y.snackbar_missing_label",
    );
    assert.strictEqual(
      normalizeFailureSignature("Toast auto-dismiss duration too short (800ms < 3000ms)"),
      "verifier.timing.toast_duration_short",
    );
    assert.strictEqual(
      normalizeFailureSignature("Build verify loop hit max retries exceeded on step 3"),
      "build.verify_loop.repeated_retry",
    );

    // Stripping dynamic UUIDs and timestamps yields identical normalized signature.
    const a = normalizeFailureSignature(
      "Verifier assertion failed on widget-banner 550e8400-e29b-41d4-a716-446655440000 at 2026-12-08T10:15:00Z",
    );
    const b = normalizeFailureSignature(
      "Verifier assertion failed on widget-banner 123e4567-e89b-12d3-a456-426614174000 at 2026-12-09T11:20:00Z",
    );
    assert.strictEqual(a, b);
    assert.isTrue(a.startsWith("verifier.check."));
  });

  it.effect(
    "clusters real E-7 RunOutcomeLedger rows into deterministic recurring clusters with exact sourceRunIds and strict project isolation",
    () => {
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const testLayer = Layer.mergeAll(
        sqliteLayer,
        runOutcomeLedgerLayer.pipe(Layer.provide(sqliteLayer)),
        failureSignatureClustererLayer.pipe(Layer.provide(sqliteLayer)),
      );

      return Effect.gen(function* () {
        yield* runOrgPolicyMigrations();
        yield* runFailureMiningMigrations();

        const ledger = yield* RunOutcomeLedger;
        const mining = yield* FailureMiningPort;

        // Seed 2 recurring failure classes in PROJECT_ALPHA (3 a11y runs, 2 verify-loop runs, 1 clean pass)
        // plus 1 run in PROJECT_BETA that must never leak across project boundaries.
        const seededOutcomes: ReadonlyArray<AttributableRunOutcome> = [
          makeOutcome({
            id: "a11y-1",
            projectId: PROJECT_ALPHA,
            failureSignatures: ["verifier.a11y.snackbar_missing_label"],
            completedAtMs: 1_000,
          }),
          makeOutcome({
            id: "a11y-2",
            projectId: PROJECT_ALPHA,
            failureSignatures: ["Snackbar missing accessible label in DOM check"],
            completedAtMs: 2_000,
          }),
          makeOutcome({
            id: "a11y-3",
            projectId: PROJECT_ALPHA,
            failureSignatures: ["verifier.a11y.snackbar_missing_label"],
            completedAtMs: 3_000,
          }),
          makeOutcome({
            id: "retry-1",
            projectId: PROJECT_ALPHA,
            failureSignatures: ["build.verify_loop.repeated_retry"],
            completedAtMs: 1_500,
          }),
          makeOutcome({
            id: "retry-2",
            projectId: PROJECT_ALPHA,
            failureSignatures: ["Build verify loop repeated retry exceeded"],
            completedAtMs: 2_500,
          }),
          makeOutcome({
            id: "clean-1",
            projectId: PROJECT_ALPHA,
            failureSignatures: [],
            completedAtMs: 4_000,
            failCount: 0,
          }),
          makeOutcome({
            id: "beta-1",
            projectId: PROJECT_BETA,
            failureSignatures: ["verifier.a11y.snackbar_missing_label"],
            completedAtMs: 5_000,
          }),
        ];

        for (const outcome of seededOutcomes) {
          yield* ledger.recordRunOutcome(outcome);
        }

        const clusters = yield* mining.clusterFailures(PROJECT_ALPHA);
        assert.strictEqual(clusters.length, 2);

        // Ordered deterministically by recurrence desc, then signature asc.
        const first = clusters[0]!;
        const second = clusters[1]!;

        assert.strictEqual(first.signature, "verifier.a11y.snackbar_missing_label");
        assert.strictEqual(first.normalizedCategory, "verifier.a11y");
        assert.strictEqual(first.runCount, 3);
        assert.deepStrictEqual(first.sourceRunIds, [
          FactoryRunId.make("run-a11y-1"),
          FactoryRunId.make("run-a11y-2"),
          FactoryRunId.make("run-a11y-3"),
        ]);
        assert.strictEqual(first.firstSeenAtMs, 1_000);
        assert.strictEqual(first.lastSeenAtMs, 3_000);

        assert.strictEqual(second.signature, "build.verify_loop.repeated_retry");
        assert.strictEqual(second.normalizedCategory, "build.verify_loop");
        assert.strictEqual(second.runCount, 2);
        assert.deepStrictEqual(second.sourceRunIds, [
          FactoryRunId.make("run-retry-1"),
          FactoryRunId.make("run-retry-2"),
        ]);
        assert.strictEqual(second.firstSeenAtMs, 1_500);
        assert.strictEqual(second.lastSeenAtMs, 2_500);

        // listClusters returns the same deterministic ordering and respects limit & sinceMs.
        const listed = yield* mining.listClusters({ projectId: PROJECT_ALPHA });
        assert.deepStrictEqual(
          listed.map((item) => item.signature),
          ["verifier.a11y.snackbar_missing_label", "build.verify_loop.repeated_retry"],
        );

        const topOne = yield* mining.listClusters({ projectId: PROJECT_ALPHA, limit: 1 });
        assert.strictEqual(topOne.length, 1);
        assert.strictEqual(topOne[0]?.signature, "verifier.a11y.snackbar_missing_label");

        const recentOnly = yield* mining.listClusters({ projectId: PROJECT_ALPHA, sinceMs: 2_800 });
        assert.strictEqual(recentOnly.length, 1);
        assert.strictEqual(recentOnly[0]?.signature, "verifier.a11y.snackbar_missing_label");

        // getClusterRuns returns exact AttributableRunOutcome rows.
        const clusterRuns = yield* mining.getClusterRuns(PROJECT_ALPHA, first.clusterId);
        assert.strictEqual(clusterRuns.cluster.clusterId, first.clusterId);
        assert.deepStrictEqual(
          clusterRuns.runs.map((run) => run.runId),
          [
            FactoryRunId.make("run-a11y-1"),
            FactoryRunId.make("run-a11y-2"),
            FactoryRunId.make("run-a11y-3"),
          ],
        );

        // Cross-project getClusterRuns MUST fail with `not_found`.
        const crossProject = yield* Effect.exit(
          mining.getClusterRuns(PROJECT_BETA, first.clusterId),
        );
        assert.isTrue(Exit.isFailure(crossProject));
        if (Exit.isFailure(crossProject)) {
          const err = crossProject.cause.reasons
            .filter((reason) => reason._tag === "Fail")
            .map((reason) => reason.error)[0];
          assert.isTrue(isImprovementError(err) && err.reason === "not_found");
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "enriches clustering from injected verifier failure traces and optional factory_verification_verdicts rows",
    () => {
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const outcomes: ReadonlyArray<AttributableRunOutcome> = [
        makeOutcome({
          id: "trace-1",
          projectId: PROJECT_ALPHA,
          failureSignatures: [],
          completedAtMs: 1_000,
          failCount: 1,
        }),
        makeOutcome({
          id: "trace-2",
          projectId: PROJECT_ALPHA,
          failureSignatures: [],
          completedAtMs: 2_000,
          failCount: 1,
        }),
      ];
      const clustererLayer = makeFailureSignatureClustererLayer({
        outcomesProvider: () => Effect.succeed(outcomes),
        traceProvider: () =>
          Effect.succeed([
            {
              runId: FactoryRunId.make("run-trace-2"),
              projectId: PROJECT_ALPHA,
              observedSummary: "Toast dismissed early: duration too short",
              verdict: "fail",
              recordedAtMs: 2_000,
            },
          ]),
      }).pipe(Layer.provide(sqliteLayer));

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runFailureMiningMigrations();

        // Simulate optional B2 verifier trace table `factory_verification_verdicts`.
        yield* sql`
          CREATE TABLE factory_verification_verdicts (
            verdict_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            verdict TEXT NOT NULL,
            observed_summary TEXT NOT NULL,
            recorded_at_ms INTEGER NOT NULL
          )
        `;
        yield* sql`
          INSERT INTO factory_verification_verdicts (
            verdict_id, run_id, verdict, observed_summary, recorded_at_ms
          ) VALUES (
            'v-1', 'run-trace-1', 'fail', 'Toast duration too short on confirmation banner', 1000
          )
        `;

        const mining = yield* FailureMiningPort;
        const clusters = yield* mining.clusterFailures(PROJECT_ALPHA);
        assert.strictEqual(clusters.length, 1);
        assert.strictEqual(clusters[0]?.signature, "verifier.timing.toast_duration_short");
        assert.strictEqual(clusters[0]?.runCount, 2);
        assert.deepStrictEqual(clusters[0]?.sourceRunIds, [
          FactoryRunId.make("run-trace-1"),
          FactoryRunId.make("run-trace-2"),
        ]);
      }).pipe(Effect.provide(Layer.mergeAll(sqliteLayer, clustererLayer)));
    },
  );
});
