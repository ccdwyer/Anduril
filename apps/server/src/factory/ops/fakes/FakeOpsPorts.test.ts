// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  WorkflowDefId,
  WorkflowNodeId,
  type WorkflowStepNode,
} from "@t3tools/contracts/factoryAuthoring";
import { BackupId } from "@t3tools/contracts/factoryCompliance";
import { ArtifactId, CriterionId } from "@t3tools/contracts/factoryEvidence";
import { RunOutcomeId, type AttributableRunOutcome } from "@t3tools/contracts/factoryOrg";
import type { HarnessCapabilityProfile } from "@t3tools/contracts/factoryProviders";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as ServerHttp from "../../../http.ts";
import * as B2Migrations from "../../verification/VerificationMigrations.ts";
import { ArtifactStorePort } from "../../evidence/artifacts/ArtifactStorePort.ts";
import * as ArtifactStore from "../../evidence/artifacts/ArtifactStore.ts";
import * as StepGovernance from "../../interpreter/StepGovernance.ts";
import * as ServerConfig from "../../../config.ts";
import { AuditLogPort } from "../audit/AuditLogPort.ts";
import { BlobStorageBackendPort } from "../storage/BlobStorageBackendPort.ts";
import { BudgetEnforcementPort } from "../../org/budgets/BudgetEnforcementPort.ts";
import { CredentialStatusPort } from "../../org/credentials/CredentialStatusPort.ts";
import {
  EHttpGateway,
  ERpcGateway,
  layerHttpStub,
  layerRpcStub,
  type ERpcSession,
} from "../OpsGateways.ts";
import { HarnessCapabilityPolicyPort } from "../../providers/HarnessCapabilityPolicyPort.ts";
import { OrgRolePolicyPort } from "../../org/policies/OrgRolePolicyPort.ts";
import { ReadOnlyRecoveryGuardPort } from "../backup/ReadOnlyRecoveryGuardPort.ts";
import { DeletionHooksPort, RetentionDeletionPort } from "../retention/RetentionDeletionPort.ts";
import {
  makeFakeAuditLogPort,
  makeFakeBlobStorageBackendPort,
  makeFakeBudgetEnforcementPort,
  makeFakeCredentialStatusPort,
  makeFakeDeletionHooksPort,
  makeFakeEPortsBundle,
  makeFakeHarnessCapabilityPolicyPort,
  makeFakeOrgRolePolicyPort,
  makeFakeReadOnlyRecoveryGuardPort,
  makeFakeRetentionDeletionPort,
} from "./FakeOpsPorts.ts";

const sha256 = (value: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const PROJECT_A = ProjectId.make("proj-alpha");
const PROJECT_B = ProjectId.make("proj-beta");
const REQ_1 = FactoryRequestId.make("req-1");
const REQ_2 = FactoryRequestId.make("req-2");
const RUN_1 = FactoryRunId.make("run-1");
const STEP_1 = FactoryStepId.make("step-1");
const ATTEMPT_1 = FactoryAttemptId.make("att-1");
const ACTOR_PM = SteeringAuthorId.make("pm:alice");
const ACTOR_OP = SteeringAuthorId.make("operator:bob");

const TEST_SESSION: ERpcSession = {
  subject: "operator:bob",
  scopes: [AuthOrchestrationReadScope],
};

describe("Milestone E Wave 0 ports, fakes, gateways, and enforcement seams", () => {
  it.effect("enforces project-scoped role policies and per-project overrides", () => {
    const controller = makeFakeOrgRolePolicyPort();
    controller.setActorRoles(PROJECT_A, ACTOR_PM, ["pm"]);
    return Effect.gen(function* () {
      const policy = yield* OrgRolePolicyPort;
      const canSteerA = yield* policy.authorize({
        actorId: ACTOR_PM,
        projectId: PROJECT_A,
        action: "steer",
      });
      assert.strictEqual(canSteerA.allowed, true);
      assert.deepStrictEqual(canSteerA.matchedRoles, ["pm"]);

      // Strict project boundary: PM on project A has zero access to project B.
      const canSteerB = yield* policy.authorize({
        actorId: ACTOR_PM,
        projectId: PROJECT_B,
        action: "steer",
      });
      assert.strictEqual(canSteerB.allowed, false);

      // PM cannot author workflows by default.
      const canAuthorDefault = yield* policy.authorize({
        actorId: ACTOR_PM,
        projectId: PROJECT_A,
        action: "author_workflow",
      });
      assert.strictEqual(canAuthorDefault.allowed, false);

      // Per-project override updates only PROJECT_A.
      yield* policy.setProjectPolicy({
        projectId: PROJECT_A,
        role: "pm",
        allowedActions: ["read_request", "steer", "approve", "read_artifact", "author_workflow"],
        actorId: ACTOR_OP,
        updatedAtMs: 1000,
      });
      const canAuthorAfterOverride = yield* policy.authorize({
        actorId: ACTOR_PM,
        projectId: PROJECT_A,
        action: "author_workflow",
      });
      assert.strictEqual(canAuthorAfterOverride.allowed, true);

      const listed = yield* policy.listPolicies(PROJECT_A);
      assert.strictEqual(listed.overrides.length, 1);
      assert.isTrue(listed.defaults.length >= 6);
    }).pipe(Effect.provide(controller.layer));
  });

  it.effect("supports hot credential rotation without restart and immediate revocation", () => {
    const controller = makeFakeCredentialStatusPort();
    return Effect.gen(function* () {
      const creds = yield* CredentialStatusPort;

      // Rotate v1 -> v2 (hot swap, zero restart).
      const v1 = yield* creds.rotate({
        projectId: PROJECT_A,
        secretName: "PROVIDER_API_KEY",
        secretValue: "sk-secret-v1-plaintext",
        actorId: ACTOR_OP,
        nowMs: 1000,
      });
      assert.strictEqual(v1.credential.version, 1);
      assert.strictEqual(v1.previousVersion, null);
      // CredentialRecordView NEVER includes plaintext secret material.
      assert.isFalse(
        Object.values(v1.credential).some(
          (val) => typeof val === "string" && val.includes("sk-secret-v1-plaintext"),
        ),
      );

      const resolvedV1 = yield* creds.resolveActiveSecret(PROJECT_A, "PROVIDER_API_KEY");
      assert.strictEqual(resolvedV1.secretValue, "sk-secret-v1-plaintext");

      const v2 = yield* creds.rotate({
        projectId: PROJECT_A,
        secretName: "PROVIDER_API_KEY",
        secretValue: "sk-secret-v2-plaintext",
        actorId: ACTOR_OP,
        gracePeriodMs: 5000,
        nowMs: 2000,
      });
      assert.strictEqual(v2.credential.version, 2);
      assert.strictEqual(v2.previousVersion, 1);

      const resolvedV2 = yield* creds.resolveActiveSecret(PROJECT_A, "PROVIDER_API_KEY");
      assert.strictEqual(resolvedV2.secretValue, "sk-secret-v2-plaintext");
      assert.strictEqual(resolvedV2.version, 2);

      // Register active session + pending claimed effect under v2.
      let terminatedCallbackRan = false;
      yield* creds.registerActiveSession({
        sessionId: "sess-live-1",
        credentialId: v2.credential.credentialId,
        projectId: PROJECT_A,
        secretName: "PROVIDER_API_KEY",
        onTerminate: () =>
          Effect.sync(() => {
            terminatedCallbackRan = true;
          }),
      });
      controller.trackClaimedEffectForSecret(PROJECT_A, "PROVIDER_API_KEY", "eff-pending-1");

      // Revoke v2 -> terminates active session, flags pending effect reconciliation, blocks next claim.
      const revoked = yield* creds.revoke({
        projectId: PROJECT_A,
        secretName: "PROVIDER_API_KEY",
        credentialId: v2.credential.credentialId,
        reason: "Compromised token",
        actorId: ACTOR_OP,
        nowMs: 3000,
      });
      assert.strictEqual(revoked.credential.status, "revoked");
      assert.strictEqual(revoked.terminatedSessionsCount, 1);
      assert.strictEqual(revoked.reconciliationTriggeredCount, 1);
      assert.strictEqual(terminatedCallbackRan, true);
      assert.deepStrictEqual(controller.getTerminatedSessionIds(), ["sess-live-1"]);

      const effectCheck = yield* creds.assertNotRevokedForEffect({
        projectId: PROJECT_A,
        requestId: REQ_1,
        effectType: "preview.publish",
        secretName: "PROVIDER_API_KEY",
        credentialId: v2.credential.credentialId,
      });
      assert.strictEqual(effectCheck.allowed, false);

      const resolveAfterRevoke = yield* Effect.exit(
        creds.resolveActiveSecret(PROJECT_A, "PROVIDER_API_KEY"),
      );
      assert.isTrue(Exit.isFailure(resolveAfterRevoke));
    }).pipe(Effect.provide(controller.layer));
  });

  it.effect("enforces request/project budget caps and persists AttributableRunOutcome rows", () =>
    Effect.gen(function* () {
      const budgets = yield* BudgetEnforcementPort;

      yield* budgets.setBudgetCap({
        scopeKind: "project",
        scopeId: PROJECT_A,
        projectId: PROJECT_A,
        cap: { maxCostUsd: 10.0 },
        nowMs: 1000,
      });
      yield* budgets.setBudgetCap({
        scopeKind: "request",
        scopeId: REQ_1,
        projectId: PROJECT_A,
        requestId: REQ_1,
        cap: { maxTurns: 3, maxDurationMs: 60_000, maxCostUsd: 2.0 },
        nowMs: 1000,
      });

      const ok1 = yield* budgets.checkCanProceed({ projectId: PROJECT_A, requestId: REQ_1 });
      assert.strictEqual(ok1.allowed, true);

      const step1 = yield* budgets.recordUsage({
        projectId: PROJECT_A,
        requestId: REQ_1,
        turnsDelta: 2,
        durationMsDelta: 15_000,
        costUsdDelta: 0.75,
        nowMs: 2000,
      });
      assert.strictEqual(step1.breached, false);

      const step2 = yield* budgets.recordUsage({
        projectId: PROJECT_A,
        requestId: REQ_1,
        turnsDelta: 2,
        durationMsDelta: 10_000,
        costUsdDelta: 0.5,
        nowMs: 3000,
      });
      assert.strictEqual(step2.breached, true);
      assert.strictEqual(step2.breachReason, "max_turns");

      const blocked = yield* budgets.checkCanProceed({ projectId: PROJECT_A, requestId: REQ_1 });
      assert.strictEqual(blocked.allowed, false);
      if (!blocked.allowed) {
        assert.strictEqual(blocked.scopeKind, "request");
        assert.strictEqual(blocked.reason, "max_turns");
      }

      // Record Milestone F handoff outcome.
      const outcome: AttributableRunOutcome = {
        outcomeId: RunOutcomeId.make("out-e7-1"),
        runId: RUN_1,
        projectId: PROJECT_A,
        requestId: REQ_1,
        workflowId: WorkflowDefId.make("wf-pilot-web"),
        workflowVersion: 2,
        harnessFamily: "openai_codex",
        modelId: TrimmedNonEmptyString.make("gpt-5.4"),
        effortLevel: TrimmedNonEmptyString.make("medium"),
        verdictCounts: { pass: 9, fail: 1, blocked: 0, exception: 0 },
        totalCostUsd: 1.25,
        totalDurationMs: 25_000,
        failureSignatures: [TrimmedNonEmptyString.make("verifier.timing.toast_duration_short")],
        completedAtMs: 4000,
      };
      yield* budgets.recordRunOutcome(outcome);
      const listed = yield* budgets.listRunOutcomes({
        projectId: PROJECT_A,
        harnessFamily: "openai_codex",
      });
      assert.strictEqual(listed.length, 1);
      assert.strictEqual(listed[0]?.outcomeId, outcome.outcomeId);
    }).pipe(Effect.provide(makeFakeBudgetEnforcementPort().layer)),
  );

  it.effect("maintains a tamper-evident hash-chained audit log", () => {
    const controller = makeFakeAuditLogPort();
    return Effect.gen(function* () {
      const audit = yield* AuditLogPort;
      const e1 = yield* audit.append({
        actorId: ACTOR_OP,
        projectId: PROJECT_A,
        category: "role",
        entityId: "member:alice",
        summary: "Granted pm role to alice",
        payloadSha256: sha256("role-1"),
        createdAtMs: 1000,
      });
      const e2 = yield* audit.append({
        actorId: ACTOR_OP,
        projectId: PROJECT_A,
        category: "credential",
        entityId: "cred-1",
        summary: "Rotated GITHUB_TOKEN",
        payloadSha256: sha256("cred-1"),
        createdAtMs: 2000,
      });
      assert.strictEqual(e1.prevHash, null);
      assert.strictEqual(e2.prevHash, e1.recordHash);

      const validCheck = yield* audit.verifyHashChain();
      assert.strictEqual(validCheck.valid, true);
      assert.strictEqual(validCheck.checkedCount, 2);

      // Tamper with seq 1 summary -> verifyHashChain detects broken integrity.
      controller.tamperRecordSummaryForTest(1, "Tampered summary");
      const brokenCheck = yield* audit.verifyHashChain();
      assert.strictEqual(brokenCheck.valid, false);
      assert.strictEqual(brokenCheck.brokenAtSeq, 1);
    }).pipe(Effect.provide(controller.layer));
  });

  it.effect("blocks deletion under legal hold and fires DeletionHooksPort after release", () => {
    const hooks = makeFakeDeletionHooksPort({ derivedCountPerArtifact: 2 });
    const retention = makeFakeRetentionDeletionPort({ deletionHooks: hooks.service });
    return Effect.gen(function* () {
      const svc = yield* RetentionDeletionPort;
      const artId = ArtifactId.make("art:evidence-1");
      retention.seedArtifact(artId, PROJECT_A);
      retention.seedSnapshot({
        snapshotId: "snap:old-1",
        projectId: PROJECT_A,
        requestId: REQ_1,
        createdAtMs: 1_000,
      });
      retention.seedSnapshot({
        snapshotId: "snap:old-held",
        projectId: PROJECT_A,
        requestId: REQ_2,
        createdAtMs: 1_000,
      });

      yield* svc.setRetentionPolicy({
        projectId: PROJECT_A,
        ambientSnapshotRetentionDays: 1,
        artifactRetentionDays: 30,
        auditRetentionDays: 365,
      });

      const artHold = yield* svc.placeLegalHold({
        projectId: PROJECT_A,
        targetKind: "artifact",
        targetId: artId,
        ownerId: ACTOR_OP,
        reason: "Litigation hold",
        nowMs: 10_000,
      });
      yield* svc.placeLegalHold({
        projectId: PROJECT_A,
        targetKind: "request",
        targetId: REQ_2,
        ownerId: ACTOR_OP,
        reason: "Request hold",
        nowMs: 10_000,
      });

      // Sweep expires unheld snapshot, skips held snapshot.
      const sweep = yield* svc.sweepExpiredSnapshots(200_000_000, PROJECT_A);
      assert.deepStrictEqual(sweep.sweptSnapshotIds, ["snap:old-1"]);
      assert.deepStrictEqual(sweep.skippedUnderHoldIds, ["snap:old-held"]);

      // Artifact deletion blocked by legal hold.
      const blockedDel = yield* svc.deleteArtifactCascade({
        projectId: PROJECT_A,
        artifactId: artId,
        actorId: ACTOR_OP,
        reason: "Cleanup",
        nowMs: 20_000,
      });
      assert.strictEqual(blockedDel.deleted, false);
      assert.strictEqual(blockedDel.blockedByHoldId, artHold.holdId);
      assert.strictEqual(retention.hasArtifact(artId), true);

      // Release hold -> cascading deletion succeeds and notifies DeletionHooksPort.
      yield* svc.releaseLegalHold({
        projectId: PROJECT_A,
        holdId: artHold.holdId,
        actorId: ACTOR_OP,
        nowMs: 30_000,
      });
      const okDel = yield* svc.deleteArtifactCascade({
        projectId: PROJECT_A,
        artifactId: artId,
        actorId: ACTOR_OP,
        reason: "Cleanup after release",
        nowMs: 40_000,
      });
      assert.strictEqual(okDel.deleted, true);
      assert.strictEqual(okDel.purgedDerivedCount, 2);
      assert.strictEqual(retention.hasArtifact(artId), false);
      assert.strictEqual(hooks.deletedArtifacts.length, 1);
      assert.strictEqual(retention.getTombstones().length, 1);
    }).pipe(Effect.provide(Layer.mergeAll(retention.layer, hooks.layer)));
  });

  it.effect("enforces F4 read-only recovery guard until manual reconciliation completes", () =>
    Effect.gen(function* () {
      const guard = yield* ReadOnlyRecoveryGuardPort;

      const initial = yield* guard.getRecoveryStatus();
      assert.strictEqual(initial.mode, "normal");
      assert.strictEqual((yield* guard.assertWriteAllowed(REQ_1)).allowed, true);

      yield* guard.enterReadOnlyRecovery({
        backupId: BackupId.make("backup:snap-01"),
        pendingRequestIds: [REQ_1, REQ_2],
        missingBlobCount: 0,
        enteredAtMs: 5000,
      });

      const blocked1 = yield* guard.assertWriteAllowed(REQ_1);
      assert.strictEqual(blocked1.allowed, false);
      assert.strictEqual(blocked1.mode, "read_only_recovery");

      // Reconciling REQ_1 leaves REQ_2 pending -> still read_only_recovery.
      const afterFirst = yield* guard.reconcileRequestManual({
        requestId: REQ_1,
        actorId: ACTOR_OP,
        note: "Confirmed remote PR not created",
      });
      assert.strictEqual(afterFirst.mode, "read_only_recovery");
      assert.deepStrictEqual(afterFirst.pendingReconciliationRequestIds, [REQ_2]);

      // Reconciling REQ_2 clears all pending requests -> resumes normal mode.
      const afterSecond = yield* guard.reconcileRequestManual({
        requestId: REQ_2,
        actorId: ACTOR_OP,
        note: "Confirmed remote webhook already delivered",
      });
      assert.strictEqual(afterSecond.mode, "normal");
      assert.strictEqual((yield* guard.assertWriteAllowed(REQ_1)).allowed, true);
    }).pipe(Effect.provide(makeFakeReadOnlyRecoveryGuardPort().layer)),
  );

  it.effect("hard-refuses noninteractive harnesses on interactive builder assignments", () => {
    const policyController = makeFakeHarnessCapabilityPolicyPort();
    const noninteractiveProfile: HarnessCapabilityProfile = {
      family: "xai_grok_build",
      harnessName: "grok-batch-cli",
      os: "linux",
      track: "noninteractive",
      supportedRoles: ["builder", "reviewer", "verifier"],
      nativeSteering: "unsupported",
      safeFallback: false,
      interruption: "bounded_wait_only",
      evidenceAccess: true,
      recovery: true,
      unsupportedNotes: ["No interactive steering support"],
      qualifiedAtMs: 1000,
      evidenceDigestSha256: sha256("grok-evidence"),
    };
    const interactiveProfile: HarnessCapabilityProfile = {
      family: "anthropic_claude_code",
      harnessName: "claude-code",
      os: "windows",
      track: "interactive",
      supportedRoles: ["refiner", "builder", "reviewer", "verifier", "planner"],
      nativeSteering: "verified",
      safeFallback: true,
      interruption: "verified",
      evidenceAccess: true,
      recovery: true,
      unsupportedNotes: [],
      qualifiedAtMs: 1000,
      evidenceDigestSha256: sha256("claude-win-evidence"),
    };

    const stepNode: WorkflowStepNode = {
      nodeId: WorkflowNodeId.make("n-build"),
      kind: "step",
      label: "Interactive Build",
      role: TrimmedNonEmptyString.make("builder"),
      requiredPool: "interactive",
      requiredCapabilities: ["os.linux", "browser.chromium"],
    };

    return Effect.gen(function* () {
      const policy = yield* HarnessCapabilityPolicyPort;
      yield* policy.recordQualificationResult(noninteractiveProfile);
      yield* policy.recordQualificationResult(interactiveProfile);

      // Direct policy check refuses noninteractive builder.
      const refused = yield* Effect.exit(
        policy.assertEligibleForRole({
          family: "xai_grok_build",
          os: "linux",
          role: "builder",
          interactiveRequired: true,
        }),
      );
      assert.isTrue(Exit.isFailure(refused));

      // Noninteractive verifier (non-builder) is allowed.
      const verifierOk = yield* policy.assertEligibleForRole({
        family: "xai_grok_build",
        os: "linux",
        role: "verifier",
        interactiveRequired: false,
      });
      assert.strictEqual(verifierOk.eligible, true);

      // Interactive Windows builder is allowed.
      const winOk = yield* policy.assertEligibleForRole({
        family: "anthropic_claude_code",
        os: "windows",
        role: "builder",
        interactiveRequired: true,
      });
      assert.strictEqual(winOk.eligible, true);

      // StepGovernance thin enforcement seam also refuses the noninteractive harness!
      const governance = yield* StepGovernance.StepGovernance;
      const govCheck = yield* governance.checkCapabilities(stepNode, {
        capabilities: ["os.linux", "browser.chromium"],
        pool: "interactive",
        os: "linux",
        harnessFamily: "xai_grok_build",
      });
      assert.strictEqual(govCheck.eligible, false);
      if (!govCheck.eligible) {
        assert.isTrue(govCheck.reason.includes("noninteractive"));
      }
    }).pipe(Effect.provide(Layer.mergeAll(policyController.layer, StepGovernance.layer)));
  });

  it.effect(
    "routes ArtifactStore blobs through BlobStorageBackendPort and invokes DeletionHooksPort",
    () => {
      const blobController = makeFakeBlobStorageBackendPort();
      const hooksController = makeFakeDeletionHooksPort({ derivedCountPerArtifact: 3 });
      const testLayer = ArtifactStore.layer.pipe(
        Layer.provideMerge(Layer.effectDiscard(B2Migrations.runB2Migrations())),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-e-art-store-" })),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(blobController.layer),
        Layer.provideMerge(hooksController.layer),
      );
      return Effect.gen(function* () {
        const store = yield* ArtifactStorePort;
        const bytes = new TextEncoder().encode("android-back-button-evidence-png");
        const digest = sha256(bytes);
        const art = yield* store.record({
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          kind: "screenshot",
          mimeType: "image/png",
          bytes,
          binding: {
            buildId: TrimmedNonEmptyString.make("android-build-1"),
            headRevision: TrimmedNonEmptyString.make("abc123"),
            attemptId: ATTEMPT_1,
            criterionId: CriterionId.make("crit-android-back"),
            toolCallId: TrimmedNonEmptyString.make("tool-1"),
            contentSha256: digest,
            intentRevision: FactoryIntentRevision.make(1),
            viewers: [ACTOR_PM],
          },
        });
        assert.strictEqual(blobController.count(), 1);
        assert.strictEqual(yield* blobController.service.hasBlob(digest), true);

        const loaded = yield* store.readBytes(art.artifactId, ACTOR_PM);
        assert.deepStrictEqual(loaded.bytes, bytes);

        assert.isDefined(store.deleteArtifact);
        const deleted = yield* store.deleteArtifact!({
          artifactId: art.artifactId,
          actorId: ACTOR_OP,
          reason: "Retention expiry",
          projectId: PROJECT_A,
        });
        assert.strictEqual(deleted.deleted, true);
        assert.strictEqual(deleted.purgedDerivedCount, 3);
        assert.strictEqual(blobController.count(), 0);
        assert.strictEqual(hooksController.deletedArtifacts.length, 1);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect("wires EGateways stubs and HTTP ops routes cleanly", () =>
    Effect.gen(function* () {
      // RPC stub returns unimplemented cleanly.
      const rpc = yield* ERpcGateway;
      const rpcExit = yield* Effect.exit(rpc.getRolePolicies({}, TEST_SESSION));
      assert.isTrue(Exit.isFailure(rpcExit));

      // HTTP ops routes: /api/factory/ops/health/recovery returns 503 during read_only_recovery and 200 in normal mode.
      const mockSession: EnvironmentAuth.AuthenticatedSession = {
        sessionId: AuthSessionId.make("sess-1"),
        subject: "operator:bob",
        scopes: [AuthOrchestrationReadScope],
        method: "bearer-access-token",
        expiresAt: DateTime.makeUnsafe(1_700_000_060_000),
      };
      const mockAuthLayer = Layer.succeed(
        EnvironmentAuth.EnvironmentAuth,
        EnvironmentAuth.EnvironmentAuth.of({
          authenticateHttpRequest: () => Effect.succeed(mockSession),
        } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
      );

      const liveGatewayLayer = Layer.succeed(
        EHttpGateway,
        EHttpGateway.of({
          exportAuditLog: () =>
            Effect.succeed({
              _tag: "Ok" as const,
              contentType: "application/json",
              content: '{"events":[]}',
              filename: "audit-export.json",
              digestSha256: sha256("audit-export"),
              chainValid: true,
            }),
          getRecoveryHealth: () =>
            Effect.succeed({
              _tag: "Ok" as const,
              recovery: {
                mode: "read_only_recovery" as const,
                restoredFromBackupId: BackupId.make("backup:42"),
                pendingReconciliationRequestIds: [REQ_1],
                missingBlobCount: 0,
              },
            }),
        }),
      );

      const webHandler = HttpRouter.toWebHandler(
        ServerHttp.layerFactoryEOpsRoutes.pipe(
          Layer.provideMerge(Layer.mergeAll(mockAuthLayer, liveGatewayLayer)),
        ),
        { disableLogger: true },
      );

      try {
        const exportResp = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://localhost/api/factory/ops/audit/export?format=json", {
              method: "GET",
            }),
          ),
        );
        assert.strictEqual(exportResp.status, 200);
        assert.strictEqual(exportResp.headers.get("x-factory-audit-chain-valid"), "true");

        const healthResp = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://localhost/api/factory/ops/health/recovery", {
              method: "GET",
            }),
          ),
        );
        assert.strictEqual(healthResp.status, 503);
      } finally {
        yield* Effect.promise(() => webHandler.dispose());
      }

      // Stub HTTP gateway returns 501 for export and 200 normal for recovery health.
      const stubHandler = HttpRouter.toWebHandler(
        ServerHttp.layerFactoryEOpsRoutes.pipe(
          Layer.provideMerge(Layer.mergeAll(mockAuthLayer, layerHttpStub)),
        ),
        { disableLogger: true },
      );
      try {
        const stubExport = yield* Effect.promise(() =>
          stubHandler.handler(
            new Request("http://localhost/api/factory/ops/audit/export?format=json", {
              method: "GET",
            }),
          ),
        );
        assert.strictEqual(stubExport.status, 501);

        const stubHealth = yield* Effect.promise(() =>
          stubHandler.handler(
            new Request("http://localhost/api/factory/ops/health/recovery", {
              method: "GET",
            }),
          ),
        );
        assert.strictEqual(stubHealth.status, 200);
      } finally {
        yield* Effect.promise(() => stubHandler.dispose());
      }
    }).pipe(Effect.provide(Layer.mergeAll(layerRpcStub, layerHttpStub))),
  );

  it.effect("provides a combined FakeEPortsBundle layer with all 9 E ports", () => {
    const bundle = makeFakeEPortsBundle();
    return Effect.gen(function* () {
      assert.isDefined(yield* OrgRolePolicyPort);
      assert.isDefined(yield* CredentialStatusPort);
      assert.isDefined(yield* BudgetEnforcementPort);
      assert.isDefined(yield* AuditLogPort);
      assert.isDefined(yield* DeletionHooksPort);
      assert.isDefined(yield* RetentionDeletionPort);
      assert.isDefined(yield* ReadOnlyRecoveryGuardPort);
      assert.isDefined(yield* BlobStorageBackendPort);
      assert.isDefined(yield* HarnessCapabilityPolicyPort);
    }).pipe(Effect.provide(bundle.layer));
  });
});
