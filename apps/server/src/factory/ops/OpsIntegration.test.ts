// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import {
  WorkflowDefId,
  WorkflowNodeId,
  type WorkflowStepNode,
} from "@t3tools/contracts/factoryAuthoring";
import { BackupId } from "@t3tools/contracts/factoryCompliance";
import { ArtifactId, CriterionId } from "@t3tools/contracts/factoryEvidence";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import { RunOutcomeId, type AttributableRunOutcome } from "@t3tools/contracts/factoryOrg";
import { SteeringAuthorId, SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerHttp from "../../http.ts";
import { hasPendingMigrations, runMigrations } from "../../persistence/Migrations.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { SchedulerPort } from "../fleet/scheduler/SchedulerPort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import * as ArtifactStore from "../evidence/artifacts/ArtifactStore.ts";
import * as VerdictStore from "../evidence/verdicts/VerdictStore.ts";
import * as LeaseStore from "../fleet/leases/LeaseStore.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import * as AffinityPolicy from "../fleet/scheduler/AffinityPolicy.ts";
import * as FleetScheduler from "../fleet/scheduler/FleetScheduler.ts";
import * as SlotPoolManager from "../fleet/scheduler/SlotPoolManager.ts";
import * as StepGovernance from "../interpreter/StepGovernance.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import * as CredentialVaultManager from "../org/credentials/CredentialVaultManager.ts";
import {
  renderCompatibilityMatrixMarkdown,
  summarizeCompatibilityMatrix,
} from "../providers/CompatibilityMatrix.ts";
import { ALL_PROVIDER_FAMILIES } from "../providers/HarnessCapabilityPolicy.ts";
import { makeDefaultProviderAdapters } from "../providers/ProviderAdapters.ts";
import * as QualificationRunner from "../providers/QualificationRunner.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import * as OutboundEffectSender from "../steering/OutboundEffectSender.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import { hasPendingEMigrations, runEMigrations } from "./OpsMigrations.ts";
import * as ERuntime from "./OpsRuntime.ts";
import { makeFakeBlobStorageBackendPort, makeFakeDeletionHooksPort } from "./fakes/FakeOpsPorts.ts";
import { AuditLogPort } from "./audit/AuditLogPort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import { CredentialStatusPort } from "../org/credentials/CredentialStatusPort.ts";
import { EHttpGateway, ERpcGateway, type ERpcSession } from "./OpsGateways.ts";
import { HarnessCapabilityPolicyPort } from "../providers/HarnessCapabilityPolicyPort.ts";
import { ReadOnlyRecoveryGuardPort } from "./backup/ReadOnlyRecoveryGuardPort.ts";

const sha256 = (value: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const PROJECT_ALPHA = ProjectId.make("project:e-alpha");
const REQ_1 = FactoryRequestId.make("req:e-1");
const REQ_2 = FactoryRequestId.make("req:e-2");
const RUN_1 = FactoryRunId.make("run:e-1");
const STEP_BUILD = FactoryStepId.make("step:e-build");
const ATTEMPT_1 = FactoryAttemptId.make("att:e-1");
const OPERATOR_ID = SteeringAuthorId.make("operator:e-admin");
const OPERATOR_SESSION: ERpcSession = {
  subject: "operator:e-admin",
  scopes: [AuthOrchestrationReadScope],
};

const makeEStack = (options?: ERuntime.ERuntimeOptions) => {
  const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const roleLayer = ProjectRoleStore.layer.pipe(Layer.provide(sqlLayer));
  const eLayer = ERuntime.layerWith(options).pipe(
    Layer.provideMerge(roleLayer),
    Layer.provideMerge(sqlLayer),
  );
  return Layer.mergeAll(sqlLayer, roleLayer, eLayer);
};

describe("Milestone E Wave 2 end-to-end real-SQLite integration", () => {
  it.effect(
    "1. runs full runMigrations() idempotently (including Evidence #4, Fleet #5, and all 3 E ledgers) and persists android criteria + windows workers",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.isTrue(yield* hasPendingMigrations());
        assert.isTrue(yield* hasPendingEMigrations());

        yield* runMigrations();
        assert.isFalse(yield* hasPendingMigrations());
        assert.isFalse(yield* hasPendingEMigrations());

        // Verify all 3 Milestone E migration ledgers plus Evidence #4 and Fleet #5 are recorded.
        const ledgers = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table'
            AND name IN (
              'factory_evidence_sql_migrations',
              'factory_fleet_sql_migrations',
              'factory_org_policy_sql_migrations',
              'factory_compliance_sql_migrations',
              'factory_provider_qual_sql_migrations'
            )
          ORDER BY name ASC
        `;
        assert.deepStrictEqual(
          ledgers.map((r) => r.name),
          [
            "factory_compliance_sql_migrations",
            "factory_evidence_sql_migrations",
            "factory_fleet_sql_migrations",
            "factory_org_policy_sql_migrations",
            "factory_provider_qual_sql_migrations",
          ],
        );

        const [evidenceMax] = yield* sql<{ readonly id: number }>`
          SELECT MAX(migration_id) AS id FROM factory_evidence_sql_migrations
        `;
        const [fleetMax] = yield* sql<{ readonly id: number }>`
          SELECT MAX(migration_id) AS id FROM factory_fleet_sql_migrations
        `;
        assert.strictEqual(evidenceMax?.id, 5);
        assert.strictEqual(fleetMax?.id, 6);
        const wipeColumns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(factory_fleet_wipe_credentials)`;
        assert.deepStrictEqual(
          wipeColumns.map((column) => column.name),
          ["worker_id", "credential_id"],
        );

        // Persist an "android" criterion through live VerdictStore.
        const verdicts = yield* VerdictPort;
        const expectationText = TrimmedNonEmptyString.make(
          "Emulator renders signed-in dashboard with zero ANR crashes.",
        );
        const frozen = yield* verdicts.freezeCriteria({
          requestId: REQ_1,
          intentRevision: FactoryIntentRevision.make(1),
          criteria: [
            {
              criterionId: CriterionId.make("crit:android-login"),
              requestId: REQ_1,
              intentRevision: FactoryIntentRevision.make(1),
              platform: "android",
              title: TrimmedNonEmptyString.make("Android APK boots to home screen"),
              expectationText,
              textSha256: sha256(expectationText),
              scopeStepIds: [STEP_BUILD],
              createdAtMs: 1_700_000_000_000,
            },
          ],
        });
        assert.strictEqual(frozen.length, 1);
        assert.strictEqual(frozen[0]!.platform, "android");

        const loadedCriteria = yield* verdicts.listCriteria(REQ_1, FactoryIntentRevision.make(1));
        assert.strictEqual(loadedCriteria.length, 1);
        assert.strictEqual(loadedCriteria[0]!.platform, "android");

        // Enroll a "windows" worker through live WorkerRegistry.
        const workers = yield* WorkerRegistryPort;
        const enrolled = yield* workers.enroll({
          workerId: WorkerId.make("worker:win-ci-01"),
          hostName: "win-build-01.internal",
          os: "windows",
          labels: { pool: "windows-browser", arch: "x64" },
          capabilities: ["os.windows", "browser.chromium"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
          isolationMode: "os_user_and_exclusive_slot",
          enrolledAtMs: 1_700_000_000_100,
        });
        assert.strictEqual(enrolled.worker.os, "windows");

        const fetchedWorker = yield* workers.getWorker(WorkerId.make("worker:win-ci-01"));
        assert.isTrue(Option.isSome(fetchedWorker));
        if (Option.isSome(fetchedWorker)) {
          assert.strictEqual(fetchedWorker.value.os, "windows");
        }

        // Idempotent under PRAGMA query_only = ON (read-only startup check takes zero write locks).
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingMigrations());
        assert.isFalse(yield* hasPendingEMigrations());
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* runEMigrations(), []);
      }).pipe(
        Effect.provide(
          (() => {
            const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
            const coordinatorLayer = FactoryCoordinator.layer.pipe(Layer.provide(sqlLayer));
            const steeringCoord = SteeringCoordinatorAdapter.layer.pipe(
              Layer.provide(Layer.mergeAll(sqlLayer, coordinatorLayer, SteeringIdentity.layer)),
            );
            const decisionsLayer = SteeringDecisions.layer.pipe(
              Layer.provide(Layer.mergeAll(sqlLayer, steeringCoord, SteeringIdentity.layer)),
            );
            return Layer.mergeAll(
              sqlLayer,
              VerdictStore.layer.pipe(
                Layer.provide(Layer.mergeAll(sqlLayer, decisionsLayer, SteeringIdentity.layer)),
              ),
              WorkerRegistry.layer.pipe(Layer.provide(sqlLayer)),
              ERuntime.layer.pipe(Layer.provide(sqlLayer)),
            );
          })(),
        ),
      ),
  );

  it.effect(
    "2. hot credential rotation takes effect immediately without restart; revocation refuses OutboundDispatcher (credential_revoked), terminates active sessions, and logs valid hash-chained audit entries",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();

        const roles = yield* ProjectRoleStore.ProjectRoleStore;
        yield* roles.registerPrincipal({
          actorId: OPERATOR_ID,
          subject: OPERATOR_SESSION.subject,
          displayName: "E Operator",
          globalOperator: true,
        });
        yield* roles.bindRequestProject(REQ_1, PROJECT_ALPHA);

        const vault = yield* CredentialVaultManager.CredentialVaultManager;
        const credentials = yield* CredentialStatusPort;
        const audit = yield* AuditLogPort;
        const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;

        // Seed credential v1 and verify immediate resolution.
        const rotated1 = yield* credentials.rotate({
          projectId: PROJECT_ALPHA,
          secretName: "github_token",
          secretValue: "ghp_initial_v1_secret",
          actorId: OPERATOR_ID,
          nowMs: 1_700_000_010_000,
        });
        assert.strictEqual(rotated1.credential.version, 1);
        assert.strictEqual(rotated1.previousVersion, null);

        const resolvedV1 = yield* credentials.resolveActiveSecret(PROJECT_ALPHA, "github_token");
        assert.strictEqual(resolvedV1.secretValue, "ghp_initial_v1_secret");

        // Hot-rotate to v2 without restarting any service: next call immediately sees v2.
        const rotated2 = yield* credentials.rotate({
          projectId: PROJECT_ALPHA,
          secretName: "github_token",
          secretValue: "ghp_hot_rotated_v2_secret",
          actorId: OPERATOR_ID,
          nowMs: 1_700_000_020_000,
        });
        assert.strictEqual(rotated2.credential.version, 2);
        assert.strictEqual(rotated2.previousVersion, 1);

        const resolvedV2 = yield* credentials.resolveActiveSecret(PROJECT_ALPHA, "github_token");
        assert.strictEqual(resolvedV2.secretValue, "ghp_hot_rotated_v2_secret");
        assert.strictEqual(resolvedV2.version, 2);

        // Register an active provider session tied to this credential.
        let sessionTerminated = false;
        yield* credentials.registerActiveSession({
          sessionId: "sess:e-live-1",
          credentialId: rotated2.credential.credentialId,
          projectId: PROJECT_ALPHA,
          secretName: "github_token",
          onTerminate: () =>
            Effect.sync(() => {
              sessionTerminated = true;
            }),
        });

        // OutboundDispatcher succeeds while credential is active and records an "effect" audit entry.
        const beforeKey = SteeringEffectKey.make("push:e:before-revoke");
        const claimedOk = yield* dispatcher.claim({
          effectKey: beforeKey,
          effectType: "git_push",
          requestId: REQ_1,
          stepId: STEP_BUILD,
          attemptId: ATTEMPT_1,
          projectId: PROJECT_ALPHA,
          secretName: "github_token",
          credentialId: rotated2.credential.credentialId,
          fence: {
            leaseFence: FactoryLeaseFence.make(1),
            emitterId: FactoryEmitterId.make("runner:e-1"),
            emitterEpoch: FactoryEmitterEpoch.make(1),
            turnEpoch: FactoryTurnEpoch.make(1),
          },
          payload: '{"ref":"refs/heads/factory/e-1"}',
        });
        assert.strictEqual(claimedOk._tag, "Claimed");

        const sentOk = yield* dispatcher.dispatch(beforeKey);
        assert.strictEqual(sentOk._tag, "Confirmed");

        // Revoke credential via live ERpcGateway: terminates active session immediately.
        const eRpc = yield* ERpcGateway;
        const revokeResult = yield* eRpc.revokeCredential(
          {
            projectId: PROJECT_ALPHA,
            secretName: "github_token",
            credentialId: rotated2.credential.credentialId,
            reason: "Compromised token drill",
          },
          OPERATOR_SESSION,
        );
        assert.strictEqual(revokeResult.credential.status, "revoked");
        assert.strictEqual(revokeResult.terminatedSessionsCount, 1);
        assert.isTrue(sessionTerminated);

        // Next OutboundDispatcher claim using that credential is immediately refused with `credential_revoked`.
        const refused = yield* dispatcher.claim({
          effectKey: SteeringEffectKey.make("push:e:after-revoke"),
          effectType: "git_push",
          requestId: REQ_1,
          stepId: STEP_BUILD,
          attemptId: ATTEMPT_1,
          projectId: PROJECT_ALPHA,
          secretName: "github_token",
          credentialId: rotated2.credential.credentialId,
          fence: {
            leaseFence: FactoryLeaseFence.make(1),
            emitterId: FactoryEmitterId.make("runner:e-1"),
            emitterEpoch: FactoryEmitterEpoch.make(1),
            turnEpoch: FactoryTurnEpoch.make(1),
          },
          payload: '{"ref":"refs/heads/factory/e-2"}',
        });
        assert.strictEqual(refused._tag, "Refused");
        if (refused._tag === "Refused") {
          assert.strictEqual(refused.reason, "credential_revoked");
        }

        // Verify revocation history + tamper-evident hash-chained AuditLogStore records both "effect" and "credential" entries.
        const history = yield* vault.getRevocationHistory(PROJECT_ALPHA);
        assert.strictEqual(history.length, 1);

        const credentialAudits = yield* audit.query({
          projectId: PROJECT_ALPHA,
          category: "credential",
        });
        const effectAudits = yield* audit.query({
          projectId: PROJECT_ALPHA,
          category: "effect",
        });
        assert.isAtLeast(credentialAudits.length, 3); // rotate v1, rotate v2, revoke
        assert.isAtLeast(effectAudits.length, 1); // outbound effect dispatch

        const chain = yield* audit.verifyHashChain();
        assert.isTrue(chain.valid);
        assert.isAtLeast(chain.checkedCount, 4);
      }).pipe(
        Effect.provide(
          (() => {
            const base = makeEStack();
            const fakeCoordinator = FakeSteeringCoordinator.layer({
              step: { _tag: "Active", currentAttemptId: ATTEMPT_1 },
              pm: OPERATOR_ID,
              attempt: {
                requestId: REQ_1,
                stepId: STEP_BUILD,
                intentRevision: FactoryIntentRevision.make(0),
              },
            });
            const fakeSender = Layer.succeed(
              OutboundEffectSender.OutboundEffectSender,
              OutboundEffectSender.OutboundEffectSender.of({
                capabilities: () => null,
                send: () => Effect.succeed({ _tag: "Confirmed" as const, remoteRef: "sha-e-ok" }),
                readback: () => Effect.succeed({ _tag: "Unknown" as const }),
              }),
            );
            const dispatcherLayer = OutboundDispatcher.layerWith({
              sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
            }).pipe(
              Layer.provideMerge(fakeSender),
              Layer.provideMerge(FactoryDrainControl.layer),
              Layer.provideMerge(fakeCoordinator),
              Layer.provideMerge(base),
            );
            return dispatcherLayer;
          })(),
        ),
      ),
  );

  it.effect(
    "3. budget cap enforcement stops execution cleanly with budget_cap_reached and records immutable AttributableRunOutcome rows in RunOutcomeLedger",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();

        const roles = yield* ProjectRoleStore.ProjectRoleStore;
        yield* roles.registerPrincipal({
          actorId: OPERATOR_ID,
          subject: OPERATOR_SESSION.subject,
          displayName: "E Operator",
          globalOperator: true,
        });
        yield* roles.bindRequestProject(REQ_1, PROJECT_ALPHA);

        const eRpc = yield* ERpcGateway;
        const budgets = yield* BudgetEnforcementPort;
        const tracker = yield* BudgetTracker.BudgetTracker;
        const outcomeLedger = yield* RunOutcomeLedger.RunOutcomeLedger;
        const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;

        // Configure tight per-request cap via live ERpcGateway: max 2 turns / $5.00.
        const capResult = yield* eRpc.setBudgetCap(
          {
            scopeKind: "request",
            scopeId: REQ_1,
            projectId: PROJECT_ALPHA,
            requestId: REQ_1,
            cap: { maxTurns: 2, maxDurationMs: 60_000, maxCostUsd: 5.0 },
          },
          OPERATOR_SESSION,
        );
        assert.strictEqual(capResult.usage.exceeded, false);

        // Before breach, checkCanProceed allows execution.
        const beforeCheck = yield* budgets.checkCanProceed({
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
        });
        assert.strictEqual(beforeCheck.allowed, true);

        // Record usage that crosses maxTurns (3 > 2).
        const usageResult = yield* budgets.recordUsage({
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          turnsDelta: 3,
          durationMsDelta: 12_500,
          costUsdDelta: 1.75,
          nowMs: 1_700_000_050_000,
        });
        assert.isTrue(usageResult.breached);
        assert.strictEqual(usageResult.breachReason, "max_turns");

        const afterCheck = yield* budgets.checkCanProceed({
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
        });
        assert.strictEqual(afterCheck.allowed, false);

        // OutboundDispatcher refuses cleanly with `budget_cap_reached`.
        const refused = yield* dispatcher.claim({
          effectKey: SteeringEffectKey.make("push:e:over-budget"),
          effectType: "git_push",
          requestId: REQ_1,
          stepId: STEP_BUILD,
          attemptId: ATTEMPT_1,
          projectId: PROJECT_ALPHA,
          fence: {
            leaseFence: FactoryLeaseFence.make(1),
            emitterId: FactoryEmitterId.make("runner:e-1"),
            emitterEpoch: FactoryEmitterEpoch.make(1),
            turnEpoch: FactoryTurnEpoch.make(1),
          },
          payload: '{"ref":"refs/heads/factory/budget-stopped"}',
        });
        assert.strictEqual(refused._tag, "Refused");
        if (refused._tag === "Refused") {
          assert.strictEqual(refused.reason, "budget_cap_reached");
        }

        const budgetEvents = yield* tracker.listBudgetEvents({
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
        });
        assert.isTrue(budgetEvents.some((e) => e.eventKind === "budget_cap_reached"));

        // Record attributable run outcome (Milestone E -> Milestone F handoff ledger).
        const outcome: AttributableRunOutcome = {
          outcomeId: RunOutcomeId.make("outcome:e-budget-stop-1"),
          runId: RUN_1,
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          workflowId: WorkflowDefId.make("wf:e-default"),
          workflowVersion: PositiveInt.make(1),
          harnessFamily: "openai_codex",
          modelId: TrimmedNonEmptyString.make("gpt-5-codex"),
          effortLevel: TrimmedNonEmptyString.make("high"),
          verdictCounts: {
            pass: NonNegativeInt.make(0),
            fail: NonNegativeInt.make(0),
            blocked: NonNegativeInt.make(1),
            exception: NonNegativeInt.make(0),
          },
          totalCostUsd: 1.75,
          totalDurationMs: NonNegativeInt.make(12_500),
          failureSignatures: [TrimmedNonEmptyString.make("budget_cap_reached:max_turns")],
          completedAtMs: NonNegativeInt.make(1_700_000_055_000),
        };
        yield* outcomeLedger.recordRunOutcome(outcome);

        const listed = yield* eRpc.listAttributableOutcomes(
          { projectId: PROJECT_ALPHA },
          OPERATOR_SESSION,
        );
        assert.strictEqual(listed.outcomes.length, 1);
        assert.strictEqual(listed.outcomes[0]!.outcomeId, outcome.outcomeId);
        assert.deepStrictEqual(listed.outcomes[0]!.failureSignatures, [
          "budget_cap_reached:max_turns",
        ]);

        // SQLite trigger guarantees immutability: UPDATE and DELETE both fail.
        const updateExit = yield* Effect.exit(sql`
          UPDATE factory_run_outcomes SET total_cost_usd = 0 WHERE outcome_id = ${outcome.outcomeId}
        `);
        const deleteExit = yield* Effect.exit(sql`
          DELETE FROM factory_run_outcomes WHERE outcome_id = ${outcome.outcomeId}
        `);
        assert.isTrue(Exit.isFailure(updateExit));
        assert.isTrue(Exit.isFailure(deleteExit));
      }).pipe(
        Effect.provide(
          (() => {
            const base = makeEStack();
            const fakeCoordinator = FakeSteeringCoordinator.layer({
              step: { _tag: "Active", currentAttemptId: ATTEMPT_1 },
              pm: OPERATOR_ID,
              attempt: {
                requestId: REQ_1,
                stepId: STEP_BUILD,
                intentRevision: FactoryIntentRevision.make(0),
              },
            });
            const fakeSender = Layer.succeed(
              OutboundEffectSender.OutboundEffectSender,
              OutboundEffectSender.OutboundEffectSender.of({
                capabilities: () => null,
                send: () => Effect.succeed({ _tag: "Confirmed" as const, remoteRef: "unused" }),
                readback: () => Effect.succeed({ _tag: "Unknown" as const }),
              }),
            );
            const dispatcherLayer = OutboundDispatcher.layerWith({
              sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
            }).pipe(
              Layer.provideMerge(fakeSender),
              Layer.provideMerge(FactoryDrainControl.layer),
              Layer.provideMerge(fakeCoordinator),
              Layer.provideMerge(base),
            );
            return dispatcherLayer;
          })(),
        ),
      ),
  );

  it.effect(
    "4. legal hold blocks artifact deletion until released, then cascading deletion removes blob + writes tombstone + invokes DeletionHooksPort; ReadOnlyRecoveryGuard blocks writes (HTTP 503) until reconciled (HTTP 200)",
    () => {
      const blobController = makeFakeBlobStorageBackendPort();
      const deletionHooksController = makeFakeDeletionHooksPort();
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();

        const roles = yield* ProjectRoleStore.ProjectRoleStore;
        yield* roles.registerPrincipal({
          actorId: OPERATOR_ID,
          subject: OPERATOR_SESSION.subject,
          displayName: "E Operator",
          globalOperator: true,
        });
        yield* roles.bindRequestProject(REQ_1, PROJECT_ALPHA);
        yield* roles.bindRequestProject(REQ_2, PROJECT_ALPHA);

        const artifactStore = yield* ArtifactStorePort;
        const eRpc = yield* ERpcGateway;
        const recoveryGuard = yield* ReadOnlyRecoveryGuardPort;
        const httpGateway = yield* EHttpGateway;

        // Record a real verification artifact (writes SQLite metadata + blob into BlobStorageBackendPort).
        const payloadBytes = new TextEncoder().encode("fake-png-evidence-bytes-for-e2e");
        const contentSha = sha256(payloadBytes);
        const artifactId = ArtifactId.make("art:e-legal-hold-1");
        yield* artifactStore.record({
          artifactId,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_BUILD,
          kind: "screenshot",
          mimeType: "image/png",
          binding: {
            buildId: TrimmedNonEmptyString.make("build:e-1"),
            headRevision: TrimmedNonEmptyString.make("deadbeef1234"),
            attemptId: ATTEMPT_1,
            criterionId: CriterionId.make("crit:e-1"),
            toolCallId: TrimmedNonEmptyString.make("tool:e-1"),
            contentSha256: contentSha,
            intentRevision: FactoryIntentRevision.make(1),
            viewers: [SteeringAuthorId.make("environment-owner")],
          },
          bytes: payloadBytes,
          recordedAtMs: 1_700_000_100_000,
        });
        assert.isTrue(yield* blobController.service.hasBlob(contentSha));

        // Place legal hold on the artifact via ERpcGateway.
        const { hold } = yield* eRpc.createLegalHold(
          {
            projectId: PROJECT_ALPHA,
            targetKind: "artifact",
            targetId: artifactId,
            reason: "Active regulatory preservation order",
          },
          OPERATOR_SESSION,
        );

        // Attempt deletion while legal hold is active: must be blocked (blob & row remain intact).
        const blockedDelete = yield* eRpc.requestArtifactDeletion(
          {
            projectId: PROJECT_ALPHA,
            artifactId,
            reason: "Retention cleanup attempt",
          },
          OPERATOR_SESSION,
        );
        assert.strictEqual(blockedDelete.deleted, false);
        assert.strictEqual(blockedDelete.blockedByHoldId, hold.holdId);
        assert.isTrue(yield* blobController.service.hasBlob(contentSha));
        assert.strictEqual(deletionHooksController.deletedArtifacts.length, 0);

        // Release legal hold via ERpcGateway.
        const { hold: releasedHold } = yield* eRpc.releaseLegalHold(
          {
            projectId: PROJECT_ALPHA,
            holdId: hold.holdId,
            reason: "Preservation order lifted",
          },
          OPERATOR_SESSION,
        );
        assert.isNotNull(releasedHold.releasedAtMs);

        // Retry cascading deletion: removes blob, deletes metadata row, writes tombstone, invokes DeletionHooksPort!
        const deletedResult = yield* eRpc.requestArtifactDeletion(
          {
            projectId: PROJECT_ALPHA,
            artifactId,
            reason: "Post-hold cascading purge",
          },
          OPERATOR_SESSION,
        );
        assert.strictEqual(deletedResult.deleted, true);
        assert.isNull(deletedResult.blockedByHoldId);
        assert.isNotNull(deletedResult.tombstoneRecordedAtMs);
        assert.isAtLeast(deletedResult.purgedDerivedCount, 1);
        assert.isFalse(yield* blobController.service.hasBlob(contentSha));
        assert.strictEqual(deletionHooksController.deletedArtifacts.length, 1);
        assert.strictEqual(deletionHooksController.deletedArtifacts[0]!.artifactId, artifactId);

        const tombstones = yield* sql<{ readonly target_id: string }>`
          SELECT target_id FROM factory_deletion_tombstones WHERE target_id = ${artifactId}
        `;
        assert.strictEqual(tombstones.length, 1);

        // Enter read-only recovery mode (simulating point-in-time restore with pending request reconciliation).
        const entered = yield* recoveryGuard.enterReadOnlyRecovery({
          backupId: BackupId.make("backup:e-pit-1"),
          pendingRequestIds: [REQ_2],
          missingBlobCount: 0,
          enteredAtMs: 1_700_000_200_000,
        });
        assert.strictEqual(entered.mode, "read_only_recovery");

        // Write check blocks writes on REQ_2 with reason `read_only_recovery`.
        const writeCheckBlocked = yield* recoveryGuard.assertWriteAllowed(REQ_2);
        assert.strictEqual(writeCheckBlocked.allowed, false);
        assert.strictEqual(writeCheckBlocked.mode, "read_only_recovery");

        // Live OpsHttpHandler mounted on ServerHttp.layerFactoryEOpsRoutes returns HTTP 503 while in read_only_recovery.
        const mockAuthLayer = Layer.succeed(
          EnvironmentAuth.EnvironmentAuth,
          EnvironmentAuth.EnvironmentAuth.of({
            authenticateHttpRequest: () =>
              Effect.succeed({
                sessionId: AuthSessionId.make("sess:e-http"),
                subject: OPERATOR_SESSION.subject,
                role: "owner" as const,
                scopes: [AuthOrchestrationReadScope],
                client: { label: "e-test", ipAddress: "127.0.0.1", userAgent: "vitest" },
                issuedAt: DateTime.makeUnsafe(1_700_000_000_000),
                expiresAt: DateTime.makeUnsafe(1_700_000_999_000),
              }),
          } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
        );
        const webHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryEOpsRoutes.pipe(
            Layer.provideMerge(
              Layer.mergeAll(mockAuthLayer, Layer.succeed(EHttpGateway, httpGateway)),
            ),
          ),
          { disableLogger: true },
        );

        try {
          const resp503 = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://localhost/api/factory/ops/health/recovery", { method: "GET" }),
            ),
          );
          assert.strictEqual(resp503.status, 503);

          // Coordinator write (`registerAttempt`) is blocked while in read-only recovery.
          const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
          const blockedAttempt = yield* Effect.exit(
            coordinator.registerAttempt({
              requestId: REQ_2,
              runId: RUN_1,
              stepId: STEP_BUILD,
              parentStepId: null,
              attemptId: ATTEMPT_1,
              label: "Recovery-blocked builder attempt",
            }),
          );
          assert.isTrue(Exit.isFailure(blockedAttempt));

          // Reconcile pending request via ERpcGateway -> mode returns to "normal" and HTTP returns 200!
          const reconciled = yield* eRpc.markManualReconciliationComplete(
            {
              requestId: REQ_2,
              note: "Verified downstream state manually after restore",
            },
            OPERATOR_SESSION,
          );
          assert.strictEqual(reconciled.recovery.mode, "normal");
          assert.deepStrictEqual(reconciled.recovery.pendingReconciliationRequestIds, []);

          const writeCheckRestored = yield* recoveryGuard.assertWriteAllowed(REQ_2);
          assert.strictEqual(writeCheckRestored.allowed, true);
          assert.strictEqual(writeCheckRestored.mode, "normal");

          const resp200 = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://localhost/api/factory/ops/health/recovery", { method: "GET" }),
            ),
          );
          assert.strictEqual(resp200.status, 200);
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }).pipe(
        Effect.provide(
          (() => {
            const base = makeEStack({
              blobStorageBackend: blobController.layer,
              deletionHooks: deletionHooksController.layer,
            });
            const artifactLayer = ArtifactStore.layer.pipe(
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-e-int-art-" }),
              ),
              Layer.provideMerge(NodeServices.layer),
              Layer.provideMerge(blobController.layer),
              Layer.provideMerge(deletionHooksController.layer),
              Layer.provideMerge(base),
            );
            const coordinatorLayer = FactoryCoordinator.layer.pipe(Layer.provide(base));
            return Layer.mergeAll(base, artifactLayer, coordinatorLayer);
          })(),
        ),
      );
    },
  );

  it.effect(
    "5. HarnessCapabilityPolicy records tested profiles across all 5 provider families, hard-refuses noninteractive harness on interactive builder via FleetScheduler + StepGovernance, and renders tested-only CompatibilityMatrix rows",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();

        const roles = yield* ProjectRoleStore.ProjectRoleStore;
        yield* roles.registerPrincipal({
          actorId: OPERATOR_ID,
          subject: OPERATOR_SESSION.subject,
          displayName: "E Operator",
          globalOperator: true,
        });

        const runner = yield* QualificationRunner.QualificationRunner;
        const policy = yield* HarnessCapabilityPolicyPort;
        const eRpc = yield* ERpcGateway;
        const workers = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const stepGov = yield* StepGovernance.StepGovernance;

        // Qualify all 5 provider families on macos; meta_muse_code is noninteractive by default and we also test xai_grok_build as noninteractive.
        const adapters = makeDefaultProviderAdapters({
          xai_grok_build: {
            track1Overrides: {
              raceMatrixPassed: false,
              steeringDrillsPassed: false,
              nativeSteering: "unsupported",
              safeFallback: false,
              interruption: "unsupported",
            },
          },
        });

        for (const family of ALL_PROVIDER_FAMILIES) {
          const report = yield* runner.qualify({
            adapter: adapters[family],
            os: "macos",
            persistToPolicy: true,
            enabledForDeployment: true,
          });
          if (family === "xai_grok_build" || family === "meta_muse_code") {
            assert.strictEqual(report.assignedTrack, "noninteractive");
            assert.strictEqual(report.profile.track, "noninteractive");
          } else {
            assert.strictEqual(report.assignedTrack, "interactive");
            assert.strictEqual(report.profile.track, "interactive");
          }
        }

        // Compatibility matrix queried via live ERpcGateway: 5 tested macos rows + untested rows for unexecuted (harness, linux/windows) pairs.
        const matrix = yield* eRpc.listCompatibilityMatrix({}, OPERATOR_SESSION);
        assert.strictEqual(matrix.rows.length, 15); // 5 families × 3 OSes

        const macosRows = matrix.rows.filter((r) => r.os === "macos");
        assert.strictEqual(macosRows.length, 5);
        for (const row of macosRows) {
          assert.notStrictEqual(row.status, "untested");
          assert.isNotNull(row.profile);
        }

        // Unexecuted (harness, linux/windows) pairs MUST remain `untested` with null profile (never assumed!).
        const untestedRows = matrix.rows.filter((r) => r.os !== "macos");
        assert.strictEqual(untestedRows.length, 10);
        for (const row of untestedRows) {
          assert.strictEqual(row.status, "untested");
          assert.isNull(row.profile);
        }

        // Summary and rendered markdown accurately reflect tested-only evidence.
        const summary = summarizeCompatibilityMatrix(matrix.rows);
        assert.strictEqual(summary.untestedCount, 10);
        assert.strictEqual(summary.totalRows, 15);
        const markdown = renderCompatibilityMatrixMarkdown(matrix.rows);
        assert.include(markdown, "untested");
        for (const family of ALL_PROVIDER_FAMILIES) {
          assert.include(markdown, family);
        }

        // Enroll an active macOS worker so FleetScheduler exercises live HarnessCapabilityPolicyPort gating.
        yield* TestClock.setTime(1_700_000_300_000);
        const enrolled = yield* workers.enroll({
          workerId: WorkerId.make("worker:mac-qual-1"),
          hostName: "mac-qual-01.local",
          os: "macos",
          labels: { pool: "interactive" },
          capabilities: ["os.macos", "browser.playwright"],
          interactiveSlotsTotal: 2,
          headlessSlotsTotal: 2,
          isolationMode: "os_user_and_exclusive_slot",
          enrolledAtMs: 1_700_000_300_000,
        });
        yield* workers.checkIn({
          workerId: enrolled.worker.workerId,
          bearerToken: enrolled.enrollmentToken,
        });

        // FleetScheduler hard-refuses assigning a `noninteractive` harness (`xai_grok_build`) to an interactive `builder`!
        const schedExit = yield* Effect.exit(
          scheduler.requestSlot({
            projectId: PROJECT_ALPHA,
            requestId: REQ_1,
            runId: RUN_1,
            stepId: STEP_BUILD,
            requiredPool: "interactive",
            requiredCapabilities: ["os.macos"],
            harnessFamily: "xai_grok_build",
            agentRole: "builder",
            nowMs: 1_700_000_301_000,
          }),
        );
        assert.isTrue(Exit.isFailure(schedExit));
        if (Exit.isFailure(schedExit)) {
          const err = Cause.squash(schedExit.cause) as {
            readonly reason?: string;
            readonly message?: string;
          };
          assert.strictEqual(err.reason, "capability_mismatch");
          assert.include(err.message ?? "", "noninteractive");
        }

        // FleetScheduler permits an interactive-qualified harness (`anthropic_claude_code`) on interactive `builder`.
        const scheduledOk = yield* scheduler.requestSlot({
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_BUILD,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos"],
          harnessFamily: "anthropic_claude_code",
          agentRole: "builder",
          nowMs: 1_700_000_302_000,
        });
        assert.strictEqual(scheduledOk._tag, "Assigned");

        // StepGovernance also hard-refuses `noninteractive` harness on interactive `builder` step.
        const builderStep: WorkflowStepNode = {
          kind: "step",
          nodeId: WorkflowNodeId.make("node:builder"),
          label: TrimmedNonEmptyString.make("Implement feature"),
          role: "builder",
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos"],
        };
        const govRefused = yield* stepGov.checkCapabilities(builderStep, {
          capabilities: ["os.macos"],
          pool: "interactive",
          os: "macos",
          harnessFamily: "xai_grok_build",
        });
        assert.strictEqual(govRefused.eligible, false);

        const govAllowed = yield* stepGov.checkCapabilities(builderStep, {
          capabilities: ["os.macos"],
          pool: "interactive",
          os: "macos",
          harnessFamily: "anthropic_claude_code",
        });
        assert.strictEqual(govAllowed.eligible, true);

        // Verify direct policy query confirms interactive builder refusal code.
        const directExit = yield* Effect.exit(
          policy.assertEligibleForRole({
            family: "xai_grok_build",
            os: "macos",
            role: "builder",
            interactiveRequired: true,
          }),
        );
        assert.isTrue(Exit.isFailure(directExit));
        if (Exit.isFailure(directExit)) {
          const err = Cause.squash(directExit.cause) as { readonly reason?: string };
          assert.strictEqual(err.reason, "noninteractive_builder_forbidden");
        }
      }).pipe(
        Effect.provide(
          (() => {
            const base = makeEStack({
              harnessCapabilityPolicy: { allowLoopbackMockProfiles: true },
            });
            const workerReg = WorkerRegistry.layer.pipe(Layer.provide(base));
            const leaseStore = LeaseStore.layer.pipe(Layer.provide(base));
            const slotPool = SlotPoolManager.layer.pipe(
              Layer.provide(Layer.mergeAll(base, workerReg, leaseStore)),
            );
            const affinity = AffinityPolicy.layer.pipe(Layer.provide(base));
            const coordinator = FactoryCoordinator.layer.pipe(Layer.provide(base));
            const schedulerLayer = FleetScheduler.layer.pipe(
              Layer.provide(
                Layer.mergeAll(base, workerReg, leaseStore, slotPool, affinity, coordinator),
              ),
            );
            const stepGovLayer = StepGovernance.layer.pipe(Layer.provide(base));
            return Layer.mergeAll(base, workerReg, schedulerLayer, stepGovLayer);
          })(),
        ),
      ),
  );
});
