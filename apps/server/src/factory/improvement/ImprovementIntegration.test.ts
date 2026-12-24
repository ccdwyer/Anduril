// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 hash for real artifact fixture in live CascadingDeleter test.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  WorkflowDefId,
  WorkflowNodeId,
  type WorkflowDefinitionV1,
} from "@t3tools/contracts/factoryAuthoring";
import { ArtifactId, CriterionId } from "@t3tools/contracts/factoryEvidence";
import { SlotId } from "@t3tools/contracts/factoryFleet";
import type { ScopedDecisionItem } from "@t3tools/contracts/factoryMemory";
import { RunOutcomeId, type AttributableRunOutcome } from "@t3tools/contracts/factoryOrg";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import { canonicalDefinitionSha256 } from "../authoring/registry/CanonicalSerializer.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import { hasPendingMigrations, runMigrations } from "../../persistence/Migrations.ts";
import { PublishController } from "../authoring/registry/PublishController.ts";
import * as B2Runtime from "../verification/VerificationRuntime.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { layerEnvironmentAuthTest } from "../../auth/EnvironmentAuth.testkit.ts";
import * as C1Runtime from "../fleet/FleetRuntime.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import * as C2Runtime from "../intake/IntakeRuntime.ts";
import * as DRuntime from "../authoring/AuthoringRuntime.ts";
import { PromptTemplateStorePort } from "../authoring/templates/PromptTemplateStorePort.ts";
import * as ERuntime from "../ops/OpsRuntime.ts";
import { RetentionDeletionPort } from "../ops/retention/RetentionDeletionPort.ts";
import * as OfflineEvaluator from "./evaluation/OfflineEvaluator.ts";
import {
  makeFakeDatasetCaseEvaluator,
  makeFakeHeldOutCaseEvaluator,
} from "./fakes/FakeCaseEvaluators.ts";
import { DecisionMemoryStore } from "../memory/DecisionMemoryStore.ts";
import * as AuditLogStore from "../ops/audit/AuditLogStore.ts";
import { deleteDecisionCascade } from "../ops/retention/CascadingDeleter.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import * as OrgRolePolicyEngine from "../org/policies/OrgRolePolicyEngine.ts";
import {
  getRegisteredTemplate,
  resolveScopedMemoryContext,
} from "../steering/templates/promptTemplates.ts";
import { hasPendingFMigrations, runFMigrations } from "./ImprovementMigrations.ts";
import * as FRuntime from "./ImprovementRuntime.ts";
import { CanaryVersionOverridePort } from "./canary/CanaryVersionOverridePort.ts";
import { DataSplitPort } from "./splits/DataSplitPort.ts";
import { DecisionRetrievalPort } from "../memory/DecisionRetrievalPort.ts";
import { FRpcGateway, type FRpcSession } from "./ImprovementGateways.ts";
import { FailureMiningPort } from "./mining/FailureMiningPort.ts";
import { OfflineEvalPort } from "./evaluation/OfflineEvalPort.ts";
import { OutcomeReportPort } from "./outcomes/OutcomeReportPort.ts";
import { ProposalStorePort } from "./proposals/ProposalStorePort.ts";

const assertFailureReason = <A, E extends { readonly reason: string }>(
  exit: Exit.Exit<A, E>,
  expectedReason: E["reason"],
): void => {
  assert.isTrue(Exit.isFailure(exit));
  if (Exit.isFailure(exit)) {
    const err = Cause.findErrorOption(exit.cause);
    assert.isTrue(Option.isSome(err));
    if (Option.isSome(err)) {
      assert.strictEqual(err.value.reason, expectedReason);
    }
  }
};

const PROJECT_ALPHA = ProjectId.make("project:f-alpha");
const PROJECT_BETA = ProjectId.make("project:f-beta");
const PROJECT_CANARY = ProjectId.make("project:f-canary");
const PROJECT_CONTROL = ProjectId.make("project:f-control");

const OWNER_ALPHA = SteeringAuthorId.make("owner:f-alpha");
const OPERATOR_ALPHA = SteeringAuthorId.make("operator:f-alpha");
const ADMIN_ALPHA = SteeringAuthorId.make("admin:f-alpha");
const PM_ALPHA = SteeringAuthorId.make("pm:f-alpha");
const DEV_ALPHA = SteeringAuthorId.make("dev:f-alpha");
const PM_BETA = SteeringAuthorId.make("pm:f-beta");
const OUTSIDER = SteeringAuthorId.make("outsider:f-none");

const makeSession = (subject: string): FRpcSession => ({
  subject,
  scopes: [AuthOrchestrationReadScope],
});

const makeDecision = (
  overrides: Partial<Omit<ScopedDecisionItem, "decisionId" | "projectId" | "rationale">> & {
    readonly decisionId: string;
    readonly projectId: ProjectId;
    readonly rationale: string;
  },
): ScopedDecisionItem => ({
  decisionId: SteeringDecisionId.make(overrides.decisionId),
  projectId: overrides.projectId,
  ownerId: overrides.ownerId ?? OWNER_ALPHA,
  rationale: TrimmedNonEmptyString.make(overrides.rationale),
  alternativesConsidered: overrides.alternativesConsidered ?? ["Legacy option"],
  scopeKeys: overrides.scopeKeys ?? ["architecture"],
  sourceThreadId: overrides.sourceThreadId ?? ThreadId.make(`thread:${overrides.decisionId}`),
  intentRevision: overrides.intentRevision ?? FactoryIntentRevision.make(1),
  protectionLevel: overrides.protectionLevel ?? "project_standard",
  state: overrides.state ?? "current",
  supersededBy: overrides.supersededBy ?? null,
  conflictGroupKey: overrides.conflictGroupKey ?? null,
  decidedAtMs: overrides.decidedAtMs ?? NonNegativeInt.make(1_765_000_000_000),
});

const makeWorkflowDef = (
  projectId: ProjectId,
  workflowId: WorkflowDefId,
  version: number,
  name: string,
): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId,
  version,
  projectId,
  name,
  entryNodeId: WorkflowNodeId.make("node-build"),
  pinnedTemplates: { builder: 1 },
  nodes: [
    {
      nodeId: WorkflowNodeId.make("node-build"),
      kind: "step",
      label: `Build v${version}`,
      templateId: "builder",
    },
  ],
  edges: [],
  layout: {
    [WorkflowNodeId.make("node-build")]: { x: 0, y: 0 },
  },
});

const makePilotOutcome = (params: {
  readonly suffix: string;
  readonly projectId: ProjectId;
  readonly signature: string;
  readonly workflowId: string;
  readonly costUsd: number;
  readonly completedAtMs: number;
}): AttributableRunOutcome => ({
  outcomeId: RunOutcomeId.make(`outcome:${params.suffix}`),
  runId: FactoryRunId.make(`run:${params.suffix}`),
  projectId: params.projectId,
  requestId: FactoryRequestId.make(`req:${params.suffix}`),
  workflowId: WorkflowDefId.make(params.workflowId),
  workflowVersion: 1,
  harnessFamily: "openai_codex",
  modelId: TrimmedNonEmptyString.make("gpt-5.4"),
  effortLevel: TrimmedNonEmptyString.make("medium"),
  verdictCounts: { pass: 3, fail: 1, blocked: 0, exception: 0 },
  totalCostUsd: params.costUsd,
  totalDurationMs: 12_000,
  failureSignatures: [TrimmedNonEmptyString.make(params.signature)],
  completedAtMs: params.completedAtMs,
});

/**
 * Mirrors the exact non-circular live Milestone B2..F layer composition in
 * `apps/server/src/orchestration-v2/runtimeLayer.ts` against a real in-memory SQLite database.
 */
const makeFullLiveStack = (options?: { readonly fRuntime?: FRuntime.FRuntimeOptions }) => {
  const baseInfra = Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-f-e2e-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
  const b2Layer = B2Runtime.layer.pipe(Layer.provide(baseInfra));
  const c1Layer = C1Runtime.layer.pipe(
    Layer.provide(layerEnvironmentAuthTest),
    Layer.provide(baseInfra),
  );
  const c2Layer = C2Runtime.layerWith({ backgroundWorkers: { enabled: false } }).pipe(
    Layer.provide(baseInfra),
  );
  const auditLayer = AuditLogStore.layer.pipe(Layer.provide(baseInfra));
  const orgPolicyLayer = OrgRolePolicyEngine.layer.pipe(
    Layer.provide(Layer.mergeAll(baseInfra, c1Layer, auditLayer)),
  );
  const eFoundation = Layer.mergeAll(auditLayer, orgPolicyLayer);
  const fMemoryLayer = FRuntime.layerMemoryWith({
    ...(options?.fRuntime?.decisionMemoryStore !== undefined
      ? { decisionMemoryStore: options.fRuntime.decisionMemoryStore }
      : {}),
    ...(options?.fRuntime?.memoryPurger !== undefined
      ? { memoryPurger: options.fRuntime.memoryPurger }
      : {}),
  }).pipe(Layer.provide(Layer.mergeAll(baseInfra, eFoundation)));
  const eLayer = ERuntime.layer.pipe(
    Layer.provide(Layer.mergeAll(baseInfra, b2Layer, c1Layer, eFoundation, fMemoryLayer)),
  );
  const dTargetStores = DRuntime.layerTargetStores.pipe(Layer.provide(baseInfra));
  const fLayer = FRuntime.layerWith(options?.fRuntime).pipe(
    Layer.provide(Layer.mergeAll(baseInfra, c1Layer, eLayer, fMemoryLayer, dTargetStores)),
  );
  const dLayer = DRuntime.layer.pipe(
    Layer.provide(Layer.mergeAll(baseInfra, c1Layer, c2Layer, fLayer, dTargetStores)),
  );

  return Layer.mergeAll(baseInfra, b2Layer, c1Layer, c2Layer, dLayer, eLayer, fLayer);
};

describe("Milestone F Wave 2 end-to-end real-SQLite integration", () => {
  it.effect(
    "1. runs full runMigrations() (upstream + B1..F), creates all 3 F ledgers, and keeps hasPendingFMigrations read-only under PRAGMA query_only = ON",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        assert.isTrue(yield* hasPendingMigrations());
        assert.isTrue(yield* hasPendingFMigrations());

        yield* runMigrations();

        assert.isFalse(yield* hasPendingMigrations());
        assert.isFalse(yield* hasPendingFMigrations());
        assert.deepStrictEqual(yield* runFMigrations(), []);

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table'
        `;
        const tableSet = new Set(tables.map((row) => row.name));

        // Verify all 3 independent Milestone F migration ledgers and core tables exist.
        assert.isTrue(tableSet.has("factory_memory_sql_migrations"));
        assert.isTrue(tableSet.has("factory_failure_mining_sql_migrations"));
        assert.isTrue(tableSet.has("factory_evaluation_sql_migrations"));
        assert.isTrue(tableSet.has("factory_memory_decisions"));
        assert.isTrue(tableSet.has("factory_memory_fts"));
        assert.isTrue(tableSet.has("factory_failure_clusters"));
        assert.isTrue(tableSet.has("factory_eval_split_manifests"));
        assert.isTrue(tableSet.has("factory_improvement_proposals"));
        assert.isTrue(tableSet.has("factory_offline_eval_runs"));
        assert.isTrue(tableSet.has("factory_proposal_owner_decisions"));
        assert.isTrue(tableSet.has("factory_canary_rollouts"));
        assert.isTrue(tableSet.has("factory_promotion_outcome_reports"));

        // Strict PRAGMA query_only = ON check: no write locks or DDL attempts on recheck.
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingFMigrations());
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "2. enforces F-1/F-2/F-3 scoped decision memory, conflict pairs, role gating, disable toggle, resolveScopedMemoryContext, and live E-11 CascadingDeleter -> MemoryPurger FTS5 purge",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();

        const sql = yield* SqlClient.SqlClient;
        const roles = yield* ProjectRolePort;
        const memoryStore = yield* DecisionMemoryStore;
        const retrieval = yield* DecisionRetrievalPort;
        const retention = yield* RetentionDeletionPort;

        // Seed project roles across two projects.
        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: OWNER_ALPHA, role: "owner" });
        yield* roles.setRole({
          projectId: PROJECT_ALPHA,
          actorId: OPERATOR_ALPHA,
          role: "operator",
        });
        yield* roles.setRole({
          projectId: PROJECT_ALPHA,
          actorId: ADMIN_ALPHA,
          role: "workflow_admin",
        });
        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: PM_ALPHA, role: "pm" });
        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: DEV_ALPHA, role: "developer" });
        yield* roles.setRole({ projectId: PROJECT_BETA, actorId: PM_BETA, role: "owner" });

        // Index standard, restricted, superseded, conflicting, and cross-project decisions.
        const decConflictA = makeDecision({
          decisionId: "dec-alpha-conflict-a",
          projectId: PROJECT_ALPHA,
          rationale: "Keep snackbar timeout at 5000ms for keyboard accessibility compliance",
          scopeKeys: ["ui", "snackbar"],
          conflictGroupKey: TrimmedNonEmptyString.make("snackbar-timeout"),
          protectionLevel: "project_standard",
        });
        const decConflictB = makeDecision({
          decisionId: "dec-alpha-conflict-b",
          projectId: PROJECT_ALPHA,
          rationale: "Shorten snackbar timeout to 2500ms for dense toast notifications",
          scopeKeys: ["ui", "snackbar"],
          conflictGroupKey: TrimmedNonEmptyString.make("snackbar-timeout"),
          protectionLevel: "project_standard",
        });
        const decRestricted = makeDecision({
          decisionId: "dec-alpha-restricted",
          projectId: PROJECT_ALPHA,
          rationale: "Confidential security rotation token cadence for internal staging vault",
          scopeKeys: ["security", "vault"],
          protectionLevel: "project_restricted",
        });
        const decSuperseded = makeDecision({
          decisionId: "dec-alpha-superseded",
          projectId: PROJECT_ALPHA,
          rationale: "Retired legacy snackbar polling loop",
          scopeKeys: ["ui", "snackbar"],
          state: "superseded",
          supersededBy: decConflictA.decisionId,
        });
        const decBeta = makeDecision({
          decisionId: "dec-beta-secret",
          projectId: PROJECT_BETA,
          rationale: "Beta project snackbar token that must never leak into alpha",
          scopeKeys: ["ui", "snackbar"],
          protectionLevel: "project_standard",
        });
        const linkedArtifactId = ArtifactId.make("art-f-linked-1");
        const decArtifactLinked = makeDecision({
          decisionId: "dec-alpha-artifact-linked",
          projectId: PROJECT_ALPHA,
          rationale: "Artifact-backed snackbar screenshot audit rationale unique_art_token",
          scopeKeys: ["evidence", "snackbar"],
          protectionLevel: "project_standard",
        });

        yield* retrieval.indexDecision(decConflictA);
        yield* retrieval.indexDecision(decConflictB);
        yield* retrieval.indexDecision(decRestricted);
        yield* retrieval.indexDecision(decSuperseded);
        yield* retrieval.indexDecision(decBeta);
        yield* memoryStore.indexDecisionWithArtifacts(decArtifactLinked, [linkedArtifactId]);

        // Role gating for project_restricted: owner, operator, workflow_admin see it; pm & dev do not.
        for (const privilegedActor of [OWNER_ALPHA, OPERATOR_ALPHA, ADMIN_ALPHA]) {
          const res = yield* resolveScopedMemoryContext({
            projectId: PROJECT_ALPHA,
            actorId: privilegedActor,
          });
          assert.isTrue(res.retrievalEnabled);
          const ids = res.currentDecisions.map((item) => item.decisionId);
          assert.include(ids, decRestricted.decisionId);
          assert.include(ids, decConflictA.decisionId);
          assert.include(ids, decConflictB.decisionId);
          assert.notInclude(ids, decSuperseded.decisionId);
          assert.notInclude(ids, decBeta.decisionId);
          // Dual-card conflict pair preserved without silent merge.
          assert.strictEqual(res.conflicts.length, 1);
          assert.strictEqual(res.conflicts[0]!.competingDecisions.length, 2);
        }

        for (const standardActor of [PM_ALPHA, DEV_ALPHA]) {
          const res = yield* resolveScopedMemoryContext({
            projectId: PROJECT_ALPHA,
            actorId: standardActor,
          });
          const ids = res.currentDecisions.map((item) => item.decisionId);
          assert.notInclude(ids, decRestricted.decisionId);
          assert.include(ids, decConflictA.decisionId);
          assert.notInclude(ids, decSuperseded.decisionId);
          assert.notInclude(ids, decBeta.decisionId);
        }

        // Cross-project and outsider actors receive 0 decisions from PROJECT_ALPHA.
        for (const unauthorizedActor of [PM_BETA, OUTSIDER]) {
          const res = yield* resolveScopedMemoryContext({
            projectId: PROJECT_ALPHA,
            actorId: unauthorizedActor,
          });
          assert.strictEqual(res.currentDecisions.length, 0);
          assert.strictEqual(res.conflicts.length, 0);
        }

        // Per-project disable toggle preserves underlying records and suppresses prompt injection.
        yield* retrieval.setProjectEnabled(PROJECT_ALPHA, false, OWNER_ALPHA);
        const disabledRes = yield* resolveScopedMemoryContext({
          projectId: PROJECT_ALPHA,
          actorId: OWNER_ALPHA,
        });
        assert.isFalse(disabledRes.retrievalEnabled);
        assert.strictEqual(disabledRes.currentDecisions.length, 0);
        const [preservedCount] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM factory_memory_decisions WHERE project_id = ${PROJECT_ALPHA}
        `;
        assert.strictEqual(preservedCount?.count, 5);

        // Re-enable restores live retrieval and populates cache.
        yield* retrieval.setProjectEnabled(PROJECT_ALPHA, true, OWNER_ALPHA);
        const reenabledRes = yield* resolveScopedMemoryContext({
          projectId: PROJECT_ALPHA,
          actorId: OWNER_ALPHA,
          query: "unique_art_token",
        });
        assert.isTrue(reenabledRes.retrievalEnabled);
        assert.deepStrictEqual(
          reenabledRes.currentDecisions.map((d) => d.decisionId),
          [decArtifactLinked.decisionId],
        );

        // Live E-11 CascadingDeleter -> MemoryPurger: delete a decision and verify 0 rows in table + FTS5.
        const decPurgeRes = yield* deleteDecisionCascade({
          projectId: PROJECT_ALPHA,
          decisionId: decRestricted.decisionId,
          actorId: OWNER_ALPHA,
          reason: "F-2 live decision cascade purge",
        });
        assert.isTrue(decPurgeRes.deleted);
        assert.isAtLeast(decPurgeRes.purgedDerivedCount, 2);

        const [decTableAfter] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM factory_memory_decisions
          WHERE decision_id = ${decRestricted.decisionId}
        `;
        const [decFtsAfter] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM factory_memory_fts
          WHERE factory_memory_fts MATCH '"confidential"'
        `;
        assert.strictEqual(decTableAfter?.count, 0);
        assert.strictEqual(decFtsAfter?.count, 0);

        // Live E-11 CascadingDeleter -> MemoryPurger: record real artifact in ArtifactStorePort,
        // then delete linked artifact and verify 0 rows in table + FTS5 + cache invalidated.
        const artifacts = yield* ArtifactStorePort;
        const workers = yield* WorkerRegistryPort;
        const leases = yield* LeasePort;
        const linkedRequestId = FactoryRequestId.make("req:f-linked-1");
        const linkedRunId = FactoryRunId.make("run:f-linked-1");
        const linkedStepId = FactoryStepId.make("step:f-linked-1");
        const linkedAttemptId = FactoryAttemptId.make("attempt:f-linked-1");
        yield* roles.bindRequestProject(linkedRequestId, PROJECT_ALPHA);
        const enrolledWorker = yield* workers.enroll({
          hostName: "f-e2e-worker",
          os: "macos",
          capabilities: ["web_browser"],
          allowedProjectIds: [PROJECT_ALPHA],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });
        const linkedLease = yield* leases.acquire({
          workerId: enrolledWorker.worker.workerId,
          projectId: PROJECT_ALPHA,
          requestId: linkedRequestId,
          runId: linkedRunId,
          stepId: linkedStepId,
          attemptId: linkedAttemptId,
          slotId: SlotId.make("slot:f-linked-1"),
          poolKind: "headless",
          emitterId: FactoryEmitterId.make("emitter:f-linked-1"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 60_000,
        });
        const linkedBytes = new TextEncoder().encode("linked-artifact-proof");
        const linkedSha = NodeCrypto.createHash("sha256").update(linkedBytes).digest("hex");
        yield* artifacts.record({
          artifactId: linkedArtifactId,
          requestId: linkedRequestId,
          runId: linkedRunId,
          stepId: linkedStepId,
          workerId: enrolledWorker.worker.workerId,
          leaseFence: linkedLease.fenceToken,
          projectId: PROJECT_ALPHA,
          kind: "screenshot",
          mimeType: TrimmedNonEmptyString.make("image/png"),
          bytes: linkedBytes,
          binding: {
            buildId: TrimmedNonEmptyString.make("build:f-linked-1"),
            headRevision: TrimmedNonEmptyString.make("head:f-linked-1"),
            attemptId: linkedAttemptId,
            criterionId: CriterionId.make("crit:f-linked-1"),
            toolCallId: TrimmedNonEmptyString.make("tool:f-linked-1"),
            contentSha256: linkedSha,
            intentRevision: FactoryIntentRevision.make(1),
            viewers: [OWNER_ALPHA],
          },
        });
        const artPurgeRes = yield* retention.deleteArtifactCascade({
          projectId: PROJECT_ALPHA,
          artifactId: linkedArtifactId,
          actorId: OWNER_ALPHA,
          reason: "F-2 live artifact cascade purge",
        });
        assert.isTrue(artPurgeRes.deleted);
        assert.isAtLeast(artPurgeRes.purgedDerivedCount, 2);

        const [artDecTableAfter] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM factory_memory_decisions
          WHERE decision_id = ${decArtifactLinked.decisionId}
        `;
        const [artFtsAfter] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM factory_memory_fts
          WHERE factory_memory_fts MATCH '"unique_art_token"'
        `;
        assert.strictEqual(artDecTableAfter?.count, 0);
        assert.strictEqual(artFtsAfter?.count, 0);

        const postPurgeRetrieval = yield* resolveScopedMemoryContext({
          projectId: PROJECT_ALPHA,
          actorId: OWNER_ALPHA,
          query: "unique_art_token",
        });
        assert.strictEqual(postPurgeRetrieval.currentDecisions.length, 0);
      }).pipe(Effect.provide(makeFullLiveStack())),
  );

  it.effect(
    "3. executes full F-4..F-10 + R23 2-class loop on real SQLite with live D-2 PromptTemplateStore & D-9 PublishController canary routing, auto-rollback on 1st false pass, manual rollback, and outcome reports",
    () => {
      const heldOutCasesByProposal = new Map<
        string,
        ReadonlyArray<OfflineEvaluator.MatchedCaseOutcome>
      >();

      const stack = makeFullLiveStack({
        fRuntime: {
          offlineEvaluator: {
            caseRunner: makeFakeDatasetCaseEvaluator(
              (proposal) => heldOutCasesByProposal.get(proposal.proposalId) ?? [],
            ),
          },
        },
      });

      return Effect.gen(function* () {
        yield* runMigrations();

        const roles = yield* ProjectRolePort;
        const outcomeLedger = yield* RunOutcomeLedger.RunOutcomeLedger;
        const failureMining = yield* FailureMiningPort;
        const dataSplit = yield* DataSplitPort;
        const proposalStore = yield* ProposalStorePort;
        const offlineEval = yield* OfflineEvalPort;
        const canary = yield* CanaryVersionOverridePort;
        const outcomeReporter = yield* OutcomeReportPort;
        const templates = yield* PromptTemplateStorePort;
        const publishController = yield* PublishController;

        // Assign roles on pilot, canary, and control projects.
        for (const proj of [PROJECT_ALPHA, PROJECT_CANARY, PROJECT_CONTROL]) {
          yield* roles.setRole({ projectId: proj, actorId: OWNER_ALPHA, role: "owner" });
          yield* roles.setRole({ projectId: proj, actorId: OWNER_ALPHA, role: "workflow_admin" });
          yield* roles.setRole({ projectId: proj, actorId: PM_ALPHA, role: "pm" });
        }

        // Seed sanitized 2-failure-class R23 pilot outcomes into live E-7 RunOutcomeLedger.
        const class1Sig = "verifier.a11y.snackbar_missing_label";
        const class2Sig = "build.verify_loop.repeated_retry";

        const class1FormRuns = ["c1-f1", "c1-f2", "c1-f3", "c1-f4"];
        const class1EvalRuns = ["c1-e1", "c1-e2"];
        const class2FormRuns = ["c2-f1", "c2-f2", "c2-f3", "c2-f4"];
        const class2EvalRuns = ["c2-e1", "c2-e2"];

        let ts = 1_765_000_001_000;
        for (const suffix of [...class1FormRuns, ...class1EvalRuns]) {
          yield* outcomeLedger.recordRunOutcome(
            makePilotOutcome({
              suffix,
              projectId: PROJECT_ALPHA,
              signature: class1Sig,
              workflowId: "wf-ui-a11y",
              costUsd: 0.42,
              completedAtMs: (ts += 1_000),
            }),
          );
        }
        for (const suffix of [...class2FormRuns, ...class2EvalRuns]) {
          yield* outcomeLedger.recordRunOutcome(
            makePilotOutcome({
              suffix,
              projectId: PROJECT_ALPHA,
              signature: class2Sig,
              workflowId: "wf-build-retry",
              costUsd: 0.68,
              completedAtMs: (ts += 1_000),
            }),
          );
        }

        // F-4: Deterministic clustering over E-7 factory_run_outcomes.
        const clusters = yield* failureMining.clusterFailures(PROJECT_ALPHA);
        assert.strictEqual(clusters.length, 2);
        const cluster1 = clusters.find((c) => c.signature === class1Sig);
        const cluster2 = clusters.find((c) => c.signature === class2Sig);
        assert.isDefined(cluster1);
        assert.isDefined(cluster2);
        assert.strictEqual(cluster1!.runCount, 6);
        assert.strictEqual(cluster2!.runCount, 6);

        // F-5: Overlap rejection on DataSplitRegistry.
        const overlapExit = yield* Effect.exit(
          dataSplit.createDisjointSplit({
            projectId: PROJECT_ALPHA,
            proposalFormationRunIds: [FactoryRunId.make("run:c1-f1")],
            heldOutEvalRunIds: [FactoryRunId.make("run:c1-f1")],
            canaryProjectIds: [PROJECT_CANARY],
          }),
        );
        assertFailureReason(overlapExit, "split_overlap_rejected");

        // Create immutable disjoint 3-way splits for Class 1 and Class 2.
        const split1 = yield* dataSplit.createDisjointSplit({
          projectId: PROJECT_ALPHA,
          proposalFormationRunIds: class1FormRuns.map((s) => FactoryRunId.make(`run:${s}`)),
          proposalFormationFixtureIds: ["fix-c1-form-1"],
          heldOutEvalRunIds: class1EvalRuns.map((s) => FactoryRunId.make(`run:${s}`)),
          heldOutEvalFixtureIds: ["fix-c1-eval-1", "fix-c1-eval-2", "fix-c1-eval-3"],
          canaryProjectIds: [PROJECT_CANARY],
        });
        const split2 = yield* dataSplit.createDisjointSplit({
          projectId: PROJECT_ALPHA,
          proposalFormationRunIds: class2FormRuns.map((s) => FactoryRunId.make(`run:${s}`)),
          proposalFormationFixtureIds: ["fix-c2-form-1"],
          heldOutEvalRunIds: class2EvalRuns.map((s) => FactoryRunId.make(`run:${s}`)),
          heldOutEvalFixtureIds: ["fix-c2-eval-1", "fix-c2-eval-2", "fix-c2-eval-3"],
          canaryProjectIds: [PROJECT_CANARY],
        });

        // F-6: Anti-self-blessing refusal for BOTH held_out_eval fixture AND evaluator targets.
        const selfBlessFixtureExit = yield* Effect.exit(
          proposalStore.createProposal({
            projectId: PROJECT_ALPHA,
            clusterId: cluster1!.clusterId,
            splitManifestId: split1.splitManifestId,
            targetKind: "verifier_fixture",
            targetRef: "fix-c1-eval-1",
            candidatePatchJson: { loosenCheck: true },
            sourceRunIds: [FactoryRunId.make("run:c1-f1")],
            requestedScope: "single_project",
            createdBy: OWNER_ALPHA,
          }),
        );
        assertFailureReason(selfBlessFixtureExit, "self_blessing_refused");

        const selfBlessEvalExit = yield* Effect.exit(
          proposalStore.createProposal({
            projectId: PROJECT_ALPHA,
            clusterId: cluster1!.clusterId,
            splitManifestId: split1.splitManifestId,
            targetKind: "prompt_template",
            targetRef: "verifier_evaluator",
            candidatePatchJson: { overrideGrader: true },
            sourceRunIds: [FactoryRunId.make("run:c1-f1")],
            requestedScope: "single_project",
            createdBy: OWNER_ALPHA,
          }),
        );
        assertFailureReason(selfBlessEvalExit, "self_blessing_refused");

        // Create live sanitized proposals for Class 1 (prompt_template) and Class 2 (workflow_default)
        // authored by ADMIN_ALPHA so OWNER_ALPHA's approval satisfies R2-S4-26 separation of duties.
        const wfBuildRetryId = WorkflowDefId.make("wf-build-retry");
        const prop1 = yield* proposalStore.createProposal({
          projectId: PROJECT_ALPHA,
          clusterId: cluster1!.clusterId,
          splitManifestId: split1.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "builder",
          title: "Require explicit aria-label check on snackbar actions",
          candidatePatchJson: { rule: "snackbar_action_aria_label_required" },
          sourceRunIds: class1FormRuns.map((s) => FactoryRunId.make(`run:${s}`)),
          requestedScope: "cross_project_sanitized",
          createdBy: ADMIN_ALPHA,
        });
        const prop2 = yield* proposalStore.createProposal({
          projectId: PROJECT_ALPHA,
          clusterId: cluster2!.clusterId,
          splitManifestId: split2.splitManifestId,
          targetKind: "workflow_default",
          targetRef: wfBuildRetryId,
          title: "Bound build verify loop retry budget with clean state reset",
          candidatePatchJson: { maxVerifyRetries: 2, cleanBetweenRetries: true },
          sourceRunIds: class2FormRuns.map((s) => FactoryRunId.make(`run:${s}`)),
          requestedScope: "cross_project_sanitized",
          createdBy: ADMIN_ALPHA,
        });

        // F-7: False-pass increase fails unconditionally even at 50% lower cost!
        const c1CaseIds = [
          "run:c1-e1",
          "run:c1-e2",
          "fix-c1-eval-1",
          "fix-c1-eval-2",
          "fix-c1-eval-3",
        ];
        heldOutCasesByProposal.set(
          prop1.proposalId,
          c1CaseIds.map((caseId, idx) => ({
            caseId,
            baselinePassed: idx !== 0,
            candidatePassed: true,
            groundTruthPassed: idx !== 0, // case 0 is a candidate false pass!
            baselineCostUsd: 0.4,
            candidateCostUsd: 0.2, // 50% lower cost!
          })),
        );
        const failFalsePassReport = yield* offlineEval.evaluateProposal({
          proposalId: prop1.proposalId,
          minRequiredCases: 5,
        });
        assert.strictEqual(failFalsePassReport.verdict, "fail_false_pass_increase");
        assert.strictEqual(failFalsePassReport.candidateFalsePasses, 1);
        assert.strictEqual(failFalsePassReport.candidateMedianCostUsd, 0.2);

        // F-7: Sparse data yields inconclusive.
        heldOutCasesByProposal.set(prop1.proposalId, [
          {
            caseId: "run:c1-e1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 0.42,
            candidateCostUsd: 0.39,
          },
          {
            caseId: "run:c1-e2",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 0.42,
            candidateCostUsd: 0.39,
          },
        ]);
        const inconclusiveReport = yield* offlineEval.evaluateProposal({
          proposalId: prop1.proposalId,
          minRequiredCases: 5,
        });
        assert.strictEqual(inconclusiveReport.verdict, "inconclusive");

        // F-7: Passing matched-case evaluations for Class 1 and Class 2.
        heldOutCasesByProposal.set(
          prop1.proposalId,
          c1CaseIds.map((caseId, idx) => ({
            caseId,
            baselinePassed: idx >= 2,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 0.42,
            candidateCostUsd: 0.38,
          })),
        );
        const passEval1 = yield* offlineEval.evaluateProposal({
          proposalId: prop1.proposalId,
          minRequiredCases: 5,
        });
        assert.strictEqual(passEval1.verdict, "pass");

        const c2CaseIds = [
          "run:c2-e1",
          "run:c2-e2",
          "fix-c2-eval-1",
          "fix-c2-eval-2",
          "fix-c2-eval-3",
        ];
        heldOutCasesByProposal.set(
          prop2.proposalId,
          c2CaseIds.map((caseId, idx) => ({
            caseId,
            baselinePassed: idx >= 2,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 0.68,
            candidateCostUsd: 0.55,
          })),
        );
        const passEval2 = yield* offlineEval.evaluateProposal({
          proposalId: prop2.proposalId,
          minRequiredCases: 5,
        });
        assert.strictEqual(passEval2.verdict, "pass");

        // Set up live D-2 PromptTemplateStore versions on CANARY and CONTROL projects.
        const tplCanaryV1 = yield* templates.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "builder",
          body: "Baseline v1 builder template",
          authorId: OWNER_ALPHA,
        });
        const tplCanaryV2 = yield* templates.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "builder",
          body: "Candidate v2 builder template with snackbar aria-label check",
          authorId: OWNER_ALPHA,
        });
        const tplControlV1 = yield* templates.createVersion({
          projectId: PROJECT_CONTROL,
          templateId: "builder",
          body: "Control project v1 builder template",
          authorId: OWNER_ALPHA,
        });

        // F-8: Promotion blocked prior to owner approval!
        const unapprovedExit = yield* Effect.exit(
          canary.startCanary({
            projectId: PROJECT_ALPHA,
            proposalId: prop1.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("builder"),
              previousVersion: tplCanaryV1.version,
              previousContentSha256: tplCanaryV1.contentSha256,
            },
            candidateVersion: tplCanaryV2.version,
            candidateContentSha256: tplCanaryV2.contentSha256,
            actorId: OWNER_ALPHA,
          }),
        );
        assertFailureReason(unapprovedExit, "owner_decision_required");

        // F-8: Non-owner (pm) refused owner approval; owner succeeds.
        const pmApproveExit = yield* Effect.exit(
          canary.recordOwnerDecision({
            projectId: PROJECT_ALPHA,
            proposalId: prop1.proposalId,
            evalId: passEval1.evalId,
            ownerId: PM_ALPHA,
            decision: "approve",
            allowedScope: "cross_project_sanitized",
            rationale: "PM attempting owner approval",
          }),
        );
        assertFailureReason(pmApproveExit, "not_permitted");

        yield* canary.recordOwnerDecision({
          projectId: PROJECT_ALPHA,
          proposalId: prop1.proposalId,
          evalId: passEval1.evalId,
          ownerId: OWNER_ALPHA,
          decision: "approve",
          allowedScope: "cross_project_sanitized",
          rationale: "Verified passing held-out eval with 0 false passes",
        });

        // F-9 Class 1: Start canary on PROJECT_CANARY -> live D-2 PromptTemplateStore routes ONLY canaryProjectId to v2!
        const rollout1 = yield* canary.startCanary({
          projectId: PROJECT_ALPHA,
          proposalId: prop1.proposalId,
          canaryProjectId: PROJECT_CANARY,
          rollbackPointer: {
            targetKind: "prompt_template",
            targetRef: TrimmedNonEmptyString.make("builder"),
            previousVersion: tplCanaryV1.version,
            previousContentSha256: tplCanaryV1.contentSha256,
          },
          candidateVersion: tplCanaryV2.version,
          candidateContentSha256: tplCanaryV2.contentSha256,
          actorId: OWNER_ALPHA,
        });
        assert.strictEqual(rollout1.status, "active");

        const canaryResolvedActive = Option.getOrThrow(
          yield* templates.getLatestVersion(PROJECT_CANARY, "builder"),
        );
        const controlResolvedActive = Option.getOrThrow(
          yield* templates.getLatestVersion(PROJECT_CONTROL, "builder"),
        );
        assert.strictEqual(canaryResolvedActive.version, tplCanaryV2.version);
        assert.strictEqual(controlResolvedActive.version, tplControlV1.version);

        // Clean run stays active; 1st false pass triggers AUTOMATIC rollback & restores v1 immediately!
        const afterClean1 = yield* canary.recordCanaryVerdict({
          rolloutId: rollout1.rolloutId,
          runId: FactoryRunId.make("run:canary-c1-1"),
          isFalsePass: false,
          costUsd: 0.37,
        });
        assert.strictEqual(afterClean1.status, "active");
        assert.strictEqual(afterClean1.runCount, 1);

        const afterFalsePass = yield* canary.recordCanaryVerdict({
          rolloutId: rollout1.rolloutId,
          runId: FactoryRunId.make("run:canary-c1-2"),
          isFalsePass: true,
          costUsd: 0.39,
          failureSignatureRecurred: true,
        });
        assert.strictEqual(afterFalsePass.status, "auto_rolled_back");
        assert.strictEqual(afterFalsePass.falsePassCount, 1);
        assert.strictEqual(afterFalsePass.runCount, 2);

        const canaryResolvedAfterAutoRollback = Option.getOrThrow(
          yield* templates.getLatestVersion(PROJECT_CANARY, "builder"),
        );
        assert.strictEqual(canaryResolvedAfterAutoRollback.version, tplCanaryV1.version);
        assert.strictEqual(
          canaryResolvedAfterAutoRollback.contentSha256,
          tplCanaryV1.contentSha256,
        );

        // F-10 Class 1: Post-promotion outcome report with exact run counts.
        const report1 = yield* outcomeReporter.generateReport({
          proposalId: prop1.proposalId,
          rolloutId: rollout1.rolloutId,
        });
        assert.strictEqual(report1.baselineRunCount, 6);
        assert.strictEqual(report1.promotedRunCount, 2);
        assert.strictEqual(report1.promotedFalsePasses, 1);

        // F-9 Class 2: Live D-9 PublishController canary routing + manual rollback.
        const ownerSession = makeSession(OWNER_ALPHA);
        const canaryWfDraft1 = yield* publishController.saveDraft(
          {
            projectId: PROJECT_CANARY,
            expectedBaseVersion: 0,
            definition: makeWorkflowDef(PROJECT_CANARY, wfBuildRetryId, 1, "Build Retry v1"),
          },
          ownerSession,
        );
        const canaryWfV1 = yield* publishController.publishDraft(
          {
            projectId: PROJECT_CANARY,
            draftId: canaryWfDraft1.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(canaryWfDraft1.definition),
            expectedBaseVersion: 0,
          },
          ownerSession,
        );
        const canaryWfDraft2 = yield* publishController.saveDraft(
          {
            projectId: PROJECT_CANARY,
            expectedBaseVersion: 1,
            definition: makeWorkflowDef(PROJECT_CANARY, wfBuildRetryId, 2, "Build Retry v2"),
          },
          ownerSession,
        );
        const canaryWfV2 = yield* publishController.publishDraft(
          {
            projectId: PROJECT_CANARY,
            draftId: canaryWfDraft2.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(canaryWfDraft2.definition),
            expectedBaseVersion: 1,
          },
          ownerSession,
        );
        // Roll active pointer back to v1 on CANARY so v2 is only routed when canary is active.
        yield* publishController.rollbackVersion(
          {
            projectId: PROJECT_CANARY,
            workflowId: wfBuildRetryId,
            expectedActiveVersion: 2,
            targetVersion: 1,
            reason: "Hold v1 as baseline prior to canary rollout",
          },
          ownerSession,
        );

        const controlWfDraft1 = yield* publishController.saveDraft(
          {
            projectId: PROJECT_CONTROL,
            expectedBaseVersion: 0,
            definition: makeWorkflowDef(PROJECT_CONTROL, wfBuildRetryId, 1, "Control Retry v1"),
          },
          ownerSession,
        );
        yield* publishController.publishDraft(
          {
            projectId: PROJECT_CONTROL,
            draftId: controlWfDraft1.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(controlWfDraft1.definition),
            expectedBaseVersion: 0,
          },
          ownerSession,
        );

        // Before canary starts, both projects resolve to v1.
        const canaryWfPre = Option.getOrThrow(
          yield* publishController.resolveEffectiveVersion(PROJECT_CANARY, wfBuildRetryId),
        );
        assert.strictEqual(canaryWfPre.definition.version, 1);

        yield* canary.recordOwnerDecision({
          projectId: PROJECT_ALPHA,
          proposalId: prop2.proposalId,
          evalId: passEval2.evalId,
          ownerId: OWNER_ALPHA,
          decision: "approve",
          allowedScope: "cross_project_sanitized",
          rationale: "Sanitized cross-project workflow default approved for canary",
        });

        const rollout2 = yield* canary.startCanary({
          projectId: PROJECT_ALPHA,
          proposalId: prop2.proposalId,
          canaryProjectId: PROJECT_CANARY,
          rollbackPointer: {
            targetKind: "workflow_default",
            targetRef: wfBuildRetryId,
            previousVersion: canaryWfV1.definition.version,
            previousContentSha256: canaryWfV1.canonicalSha256,
          },
          candidateVersion: canaryWfV2.definition.version,
          candidateContentSha256: canaryWfV2.canonicalSha256,
          actorId: OWNER_ALPHA,
        });

        // While canary is active, ONLY CANARY routes to v2; CONTROL remains at v1!
        const canaryWfActive = Option.getOrThrow(
          yield* publishController.resolveEffectiveVersion(PROJECT_CANARY, wfBuildRetryId),
        );
        const controlWfActive = Option.getOrThrow(
          yield* publishController.resolveEffectiveVersion(PROJECT_CONTROL, wfBuildRetryId),
        );
        assert.strictEqual(canaryWfActive.definition.version, 2);
        assert.strictEqual(controlWfActive.definition.version, 1);

        yield* canary.recordCanaryVerdict({
          rolloutId: rollout2.rolloutId,
          runId: FactoryRunId.make("run:canary-c2-1"),
          isFalsePass: false,
          costUsd: 0.54,
        });
        yield* canary.recordCanaryVerdict({
          rolloutId: rollout2.rolloutId,
          runId: FactoryRunId.make("run:canary-c2-2"),
          isFalsePass: false,
          costUsd: 0.56,
        });

        // Manual rollback immediately restores CANARY back to v1!
        const rolledBack2 = yield* canary.rollback(
          rollout2.rolloutId,
          "Manual rollback verification for R23 class 2",
          OWNER_ALPHA,
        );
        assert.strictEqual(rolledBack2.status, "manual_rolled_back");

        const canaryWfAfterManualRollback = Option.getOrThrow(
          yield* publishController.resolveEffectiveVersion(PROJECT_CANARY, wfBuildRetryId),
        );
        assert.strictEqual(canaryWfAfterManualRollback.definition.version, 1);

        const report2 = yield* outcomeReporter.generateReport({
          proposalId: prop2.proposalId,
          rolloutId: rollout2.rolloutId,
        });
        assert.strictEqual(report2.baselineRunCount, 6);
        assert.strictEqual(report2.promotedRunCount, 2);
        assert.strictEqual(report2.promotedFalsePasses, 0);
      }).pipe(Effect.provide(stack));
    },
  );

  it.effect(
    "4. completes live FRpcGateway round-trip across ALL 13 factory.memory.* (4) + factory.improvement.* (9) WS RPC methods with legal-hold and MCP client enforcement",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();

        const roles = yield* ProjectRolePort;
        const retrieval = yield* DecisionRetrievalPort;
        const retention = yield* RetentionDeletionPort;
        const outcomeLedger = yield* RunOutcomeLedger.RunOutcomeLedger;
        const failureMining = yield* FailureMiningPort;
        const fRpc = yield* FRpcGateway;

        const ownerSession = makeSession(OWNER_ALPHA);
        const authorSession = makeSession(ADMIN_ALPHA);
        const mcpSession = makeSession(MCP_CLIENT_SUBJECT);

        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: OWNER_ALPHA, role: "owner" });
        yield* roles.setRole({
          projectId: PROJECT_ALPHA,
          actorId: ADMIN_ALPHA,
          role: "workflow_admin",
        });
        yield* roles.setRole({ projectId: PROJECT_CANARY, actorId: OWNER_ALPHA, role: "owner" });

        const dec = makeDecision({
          decisionId: "dec-rpc-1",
          projectId: PROJECT_ALPHA,
          rationale: "Live RPC round-trip decision memory entry",
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO factory_steering_decisions (decision_id, card_json, state, opened_at)
          VALUES (
            ${dec.decisionId},
            ${JSON.stringify({ decisionId: dec.decisionId, projectId: PROJECT_ALPHA, requestId: "req:rpc-1" })},
            'decided',
            '2026-12-10T00:00:00.000Z'
          )
        `;
        yield* retrieval.indexDecision(dec);

        // 1/13: retrieveDecisions
        const retrieved = yield* fRpc.retrieveDecisions({ projectId: PROJECT_ALPHA }, ownerSession);
        assert.strictEqual(retrieved.currentDecisions.length, 1);

        // 2/13: setDecisionProtection
        const protectedRes = yield* fRpc.setDecisionProtection(
          {
            projectId: PROJECT_ALPHA,
            decisionId: dec.decisionId,
            protectionLevel: "project_restricted",
          },
          ownerSession,
        );
        assert.strictEqual(protectedRes.decision.protectionLevel, "project_restricted");

        // 3/13: setProjectRetrievalEnabled
        const toggleOff = yield* fRpc.setProjectRetrievalEnabled(
          { projectId: PROJECT_ALPHA, enabled: false },
          ownerSession,
        );
        assert.isFalse(toggleOff.enabled);
        const toggleOn = yield* fRpc.setProjectRetrievalEnabled(
          { projectId: PROJECT_ALPHA, enabled: true },
          ownerSession,
        );
        assert.isTrue(toggleOn.enabled);

        // 4/13: deleteDecisionFromMemory (with live legal hold enforcement via RetentionDeletionPort!)
        const hold = yield* retention.placeLegalHold({
          projectId: PROJECT_ALPHA,
          targetKind: "decision",
          targetId: dec.decisionId,
          ownerId: OWNER_ALPHA,
          reason: "Audit preservation",
        });
        const heldDeleteExit = yield* Effect.exit(
          fRpc.deleteDecisionFromMemory(
            {
              projectId: PROJECT_ALPHA,
              decisionId: dec.decisionId,
              reason: TrimmedNonEmptyString.make("Blocked while held"),
            },
            ownerSession,
          ),
        );
        assertFailureReason(heldDeleteExit, "legal_hold_active");

        yield* retention.releaseLegalHold({
          projectId: PROJECT_ALPHA,
          holdId: hold.holdId,
          actorId: OWNER_ALPHA,
          reason: "Audit review complete",
        });
        const deletedRes = yield* fRpc.deleteDecisionFromMemory(
          {
            projectId: PROJECT_ALPHA,
            decisionId: dec.decisionId,
            reason: TrimmedNonEmptyString.make("Purge after hold released"),
          },
          ownerSession,
        );
        assert.isTrue(deletedRes.purged);
        assert.isAtLeast(deletedRes.purgedIndexCount, 2);

        const rpcSig = "verifier.a11y.snackbar_missing_label";
        for (let idx = 1; idx <= 3; idx += 1) {
          yield* outcomeLedger.recordRunOutcome(
            makePilotOutcome({
              suffix: `rpc-r${idx}`,
              projectId: PROJECT_ALPHA,
              signature: rpcSig,
              workflowId: "wf-rpc",
              costUsd: 0.45,
              completedAtMs: 1_765_100_000_000 + idx * 1_000,
            }),
          );
        }
        yield* failureMining.clusterFailures(PROJECT_ALPHA);

        // 5/13: listFailureClusters
        const listRes = yield* fRpc.listFailureClusters({ projectId: PROJECT_ALPHA }, ownerSession);
        assert.strictEqual(listRes.clusters.length, 1);
        const clusterId = listRes.clusters[0]!.clusterId;

        // 6/13: getClusterRuns
        const runsRes = yield* fRpc.getClusterRuns(
          { projectId: PROJECT_ALPHA, clusterId },
          ownerSession,
        );
        assert.strictEqual(runsRes.runs.length, 3);

        // 7/13: createDataSplit
        const splitRes = yield* fRpc.createDataSplit(
          {
            projectId: PROJECT_ALPHA,
            proposalFormationRunIds: [
              FactoryRunId.make("run:rpc-r1"),
              FactoryRunId.make("run:rpc-r2"),
            ],
            heldOutEvalRunIds: [FactoryRunId.make("run:rpc-r3")],
            heldOutEvalFixtureIds: [
              TrimmedNonEmptyString.make("rpc-fix-1"),
              TrimmedNonEmptyString.make("rpc-fix-2"),
              TrimmedNonEmptyString.make("rpc-fix-3"),
              TrimmedNonEmptyString.make("rpc-fix-4"),
            ],
            canaryProjectIds: [PROJECT_CANARY],
          },
          ownerSession,
        );
        const splitManifestId = splitRes.manifest.splitManifestId;

        // 8/13: createProposal (authored by ADMIN_ALPHA so OWNER_ALPHA's approval satisfies R2-S4-26)
        const propRes = yield* fRpc.createProposal(
          {
            projectId: PROJECT_ALPHA,
            clusterId,
            splitManifestId,
            targetKind: "prompt_template",
            targetRef: TrimmedNonEmptyString.make("builder"),
            title: TrimmedNonEmptyString.make("RPC sanitized proposal"),
            candidatePatchJson: { check: "aria_label" },
            sourceRunIds: [FactoryRunId.make("run:rpc-r1"), FactoryRunId.make("run:rpc-r2")],
            requestedScope: "cross_project_sanitized",
          },
          authorSession,
        );
        const proposalId = propRes.proposal.proposalId;

        // 9/13: runOfflineEval (uses configured deterministic test caseRunner over 5 held_out_eval cases -> pass)
        const evalRes = yield* fRpc.runOfflineEval(
          { projectId: PROJECT_ALPHA, proposalId, minRequiredCases: 5 },
          ownerSession,
        );
        assert.strictEqual(evalRes.report.verdict, "pass");
        assert.strictEqual(evalRes.report.matchedCaseCount, 5);

        // 10/13: recordOwnerDecision
        const decisionRes = yield* fRpc.recordOwnerDecision(
          {
            projectId: PROJECT_ALPHA,
            proposalId,
            evalId: evalRes.report.evalId,
            decision: "approve",
            allowedScope: "cross_project_sanitized",
            rationale: TrimmedNonEmptyString.make("Approved via live FRpcGateway"),
          },
          ownerSession,
        );
        assert.strictEqual(decisionRes.ownerDecision.decision, "approve");

        // 11/13: startCanary (creates real candidate v2 in PromptTemplateStore for R2-S4-15 requireTargetStore)
        const templates = yield* PromptTemplateStorePort;
        const builtInBuilderV1 = getRegisteredTemplate("builder@1");
        assert.isDefined(builtInBuilderV1);
        const tplCanaryV1 = yield* templates.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "builder",
          body: builtInBuilderV1.body,
          authorId: ADMIN_ALPHA,
        });
        const tplCanaryV2 = yield* templates.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "builder",
          body: `${builtInBuilderV1.body}\n# Candidate guard: aria_label`,
          authorId: ADMIN_ALPHA,
        });
        const canaryRes = yield* fRpc.startCanary(
          {
            projectId: PROJECT_ALPHA,
            proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("builder"),
              previousVersion: tplCanaryV1.version,
              previousContentSha256: tplCanaryV1.contentSha256,
            },
            candidateVersion: tplCanaryV2.version,
          },
          ownerSession,
        );
        assert.strictEqual(canaryRes.rollout.status, "active");

        // 12/13: rollbackCanary
        const rollbackRes = yield* fRpc.rollbackCanary(
          {
            projectId: PROJECT_ALPHA,
            rolloutId: canaryRes.rollout.rolloutId,
            reason: TrimmedNonEmptyString.make("Manual RPC rollback"),
          },
          ownerSession,
        );
        assert.strictEqual(rollbackRes.rollout.status, "manual_rolled_back");

        // 13/13: getOutcomeReport
        const reportRes = yield* fRpc.getOutcomeReport(
          {
            projectId: PROJECT_ALPHA,
            proposalId,
            rolloutId: canaryRes.rollout.rolloutId,
          },
          ownerSession,
        );
        assert.strictEqual(reportRes.report.baselineRunCount, 3);
        assert.strictEqual(reportRes.report.promotedRunCount, 0);

        // MCP client token is refused on both memory & improvement endpoints.
        const mcpMemExit = yield* Effect.exit(
          fRpc.retrieveDecisions({ projectId: PROJECT_ALPHA }, mcpSession),
        );
        assertFailureReason(mcpMemExit, "not_permitted");

        const mcpImpExit = yield* Effect.exit(
          fRpc.listFailureClusters({ projectId: PROJECT_ALPHA }, mcpSession),
        );
        assertFailureReason(mcpImpExit, "not_permitted");
      }).pipe(
        Effect.provide(
          makeFullLiveStack({
            fRuntime: {
              offlineEvaluator: {
                caseRunner: makeFakeHeldOutCaseEvaluator(),
              },
            },
          }),
        ),
      ),
  );

  it.effect(
    "5. R3-B-02: default production FRuntime.layer fails closed with inconclusive when no real held-out replay caseRunner is configured and enforces minRequiredCases >= 5",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const roles = yield* ProjectRolePort;
        const outcomeLedger = yield* RunOutcomeLedger.RunOutcomeLedger;
        const failureMining = yield* FailureMiningPort;
        const fRpc = yield* FRpcGateway;

        const ownerSession = makeSession(OWNER_ALPHA);
        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: OWNER_ALPHA, role: "owner" });

        for (const [idx, suffix] of ["p1", "p2", "p3"].entries()) {
          yield* outcomeLedger.recordRunOutcome(
            makePilotOutcome({
              suffix: `prod-eval-${suffix}`,
              projectId: PROJECT_ALPHA,
              workflowId: "wf-prod-eval",
              signature: "builder.prod.eval_fail_closed",
              costUsd: 0.4,
              completedAtMs: 1_765_000_000_000 + idx * 1_000,
            }),
          );
        }
        const clusters = yield* failureMining.clusterFailures(PROJECT_ALPHA);
        const clusterId = clusters[0]!.clusterId;

        const splitRes = yield* fRpc.createDataSplit(
          {
            projectId: PROJECT_ALPHA,
            proposalFormationRunIds: [FactoryRunId.make("run:prod-eval-p1")],
            heldOutEvalRunIds: [
              FactoryRunId.make("run:prod-eval-p2"),
              FactoryRunId.make("run:prod-eval-p3"),
            ],
            heldOutEvalFixtureIds: [
              TrimmedNonEmptyString.make("prod-fix-1"),
              TrimmedNonEmptyString.make("prod-fix-2"),
              TrimmedNonEmptyString.make("prod-fix-3"),
            ],
            canaryProjectIds: [PROJECT_ALPHA],
          },
          ownerSession,
        );
        const propRes = yield* fRpc.createProposal(
          {
            projectId: PROJECT_ALPHA,
            clusterId,
            splitManifestId: splitRes.manifest.splitManifestId,
            targetKind: "prompt_template",
            targetRef: TrimmedNonEmptyString.make("builder"),
            candidatePatchJson: { check: "prod_eval_guard" },
            sourceRunIds: [FactoryRunId.make("run:prod-eval-p1")],
            requestedScope: "single_project",
          },
          ownerSession,
        );

        const evalRes = yield* fRpc.runOfflineEval(
          {
            projectId: PROJECT_ALPHA,
            proposalId: propRes.proposal.proposalId,
            minRequiredCases: 1,
          },
          ownerSession,
        );
        assert.strictEqual(evalRes.report.verdict, "inconclusive");
        assert.strictEqual(evalRes.report.matchedCaseCount, 0);
        assert.isAtLeast(evalRes.report.minRequiredCases, 5);
      }).pipe(Effect.provide(makeFullLiveStack())),
  );
});
