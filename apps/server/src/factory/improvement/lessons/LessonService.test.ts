import { assert, describe, it } from "@effect/vitest";
import {
  type AttributableRunOutcome,
  type FactoryImprovementError,
  FactoryRequestId,
  FactoryRunId,
  ProjectId,
  RunOutcomeId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  WorkflowDefId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  RunOutcomeLedger,
  layer as runOutcomeLedgerLayer,
} from "../../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../../org/policies/OrgPolicyMigrations.ts";
import { makeFakeOrgRolePolicyPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { CanaryVersionOverridePort } from "../canary/CanaryVersionOverridePort.ts";
import { OfflineEvalPort } from "../evaluation/OfflineEvalPort.ts";
import { makeFakeFPorts } from "../fakes/FakeImprovementPorts.ts";
import { runFailureMiningMigrations } from "../mining/FailureMiningMigrations.ts";
import { FailureMiningPort } from "../mining/FailureMiningPort.ts";
import { layer as failureSignatureClustererLayer } from "../mining/FailureSignatureClusterer.ts";
import { OutcomeReportPort } from "../outcomes/OutcomeReportPort.ts";
import { ImprovementRpc, layer as improvementRpcLayer } from "../outcomes/ImprovementRpc.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";
import { layer as proposalServiceLayer } from "../proposals/ProposalService.ts";
import { DataSplitPort } from "../splits/DataSplitPort.ts";
import { layer as dataSplitRegistryLayer } from "../splits/DataSplitRegistry.ts";
import { runLessonMigrations } from "./LessonMigrations.ts";
import { readApprovedLessons } from "./LessonPrompt.ts";
import { BuilderLessons, layer as builderLessonsLayer } from "./LessonService.ts";

const PROJECT = ProjectId.make("proj-lessons-main");
const OTHER = ProjectId.make("proj-lessons-other");
const OWNER = SteeringAuthorId.make("owner-a");
const SECOND_OWNER = SteeringAuthorId.make("owner-b");
const DEVELOPER = SteeringAuthorId.make("dev-a");
const SIGNATURE = "verifier.a11y.icon_button_label";
const LESSON = "Give every icon-only button an accessible label before handing back.";

const outcome = (id: string, completedAtMs: number): AttributableRunOutcome => ({
  outcomeId: RunOutcomeId.make(`out-${id}`),
  runId: FactoryRunId.make(`run-${id}`),
  projectId: PROJECT,
  requestId: FactoryRequestId.make(`req-${id}`),
  workflowId: WorkflowDefId.make("wf-web-app"),
  workflowVersion: 1,
  harnessFamily: "anthropic_claude_code",
  modelId: TrimmedNonEmptyString.make("test-model"),
  effortLevel: null,
  verdictCounts: { pass: 2, fail: 1, blocked: 0, exception: 0 },
  totalCostUsd: 0.1,
  totalDurationMs: 1_000,
  failureSignatures: [TrimmedNonEmptyString.make(SIGNATURE)],
  completedAtMs,
});

const testLayer = () => {
  const orgPolicy = makeFakeOrgRolePolicyPort();
  orgPolicy.setActorRoles(PROJECT, OWNER, ["owner"]);
  orgPolicy.setActorRoles(PROJECT, SECOND_OWNER, ["owner"]);
  orgPolicy.setActorRoles(PROJECT, DEVELOPER, ["developer"]);
  const sql = NodeSqliteClient.layer({ filename: ":memory:" });
  const mining = failureSignatureClustererLayer.pipe(Layer.provide(sql));
  const splits = dataSplitRegistryLayer.pipe(Layer.provide(sql));
  const proposals = proposalServiceLayer.pipe(Layer.provide(Layer.mergeAll(sql, splits, mining)));
  const fakes = makeFakeFPorts();
  const offlineEval = Layer.succeed(OfflineEvalPort, fakes.offlineEval);
  const lessons = builderLessonsLayer.pipe(
    Layer.provide(Layer.mergeAll(sql, mining, proposals, offlineEval, orgPolicy.layer)),
  );
  const rpc = improvementRpcLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        mining,
        splits,
        proposals,
        offlineEval,
        lessons,
        orgPolicy.layer,
        Layer.succeed(CanaryVersionOverridePort, fakes.canaryOverride),
        Layer.succeed(OutcomeReportPort, fakes.outcomeReport),
      ),
    ),
  );
  return Layer.mergeAll(
    sql,
    runOutcomeLedgerLayer.pipe(Layer.provide(sql)),
    mining,
    splits,
    proposals,
    lessons,
    rpc,
  );
};

const seed = Effect.gen(function* () {
  yield* runOrgPolicyMigrations();
  yield* runFailureMiningMigrations();
  yield* runLessonMigrations();
  const ledger = yield* RunOutcomeLedger;
  for (const [id, at] of [
    ["fail-1", 1_000],
    ["fail-2", 2_000],
    ["eval-1", 3_000],
    ["eval-2", 4_000],
  ] as const) {
    yield* ledger.recordRunOutcome(outcome(id, at));
  }
  yield* (yield* FailureMiningPort).clusterFailures(PROJECT);
  return yield* (yield* DataSplitPort).createDisjointSplit({
    projectId: PROJECT,
    proposalFormationRunIds: [FactoryRunId.make("run-fail-1"), FactoryRunId.make("run-fail-2")],
    heldOutEvalRunIds: [FactoryRunId.make("run-eval-1"), FactoryRunId.make("run-eval-2")],
    canaryProjectIds: [OTHER],
    nowMs: 5_000,
  });
});

const observe = (id: string, text: string, observedAtMs: number) =>
  Effect.flatMap(Effect.service(BuilderLessons), (lessons) =>
    lessons.recordObservation({
      projectId: PROJECT,
      sourceKind: "review_correction",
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

describe("BuilderLessons", () => {
  it.effect(
    "proposes after two independent runs and reaches builders only once an owner approves",
    () =>
      Effect.gen(function* () {
        const manifest = yield* seed;
        const lessons = yield* BuilderLessons;
        const sql = yield* SqlClient.SqlClient;
        const propose = lessons.proposeReady({
          projectId: PROJECT,
          splitManifestId: manifest.splitManifestId,
          createdBy: OWNER,
        });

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
        assert.strictEqual(proposed.length, 1);
        const lesson = proposed[0]!;
        assert.strictEqual(lesson.status, "proposed");
        const stored = yield* (yield* ProposalStorePort).listProposals(PROJECT);
        assert.deepStrictEqual(
          stored.map((item) => item.proposalId),
          [lesson.proposalId],
        );
        assert.deepStrictEqual(stored[0]?.sourceRunIds, [
          FactoryRunId.make("run-fail-1"),
          FactoryRunId.make("run-fail-2"),
        ]);
        assert.deepStrictEqual(yield* readApprovedLessons(sql, PROJECT), []);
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
        assert.deepStrictEqual(yield* readApprovedLessons(sql, PROJECT), []);

        yield* TestClock.setTime(10_000);
        const approved = yield* decide(SECOND_OWNER);
        assert.strictEqual(approved.status, "approved");
        assert.deepStrictEqual(yield* readApprovedLessons(sql, PROJECT), [LESSON]);
        assert.deepStrictEqual(yield* readApprovedLessons(sql, OTHER), []);
        assert.strictEqual((yield* lessons.report(OTHER)).groups.length, 0);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "flags a lesson whose failure returns after approval, and an owner can withdraw it",
    () =>
      Effect.gen(function* () {
        const manifest = yield* seed;
        const lessons = yield* BuilderLessons;
        const sql = yield* SqlClient.SqlClient;
        yield* observe("fail-1", LESSON, 6_000);
        yield* observe("fail-2", LESSON, 6_100);
        const { proposed } = yield* lessons.proposeReady({
          projectId: PROJECT,
          splitManifestId: manifest.splitManifestId,
          createdBy: OWNER,
        });
        const lessonId = proposed[0]!.lessonId;
        yield* TestClock.setTime(10_000);
        yield* lessons.decide({
          projectId: PROJECT,
          lessonId,
          ownerId: SECOND_OWNER,
          decision: "approve",
          note: "Seen twice.",
        });
        assert.deepStrictEqual(yield* lessons.flagRegressions(PROJECT), []);

        const ledger = yield* RunOutcomeLedger;
        yield* ledger.recordRunOutcome(outcome("later-1", 20_000));
        assert.deepStrictEqual(yield* lessons.flagRegressions(PROJECT), []);
        yield* ledger.recordRunOutcome(outcome("later-2", 21_000));
        const flagged = yield* lessons.flagRegressions(PROJECT);
        assert.deepStrictEqual(
          flagged.map((item) => item.status),
          ["flagged"],
        );
        assert.match(flagged[0]?.flaggedReason ?? "", /came back in 2 independent runs/);
        assert.deepStrictEqual(yield* readApprovedLessons(sql, PROJECT), []);

        const withdraw = (ownerId: SteeringAuthorId) =>
          lessons.withdraw({ projectId: PROJECT, lessonId, ownerId, note: "Did not help." });
        assert.strictEqual((yield* Effect.flip(withdraw(DEVELOPER))).reason, "not_permitted");
        assert.strictEqual((yield* withdraw(OWNER)).status, "withdrawn");
        assert.deepStrictEqual(yield* readApprovedLessons(sql, PROJECT), []);

        yield* TestClock.setTime(30_000);
        yield* lessons.decide({
          projectId: PROJECT,
          lessonId,
          ownerId: SECOND_OWNER,
          decision: "approve",
          note: "Reworded checks landed.",
        });
        assert.deepStrictEqual(yield* readApprovedLessons(sql, PROJECT), [LESSON]);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "only a project owner lists or decides lessons over RPC, flagged ones included, and never their own",
    () =>
      Effect.gen(function* () {
        const manifest = yield* seed;
        const lessons = yield* BuilderLessons;
        const rpc = yield* ImprovementRpc;
        yield* observe("fail-1", LESSON, 6_000);
        yield* observe("fail-2", LESSON, 6_100);
        const { proposed } = yield* lessons.proposeReady({
          projectId: PROJECT,
          splitManifestId: manifest.splitManifestId,
          createdBy: OWNER,
        });
        const lessonId = proposed[0]!.lessonId;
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

        const ledger = yield* RunOutcomeLedger;
        yield* ledger.recordRunOutcome(outcome("later-1", 20_000));
        yield* ledger.recordRunOutcome(outcome("later-2", 21_000));
        yield* lessons.flagRegressions(PROJECT);
        const listed = yield* rpc.listLessons({ projectId: PROJECT }, session(OWNER));
        assert.deepStrictEqual(
          listed.lessons.map((item) => [item.lessonId, item.status]),
          [[lessonId, "flagged"]],
        );
        assert.match(listed.lessons[0]?.flaggedReason ?? "", /came back in 2 independent runs/);

        const withdrawn = yield* rpc.withdrawLesson(
          { projectId: PROJECT, lessonId, note: "Did not help." },
          session(OWNER),
        );
        assert.strictEqual(withdrawn.lesson.status, "withdrawn");
      }).pipe(Effect.provide(testLayer())),
  );
});
