// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 digests in tests.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  CriterionId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SteeringAuthorId,
  SteeringCommandId,
  SteeringDecisionId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { ArtifactStorePort } from "../b2/ports/ArtifactStorePort.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import { makeFakeProjectRoleStore } from "../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import * as DecisionRpc from "./decisions/DecisionRpc.ts";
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

      // S1-09: Single-call self-approval without a pre-approved decision fails closed.
      const unapprovedWaive = yield* Effect.flip(
        rpc.grantException(
          {
            commandId: SteeringCommandId.make("cmd:waive-owner"),
            requestId: REQUEST_ID,
            runId: RUN_ID,
            criterionId: crit1,
            rationale: "Verified manually on staging",
            alternativesConsidered: ["Re-run CI"],
          },
          ownerSession,
        ),
      );
      assert.strictEqual(unapprovedWaive.reason, "invalid_state");

      // Pre-open & pre-approve a deterministic commandId-derived decision bound to a real project.
      const waiverCmdId = SteeringCommandId.make("cmd:waive-owner");
      const deterministicDecisionId = SteeringDecisionId.make(`waiver:${waiverCmdId}`);
      const waiverBinding = {
        intentRevision: REV_0,
        headRevision: TrimmedNonEmptyString.make("h1"),
        build: TrimmedNonEmptyString.make("b1"),
      };
      yield* decisions.open({
        decisionId: deterministicDecisionId,
        requestId: REQUEST_ID,
        projectId: TrimmedNonEmptyString.make("proj:real-storefront"),
        stepId: STEP_A,
        sourceThreadId: ThreadId.make(REQUEST_ID),
        title: TrimmedNonEmptyString.make("Approve verification waiver"),
        owner: OWNER,
        permittedActions: ["approve", "reject"],
        scopeStepIds: [STEP_A],
        binding: waiverBinding,
        supersedes: null,
      });
      yield* decisions.decide({
        commandId: CommandId.make("cmd:approve-decision-separately"),
        decisionId: deterministicDecisionId,
        actor: OWNER,
        action: "approve",
        seenBinding: waiverBinding,
        rationale: "Verified manually on staging",
        alternativesConsidered: ["Re-run CI"],
      });

      const waived = yield* rpc.grantException(
        {
          commandId: waiverCmdId,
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
      assert.strictEqual(waived.waiver.decisionId, deterministicDecisionId);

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

it.effect("S1-09: enforces ProjectRolePort read isolation on getRunReport", () => {
  const roleStore = makeFakeProjectRoleStore();
  const projectA = ProjectId.make("proj:alpha");
  const projectB = ProjectId.make("proj:beta");
  const alice = SteeringAuthorId.make("pm:alice");
  const bob = SteeringAuthorId.make("pm:bob");
  const aliceSession = {
    subject: "user:alice",
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  };
  const bobSession = {
    subject: "user:bob",
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  };

  const roleLayer = Layer.succeed(ProjectRolePort, roleStore.service);
  const isolatedLayer = EvidenceRpc.layer.pipe(
    Layer.provideMerge(roleLayer),
    Layer.provideMerge(VerdictStore.layer),
    Layer.provideMerge(ArtifactStore.layer),
    Layer.provideMerge(SteeringDecisions.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(
      FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ev-rpc-iso-" })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeServices.layer),
  );

  return Effect.gen(function* () {
    roleStore.registerPrincipal({
      subject: "user:alice",
      actorId: alice,
      displayName: "Alice",
    });
    roleStore.registerPrincipal({
      subject: "user:bob",
      actorId: bob,
      displayName: "Bob",
    });
    yield* roleStore.service.setRole({ projectId: projectA, actorId: alice, role: "owner" });
    yield* roleStore.service.setRole({ projectId: projectB, actorId: bob, role: "owner" });
    yield* roleStore.service.bindRequestProject(REQUEST_ID, projectA);

    const rpc = yield* EvidenceRpc.EvidenceRpc;
    const denied = yield* Effect.flip(
      rpc.getRunReport({ requestId: REQUEST_ID, runId: RUN_ID }, bobSession),
    );
    assert.strictEqual(denied.reason, "not_permitted");

    const ok = yield* rpc.getRunReport({ requestId: REQUEST_ID, runId: RUN_ID }, aliceSession);
    assert.strictEqual(ok.acceptance.requestId, REQUEST_ID);
  }).pipe(Effect.provide(isolatedLayer));
});

it.effect(
  "R2-S1-05: openWaiverDecision -> DecisionRpc.decide -> grantException works end-to-end with real ProjectRolePort principals",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const projectA = ProjectId.make("proj:waiver-a");
    const projectB = ProjectId.make("proj:waiver-b");
    const alice = SteeringAuthorId.make("owner:alice");
    const carol = SteeringAuthorId.make("approver:carol");
    const bob = SteeringAuthorId.make("owner:bob");

    const aliceSession = {
      subject: "user:alice",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const carolSession = {
      subject: "user:carol",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const bobSession = {
      subject: "user:bob",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };

    const roleLayer = Layer.succeed(ProjectRolePort, roleStore.service);
    const fullLayer = Layer.mergeAll(EvidenceRpc.layer, DecisionRpc.layer).pipe(
      Layer.provideMerge(DecisionRpc.decisionReadPortLayer),
      Layer.provideMerge(VerdictStore.layer),
      Layer.provideMerge(ArtifactStore.layer),
      Layer.provideMerge(SteeringDecisions.layer),
      Layer.provideMerge(roleLayer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(
        FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ev-waiver-r2-" })),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      roleStore.registerPrincipal({ subject: "user:alice", actorId: alice, displayName: "Alice" });
      roleStore.registerPrincipal({ subject: "user:carol", actorId: carol, displayName: "Carol" });
      roleStore.registerPrincipal({ subject: "user:bob", actorId: bob, displayName: "Bob" });
      yield* roleStore.service.setRole({ projectId: projectA, actorId: alice, role: "owner" });
      yield* roleStore.service.setRole({
        projectId: projectA,
        actorId: carol,
        role: "gate_approver",
      });
      yield* roleStore.service.setRole({ projectId: projectB, actorId: bob, role: "owner" });
      yield* roleStore.service.bindRequestProject(REQUEST_ID, projectA);

      const verdicts = yield* VerdictPort;
      const evidenceRpc = yield* EvidenceRpc.EvidenceRpc;
      const decisionRpc = yield* DecisionRpc.DecisionRpc;

      const crit1 = CriterionId.make("crit:waiver-r2");
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: REV_0,
        criteria: [
          {
            criterionId: crit1,
            requestId: REQUEST_ID,
            intentRevision: REV_0,
            platform: "web",
            title: TrimmedNonEmptyString.make("Waivable check"),
            expectationText: TrimmedNonEmptyString.make("Verified manually"),
            textSha256: sha256(new TextEncoder().encode("Verified manually")),
            scopeStepIds: [STEP_A],
            createdAtMs: 1_700_000_000_000,
          },
        ],
      });

      const waiverCmdId = SteeringCommandId.make("cmd:waiver-e2e");

      // Cross-project owner cannot open a waiver card for projectA's request.
      const bobOpenErr = yield* Effect.flip(
        evidenceRpc.openWaiverDecision(
          { commandId: waiverCmdId, requestId: REQUEST_ID, criterionId: crit1 },
          bobSession,
        ),
      );
      assert.strictEqual(bobOpenErr.reason, "not_permitted");

      // Alice opens the waiver decision card cleanly via EvidenceRpc.openWaiverDecision.
      const opened = yield* evidenceRpc.openWaiverDecision(
        {
          commandId: waiverCmdId,
          requestId: REQUEST_ID,
          criterionId: crit1,
          headRevision: "head-1",
          build: "build-1",
        },
        aliceSession,
      );
      assert.strictEqual(opened.decisionId, `waiver:${waiverCmdId}`);
      assert.strictEqual(opened.card.projectId, projectA);

      // Single-call self-approval stays forbidden before approval.
      const unapproved = yield* Effect.flip(
        evidenceRpc.grantException(
          {
            commandId: waiverCmdId,
            requestId: REQUEST_ID,
            runId: RUN_ID,
            criterionId: crit1,
            rationale: "Not approved yet",
            alternativesConsidered: [],
          },
          aliceSession,
        ),
      );
      assert.strictEqual(unapproved.reason, "invalid_state");

      // Carol (a DIFFERENT authorized project approver!) approves the waiver via DecisionRpc.decide.
      const approved = yield* decisionRpc.decide(
        {
          commandId: SteeringCommandId.make("cmd:carol-approves-waiver"),
          decisionId: opened.decisionId,
          action: "approve",
          seenBinding: opened.card.binding,
          rationale: "Second-person approval complete",
          alternativesConsidered: ["Wait for CI"],
        },
        carolSession,
      );
      assert.strictEqual(approved.decision.action, "approve");

      // Alice grants the exception; VerdictStore & evaluateRun accept it under real ProjectRolePort principals!
      const granted = yield* evidenceRpc.grantException(
        {
          commandId: waiverCmdId,
          requestId: REQUEST_ID,
          runId: RUN_ID,
          criterionId: crit1,
          rationale: "Approved by Carol",
          alternativesConsidered: ["Wait for CI"],
        },
        aliceSession,
      );
      assert.strictEqual(granted.verdict.verdict, "exception");
      assert.strictEqual(granted.waiver.grantedBy, alice);

      const report = yield* evidenceRpc.getRunReport(
        { requestId: REQUEST_ID, runId: RUN_ID },
        aliceSession,
      );
      assert.isTrue(report.acceptance.accepted);
      assert.strictEqual(report.accounting.excepted, 1);
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "R2-S1-10: getRunReport fails closed when coordinator intentRevision lookup errors",
  () => {
    const failingCoordinator = Layer.mock(FactoryCoordinator.FactoryCoordinator)({
      currentIntentRevision: () =>
        Effect.fail(
          new FactoryCoordinator.FactoryCoordinatorError({
            operation: "currentIntentRevision",
            cause: "sqlite busy",
          }),
        ),
    });
    const layer = EvidenceRpc.layer.pipe(
      Layer.provideMerge(failingCoordinator),
      Layer.provideMerge(VerdictStore.layer),
      Layer.provideMerge(ArtifactStore.layer),
      Layer.provideMerge(SteeringDecisions.layer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(
        FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ev-rev-fail-" })),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const rpc = yield* EvidenceRpc.EvidenceRpc;
      const err = yield* Effect.flip(
        rpc.getRunReport(
          { requestId: REQUEST_ID, runId: RUN_ID },
          { subject: "user:owner", scopes: [AuthOrchestrationReadScope] },
        ),
      );
      assert.strictEqual(err.reason, "store");
    }).pipe(Effect.provide(layer));
  },
);
