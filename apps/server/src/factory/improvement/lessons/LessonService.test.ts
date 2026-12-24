import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import type { FactoryImprovementError } from "@t3tools/contracts/factoryImprovement";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import { makeFakeAuditLogPort, makeFakeOrgRolePolicyPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { runOrgPolicyMigrations } from "../../org/policies/OrgPolicyMigrations.ts";
import { CanaryVersionOverridePort } from "../canary/CanaryVersionOverridePort.ts";
import { OfflineEvalPort } from "../evaluation/OfflineEvalPort.ts";
import { makeFakeFPorts } from "../fakes/FakeImprovementPorts.ts";
import { runFailureMiningMigrations } from "../mining/FailureMiningMigrations.ts";
import { FailureMiningPort } from "../mining/FailureMiningPort.ts";
import { OutcomeReportPort } from "../outcomes/OutcomeReportPort.ts";
import { ImprovementRpc, layer as improvementRpcLayer } from "../outcomes/ImprovementRpc.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";
import { DataSplitPort } from "../splits/DataSplitPort.ts";
import { layer as dataSplitRegistryLayer } from "../splits/DataSplitRegistry.ts";
import { runLessonMigrations } from "./LessonMigrations.ts";
import { readDeliverableLessons, readLessonsForRun } from "./LessonPrompt.ts";
import { BuilderLessons, layer as builderLessonsLayer } from "./LessonService.ts";

const PROJECT = ProjectId.make("proj-lessons-main");
const OTHER = ProjectId.make("proj-lessons-other");
const OWNER = SteeringAuthorId.make("owner-a");
const SECOND_OWNER = SteeringAuthorId.make("owner-b");
const DEVELOPER = SteeringAuthorId.make("dev-a");
const FACTORY = SteeringAuthorId.make("factory");
const SIGNATURE = "verifier.a11y.icon_button_label";
const LESSON = "Give every icon-only button an accessible label before handing back.";

const testLayer = () => {
  const orgPolicy = makeFakeOrgRolePolicyPort();
  orgPolicy.setActorRoles(PROJECT, OWNER, ["owner"]);
  orgPolicy.setActorRoles(PROJECT, SECOND_OWNER, ["owner"]);
  orgPolicy.setActorRoles(PROJECT, DEVELOPER, ["developer"]);
  const sql = NodeSqliteClient.layer({ filename: ":memory:" });
  const splits = dataSplitRegistryLayer.pipe(Layer.provide(sql));
  const fakes = makeFakeFPorts();
  const audit = makeFakeAuditLogPort();
  const ports = Layer.mergeAll(
    Layer.succeed(OfflineEvalPort, fakes.offlineEval),
    Layer.succeed(ProposalStorePort, fakes.proposalStore),
    Layer.succeed(FailureMiningPort, fakes.failureMining),
    orgPolicy.layer,
    audit.layer,
  );
  const lessons = builderLessonsLayer.pipe(Layer.provide(Layer.mergeAll(sql, ports)));
  const rpc = improvementRpcLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        splits,
        ports,
        lessons,
        Layer.succeed(CanaryVersionOverridePort, fakes.canaryOverride),
        Layer.succeed(OutcomeReportPort, fakes.outcomeReport),
      ),
    ),
  );
  return Layer.mergeAll(sql, splits, audit.layer, lessons, rpc);
};

const migrate = Effect.gen(function* () {
  yield* runOrgPolicyMigrations();
  yield* runFailureMiningMigrations();
  yield* runFactoryExecutionMigrations();
  yield* runFactoryEvidenceMigrations();
  yield* runLessonMigrations();
});

const observe = (id: string, text: string, observedAtMs: number) =>
  Effect.flatMap(Effect.service(BuilderLessons), (lessons) =>
    lessons.recordObservation({
      projectId: PROJECT,
      sourceKind: "verifier_failure",
      signature: SIGNATURE,
      text,
      requestId: `req-${id}`,
      failingRunId: FactoryRunId.make(`run-${id}`),
      failingHeadSha: `failhead${id}`,
      correctiveHeadSha: `fixhead${id}`,
      passingRunId: FactoryRunId.make(`run-${id}-rerun`),
      observedAtMs,
    }),
  );

/** A builder run that was shown the project's lessons, and then failed the lesson's check. */
const failAfterSeeing = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const shown = yield* readLessonsForRun(sql, {
      projectId: PROJECT,
      requestId: `req-${id}`,
      runId: `run-${id}`,
    });
    yield* failRun(id);
    return shown;
  });

const failRun = (id: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO factory_evidence_verdicts (
      verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision, plugin_name,
      plugin_version, verdict, executed, expected_summary, observed_summary, artifact_ids_json,
      recorded_at_ms
    ) VALUES (
      ${`verdict-${id}`}, 'crit-label', ${`req-${id}`}, ${`run-${id}`}, ${`att-${id}`}, 1,
      'factory.verifier.web', '1', 'fail', 1, 'Every icon button has a label', ${SIGNATURE}, '[]', 1
    )`,
  );

const proposeOne = (createdBy: SteeringAuthorId) =>
  Effect.gen(function* () {
    const lessons = yield* BuilderLessons;
    yield* observe("fail-1", LESSON, 6_000);
    yield* observe("fail-2", LESSON, 6_100);
    const { proposed } = yield* lessons.proposeReady({ projectId: PROJECT, createdBy });
    return proposed[0]!.lessonId;
  });

describe("BuilderLessons", () => {
  it.effect(
    "proposes after two independent runs without a failure cluster or data split, and reaches builders only once another owner approves",
    () =>
      Effect.gen(function* () {
        yield* migrate;
        const lessons = yield* BuilderLessons;
        const sql = yield* SqlClient.SqlClient;
        const propose = lessons.proposeReady({ projectId: PROJECT, createdBy: OWNER });

        yield* observe("fail-1", LESSON, 6_000);
        const early = yield* propose;
        assert.strictEqual(early.proposed.length, 0);
        assert.match(early.skipped[0]?.reason ?? "", /needs 2 independent runs, has 1/);

        yield* observe(
          "fail-2",
          "Give each icon-only button an accessible label before you hand back.",
          6_100,
        );
        const { proposed } = yield* propose;
        assert.deepStrictEqual(
          proposed.map((lesson) => [lesson.status, lesson.createdBy]),
          [["proposed", OWNER]],
        );
        const lesson = proposed[0]!;
        assert.deepStrictEqual(yield* readDeliverableLessons(sql, PROJECT), []);
        assert.strictEqual((yield* propose).proposed.length, 0);

        const decide = (ownerId: SteeringAuthorId, projectId = PROJECT) =>
          lessons.decide({
            projectId,
            lessonId: lesson.lessonId,
            ownerId,
            decision: "approve",
            note: "Matches review history.",
          });
        assert.strictEqual((yield* Effect.flip(decide(DEVELOPER))).reason, "not_permitted");
        assert.strictEqual((yield* Effect.flip(decide(OWNER))).reason, "not_permitted");
        assert.strictEqual(
          (yield* Effect.flip(decide(SECOND_OWNER, OTHER))).reason,
          "not_permitted",
        );
        assert.deepStrictEqual(yield* readDeliverableLessons(sql, PROJECT), []);

        yield* TestClock.setTime(10_000);
        assert.strictEqual((yield* decide(SECOND_OWNER)).status, "approved");
        assert.deepStrictEqual(
          (yield* readDeliverableLessons(sql, PROJECT)).map((item) => item.text),
          [LESSON],
        );
        assert.deepStrictEqual(yield* readDeliverableLessons(sql, OTHER), []);
        assert.strictEqual((yield* lessons.report(OTHER)).groups.length, 0);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect("never proposes a lesson learned from a held-out evaluation run", () =>
    Effect.gen(function* () {
      yield* migrate;
      yield* (yield* DataSplitPort).createDisjointSplit({
        projectId: PROJECT,
        proposalFormationRunIds: [FactoryRunId.make("run-fail-1")],
        heldOutEvalRunIds: [FactoryRunId.make("run-fail-2")],
        canaryProjectIds: [OTHER],
        nowMs: 5_000,
      });
      yield* observe("fail-1", LESSON, 6_000);
      yield* observe("fail-2", LESSON, 6_100);
      const result = yield* (yield* BuilderLessons).proposeReady({
        projectId: PROJECT,
        createdBy: FACTORY,
      });
      assert.deepStrictEqual(result.proposed, []);
      assert.match(result.skipped[0]?.reason ?? "", /held-out evaluation run/);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "flags a lesson only when its failure returns in runs shown it, keeps delivering it, and only withdrawal stops it",
    () =>
      Effect.gen(function* () {
        yield* migrate;
        const lessons = yield* BuilderLessons;
        const sql = yield* SqlClient.SqlClient;
        const lessonId = yield* proposeOne(FACTORY);
        yield* TestClock.setTime(10_000);
        yield* lessons.decide({
          projectId: PROJECT,
          lessonId,
          ownerId: OWNER,
          decision: "approve",
          note: "Seen twice.",
          source: "local_cli",
        });
        const audit = yield* (yield* AuditLogPort).query();
        assert.deepStrictEqual(
          audit.map((entry) => [entry.actorId, entry.summary]),
          [[OWNER, "Owner approved lesson (owner self-declared via local CLI)"]],
        );

        // Failures in runs that were never shown the lesson say nothing about it.
        yield* failRun("unseen-1");
        yield* failRun("unseen-2");
        assert.deepStrictEqual(yield* lessons.flagRegressions(PROJECT), []);

        yield* TestClock.setTime(11_000);
        assert.deepStrictEqual(yield* failAfterSeeing("later-1"), [LESSON]);
        assert.deepStrictEqual(yield* lessons.flagRegressions(PROJECT), []);
        yield* failAfterSeeing("later-2");
        const flagged = yield* lessons.flagRegressions(PROJECT);
        assert.deepStrictEqual(
          flagged.map((item) => item.status),
          ["flagged"],
        );
        assert.match(flagged[0]?.flaggedReason ?? "", /came back in 2 independent runs/);
        // A flag alone never stops a lesson: a builder could fail on purpose to shed it.
        assert.deepStrictEqual(
          (yield* readDeliverableLessons(sql, PROJECT)).map((item) => item.lessonId),
          [lessonId],
        );

        const withdraw = (ownerId: SteeringAuthorId) =>
          lessons.withdraw({ projectId: PROJECT, lessonId, ownerId, note: "Did not help." });
        assert.strictEqual((yield* Effect.flip(withdraw(DEVELOPER))).reason, "not_permitted");
        assert.strictEqual((yield* withdraw(OWNER)).status, "withdrawn");
        assert.deepStrictEqual(yield* readDeliverableLessons(sql, PROJECT), []);

        // Approved again: runs shown it before that no longer count against it.
        yield* TestClock.setTime(30_000);
        yield* lessons.decide({
          projectId: PROJECT,
          lessonId,
          ownerId: SECOND_OWNER,
          decision: "approve",
          note: "Reworded checks landed.",
        });
        assert.deepStrictEqual(yield* lessons.flagRegressions(PROJECT), []);
        assert.deepStrictEqual(
          (yield* readDeliverableLessons(sql, PROJECT)).map((item) => item.text),
          [LESSON],
        );
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "only a project owner lists or decides lessons over RPC, flagged ones included, and never their own",
    () =>
      Effect.gen(function* () {
        yield* migrate;
        const lessons = yield* BuilderLessons;
        const rpc = yield* ImprovementRpc;
        const lessonId = yield* proposeOne(OWNER);
        const session = (subject: string) => ({ subject, scopes: [] });

        for (const subject of [DEVELOPER, "stranger"]) {
          const reasonOf = <A>(effect: Effect.Effect<A, FactoryImprovementError>) =>
            Effect.map(Effect.flip(effect), (error) => error.reason);
          assert.deepStrictEqual(
            yield* Effect.all([
              reasonOf(rpc.listLessons({ projectId: PROJECT }, session(subject))),
              reasonOf(
                rpc.decideLesson(
                  { projectId: PROJECT, lessonId, decision: "approve", note: "Looks right." },
                  session(subject),
                ),
              ),
              reasonOf(
                rpc.withdrawLesson(
                  { projectId: PROJECT, lessonId, note: "Not useful." },
                  session(subject),
                ),
              ),
            ]),
            ["not_permitted", "not_permitted", "not_permitted"],
          );
        }
        assert.strictEqual(
          (yield* Effect.flip(lessons.list({ projectId: PROJECT, ownerId: DEVELOPER }))).reason,
          "not_permitted",
        );
        const selfApproval = yield* Effect.flip(
          rpc.decideLesson(
            { projectId: PROJECT, lessonId, decision: "approve", note: "Mine." },
            session(OWNER),
          ),
        );
        assert.strictEqual(selfApproval.reason, "not_permitted");
        assert.match(selfApproval.message, /cannot approve it/);

        yield* TestClock.setTime(10_000);
        const { lesson } = yield* rpc.decideLesson(
          { projectId: PROJECT, lessonId, decision: "approve", note: "Seen twice." },
          session(SECOND_OWNER),
        );
        assert.strictEqual(lesson.status, "approved");
        assert.strictEqual(lesson.decidedBy, SECOND_OWNER);

        yield* failAfterSeeing("later-1");
        yield* failAfterSeeing("later-2");
        yield* lessons.flagRegressions(PROJECT);
        const listed = yield* rpc.listLessons({ projectId: PROJECT }, session(OWNER));
        assert.deepStrictEqual(
          listed.lessons.map((item) => [item.lessonId, item.status]),
          [[lessonId, "flagged"]],
        );
        assert.match(listed.lessons[0]?.flaggedReason ?? "", /came back in 2 independent runs/);
        // The Board links each run behind a lesson through its request.
        assert.deepStrictEqual(
          listed.lessons[0]?.evidence?.map((item) => [item.requestId, item.failingRunId]),
          [
            ["req-fail-1", "run-fail-1"],
            ["req-fail-2", "run-fail-2"],
          ],
        );

        const withdrawn = yield* rpc.withdrawLesson(
          { projectId: PROJECT, lessonId, note: "Did not help." },
          session(OWNER),
        );
        assert.strictEqual(withdrawn.lesson.status, "withdrawn");
      }).pipe(Effect.provide(testLayer())),
  );
});
