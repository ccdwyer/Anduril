import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import { makeFakeOrgRolePolicyPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { OfflineEvalPort } from "../evaluation/OfflineEvalPort.ts";
import { makeFakeFPorts } from "../fakes/FakeImprovementPorts.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";
import { runLessonMigrations } from "./LessonMigrations.ts";
import { readDeliverableLessons, readLessonsForRun } from "./LessonPrompt.ts";
import { BuilderLessons, layer as builderLessonsLayer, readLessonReport } from "./LessonService.ts";
import { recordAcceptedReviewCorrections, REVIEW_CORRECTION_TEXT } from "./ReviewCorrections.ts";

const PROJECT = ProjectId.make("project-shop");
const OWNER = SteeringAuthorId.make("owner-ada");

const lessonsLayer = <E>(sql: Layer.Layer<SqlClient.SqlClient, E>) => {
  const orgPolicy = makeFakeOrgRolePolicyPort();
  orgPolicy.setActorRoles(PROJECT, OWNER, ["owner"]);
  const fakes = makeFakeFPorts();
  return builderLessonsLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        sql,
        orgPolicy.layer,
        Layer.succeed(OfflineEvalPort, fakes.offlineEval),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
      ),
    ),
  );
};
const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });

const manifest = (correlation: string, run: string, head: string, createdAtMs: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO factory_candidate_manifests (
      candidate_id, correlation_id, project_id, request_id, run_id, step_id, attempt_id, worker_id,
      lease_id, lease_fence, base_sha, head_sha, branch_name, workspace_path, build_id,
      build_digest, changed_paths_json, status, created_at_ms
    ) VALUES (
      ${`cand-${head}`}, ${correlation}, ${PROJECT}, ${`req-${correlation}`}, ${run}, 'build',
      ${`att-${head}`}, 'worker', 'lease', 1, 'base', ${head}, ${`factory/${correlation}`},
      '/Users/dev/wt', ${`build-${head}`}, 'digest', '[]', 'ready', ${createdAtMs}
    )`,
  );

const finding = (correlation: string, head: string, source: string, recordedAtMs: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO factory_repair_findings
      (correlation_id, intent_revision, head_sha, source, recorded_at_ms)
      VALUES (${correlation}, 1, ${head}, ${source}, ${recordedAtMs})`,
  );

const accept = (correlation: string, run: string, head: string) =>
  recordAcceptedReviewCorrections({
    correlationId: correlation,
    projectId: PROJECT,
    requestId: `req-${correlation}`,
    intentRevision: 1,
    headSha: head,
    runId: run,
  });

it.effect(
  "an accepted head records each earlier head reviewers asked to change, once, and two requests propose a lesson that later flags",
  () =>
    Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      yield* runLessonMigrations();
      const sql = yield* SqlClient.SqlClient;
      for (const correlation of ["corr-a", "corr-b"]) {
        yield* manifest(correlation, `run-${correlation}-1`, `${correlation}-head-1`, 1);
        yield* manifest(correlation, `run-${correlation}-2`, `${correlation}-head-2`, 2);
        yield* finding(correlation, `${correlation}-head-1`, "changes_requested", 10);
      }
      // A CI failure is not a review correction, and a head without a manifest has no run.
      yield* manifest("corr-a", "run-corr-a-0", "corr-a-head-0", 0);
      yield* finding("corr-a", "corr-a-head-0", "ci_failed", 5);
      yield* finding("corr-a", "corr-a-head-gone", "changes_requested", 6);

      yield* accept("corr-a", "run-corr-a-2", "corr-a-head-2");
      yield* accept("corr-a", "run-corr-a-2", "corr-a-head-2");
      const one = yield* sql<{
        readonly failing_head_sha: string;
        readonly corrective_head_sha: string;
        readonly failing_run_id: string;
        readonly passing_run_id: string;
        readonly text: string;
      }>`SELECT failing_head_sha, corrective_head_sha, failing_run_id, passing_run_id, text
        FROM factory_lesson_observations`;
      assert.deepStrictEqual(one, [
        {
          failing_head_sha: "corr-a-head-1",
          corrective_head_sha: "corr-a-head-2",
          failing_run_id: "run-corr-a-1",
          passing_run_id: "run-corr-a-2",
          text: REVIEW_CORRECTION_TEXT,
        },
      ]);
      const early = yield* readLessonReport(PROJECT);
      assert.deepStrictEqual(
        early.groups.map((group) => [group.ready, group.independentRuns]),
        [[false, 1]],
      );

      yield* accept("corr-b", "run-corr-b-2", "corr-b-head-2");
      const report = yield* readLessonReport(PROJECT);
      assert.deepStrictEqual(report.dropped, []);
      assert.deepStrictEqual(
        report.groups.map((group) => [group.ready, group.independentRuns, group.status]),
        [[true, 2, "candidate"]],
      );

      // No failure cluster cites these runs: their heads passed verification. They still propose.
      const lessons = yield* BuilderLessons;
      const { proposed } = yield* lessons.proposeReady({
        projectId: PROJECT,
        createdBy: SteeringAuthorId.make("factory"),
      });
      assert.deepStrictEqual(
        proposed.map((lesson) => [lesson.status, lesson.text]),
        [["proposed", REVIEW_CORRECTION_TEXT]],
      );
      const lessonId = proposed[0]!.lessonId;
      yield* TestClock.setTime(100);
      yield* lessons.decide({
        projectId: PROJECT,
        lessonId,
        ownerId: OWNER,
        decision: "approve",
        note: "Reviewers keep asking for the same things.",
      });

      // Reviewers asking for changes again, on heads built by runs shown the lesson, flags it.
      for (const correlation of ["corr-c", "corr-d"]) {
        const run = `run-${correlation}-1`;
        yield* readLessonsForRun(sql, {
          projectId: PROJECT,
          requestId: `req-${correlation}`,
          runId: run,
        });
        yield* manifest(correlation, run, `${correlation}-head-1`, 200);
        yield* finding(correlation, `${correlation}-head-1`, "changes_requested", 210);
      }
      const flagged = yield* lessons.flagRegressions(PROJECT);
      assert.deepStrictEqual(
        flagged.map((lesson) => [lesson.lessonId, lesson.status]),
        [[lessonId, "flagged"]],
      );
      assert.deepStrictEqual(
        (yield* readDeliverableLessons(sql, PROJECT)).map((lesson) => lesson.lessonId),
        [lessonId],
      );
    }).pipe(Effect.provide(Layer.provideMerge(lessonsLayer(sqlite), sqlite))),
);
