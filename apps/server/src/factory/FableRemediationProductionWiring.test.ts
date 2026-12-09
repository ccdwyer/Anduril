// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deterministic SHA-256 digests in production wiring tests.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ArtifactId,
  AuthOrchestrationReadScope,
  CommandId,
  CriterionId,
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  type OrchestrationV2StoredEvent,
  ProjectId,
  SteeringAuthorId,
  SteeringDecisionId,
  SteeringEffectKey,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as FactoryAdmission from "./FactoryAdmission.ts";
import * as FactoryCoordinator from "./FactoryCoordinator.ts";
import { ingestStoredEvent } from "./FactoryIngestor.ts";
import * as FactoryTurnHooks from "./FactoryTurnHooks.ts";
import * as B2Runtime from "./b2/B2Runtime.ts";
import { ArtifactStorePort } from "./b2/ports/ArtifactStorePort.ts";
import { VerdictPort } from "./b2/ports/VerdictPort.ts";
import * as C1Runtime from "./c1/C1Runtime.ts";
import { ProjectRolePort } from "./c1/ports/ProjectRolePort.ts";
import * as ERuntime from "./e/ERuntime.ts";
import { AuditLogPort } from "./e/ports/AuditLogPort.ts";
import {
  BudgetEnforcementPort,
  BudgetEnforcementPortError,
} from "./e/ports/BudgetEnforcementPort.ts";
import { CredentialStatusPort } from "./e/ports/CredentialStatusPort.ts";
import * as EvidenceRpc from "./evidence/EvidenceRpc.ts";
import * as FRuntime from "./f/FRuntime.ts";
import { DecisionRetrievalPort } from "./f/ports/DecisionRetrievalPort.ts";
import * as AuditLogStore from "./ops/audit/AuditLogStore.ts";
import * as OrgRolePolicyEngine from "./org/policies/OrgRolePolicyEngine.ts";
import * as PreviewPublisherService from "./preview/PreviewPublisherService.ts";
import * as FactoryControlLift from "./steering/FactoryControlLift.ts";
import * as FactoryDrainControl from "./steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "./steering/OutboundDispatcher.ts";
import * as SteeringClassification from "./steering/SteeringClassification.ts";
import * as SteeringClassifierModel from "./steering/SteeringClassifierModel.ts";
import * as SteeringCoordinatorAdapter from "./steering/SteeringCoordinatorAdapter.ts";
import * as SteeringDecisions from "./steering/SteeringDecisions.ts";
import { SteeringDeliveryAdapter } from "./steering/SteeringDeliveryAdapter.ts";
import * as SteeringIdentity from "./steering/SteeringIdentity.ts";
import * as SteeringReceipts from "./steering/SteeringReceipts.ts";
import * as SteeringRouting from "./steering/SteeringRouting.ts";

const sha256Hex = (value: string) =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const setInitialOwnerEnv = (subject: string, actorId: string) => {
  const prevSubject = process.env.T3CODE_FACTORY_INITIAL_OWNER_SUBJECT;
  const prevActorId = process.env.T3CODE_FACTORY_INITIAL_OWNER_ACTOR_ID;
  process.env.T3CODE_FACTORY_INITIAL_OWNER_SUBJECT = subject;
  process.env.T3CODE_FACTORY_INITIAL_OWNER_ACTOR_ID = actorId;
  return { prevSubject, prevActorId };
};

const restoreInitialOwnerEnv = (saved: {
  readonly prevSubject: string | undefined;
  readonly prevActorId: string | undefined;
}) => {
  if (saved.prevSubject === undefined) {
    delete process.env.T3CODE_FACTORY_INITIAL_OWNER_SUBJECT;
  } else {
    process.env.T3CODE_FACTORY_INITIAL_OWNER_SUBJECT = saved.prevSubject;
  }
  if (saved.prevActorId === undefined) {
    delete process.env.T3CODE_FACTORY_INITIAL_OWNER_ACTOR_ID;
  } else {
    process.env.T3CODE_FACTORY_INITIAL_OWNER_ACTOR_ID = saved.prevActorId;
  }
};

const makeMigratedBaseInfra = (prefix: string) =>
  Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

describe("Fable 5.2 Wave B — Production Seam & Cross-Slice Wiring Regressions", () => {
  it.effect(
    "S1-01: real B2Runtime + B2Runtime.invalidationHookLayer wired into SteeringClassification invalidates artifacts & verdicts on material steer and flips evaluateRun().acceptance.accepted to false",
    () => {
      const baseInfra = makeMigratedBaseInfra("t3-waveb-s101-");
      const coordinatorLayer = FactoryCoordinator.layer.pipe(Layer.provide(baseInfra));
      const b2Layer = B2Runtime.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, coordinatorLayer)),
      );
      const invalidationHookLayer = B2Runtime.invalidationHookLayer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, coordinatorLayer)),
      );
      const steeringCoordLayer = SteeringCoordinatorAdapter.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, coordinatorLayer, SteeringIdentity.layer)),
      );
      const drainControlLayer = FactoryDrainControl.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, steeringCoordLayer)),
      );
      const receiptsLayer = SteeringReceipts.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, steeringCoordLayer, drainControlLayer)),
      );
      const classificationLayer = SteeringClassification.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            baseInfra,
            steeringCoordLayer,
            drainControlLayer,
            SteeringClassifierModel.layerUnconfigured,
            invalidationHookLayer,
          ),
        ),
      );
      const fullLayer = Layer.mergeAll(
        baseInfra,
        coordinatorLayer,
        b2Layer,
        receiptsLayer,
        classificationLayer,
      );

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const artifacts = yield* ArtifactStorePort;
        const verdicts = yield* VerdictPort;
        const receipts = yield* SteeringReceipts.SteeringReceipts;
        const classification = yield* SteeringClassification.SteeringClassification;

        const requestId = FactoryRequestId.make("req:s1-01-prod");
        const runId = FactoryRunId.make("run:s1-01-prod");
        const stepId = FactoryStepId.make("step:web-ui");
        const attemptId = FactoryAttemptId.make("attempt:s1-01-prod");
        const criterionId = CriterionId.make("crit:s1-01-banner");

        yield* coordinator.registerAttempt({
          requestId,
          runId,
          stepId,
          parentStepId: null,
          attemptId,
          label: "Builder",
        });

        const initialRevision = yield* coordinator.currentIntentRevision(requestId);
        assert.strictEqual(initialRevision, 0);

        const expectation = TrimmedNonEmptyString.make("Checkout displays 'Free Shipping'");
        yield* verdicts.freezeCriteria({
          requestId,
          intentRevision: initialRevision,
          criteria: [
            {
              criterionId,
              requestId,
              intentRevision: initialRevision,
              platform: "web",
              title: TrimmedNonEmptyString.make("Checkout banner"),
              expectationText: expectation,
              textSha256: sha256Hex(expectation),
              scopeStepIds: [stepId],
              createdAtMs: 1_765_000_000_000,
            },
          ],
        });

        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const recorded = yield* artifacts.record({
          artifactId: ArtifactId.make("art:s1-01-proof"),
          requestId,
          runId,
          stepId,
          kind: "screenshot",
          mimeType: "image/png",
          binding: {
            intentRevision: initialRevision,
            headRevision: TrimmedNonEmptyString.make("head-sha-1"),
            buildId: TrimmedNonEmptyString.make("build-1"),
            attemptId,
            toolCallId: TrimmedNonEmptyString.make("tool:s1-01-screenshot"),
            criterionId,
            contentSha256: NodeCrypto.createHash("sha256").update(pngBytes).digest("hex"),
            viewers: [SteeringAuthorId.make("environment-owner")],
          },
          bytes: pngBytes,
          recordedAtMs: 1_765_000_001_000,
        });

        yield* verdicts.submit({
          criterionId,
          requestId,
          runId,
          attemptId,
          intentRevision: initialRevision,
          headRevision: TrimmedNonEmptyString.make("head-sha-1"),
          buildId: TrimmedNonEmptyString.make("build-1"),
          pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
          pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
          verdict: "pass",
          executed: true,
          expectedSummary: TrimmedNonEmptyString.make("Free Shipping visible"),
          observedSummary: TrimmedNonEmptyString.make("Matched Free Shipping on page"),
          artifactIds: [recorded.artifactId],
          recordedAtMs: 1_765_000_002_000,
        });

        const beforeSteer = yield* verdicts.evaluateRun({
          requestId,
          runId,
          intentRevision: initialRevision,
        });
        assert.isTrue(beforeSteer.acceptance.accepted);

        // Send a material scope_change steer on the same step and classify it.
        const steerCommandId = CommandId.make("cmd:s1-01-material");
        yield* receipts.receive({
          commandId: steerCommandId,
          requestId,
          author: SteeringAuthorId.make("environment-owner"),
          target: { stepId, seenAttemptId: attemptId },
          expectedIntentRevision: initialRevision,
          kind: "scope_change",
          content: "Change banner threshold to $100 minimum.",
        });

        const outcome = yield* classification.classify(steerCommandId);
        assert.strictEqual(outcome.classification, "material");
        assert.strictEqual(outcome.intentRevision, 1);

        // Verify BOTH SQLite tables actually stamped `invalidated_at_ms`.
        const [artRow] = yield* sql<{
          readonly invalidated_at_ms: number | null;
          readonly invalidated_by_command_id: string | null;
        }>`
          SELECT invalidated_at_ms, invalidated_by_command_id
          FROM factory_evidence_artifacts
          WHERE artifact_id = ${recorded.artifactId}
        `;
        assert.isNotNull(artRow?.invalidated_at_ms);
        assert.strictEqual(artRow?.invalidated_by_command_id, steerCommandId);

        const [verdictRow] = yield* sql<{
          readonly invalidated_at_ms: number | null;
          readonly invalidated_by_command_id: string | null;
        }>`
          SELECT invalidated_at_ms, invalidated_by_command_id
          FROM factory_evidence_verdicts
          WHERE criterion_id = ${criterionId} AND run_id = ${runId}
          ORDER BY generation DESC
          LIMIT 1
        `;
        assert.isNotNull(verdictRow?.invalidated_at_ms);
        assert.strictEqual(verdictRow?.invalidated_by_command_id, steerCommandId);

        const afterSteer = yield* verdicts.evaluateRun({
          requestId,
          runId,
          intentRevision: initialRevision,
        });
        assert.isFalse(afterSteer.acceptance.accepted);
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "S1-03 & S3-06: FactoryCoordinator wired with C1Runtime.layerGuardPorts + ERuntime.layer enforces real budget & credential guards fail-closed and writes audit rows",
    () => {
      const baseInfra = makeMigratedBaseInfra("t3-waveb-s103-");
      const c1Guards = C1Runtime.layerGuardPorts.pipe(Layer.provide(baseInfra));
      const auditLog = AuditLogStore.layer.pipe(Layer.provide(baseInfra));
      const eFoundation = Layer.mergeAll(
        auditLog,
        OrgRolePolicyEngine.layer.pipe(
          Layer.provide(Layer.mergeAll(baseInfra, c1Guards, auditLog)),
        ),
      );
      const fMemory = FRuntime.layerMemory.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, eFoundation)),
      );
      const eRuntime = ERuntime.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, c1Guards, eFoundation, fMemory)),
      );
      const guardedCoordinator = FactoryCoordinator.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, c1Guards, eRuntime)),
      );
      const fullLayer = Layer.mergeAll(baseInfra, c1Guards, eRuntime, guardedCoordinator);

      return Effect.gen(function* () {
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const roles = yield* ProjectRolePort;
        const budgets = yield* BudgetEnforcementPort;
        const credentials = yield* CredentialStatusPort;
        const audit = yield* AuditLogPort;

        const projectId = ProjectId.make("proj:s1-03-prod");
        const requestId = FactoryRequestId.make("req:s1-03-prod");
        const ownerId = SteeringAuthorId.make("owner:s1-03");

        yield* roles.bindRequestProject(requestId, projectId);
        yield* budgets.setBudgetCap({
          scopeKind: "request",
          scopeId: requestId,
          projectId,
          requestId,
          cap: { maxTurns: 1, maxCostUsd: 10 },
        });

        // First attempt succeeds when under budget and credentials are active.
        const fence1 = yield* coordinator.registerAttempt({
          requestId,
          runId: FactoryRunId.make("run:s1-03-1"),
          stepId: FactoryStepId.make("step:s1-03"),
          parentStepId: null,
          attemptId: FactoryAttemptId.make("attempt:s1-03-ok"),
          label: "Builder",
        });
        assert.strictEqual(fence1, 1);

        // Exceed the 1-turn request budget (spentTurns > maxTurns) -> next registerAttempt is refused with budget_cap_reached and audited!
        yield* budgets.recordUsage({
          projectId,
          requestId,
          turnsDelta: 2,
          costUsdDelta: 1,
        });

        const budgetErr = yield* Effect.flip(
          coordinator.registerAttempt({
            requestId,
            runId: FactoryRunId.make("run:s1-03-2"),
            stepId: FactoryStepId.make("step:s1-03"),
            parentStepId: null,
            attemptId: FactoryAttemptId.make("attempt:s1-03-over-budget"),
            label: "Builder",
          }),
        );
        assert.strictEqual(budgetErr._tag, "FactoryCoordinatorError");
        assert.strictEqual(budgetErr.operation, "registerAttempt:budget_cap_reached");

        // Revoking a project credential also stops attempts on a fresh request in that project.
        const req2 = FactoryRequestId.make("req:s1-03-cred");
        yield* roles.bindRequestProject(req2, projectId);
        const rotated = yield* credentials.rotate({
          projectId,
          secretName: "DEPLOY_TOKEN",
          secretValue: "tok_live_secret_value_for_test_1234",
          actorId: ownerId,
        });
        yield* credentials.revoke({
          projectId,
          secretName: "DEPLOY_TOKEN",
          credentialId: rotated.credential.credentialId,
          reason: "compromised_test",
          actorId: ownerId,
        });
        const credErr = yield* Effect.flip(
          coordinator.registerAttempt({
            requestId: req2,
            runId: FactoryRunId.make("run:s1-03-cred"),
            stepId: FactoryStepId.make("step:s1-03"),
            parentStepId: null,
            attemptId: FactoryAttemptId.make("attempt:s1-03-revoked"),
            label: "Builder",
          }),
        );
        assert.strictEqual(credErr._tag, "FactoryCoordinatorError");
        assert.strictEqual(credErr.operation, "registerAttempt:credential_revoked");

        const auditRows = yield* audit.query({ category: "command" });
        const verification = yield* audit.verifyHashChain();
        assert.isTrue(verification.valid);
        assert.isTrue(auditRows.some((e) => e.entityId === "attempt:s1-03-over-budget"));
        assert.isTrue(auditRows.some((e) => e.entityId === "attempt:s1-03-revoked"));
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "S3-06: OutboundDispatcher.claim fails closed with budget_cap_reached when BudgetEnforcementPort errors",
    () => {
      const baseInfra = makeMigratedBaseInfra("t3-waveb-s306-disp-");
      const coordinatorLayer = FactoryCoordinator.layer.pipe(Layer.provide(baseInfra));
      const steeringCoordLayer = SteeringCoordinatorAdapter.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, coordinatorLayer, SteeringIdentity.layer)),
      );
      const drainControlLayer = FactoryDrainControl.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, steeringCoordLayer)),
      );
      const failingBudget = Layer.mock(BudgetEnforcementPort, {
        checkCanProceed: () =>
          Effect.fail(
            new BudgetEnforcementPortError({
              reason: "store",
              message: "Simulated budget DB outage",
            }),
          ),
      });
      const registryLayer = OutboundDispatcher.compositeSenderRegistryLayer();
      const dispatcherLayer = OutboundDispatcher.layerWith({
        sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            baseInfra,
            steeringCoordLayer,
            drainControlLayer,
            failingBudget,
            OutboundDispatcher.compositeSenderLayer.pipe(Layer.provide(registryLayer)),
          ),
        ),
      );
      const fullLayer = Layer.mergeAll(baseInfra, coordinatorLayer, dispatcherLayer);

      return Effect.gen(function* () {
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;

        const requestId = FactoryRequestId.make("req:s3-06-disp");
        const stepId = FactoryStepId.make("step:publish");
        const attemptId = FactoryAttemptId.make("attempt:s3-06-disp");
        const emitterId = FactoryEmitterId.make("session:s3-06");
        const fence = yield* coordinator.registerAttempt({
          requestId,
          runId: FactoryRunId.make("run:s3-06"),
          stepId,
          parentStepId: null,
          attemptId,
          label: "Publisher",
        });
        yield* coordinator.bindEmitter({ attemptId, emitterId });
        yield* coordinator.appendEvent({
          eventId: FactoryEventId.make("ev:s3-06-hs"),
          requestId,
          runId: FactoryRunId.make("run:s3-06"),
          stepId,
          attemptId,
          turnEpoch: null,
          leaseFence: fence,
          emitterId,
          emitterEpoch: FactoryEmitterEpoch.make(1),
          sourceSeq: 0,
          observedAt: 1_000,
          replayed: false,
          kind: "liveness",
          label: "Handshake",
          payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
        });
        const turnEpoch = yield* coordinator.beginTurn(attemptId, "native-s3-06");

        const claimOutcome = yield* dispatcher.claim({
          effectKey: SteeringEffectKey.make("effect:s3-06-fail-closed"),
          effectType: "preview.web",
          requestId,
          stepId,
          attemptId,
          fence: {
            leaseFence: fence,
            emitterId,
            emitterEpoch: FactoryEmitterEpoch.make(1),
            turnEpoch,
          },
          payload: JSON.stringify({ target: "web" }),
        });

        assert.deepStrictEqual(claimOutcome, {
          _tag: "Refused",
          reason: "budget_cap_reached",
        });
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "S1-12: shared OutboundSenderRegistryPort + single OutboundDispatcher lets FactoryControlLift release frozen B2 preview effects and recovers interrupted sends",
    () => {
      const baseInfra = makeMigratedBaseInfra("t3-waveb-s112-");
      const coordinatorLayer = FactoryCoordinator.layer.pipe(Layer.provide(baseInfra));
      const steeringCoordLayer = SteeringCoordinatorAdapter.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, coordinatorLayer, SteeringIdentity.layer)),
      );
      const drainControlLayer = FactoryDrainControl.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, steeringCoordLayer)),
      );
      const sharedRegistry = OutboundDispatcher.compositeSenderRegistryLayer();
      const sharedDispatcher = OutboundDispatcher.layerWith({
        sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            baseInfra,
            steeringCoordLayer,
            drainControlLayer,
            OutboundDispatcher.compositeSenderLayer.pipe(Layer.provide(sharedRegistry)),
          ),
        ),
      );
      const b2Layer = B2Runtime.layerWith({
        useLoopbackPreviewTransports: true,
        previewPublisher: { enforceAcceptance: false },
      }).pipe(
        Layer.provide(
          Layer.mergeAll(baseInfra, coordinatorLayer, sharedRegistry, sharedDispatcher),
        ),
      );
      const routingLayer = SteeringRouting.layerWith({
        toolWaitBoundMs: SteeringRouting.DEFAULT_TOOL_WAIT_BOUND_MS,
        classificationWaitMs: 0,
        offerHoldBoundMs: 0,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            baseInfra,
            steeringCoordLayer,
            drainControlLayer,
            Layer.mock(SteeringDeliveryAdapter, {
              capabilities: () =>
                Effect.succeed({ sameTurn: false, nextTurn: false, waitsForTools: false }),
              deliver: () => Effect.succeed({ _tag: "Refused" } as const),
              continueTurn: () => Effect.succeed({ _tag: "Refused" } as const),
              continuationEnded: () => Effect.succeed(true),
              continuationSent: () => Effect.succeed({ _tag: "Absent" } as const),
            }),
          ),
        ),
      );
      const classificationLayer = SteeringClassification.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            baseInfra,
            steeringCoordLayer,
            drainControlLayer,
            SteeringClassifierModel.layerUnconfigured,
          ),
        ),
      );
      const liftLayer = FactoryControlLift.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            baseInfra,
            drainControlLayer,
            routingLayer,
            classificationLayer,
            sharedDispatcher,
          ),
        ),
      );
      const fullLayer = Layer.mergeAll(
        baseInfra,
        coordinatorLayer,
        drainControlLayer,
        sharedDispatcher,
        b2Layer,
        liftLayer,
      );

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const control = yield* FactoryDrainControl.FactoryDrainControl;
        const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
        const publisher = yield* PreviewPublisherService.PreviewPublisherService;
        const lift = yield* FactoryControlLift.FactoryControlLift;

        const requestId = FactoryRequestId.make("req:s1-12-freeze");
        const runId = FactoryRunId.make("run:s1-12-freeze");
        const stepId = FactoryStepId.make("step:preview");
        const attemptId = FactoryAttemptId.make("attempt:s1-12");
        const emitterId = FactoryEmitterId.make("session:s1-12");
        const owner = SteeringAuthorId.make("environment-owner");

        const fence = yield* coordinator.registerAttempt({
          requestId,
          runId,
          stepId,
          parentStepId: null,
          attemptId,
          label: "Preview",
        });
        yield* coordinator.bindEmitter({ attemptId, emitterId });
        yield* coordinator.appendEvent({
          eventId: FactoryEventId.make("ev:s1-12-hs"),
          requestId,
          runId,
          stepId,
          attemptId,
          turnEpoch: null,
          leaseFence: fence,
          emitterId,
          emitterEpoch: FactoryEmitterEpoch.make(1),
          sourceSeq: 0,
          observedAt: 1_000,
          replayed: false,
          kind: "liveness",
          label: "Handshake",
          payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
        });
        const turnEpoch = yield* coordinator.beginTurn(attemptId, "native-s1-12");

        // Freeze the factory FIRST -> publisher.publish calls dispatcher.claim which keeps the preview.web effect
        // in factory_steering_frozen_effects and refuses with reason "frozen".
        yield* control.set({
          mode: "freeze",
          setBy: owner,
          role: "owner",
          reason: "s1-12 freeze test",
        });

        const frozenPublishExit = yield* Effect.exit(
          publisher.publish(
            {
              requestId,
              runId,
              stepId,
              attemptId,
              fence: {
                leaseFence: fence,
                emitterId,
                emitterEpoch: FactoryEmitterEpoch.make(1),
                turnEpoch,
              },
              targetKind: "web_preview",
              testedHead: TrimmedNonEmptyString.make("head-s1-12"),
              buildId: TrimmedNonEmptyString.make("build-s1-12"),
              binaryProvenance: {
                environment: "web",
                runtimeVersion: null,
                nativeFingerprint: null,
                verifiedOnBinaryId: TrimmedNonEmptyString.make("build-s1-12"),
              },
            },
            { enforceAcceptance: false },
          ),
        );
        assert.isTrue(Exit.isFailure(frozenPublishExit));

        // Lift freeze -> FactoryControlLift uses the SAME dispatcher & sender registry to release and dispatch the frozen B2 preview.web effect!
        yield* control.set({
          mode: "open",
          setBy: owner,
          role: "owner",
          reason: "s1-12 lift test",
        });
        const liftOutcome = yield* lift.liftPending;
        assert.strictEqual(liftOutcome._tag, "Completed");
        if (liftOutcome._tag === "Completed") {
          assert.strictEqual(liftOutcome.report.effectsDispatched, 1);
        }

        const [dispatchedRow] = yield* sql<{
          readonly effect_key: string;
          readonly effect_type: string;
          readonly state: string;
        }>`
          SELECT effect_key, effect_type, state
          FROM factory_steering_effects
          WHERE request_id = ${requestId} AND effect_type = 'preview.web'
        `;
        assert.isDefined(dispatchedRow);
        assert.strictEqual(dispatchedRow?.state, "confirmed");

        // Simulate crash mid-send (claimed with send_started_at IS NOT NULL) -> markInterruptedAmbiguous transitions to ambiguous.
        const crashKey = SteeringEffectKey.make("preview:web_preview:req:s1-12-crash");
        const claimRes = yield* dispatcher.claim({
          effectKey: crashKey,
          effectType: "preview.web",
          requestId,
          stepId,
          attemptId,
          fence: {
            leaseFence: fence,
            emitterId,
            emitterEpoch: FactoryEmitterEpoch.make(1),
            turnEpoch,
          },
          payload: JSON.stringify({ target: "web-crash" }),
        });
        assert.strictEqual(claimRes._tag, "Claimed");
        yield* sql`
          UPDATE factory_steering_effects
          SET send_started_at = '2026-12-09T00:00:00.000Z'
          WHERE effect_key = ${crashKey}
        `;
        const marked = yield* dispatcher.markInterruptedAmbiguous();
        assert.strictEqual(marked, 1);
        const afterCrash = yield* dispatcher.getEffect(crashKey);
        assert.strictEqual(Option.getOrThrow(afterCrash).state, "ambiguous");
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "S4-06: committing a steering decision with FRuntime.layerMemory wired automatically indexes it into DecisionMemoryStore for retrieveForContext",
    () => {
      const baseInfra = makeMigratedBaseInfra("t3-waveb-s406-");
      const c1Guards = C1Runtime.layerGuardPorts.pipe(Layer.provide(baseInfra));
      const auditLog = AuditLogStore.layer.pipe(Layer.provide(baseInfra));
      const eFoundation = Layer.mergeAll(
        auditLog,
        OrgRolePolicyEngine.layer.pipe(
          Layer.provide(Layer.mergeAll(baseInfra, c1Guards, auditLog)),
        ),
      );
      const fMemory = FRuntime.layerMemory.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, eFoundation)),
      );
      const coordinatorLayer = FactoryCoordinator.layer.pipe(Layer.provide(baseInfra));
      const steeringCoordLayer = SteeringCoordinatorAdapter.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, coordinatorLayer, SteeringIdentity.layer)),
      );
      const decisionsLayer = SteeringDecisions.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, steeringCoordLayer, fMemory)),
      );
      const fullLayer = Layer.mergeAll(
        baseInfra,
        c1Guards,
        eFoundation,
        fMemory,
        coordinatorLayer,
        decisionsLayer,
      );

      return Effect.gen(function* () {
        const roles = yield* ProjectRolePort;
        const decisions = yield* SteeringDecisions.SteeringDecisions;
        const memory = yield* DecisionRetrievalPort;

        const projectId = ProjectId.make("proj:s4-06-mem");
        const owner = SteeringAuthorId.make("owner:s4-06");
        const requestId = FactoryRequestId.make("req:s4-06");
        const stepId = FactoryStepId.make("step:architecture");
        const decisionId = SteeringDecisionId.make("dec:s4-06-sqlite-wal");

        yield* roles.setRole({ projectId, actorId: owner, role: "owner" });

        const binding = {
          intentRevision: FactoryIntentRevision.make(0),
          headRevision: "sha-s4-06",
          build: "build-s4-06",
        };
        yield* decisions.open({
          decisionId,
          requestId,
          projectId,
          stepId,
          sourceThreadId: ThreadId.make("thread:s4-06"),
          title: "Use SQLite WAL mode for local factory coordinator",
          owner,
          permittedActions: ["approve", "reject"],
          scopeStepIds: [stepId],
          binding,
          supersedes: null,
        });
        yield* decisions.decide({
          commandId: CommandId.make("cmd:s4-06-approve"),
          decisionId,
          actor: owner,
          action: "approve",
          seenBinding: binding,
          rationale: "WAL mode gives concurrent readers without blocking coordinator writes.",
          alternativesConsidered: ["Rollback journal", "External Postgres"],
        });

        // Verify immediate retrieval from DecisionMemoryStore via DecisionRetrievalPort!
        const retrieved = yield* memory.retrieveForContext({
          projectId,
          actorId: owner,
          actorRoles: ["owner"],
          query: "SQLite WAL concurrent readers",
        });
        assert.isTrue(retrieved.retrievalEnabled);
        assert.strictEqual(retrieved.currentDecisions.length, 1);
        assert.strictEqual(retrieved.currentDecisions[0]?.decisionId, decisionId);
        assert.include(retrieved.currentDecisions[0]?.rationale ?? "", "WAL mode");

        // Opening a superseding decision automatically marks the older one superseded in memory.
        yield* decisions.open({
          decisionId: SteeringDecisionId.make("dec:s4-06-superseder"),
          requestId,
          projectId,
          stepId,
          sourceThreadId: ThreadId.make("thread:s4-06"),
          title: "Switch to WAL with busy_timeout=10000",
          owner,
          permittedActions: ["approve", "reject"],
          scopeStepIds: [stepId],
          binding,
          supersedes: decisionId,
        });
        const afterSupersede = yield* memory.retrieveForContext({
          projectId,
          actorId: owner,
          actorRoles: ["owner"],
          query: "SQLite WAL concurrent readers",
        });
        assert.strictEqual(afterSupersede.currentDecisions.length, 0);
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "R1 & S3-06: FactoryIngestor auto-binds requestId -> projectId without manual bindRequestProject and records turn usage so the (cap + 1)-th attempt is refused with budget_cap_reached",
    () => {
      const baseInfra = makeMigratedBaseInfra("t3-r1-s306-");
      const c1Guards = C1Runtime.layerGuardPorts.pipe(Layer.provide(baseInfra));
      const auditLog = AuditLogStore.layer.pipe(Layer.provide(baseInfra));
      const eFoundation = Layer.mergeAll(
        auditLog,
        OrgRolePolicyEngine.layer.pipe(
          Layer.provide(Layer.mergeAll(baseInfra, c1Guards, auditLog)),
        ),
      );
      const fMemory = FRuntime.layerMemory.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, eFoundation)),
      );
      const eRuntime = ERuntime.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, c1Guards, eFoundation, fMemory)),
      );
      const guardedCoordinator = FactoryCoordinator.layer.pipe(
        Layer.provide(Layer.mergeAll(baseInfra, c1Guards, eRuntime)),
      );
      const fullLayer = Layer.mergeAll(
        baseInfra,
        c1Guards,
        eRuntime,
        guardedCoordinator,
        FactoryTurnHooks.layerNoop,
        FactoryAdmission.layerAdmitAll,
      );

      let seq = 0;
      const makeStored = (type: string, threadId: string, payload: unknown, atMs: number) =>
        ({
          sequence: ++seq,
          commandId: null,
          event: { type, threadId, occurredAt: DateTime.makeUnsafe(atMs), payload },
        }) as unknown as OrchestrationV2StoredEvent;

      return Effect.gen(function* () {
        const roles = yield* ProjectRolePort;
        const budgets = yield* BudgetEnforcementPort;
        const projectId = ProjectId.make("proj:r1-auto");
        const threadId = "thread:r1-auto-1";
        const requestId = FactoryRequestId.make(threadId);

        // Configure a 1-turn budget cap on the request (NO manual roles.bindRequestProject call!).
        yield* budgets.setBudgetCap({
          scopeKind: "request",
          scopeId: requestId,
          projectId,
          requestId,
          cap: { maxTurns: 1, maxCostUsd: 10 },
        });

        // 1. Thread created with projectId -> FactoryIngestor binds requestId -> projectId automatically.
        yield* ingestStoredEvent(
          makeStored(
            "thread.created",
            threadId,
            {
              id: threadId,
              projectId,
              title: "R1 Auto-Bind Thread",
              lineage: {
                parentThreadId: null,
                rootThreadId: threadId,
                relationshipToParent: null,
                workflowStep: false,
              },
            },
            1_800_000_000_000,
          ),
          { replayed: false },
        );

        const boundProject = yield* roles.getProjectForRequest(requestId);
        assert.isTrue(Option.isSome(boundProject));
        assert.strictEqual(Option.getOrThrow(boundProject), projectId);

        // 2. First attempt succeeds on guarded coordinator (credential check resolves project without manual bind!).
        yield* ingestStoredEvent(
          makeStored(
            "run-attempt.created",
            threadId,
            { id: "attempt:r1-1", runId: "run:r1-1", status: "running" },
            1_800_000_001_000,
          ),
          { replayed: false },
        );

        // Drive two completed turns so spentTurns = 2 > cap (1) and budget cap trips automatically!
        for (const [idx, turnId] of ["turn-1", "turn-2"].entries()) {
          yield* ingestStoredEvent(
            makeStored(
              "provider-turn.updated",
              threadId,
              {
                id: turnId,
                runAttemptId: "attempt:r1-1",
                status: "running",
                startedAt: DateTime.makeUnsafe(1_800_000_002_000 + idx * 2_000),
                completedAt: null,
              },
              1_800_000_002_000 + idx * 2_000,
            ),
            { replayed: false },
          );
          yield* ingestStoredEvent(
            makeStored(
              "provider-turn.updated",
              threadId,
              {
                id: turnId,
                runAttemptId: "attempt:r1-1",
                status: "completed",
                startedAt: DateTime.makeUnsafe(1_800_000_002_000 + idx * 2_000),
                completedAt: DateTime.makeUnsafe(1_800_000_003_000 + idx * 2_000),
              },
              1_800_000_003_000 + idx * 2_000,
            ),
            { replayed: false },
          );
        }

        const usage = yield* budgets.getBudgetUsage({ projectId, requestId });
        assert.strictEqual(usage.requestBudget?.spentTurns, 2);
        assert.isTrue(usage.requestBudget?.exceeded);

        // 3. The (cap + 1)-th attempt is refused with registerAttempt:budget_cap_reached!
        const nextAttemptErr = yield* Effect.flip(
          ingestStoredEvent(
            makeStored(
              "run-attempt.created",
              threadId,
              { id: "attempt:r1-2", runId: "run:r1-2", status: "running" },
              1_800_000_010_000,
            ),
            { replayed: false },
          ),
        );
        assert.strictEqual(nextAttemptErr._tag, "FactoryCoordinatorError");
        if (nextAttemptErr._tag === "FactoryCoordinatorError") {
          assert.strictEqual(nextAttemptErr.operation, "registerAttempt:budget_cap_reached");
        }
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "R2: T3CODE_FACTORY_INITIAL_OWNER_SUBJECT bootstraps an owner principal cleanly in C1Runtime.layer while keeping unregistered subjects and MCP denied",
    () =>
      Effect.acquireRelease(
        Effect.sync(() => setInitialOwnerEnv("desktop-owner-r2", "owner:r2-bootstrap")),
        (saved) => Effect.sync(() => restoreInitialOwnerEnv(saved)),
      ).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const roles = yield* ProjectRolePort;
            const ownerPrincipal = yield* roles.resolveActor({
              subject: "desktop-owner-r2",
              scopes: [AuthOrchestrationReadScope],
            });
            assert.isTrue(Option.isSome(ownerPrincipal));
            assert.strictEqual(Option.getOrThrow(ownerPrincipal).actorId, "owner:r2-bootstrap");
            assert.isTrue(Option.getOrThrow(ownerPrincipal).globalOperator);

            const unregistered = yield* roles.resolveActor({
              subject: "unregistered-stranger",
              scopes: [AuthOrchestrationReadScope],
            });
            assert.isTrue(Option.isNone(unregistered));

            const mcp = yield* roles.resolveActor({
              subject: MCP_CLIENT_SUBJECT,
              scopes: [AuthOrchestrationReadScope],
            });
            assert.isTrue(Option.isNone(mcp));
          }).pipe(
            Effect.provide(
              (() => {
                const baseInfra = makeMigratedBaseInfra("t3-r2-bootstrap-");
                return C1Runtime.layer.pipe(Layer.provideMerge(baseInfra));
              })(),
            ),
          ),
        ),
        Effect.scoped,
      ),
  );

  it.effect(
    "R5 (S1-01 residual): EvidenceRpc.getRunReport and PreviewPublisherService.publish reject stale-revision passes once coordinator intentRevision advances even without invalidation",
    () => {
      const baseInfra = makeMigratedBaseInfra("t3-r5-intent-rev-");
      const coordinatorLayer = FactoryCoordinator.layer.pipe(Layer.provide(baseInfra));
      const b2Layer = B2Runtime.layerWith({
        useLoopbackPreviewTransports: true,
        previewPublisher: { enforceAcceptance: true },
      }).pipe(Layer.provide(Layer.mergeAll(baseInfra, coordinatorLayer)));
      const fullLayer = Layer.mergeAll(baseInfra, coordinatorLayer, b2Layer);

      return Effect.gen(function* () {
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const artifacts = yield* ArtifactStorePort;
        const verdicts = yield* VerdictPort;
        const evidenceRpc = yield* EvidenceRpc.EvidenceRpc;
        const publisher = yield* PreviewPublisherService.PreviewPublisherService;

        const requestId = FactoryRequestId.make("req:r5-stale-rev");
        const runId = FactoryRunId.make("run:r5-stale-rev");
        const stepId = FactoryStepId.make("step:r5-web");
        const attemptId = FactoryAttemptId.make("attempt:r5-1");
        const emitterId = FactoryEmitterId.make("session:r5");
        const criterionId = CriterionId.make("crit:r5-1");
        const head = TrimmedNonEmptyString.make("head-r5");
        const buildId = TrimmedNonEmptyString.make("build-r5");

        const fence = yield* coordinator.registerAttempt({
          requestId,
          runId,
          stepId,
          parentStepId: null,
          attemptId,
          label: "Builder",
        });
        yield* coordinator.bindEmitter({ attemptId, emitterId });
        yield* coordinator.appendEvent({
          eventId: FactoryEventId.make("ev:r5-hs"),
          requestId,
          runId,
          stepId,
          attemptId,
          turnEpoch: null,
          leaseFence: fence,
          emitterId,
          emitterEpoch: FactoryEmitterEpoch.make(1),
          sourceSeq: 0,
          observedAt: 1_000,
          replayed: false,
          kind: "liveness",
          label: "Handshake",
          payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
        });
        const turnEpoch = yield* coordinator.beginTurn(attemptId, "native-r5");

        const rev0 = yield* coordinator.currentIntentRevision(requestId);
        assert.strictEqual(rev0, 0);

        const expectation = TrimmedNonEmptyString.make("R5 page renders checkout button");
        yield* verdicts.freezeCriteria({
          requestId,
          intentRevision: rev0,
          criteria: [
            {
              criterionId,
              requestId,
              intentRevision: rev0,
              platform: "web",
              title: TrimmedNonEmptyString.make("Checkout button"),
              expectationText: expectation,
              textSha256: sha256Hex(expectation),
              scopeStepIds: [stepId],
              createdAtMs: 1_765_000_000_000,
            },
          ],
        });

        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const recorded = yield* artifacts.record({
          artifactId: ArtifactId.make("art:r5-proof"),
          requestId,
          runId,
          stepId,
          kind: "screenshot",
          mimeType: "image/png",
          binding: {
            intentRevision: rev0,
            headRevision: head,
            buildId,
            attemptId,
            toolCallId: TrimmedNonEmptyString.make("tool:r5-shot"),
            criterionId,
            contentSha256: NodeCrypto.createHash("sha256").update(pngBytes).digest("hex"),
            viewers: [SteeringAuthorId.make("environment-owner")],
          },
          bytes: pngBytes,
          recordedAtMs: 1_765_000_001_000,
        });

        yield* verdicts.submit({
          criterionId,
          requestId,
          runId,
          attemptId,
          intentRevision: rev0,
          headRevision: head,
          buildId,
          pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
          pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
          verdict: "pass",
          executed: true,
          expectedSummary: TrimmedNonEmptyString.make("Checkout button visible"),
          observedSummary: TrimmedNonEmptyString.make("Rendered cleanly"),
          artifactIds: [recorded.artifactId],
          recordedAtMs: 1_765_000_002_000,
        });

        const ownerSession = {
          subject: "environment-owner",
          scopes: [AuthOrchestrationReadScope],
        };
        const reportBefore = yield* evidenceRpc.getRunReport({ requestId, runId }, ownerSession);
        assert.isTrue(reportBefore.acceptance.accepted);

        // Advance coordinator intentRevision directly WITHOUT running invalidation!
        const rev1 = yield* coordinator.advanceIntentRevision({
          requestId,
          expected: rev0,
          commandId: "cmd:r5-advance-no-invalidation",
        });
        assert.strictEqual(rev1, 1);

        // EvidenceRpc.getRunReport passes expectedIntentRevision=1 -> accepted flips to false!
        const reportAfter = yield* evidenceRpc.getRunReport({ requestId, runId }, ownerSession);
        assert.isFalse(reportAfter.acceptance.accepted);
        assert.isTrue(
          reportAfter.acceptance.blockingReasons.some((r) =>
            r.includes("Intent revision mismatch"),
          ),
        );

        // PreviewPublisherService.publish also rejects with not_accepted!
        const publishErr = yield* Effect.flip(
          publisher.publish({
            requestId,
            runId,
            stepId,
            attemptId,
            fence: {
              leaseFence: fence,
              emitterId,
              emitterEpoch: FactoryEmitterEpoch.make(1),
              turnEpoch,
            },
            targetKind: "web_preview",
            testedHead: head,
            buildId,
            binaryProvenance: {
              environment: "web",
              runtimeVersion: null,
              nativeFingerprint: null,
              verifiedOnBinaryId: buildId,
            },
          }),
        );
        assert.strictEqual(publishErr.reason, "not_accepted");
      }).pipe(Effect.provide(fullLayer));
    },
  );
});
