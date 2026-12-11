import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ProjectId,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import { IdeationEngine, layer as IdeationEngineLayer } from "./IdeationEngine.ts";
import { runFactoryIdeationMigrations } from "./IdeationMigrations.ts";
import {
  FACTORY_IDEATION_WS_METHODS,
  IdeationRpc,
  layer as IdeationRpcLayer,
} from "./IdeationRpc.ts";
import { YoloYeetModeService, layer as YoloYeetLayer } from "./YoloYeetModeService.ts";

const baseLayer = NodeSqliteClient.layer({ filename: ":memory:" });
const servicesLayer = Layer.mergeAll(
  ProjectRoleStore.layer,
  IdeationEngineLayer,
  YoloYeetLayer,
).pipe(Layer.provideMerge(baseLayer));
const testLayer = IdeationRpcLayer.pipe(Layer.provideMerge(servicesLayer));

const PROJ_A = ProjectId.make("proj:alpha");
const PROJ_B = ProjectId.make("proj:beta");
const SHA_ART = "d".repeat(64);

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

        // Record round with 1 engineer question + 1 product question, toggle YOLO & YEET
        yield* engine.recordRoundOutput({
          sessionId: "sess:1",
          stage: "discuss",
          content: { understanding: "Quick filter" },
          questions: [
            {
              questionId: "i1",
              text: "Show clear button?",
              audience: "product",
              recommended: "Yes",
            },
            { questionId: "i2", text: "Debounce ms?", audience: "engineer", recommended: "200ms" },
          ],
          nowMs: 1100,
        });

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

        // Draft -> approveDrafts
        yield* engine.recordRoundOutput({
          sessionId: "sess:1",
          stage: "draft",
          content: { drafts: [{ id: "d1", title: "Quick filter" }] },
          nowMs: 1800,
        });
        const approved = yield* rpc.approveDrafts(
          { sessionId: "sess:1", versionNumber: 1, selectedDraftIds: ["d1"], nowMs: 1900 },
          SESSION_ALICE,
        );
        assert.strictEqual(approved.session.stage, "spec_review");

        // Submit & list screenshot annotations (authorized for Alice, denied for Mallory!)
        const currentSess = yield* engine.getSession("sess:1");
        const { annotation } = yield* rpc.submitScreenshotAnnotations(
          {
            projectId: PROJ_A,
            requestId: "req:1",
            artifactId: "art:1",
            artifactSha256: SHA_ART,
            headSha: "abc123",
            buildId: "build:1",
            criterionId: "crit:1",
            intentRevision: currentSess.intentRevision,
            submissionId: "sub:rpc-1",
            marks: [{ n: 1, kind: "pin", x: 0.4, y: 0.6, comment: "Align label" }],
            nowMs: 2000,
          },
          SESSION_ALICE,
        );
        assert.strictEqual(annotation.authorId, "pm-alice");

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
});
