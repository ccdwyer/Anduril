import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRunId,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { ArtifactId, CriterionId } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as ArtifactStore from "../evidence/artifacts/ArtifactStore.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { makeFakeArtifactStore } from "../verification/fakes/FakeVerificationPorts.ts";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { runFactoryEvidenceMigrations } from "../evidence/EvidenceMigrations.ts";
import * as VerdictStore from "../evidence/verdicts/VerdictStore.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as IdeationRuntime from "./IdeationRuntime.ts";
import { IdeationEngine, layer as IdeationEngineLayer } from "./IdeationEngine.ts";
import { runFactoryIdeationMigrations } from "./IdeationMigrations.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { runIntakeMigrations } from "../intake/core/IntakeMigrations.ts";
import { readManualApproval } from "../intake/manual/ManualPmPushPlugin.ts";
import {
  FACTORY_IDEATION_WS_METHODS,
  IdeationRpc,
  layer as IdeationRpcLayer,
} from "./IdeationRpc.ts";
import { YoloYeetModeService, layer as YoloYeetLayer } from "./YoloYeetModeService.ts";

const baseLayer = NodeSqliteClient.layer({ filename: ":memory:" });
const screenshots = Layer.sync(ArtifactStorePort, () => makeFakeArtifactStore().service);
const servicesLayer = Layer.mergeAll(
  screenshots,
  ProjectRoleStore.layer,
  IdeationEngineLayer,
  YoloYeetLayer,
).pipe(Layer.provideMerge(baseLayer));
const testLayer = IdeationRpcLayer.pipe(Layer.provideMerge(servicesLayer));

const PROJ_A = ProjectId.make("proj:alpha");
const PROJ_B = ProjectId.make("proj:beta");
const SHA_ART = sha256Hex("screenshot");
const recordShot = Effect.fn("recordShot")(function* (
  id: string,
  request: string,
  criterion: string,
  revision: number,
  build: string,
) {
  const artifacts = yield* ArtifactStorePort;
  return yield* artifacts.record({
    artifactId: ArtifactId.make(id),
    requestId: FactoryRequestId.make(request),
    runId: FactoryRunId.make("build-run"),
    stepId: FactoryStepId.make("build"),
    kind: "screenshot",
    mimeType: "image/png",
    bytes: new TextEncoder().encode("screenshot"),
    binding: {
      contentSha256: SHA_ART,
      attemptId: FactoryAttemptId.make("build-attempt"),
      headRevision: TrimmedNonEmptyString.make("abc123"),
      buildId: TrimmedNonEmptyString.make(build),
      criterionId: CriterionId.make(criterion),
      intentRevision: FactoryIntentRevision.make(revision),
      toolCallId: TrimmedNonEmptyString.make("capture"),
      viewers: [SteeringAuthorId.make("pm-alice")],
    },
  });
});

const SESSION_ALICE = {
  subject: "subj-alice",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const,
};
const SESSION_BOB_ENG = {
  subject: "subj-bob",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const,
};
const SESSION_MALLORY_OTHER_PROJ = {
  subject: "subj-mallory",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const,
};
const SESSION_MCP = {
  subject: MCP_CLIENT_SUBJECT,
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const,
};

const seedPrincipals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* ProjectRolePort;
  yield* runRolesMigrations();
  yield* runFactoryIdeationMigrations();

  yield* sql`
    INSERT INTO factory_project_principals (actor_id, subject, display_name, global_operator, updated_at_ms)
    VALUES
      ('pm-alice', 'subj-alice', 'PM Alice', 0, 1000),
      ('pm-eve', 'subj-eve', 'PM Eve', 0, 1000),
      ('eng-bob', 'subj-bob', 'Eng Bob', 0, 1000),
      ('pm-mallory', 'subj-mallory', 'PM Mallory', 0, 1000)
  `;

  yield* roles.setRole({
    projectId: PROJ_A,
    actorId: SteeringAuthorId.make("pm-alice"),
    role: "owner",
  });
  yield* roles.setRole({
    projectId: PROJ_A,
    actorId: SteeringAuthorId.make("eng-bob"),
    role: "developer",
  });
  yield* roles.setRole({
    projectId: PROJ_B,
    actorId: SteeringAuthorId.make("pm-mallory"),
    role: "owner",
  });
});

describe("IdeationRpc", () => {
  it.effect(
    "takes a visible change through owner approval, atomic freeze and revision via gateway",
    () =>
      Effect.gen(function* () {
        yield* seedPrincipals;
        yield* runFactoryEvidenceMigrations();
        yield* runFactoryMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runIntakeMigrations();
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const sql = yield* SqlClient.SqlClient;
        const rpc = yield* IdeationRuntime.IdeationRpcGateway;
        const verdicts = yield* VerdictPort;
        const requestId = FactoryRequestId.make("root:pm");
        const start = {
          requestId,
          projectId: PROJ_A,
          brief: "Add a checkout banner",
          platform: "ios" as const,
        };
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY,project_id TEXT,payload_json TEXT,deleted_at TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${requestId}, ${PROJ_A}, ${JSON.stringify({ lineage: { rootThreadId: requestId } })},NULL)`;
        const refused = yield* Effect.flip(
          rpc.startSession({ ...start, requestId: "unknown-root" }, SESSION_ALICE),
        );
        assert.strictEqual(refused.reason, "not_permitted");
        const roles = yield* ProjectRolePort;
        yield* roles.setRole({
          projectId: PROJ_A,
          actorId: SteeringAuthorId.make("pm-mallory"),
          role: "owner",
        });
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.startSession({ projectId: PROJ_B, requestId }, SESSION_MALLORY_OTHER_PROJ),
          )).reason,
          "not_permitted",
        );
        assert.strictEqual(
          (yield* Effect.flip(rpc.startSession({ ...start, brief: " " }, SESSION_ALICE))).reason,
          "invalid_input",
        );
        assert.strictEqual((yield* roles.getProjectForRequest(requestId))._tag, "None");
        const { session } = yield* rpc.startSession(start, SESSION_ALICE);
        const { sessionId } = session;
        assert.strictEqual(session.questions.length, 1);
        const questionId = session.questions[0]!.questionId;
        assert.strictEqual(
          (yield* rpc.getSession({ requestId }, SESSION_ALICE)).session.questions[0]?.status,
          "open",
        );
        for (const denied of [
          rpc.getSession({ requestId }, SESSION_MALLORY_OTHER_PROJ).pipe(Effect.asVoid),
          rpc.getSession({ sessionId, requestId: "different" }, SESSION_ALICE).pipe(Effect.asVoid),
          rpc.setYeet({ sessionId, enabled: true }, SESSION_MALLORY_OTHER_PROJ).pipe(Effect.asVoid),
          rpc
            .submitAnswers(
              { sessionId, answers: [{ questionId, answerText: "Wrong" }] },
              SESSION_MALLORY_OTHER_PROJ,
            )
            .pipe(Effect.asVoid),
        ]) {
          assert.strictEqual((yield* Effect.flip(denied)).reason, "not_permitted");
        }
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='deleted'`;
        assert.strictEqual(
          (yield* Effect.flip(rpc.getSession({ sessionId }, SESSION_ALICE))).reason,
          "not_permitted",
        );
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=NULL`;
        const draft = Effect.fn("draft")(function* (id: string, answerText: string) {
          const answer = { sessionId, answers: [{ questionId: id, answerText }] };
          const { session: discussed } = yield* rpc.submitAnswers(answer, SESSION_ALICE);
          assert.strictEqual(discussed.stage, "discuss");
          assert.deepStrictEqual(
            (yield* rpc.submitAnswers(answer, SESSION_ALICE)).session,
            discussed,
          );
          const stale = yield* Effect.flip(
            rpc.submitAnswers(
              { sessionId, answers: [{ questionId: id, answerText: "Overwrite" }] },
              SESSION_ALICE,
            ),
          );
          assert.strictEqual(stale.reason, "stale_version");
          assert.strictEqual(
            (yield* Effect.flip(
              rpc.overrideAnswer(
                { sessionId, questionId: id, answerText: "Overwrite" },
                SESSION_ALICE,
              ),
            )).reason,
            "invalid_state",
          );
          const { session: drafted } = yield* rpc.acceptVersion(
            {
              sessionId,
              stage: "discuss",
              versionNumber: discussed.currentVersion,
            },
            SESSION_ALICE,
          );
          assert.strictEqual(drafted.stage, "draft");
          assert.strictEqual(
            (yield* Effect.flip(rpc.submitAnswers(answer, SESSION_ALICE))).reason,
            "stale_version",
          );
          return { sessionId, selectedDraftIds: ["change"], versionNumber: drafted.currentVersion };
        });
        const initial = yield* draft(questionId, "Checkout banner");
        const corr = yield* ledger.createCorrelation({ projectId: PROJ_A, requestId });
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(rpc.approveDrafts(initial, SESSION_BOB_ENG))),
        );
        yield* sql`CREATE TRIGGER refuse_freeze BEFORE INSERT ON factory_evidence_criteria BEGIN SELECT RAISE(ABORT, 'unavailable'); END`;
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(rpc.approveDrafts(initial, SESSION_ALICE))),
        );
        const unfrozen = (yield* rpc.getSession({ sessionId }, SESSION_ALICE)).session;
        assert.strictEqual(unfrozen.stage, "draft");
        // A failed criteria write leaves nothing a Queue click could start (M1 exit).
        const queue = yield* Effect.flip(
          readManualApproval(sql, PROJ_A, requestId, unfrozen.ownerActorId),
        );
        assert.match(queue.message, /Approve the current specification/);
        yield* sql`DROP TRIGGER refuse_freeze`;
        const { session: ready } = yield* rpc.approveDrafts(initial, SESSION_ALICE);
        assert.strictEqual(ready.stage, "ready_for_build");
        yield* readManualApproval(sql, PROJ_A, requestId, unfrozen.ownerActorId);
        // Accepting and approving start nothing and charge nothing. Only Queue may submit work.
        const runnable = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master
          WHERE type='table' AND name IN ('factory_work_items','factory_intake_outbox',
            'factory_workflow_starter_runs','factory_dispatch_outbox','factory_attempts',
            'factory_org_budget_events')`;
        assert.isAtLeast(runnable.length, 4);
        for (const { name } of runnable)
          assert.deepStrictEqual(
            yield* sql.unsafe<{ readonly n: number }>(`SELECT count(*) AS n FROM ${name}`),
            [{ n: 0 }],
            name,
          );
        const [first] = yield* verdicts.listCriteria(requestId);
        assert.strictEqual(first!.platform, "ios");
        assert.strictEqual(first!.expectationText, 'Displays "Checkout banner"');
        assert.deepStrictEqual(first!.scopeStepIds, [FactoryStepId.make("build")]);
        const correction = {
          ...start,
          brief: "Update checkout copy",
          reviseFrom: ready.frozenCriteriaSha256!,
        };
        const { session: revised } = yield* rpc.startSession(correction, SESSION_ALICE);
        assert.strictEqual(revised.frozenCriteria, null);
        assert.strictEqual(revised.intentRevision, 1);
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(rpc.startSession(correction, SESSION_ALICE))),
        );
        const second = yield* draft(
          revised.questions.find((q) => q.status === "open")!.questionId,
          "Secure checkout",
        );
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(rpc.approveDrafts(initial, SESSION_ALICE))),
        );
        const { session: accepted } = yield* rpc.approveDrafts(second, SESSION_ALICE);
        assert.strictEqual(accepted.stage, "ready_for_build");
        assert.notStrictEqual(ready.frozenCriteriaSha256, accepted.frozenCriteriaSha256);
        const all = yield* verdicts.listCriteria(requestId);
        assert.strictEqual(all.length, 2);
        assert.strictEqual(all[1]!.expectationText, 'Displays "Secure checkout"');
        assert.strictEqual(all[1]!.intentRevision, 1);
        yield* recordShot("art:2", requestId, all[1]!.criterionId, 1, "build:2");
        const { annotation } = yield* rpc.submitScreenshotAnnotations(
          {
            projectId: PROJ_A,
            requestId,
            artifactId: "art:2",
            artifactSha256: SHA_ART,
            headSha: "abc123",
            buildId: "build:2",
            criterionId: all[1]!.criterionId,
            intentRevision: 1,
            submissionId: "feedback:2",
            marks: [{ n: 1, kind: "pin", x: 0.1, y: 0.2, comment: "Improve contrast" }],
          },
          SESSION_ALICE,
        );
        const { session: feedback } = yield* rpc.startSession(
          {
            ...start,
            brief: "Improve checkout contrast",
            reviseFrom: annotation.annotationId,
          },
          SESSION_ALICE,
        );
        assert.strictEqual(feedback.intentRevision, 2);
        const third = yield* draft(
          feedback.questions.find((q) => q.status === "open")!.questionId,
          "Secure checkout",
        );
        const { session: final } = yield* rpc.approveDrafts(third, SESSION_ALICE);
        assert.strictEqual(final.intentRevision, 2);
        assert.isFalse(final.annotations[0]!.historical);
        assert.strictEqual(
          yield* coordinator.currentIntentRevision(requestId),
          final.intentRevision,
        );
        const refreshed = yield* ledger.getCorrelationByRequest(requestId);
        assert.strictEqual(refreshed._tag, "Some");
        if (refreshed._tag === "Some") {
          assert.strictEqual(refreshed.value.correlationId, corr.correlationId);
          assert.strictEqual(refreshed.value.intentRevision, final.intentRevision);
          assert.strictEqual(refreshed.value.criteriaHash, final.frozenCriteriaSha256);
        }
        // Through the gateway, the criterion the PM saw reaches the engine and freezes in one step.
        const { session: fourth } = yield* rpc.startSession(
          { ...start, brief: "Show store hours", reviseFrom: final.frozenCriteriaSha256! },
          SESSION_ALICE,
        );
        const { session: answered } = yield* rpc.submitAnswers(
          {
            sessionId,
            answers: [
              {
                questionId: fourth.questions.find((q) => q.status === "open")!.questionId,
                answerText: "Open 9 to 5",
              },
            ],
          },
          SESSION_ALICE,
        );
        const { session: frozen } = yield* rpc.acceptVersion(
          {
            sessionId,
            stage: "discuss",
            versionNumber: answered.currentVersion,
            shownCriterion: {
              platform: "ios",
              title: "Show store hours",
              expectedObservations: ['Displays "Open 9 to 5"'],
            },
          },
          SESSION_ALICE,
        );
        assert.strictEqual(frozen.stage, "ready_for_build");
      }).pipe(
        Effect.provide(
          IdeationRuntime.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                screenshots,
                ProjectRoleStore.layer,
                FactoryCoordinator.layer,
                ExecutionLedgerStore.layerWith({ checkBuilds: false }),
                VerdictStore.layer.pipe(Layer.provide(SteeringIdentity.layer)),
              ),
            ),
            Layer.provideMerge(baseLayer),
          ),
        ),
      ),
  );
  it.effect(
    "tells the author before any brief that a chat created while Factory was stopped can never be queued",
    () =>
      Effect.gen(function* () {
        yield* seedPrincipals;
        yield* runFactoryMigrations();
        yield* runFactorySteeringMigrations();
        const sql = yield* SqlClient.SqlClient;
        const rpc = yield* IdeationRuntime.IdeationRpcGateway;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY,project_id TEXT,payload_json TEXT,deleted_at TEXT)`;
        for (const root of ["root:stopped", "root:fresh", "root:open"])
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${root}, ${PROJ_A}, ${JSON.stringify({ lineage: { rootThreadId: root } })},NULL)`;
        const setMode = (mode: string, previous: string) =>
          sql`INSERT INTO factory_steering_control_changes (mode, previous_mode, set_by, role, set_at, reason)
            VALUES (${mode}, ${previous}, 'pm-alice', 'owner', '2026-12-12T00:00:00.000Z', 'Release freeze')`;
        // A normal chat while Factory is open is just a request with no brief yet.
        assert.strictEqual(
          (yield* Effect.flip(rpc.getSession({ requestId: "root:open" }, SESSION_ALICE))).reason,
          "not_found",
        );
        yield* setMode("freeze", "open");
        yield* sql`INSERT INTO factory_stock_threads (thread_id, refused_at) VALUES ('root:stopped', '2026-12-12T00:00:01.000Z')`;
        const start = {
          requestId: "root:stopped",
          projectId: PROJ_A,
          brief: "Add a banner",
          platform: "web" as const,
        };
        for (const refusal of [
          yield* Effect.flip(rpc.getSession({ requestId: "root:stopped" }, SESSION_ALICE)),
          yield* Effect.flip(rpc.startSession(start, SESSION_ALICE)),
          // The ingestor has not recorded a brand-new chat yet, but will refuse it while stopped.
          yield* Effect.flip(rpc.getSession({ requestId: "root:fresh" }, SESSION_ALICE)),
        ]) {
          assert.strictEqual(refusal.reason, "invalid_state");
          assert.deepStrictEqual(refusal.stoppedChat, { mode: "freeze", setBy: "PM Alice" });
        }
        // Nothing was started, and another project's member learns nothing about the stop.
        const outsider = yield* Effect.flip(
          rpc.getSession({ requestId: "root:stopped" }, SESSION_MALLORY_OTHER_PROJ),
        );
        assert.strictEqual(outsider.reason, "not_found");
        assert.strictEqual(outsider.stoppedChat, undefined);
        // After a lift the chat stays excluded; only a new request can be queued.
        yield* setMode("open", "freeze");
        const lifted = yield* Effect.flip(
          rpc.getSession({ requestId: "root:stopped" }, SESSION_ALICE),
        );
        assert.deepStrictEqual(lifted.stoppedChat, { mode: "open", setBy: null });
        assert.strictEqual(
          (yield* Effect.flip(rpc.getSession({ requestId: "root:fresh" }, SESSION_ALICE))).reason,
          "not_found",
        );
      }).pipe(
        Effect.provide(
          IdeationRuntime.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                screenshots,
                ProjectRoleStore.layer,
                FactoryCoordinator.layer,
                ExecutionLedgerStore.layerWith({ checkBuilds: false }),
                VerdictStore.layer.pipe(Layer.provide(SteeringIdentity.layer)),
              ),
            ),
            Layer.provideMerge(baseLayer),
          ),
        ),
      ),
  );
  it.effect(
    "enforces project-role authorization across all ideation RPC handlers and isolates projects",
    () =>
      Effect.gen(function* () {
        yield* seedPrincipals;
        const rpc = yield* IdeationRpc;
        const engine = yield* IdeationEngine;
        const yoloYeet = yield* YoloYeetModeService;

        assert.strictEqual(FACTORY_IDEATION_WS_METHODS.setYolo, "factory.ideation.setYolo");

        // MCP tokens are strictly rejected
        const mcpExit = yield* Effect.exit(
          rpc.startSession(
            { projectId: PROJ_A, requestId: "req:1", sessionId: "sess:1" },
            SESSION_MCP,
          ),
        );
        assert.isTrue(Exit.isFailure(mcpExit));

        // Cross-project PM Mallory cannot start a session on Project A
        const malloryStartExit = yield* Effect.exit(
          rpc.startSession(
            { projectId: PROJ_A, requestId: "req:1", sessionId: "sess:1" },
            SESSION_MALLORY_OTHER_PROJ,
          ),
        );
        assert.isTrue(Exit.isFailure(malloryStartExit));

        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY,project_id TEXT,payload_json TEXT,deleted_at TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('req:1', ${PROJ_A}, ${JSON.stringify({ lineage: { rootThreadId: "req:1" } })},NULL)`;
        // Owner Alice starts session on Project A
        const { session } = yield* rpc.startSession(
          { projectId: PROJ_A, requestId: "req:1", sessionId: "sess:1", nowMs: 1000 },
          SESSION_ALICE,
        );
        assert.strictEqual(session.ownerActorId, "pm-alice");

        // Mallory cannot read Project A's session
        const malloryReadExit = yield* Effect.exit(
          rpc.getSession({ sessionId: "sess:1" }, SESSION_MALLORY_OTHER_PROJ),
        );
        assert.isTrue(Exit.isFailure(malloryReadExit));

        // Alice reads session cleanly
        const readRes = yield* rpc.getSession({ requestId: "req:1" }, SESSION_ALICE);
        assert.strictEqual(readRes.session.sessionId, "sess:1");

        yield* engine.recordRoundOutput({
          sessionId: "sess:1",
          stage: "discuss",
          content: { understanding: "Quick filter" },
          questions: [
            { questionId: "i3", text: "Where?", audience: "product" },
            { questionId: "i4", text: "Which cache?", audience: "engineer", ownerDecides: false },
            {
              questionId: "i1",
              text: "Show clear button?",
              audience: "product",
              recommended: "Yes",
            },
            {
              questionId: "i2",
              text: "Debounce ms?",
              audience: "engineer",
              ownerDecides: false,
              recommended: "200ms",
            },
          ],
          nowMs: 1100,
        });

        const roles = yield* ProjectRolePort;
        yield* roles.setRole({
          projectId: PROJ_A,
          actorId: SteeringAuthorId.make("pm-eve"),
          role: "pm",
        });
        const peer = { subject: "subj-eve", scopes: SESSION_ALICE.scopes };
        assert.strictEqual(
          (yield* rpc.getSession({ sessionId: "sess:1" }, peer)).session.sessionId,
          "sess:1",
        );
        const peerAnswer = yield* Effect.flip(
          rpc.submitAnswers(
            { sessionId: "sess:1", answers: [{ questionId: "i2", answerText: "100ms" }] },
            peer,
          ),
        );
        assert.strictEqual(peerAnswer.reason, "not_permitted");

        const duplicate = yield* Effect.flip(
          rpc.submitAnswers(
            {
              sessionId: "sess:1",
              answers: [
                { questionId: "i2", answerText: "first" },
                { questionId: "I02", answerText: "second" },
              ],
            },
            SESSION_ALICE,
          ),
        );
        assert.strictEqual(duplicate.reason, "stale_version");
        assert.isTrue(
          (yield* engine.getSession("sess:1")).questions.every((q) => q.status === "open"),
        );
        const technical = yield* rpc.submitAnswers(
          { sessionId: "sess:1", answers: [{ questionId: "i4", answerText: "In memory" }] },
          SESSION_BOB_ENG,
        );
        assert.strictEqual(
          technical.session.questions.find((q) => q.questionId === "i4")?.answeredBy,
          "eng-bob",
        );
        const partial = yield* rpc.submitAnswers(
          { sessionId: "sess:1", answers: [{ questionId: "i3", answerText: "Home" }] },
          SESSION_ALICE,
        );
        assert.deepStrictEqual(
          partial.session.questions
            .filter((q) => q.status === "open")
            .map((q) => q.questionId)
            .sort(),
          ["i1", "i2"],
        );
        const resumed = yield* rpc.getSession({ requestId: "req:1" }, SESSION_ALICE);
        assert.strictEqual(
          resumed.session.questions.find((q) => q.questionId === "i3")?.answeredBy,
          "pm-alice",
        );
        const yoloRes = yield* rpc.setYolo(
          { sessionId: "sess:1", enabled: true, nowMs: 1200 },
          SESSION_BOB_ENG,
        );
        assert.isTrue(yoloRes.mode.yoloEnabled);
        const yeetRes = yield* rpc.setYeet(
          { sessionId: "sess:1", enabled: true, nowMs: 1250 },
          SESSION_ALICE,
        );
        assert.isTrue(yeetRes.mode.yeetEnabled);

        yield* yoloYeet.applyYoloYeetAutoAnswers("sess:1", 1300);

        // Engineer Bob can override YOLO technical answer i2, but CANNOT override YEET product answer i1!
        const bobOverrideI2 = yield* rpc.overrideAnswer(
          { sessionId: "sess:1", questionId: "i2", answerText: "300ms", nowMs: 1400 },
          SESSION_BOB_ENG,
        );
        assert.strictEqual(bobOverrideI2.override.answerText, "300ms");

        const bobOverrideI1Exit = yield* Effect.exit(
          rpc.overrideAnswer(
            { sessionId: "sess:1", questionId: "i1", answerText: "No", nowMs: 1450 },
            SESSION_BOB_ENG,
          ),
        );
        assert.isTrue(Exit.isFailure(bobOverrideI1Exit));

        // Owner Alice CAN override YEET answer i1
        const aliceOverrideI1 = yield* rpc.overrideAnswer(
          { sessionId: "sess:1", questionId: "i1", answerText: "Only when non-empty", nowMs: 1500 },
          SESSION_ALICE,
        );
        assert.strictEqual(aliceOverrideI1.override.answerText, "Only when non-empty");

        // Record clean round 2 with Short Path offer -> Alice selects Short Path
        yield* engine.recordRoundOutput({
          sessionId: "sess:1",
          stage: "discuss",
          content: { understanding: "Quick filter v2" },
          shortPathOffer: { offer: true, reason: "Single component" },
          nowMs: 1600,
        });

        // Bob cannot select Short Path
        const bobShortExit = yield* Effect.exit(
          rpc.selectShortPath(
            { sessionId: "sess:1", offeredVersion: 2, nowMs: 1650 },
            SESSION_BOB_ENG,
          ),
        );
        assert.isTrue(Exit.isFailure(bobShortExit));

        // Alice selects Short Path -> moves to draft
        const afterShort = yield* rpc.selectShortPath(
          { sessionId: "sess:1", offeredVersion: 2, nowMs: 1700 },
          SESSION_ALICE,
        );
        assert.strictEqual(afterShort.session.stage, "draft");
        const retryShort = (offeredVersion: number, caller = SESSION_ALICE) =>
          rpc.selectShortPath({ sessionId: "sess:1", offeredVersion, nowMs: 1750 }, caller);
        assert.deepStrictEqual(yield* retryShort(2), afterShort);
        assert.isTrue(yield* Effect.isFailure(retryShort(1)));
        assert.isTrue(yield* Effect.isFailure(retryShort(2, SESSION_BOB_ENG)));

        // Draft -> approveDrafts
        yield* engine.recordRoundOutput({
          sessionId: "sess:1",
          stage: "draft",
          content: { drafts: [{ id: "d1", title: "Quick filter" }] },
          nowMs: 1800,
        });
        assert.isTrue(yield* Effect.isFailure(retryShort(2)));
        const approved = yield* rpc.approveDrafts(
          { sessionId: "sess:1", versionNumber: 1, selectedDraftIds: ["d1"], nowMs: 1900 },
          SESSION_ALICE,
        );
        assert.strictEqual(approved.session.stage, "spec_review");

        // Submit & list screenshot annotations (authorized for Alice, denied for Mallory!)
        const currentSess = yield* engine.getSession("sess:1");
        const shot = yield* recordShot(
          "art:1",
          "req:1",
          "crit:1",
          currentSess.intentRevision,
          "build:1",
        );
        const feedback = {
          projectId: PROJ_A,
          requestId: "req:1",
          artifactId: "art:1",
          artifactSha256: SHA_ART,
          headSha: "abc123",
          buildId: "build:1",
          criterionId: "crit:1",
          intentRevision: currentSess.intentRevision,
          submissionId: "sub:rpc-1",
          marks: [{ n: 1, kind: "pin" as const, x: 0.4, y: 0.6, comment: "Align label" }],
          nowMs: 2000,
        };
        assert.strictEqual(
          (yield* Effect.flip(rpc.submitScreenshotAnnotations(feedback, SESSION_BOB_ENG))).reason,
          "stale_version",
        );
        const { annotation } = yield* rpc.submitScreenshotAnnotations(feedback, SESSION_ALICE);
        assert.strictEqual(annotation.authorId, "pm-alice");
        const artifacts = yield* ArtifactStorePort;
        yield* artifacts.invalidateForSteps({
          requestId: shot.requestId,
          stepIds: [shot.stepId],
          commandId: CommandId.make("retire-shot"),
        });
        const replay = yield* rpc.submitScreenshotAnnotations(feedback, SESSION_ALICE);
        assert.strictEqual(replay.annotation.annotationId, annotation.annotationId);

        const listed = yield* rpc.listScreenshotAnnotations(
          { projectId: PROJ_A, requestId: "req:1" },
          SESSION_ALICE,
        );
        assert.strictEqual(listed.annotations.length, 1);

        const malloryListExit = yield* Effect.exit(
          rpc.listScreenshotAnnotations(
            { projectId: PROJ_A, requestId: "req:1" },
            SESSION_MALLORY_OTHER_PROJ,
          ),
        );
        assert.isTrue(Exit.isFailure(malloryListExit));
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("still opens a request that agent planning rounds wrote to, and lets it go on", () =>
    Effect.gen(function* () {
      yield* seedPrincipals;
      const rpc = yield* IdeationRpc;
      const engine = yield* IdeationEngine;
      const roles = yield* ProjectRolePort;
      const sql = yield* SqlClient.SqlClient;
      const sessionId = "sess:rounds";
      yield* roles.bindRequestProject(FactoryRequestId.make("req:rounds"), PROJ_A);
      yield* engine.startSession({
        sessionId,
        projectId: PROJ_A,
        requestId: "req:rounds",
        ownerActorId: "pm-alice",
      });
      yield* sql`UPDATE factory_ideation_sessions
        SET stage = 'feasibility', current_version = 1, short_path_reason = 'Touches three services.'`;
      const report = { affectedAreas: [{ path: "src/export.ts", change: "New endpoint." }] };
      yield* sql`INSERT INTO factory_ideation_versions (
          version_id, session_id, stage, version_number, content_json, content_sha256, created_at_ms
        ) VALUES ('v1', ${sessionId}, 'feasibility', 1, ${JSON.stringify(report)}, ${SHA_ART}, 1)`;
      yield* sql`INSERT INTO factory_ideation_questions (
          question_id, session_id, stage, text, audience, owner_decides, created_at_ms, updated_at_ms
        ) VALUES ('round-0123456789-1', ${sessionId}, 'feasibility', 'Is the replica safe?',
          'engineer', 0, 1, 1)`;
      for (const status of ["running", "recorded", "escalated", "malformed", "failed"])
        yield* sql`INSERT INTO factory_ideation_rounds (
            session_id, round_key, stage, node_id, status, brief, prompt, turns_used, cost_usd,
            created_at_ms, updated_at_ms
          ) VALUES (${sessionId}, ${status}, 'feasibility', 'feasibility', ${status},
            'Export orders.', 'Refine this.', 1, 0.2, 1, 1)`;

      const { session } = yield* rpc.getSession({ requestId: "req:rounds" }, SESSION_ALICE);
      assert.strictEqual(session.stage, "feasibility");
      assert.strictEqual(session.shortPathReason, "Touches three services.");
      assert.deepStrictEqual(
        session.versions.map((version) => version.content),
        [report],
      );
      assert.deepStrictEqual(
        session.questions.map((question) => [question.text, question.audience, question.status]),
        [["Is the replica safe?", "engineer", "open"]],
      );

      const answered = yield* rpc.submitAnswers(
        { sessionId, answers: [{ questionId: "round-0123456789-1", answerText: "Yes" }] },
        SESSION_BOB_ENG,
      );
      assert.strictEqual(answered.session.questions[0]?.answeredBy, "eng-bob");
      const accepted = yield* rpc.acceptVersion(
        { sessionId, stage: "feasibility", versionNumber: 1 },
        SESSION_ALICE,
      );
      assert.strictEqual(accepted.session.stage, "plan");
      const [rounds] = yield* sql<{ readonly n: number }>`
        SELECT COUNT(*) AS n FROM factory_ideation_rounds`;
      assert.strictEqual(rounds?.n, 5);
    }).pipe(Effect.provide(testLayer)),
  );
});

const roleAwareLayer = IdeationRpcLayer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(ArtifactStore.layerWithRoles, IdeationEngineLayer, YoloYeetLayer),
  ),
  Layer.provideMerge(ProjectRoleStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-annotate-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

const SESSION_EVE = {
  subject: "subj-eve",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const,
};

// Alice owns the project, Eve is a PM and Bob a developer: all three may steer and read the
// request, but only Alice and Eve are listed on the screenshot.
const seedRestrictedShot = Effect.gen(function* () {
  yield* seedPrincipals;
  yield* runFactoryEvidenceMigrations();
  const roles = yield* ProjectRolePort;
  const engine = yield* IdeationEngine;
  const artifacts = yield* ArtifactStorePort;
  yield* roles.setRole({ projectId: PROJ_A, actorId: SteeringAuthorId.make("pm-eve"), role: "pm" });
  yield* roles.bindRequestProject(FactoryRequestId.make("req:shot"), PROJ_A);
  const session = yield* engine.startSession({
    sessionId: "sess:shot",
    projectId: PROJ_A,
    requestId: "req:shot",
    ownerActorId: "pm-alice",
  });
  yield* artifacts.record({
    artifactId: ArtifactId.make("art:restricted"),
    requestId: FactoryRequestId.make("req:shot"),
    runId: FactoryRunId.make("build-run"),
    stepId: FactoryStepId.make("build"),
    kind: "screenshot",
    mimeType: "image/png",
    bytes: new TextEncoder().encode("screenshot"),
    binding: {
      contentSha256: SHA_ART,
      attemptId: FactoryAttemptId.make("build-attempt"),
      headRevision: TrimmedNonEmptyString.make("abc123"),
      buildId: TrimmedNonEmptyString.make("build:1"),
      criterionId: CriterionId.make("crit:1"),
      intentRevision: FactoryIntentRevision.make(session.intentRevision),
      toolCallId: TrimmedNonEmptyString.make("capture"),
      viewers: [SteeringAuthorId.make("pm-alice"), SteeringAuthorId.make("pm-eve")],
    },
  });
  return {
    projectId: PROJ_A,
    requestId: "req:shot",
    artifactId: "art:restricted",
    artifactSha256: SHA_ART,
    headSha: "abc123",
    buildId: "build:1",
    criterionId: "crit:1",
    intentRevision: session.intentRevision,
    marks: [{ n: 1, kind: "pin" as const, x: 0.5, y: 0.5, comment: "Label is clipped" }],
  };
});

describe("IdeationRpc screenshot annotations with the role-aware artifact store", () => {
  it.effect(
    "refuses a member left out of a restricted screenshot exactly like an unknown one; a listed viewer annotates",
    () =>
      Effect.gen(function* () {
        const rpc = yield* IdeationRpc;
        const feedback = yield* seedRestrictedShot;
        const excluded = yield* Effect.flip(
          rpc.submitScreenshotAnnotations(
            { ...feedback, submissionId: "sub:bob" },
            SESSION_BOB_ENG,
          ),
        );
        const unknown = yield* Effect.flip(
          rpc.submitScreenshotAnnotations(
            { ...feedback, artifactId: "art:missing", submissionId: "sub:bob-2" },
            SESSION_BOB_ENG,
          ),
        );
        assert.strictEqual(excluded.reason, unknown.reason);
        assert.strictEqual(excluded.message, unknown.message);
        assert.lengthOf(
          (yield* rpc.listScreenshotAnnotations(feedback, SESSION_ALICE)).annotations,
          0,
        );

        const { annotation } = yield* rpc.submitScreenshotAnnotations(
          { ...feedback, submissionId: "sub:eve" },
          SESSION_EVE,
        );
        assert.strictEqual(annotation.authorId, "pm-eve");
        // Reusing Eve's submission id tells Bob nothing an unknown screenshot would not.
        const reused = yield* Effect.flip(
          rpc.submitScreenshotAnnotations(
            { ...feedback, submissionId: "sub:eve" },
            SESSION_BOB_ENG,
          ),
        );
        assert.strictEqual(reused.reason, unknown.reason);
        assert.strictEqual(reused.message, unknown.message);
        assert.lengthOf(
          (yield* rpc.listScreenshotAnnotations(feedback, SESSION_ALICE)).annotations,
          1,
        );
      }).pipe(Effect.provide(roleAwareLayer)),
  );

  it.effect("does not show a restricted screenshot's marks to a member left out of it", () =>
    Effect.gen(function* () {
      const rpc = yield* IdeationRpc;
      const feedback = yield* seedRestrictedShot;
      yield* rpc.submitScreenshotAnnotations({ ...feedback, submissionId: "sub:eve" }, SESSION_EVE);
      assert.lengthOf(
        (yield* rpc.listScreenshotAnnotations(feedback, SESSION_ALICE)).annotations,
        1,
      );
      const sessionForAlice = yield* rpc.getSession({ requestId: "req:shot" }, SESSION_ALICE);
      assert.lengthOf(sessionForAlice.session.annotations, 1);

      const sessionForBob = yield* rpc.getSession({ requestId: "req:shot" }, SESSION_BOB_ENG);
      assert.lengthOf(sessionForBob.session.annotations, 0);
      const listedForBob = yield* rpc.listScreenshotAnnotations(feedback, SESSION_BOB_ENG);
      assert.lengthOf(listedForBob.annotations, 0);

      // The request's owner is no exception.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_ideation_sessions SET owner_actor_id = 'eng-bob'`;
      const sessionForOwner = yield* rpc.getSession({ requestId: "req:shot" }, SESSION_BOB_ENG);
      assert.strictEqual(sessionForOwner.session.ownerActorId, "eng-bob");
      assert.lengthOf(sessionForOwner.session.annotations, 0);
    }).pipe(Effect.provide(roleAwareLayer)),
  );
});
