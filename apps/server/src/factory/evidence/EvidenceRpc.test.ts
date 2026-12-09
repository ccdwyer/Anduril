// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 digests in tests.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CriterionId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  SteeringAuthorId,
  SteeringCommandId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import { ArtifactStorePort } from "../b2/ports/ArtifactStorePort.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import * as ArtifactStore from "./artifacts/ArtifactStore.ts";
import { runFactoryEvidenceMigrations } from "./EvidenceMigrations.ts";
import * as EvidenceRpc from "./EvidenceRpc.ts";
import * as VerdictStore from "./verdicts/VerdictStore.ts";

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:ev-rpc");
const RUN_ID = FactoryRunId.make("run:1");
const STEP_A = FactoryStepId.make("step:a");
const ATTEMPT_1 = FactoryAttemptId.make("att:1");
const OWNER = SteeringAuthorId.make("environment-owner");
const REV_0 = FactoryIntentRevision.make(0);

const testLayer = EvidenceRpc.layer.pipe(
  Layer.provideMerge(VerdictStore.layer),
  Layer.provideMerge(ArtifactStore.layer),
  Layer.provideMerge(SteeringDecisions.layer),
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(
    FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ev-rpc-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "serves listArtifacts, getArtifact, getRunReport, and owner-gated grantException with SteeringDecisions",
  () =>
    Effect.gen(function* () {
      const artifacts = yield* ArtifactStorePort;
      const verdicts = yield* VerdictPort;
      const decisions = yield* SteeringDecisions.SteeringDecisions;
      const rpc = yield* EvidenceRpc.EvidenceRpc;

      const ownerSession = {
        subject: "user:owner",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };

      const crit1 = CriterionId.make("crit:1");
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: REV_0,
        criteria: [
          {
            criterionId: crit1,
            requestId: REQUEST_ID,
            intentRevision: REV_0,
            platform: "web",
            title: TrimmedNonEmptyString.make("Renders landing page"),
            expectationText: TrimmedNonEmptyString.make("Landing page renders hero"),
            textSha256: sha256(new TextEncoder().encode("Landing page renders hero")),
            scopeStepIds: [STEP_A],
            createdAtMs: 1_700_000_000_000,
          },
        ],
      });

      const bytes = new TextEncoder().encode("hero-png");
      const art = yield* artifacts.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        kind: "screenshot",
        mimeType: "image/png",
        binding: {
          buildId: TrimmedNonEmptyString.make("b1"),
          headRevision: TrimmedNonEmptyString.make("h1"),
          attemptId: ATTEMPT_1,
          criterionId: crit1,
          toolCallId: TrimmedNonEmptyString.make("tool:1"),
          contentSha256: sha256(bytes),
          intentRevision: REV_0,
          viewers: [OWNER],
        },
        bytes,
      });

      const listed = yield* rpc.listArtifacts({ requestId: REQUEST_ID }, ownerSession);
      assert.strictEqual(listed.artifacts.length, 1);

      const got = yield* rpc.getArtifact({ artifactId: art.artifactId }, ownerSession);
      assert.strictEqual(got.artifact.artifactId, art.artifactId);
      assert.strictEqual(
        got.contentPath,
        `/api/factory/evidence/${encodeURIComponent(art.artifactId)}/content`,
      );

      const deniedList = yield* Effect.flip(
        rpc.listArtifacts({ requestId: REQUEST_ID }, mcpSession),
      );
      assert.strictEqual(deniedList.reason, "not_permitted");

      // Non-owner session cannot grant exception.
      const deniedWaive = yield* Effect.flip(
        rpc.grantException(
          {
            commandId: SteeringCommandId.make("cmd:waive-mcp"),
            requestId: REQUEST_ID,
            runId: RUN_ID,
            criterionId: crit1,
            rationale: "Not allowed",
            alternativesConsidered: [],
          },
          mcpSession,
        ),
      );
      assert.strictEqual(deniedWaive.reason, "owner_required");

      // Owner grants exception -> creates SteeringDecision record and accepts the run.
      const waived = yield* rpc.grantException(
        {
          commandId: SteeringCommandId.make("cmd:waive-owner"),
          requestId: REQUEST_ID,
          runId: RUN_ID,
          criterionId: crit1,
          rationale: "Verified manually on staging",
          alternativesConsidered: ["Re-run CI"],
        },
        ownerSession,
      );
      assert.strictEqual(waived.verdict.verdict, "exception");
      assert.strictEqual(waived.waiver.grantedBy, OWNER);

      const decisionList = yield* decisions.listForRequest(REQUEST_ID);
      assert.strictEqual(decisionList.length, 1);
      assert.strictEqual(decisionList[0]?.decisionId, waived.waiver.decisionId);
      assert.isTrue(decisionList[0]?.approvalValid);

      const report = yield* rpc.getRunReport(
        { requestId: REQUEST_ID, runId: RUN_ID },
        ownerSession,
      );
      assert.isTrue(report.acceptance.accepted);
      assert.strictEqual(report.accounting.excepted, 1);
    }).pipe(Effect.provide(testLayer)),
);
