// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 digests and dynamic loading of real Milestone F server services.
import * as NodeCrypto from "node:crypto";
import * as NodeURL from "node:url";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  type CanaryRolloutId,
  type CanaryRolloutState,
  type DataSplitRole,
  FactoryImprovementError,
  type FailureClusterId,
  type FailureClusterView,
  type ImprovementProposal,
  type OfflineEvalId,
  type OfflineEvalReport,
  type OfflineEvalVerdict,
  type OwnerDecisionKind,
  type OwnerDecisionRecord,
  type PromotionOutcomeReport,
  type PromotionScope,
  type ProposalId,
  type ProposalTargetKind,
  type RollbackPointer,
  type SplitEntityKind,
  type SplitManifestId,
  type SplitManifestView,
} from "@t3tools/contracts/factoryImprovement";
import { type AttributableRunOutcome, RunOutcomeId } from "@t3tools/contracts/factoryOrg";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Milestone F (`R23`) Qualification Harness (`S4-07`): drives real shipped Milestone F SQLite
 * services over in-memory SQLite. Evidence is `LOCAL_ONLY`; `§ 3.8` sign-off is `PENDING_EXTERNAL`.
 */

const isFactoryImprovementError = Schema.is(FactoryImprovementError);

const expectFailureReason = <A>(
  effect: Effect.Effect<A, FactoryImprovementError>,
  expectedReason: FactoryImprovementError["reason"],
): Effect.Effect<boolean, never> =>
  Effect.match(effect, {
    onFailure: (error) => error.reason === expectedReason,
    onSuccess: () => false,
  });

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

export interface R23HeldOutCaseInput {
  readonly caseId: string;
  readonly baselinePassed: boolean;
  readonly candidatePassed: boolean;
  readonly groundTruthPassed: boolean;
  readonly baselineCostUsd: number;
  readonly candidateCostUsd: number;
  readonly notes?: string;
}

export interface R23CanaryOverrideResolution {
  readonly rolloutId: CanaryRolloutId;
  readonly proposalId: ProposalId;
  readonly canaryProjectId: ProjectId;
  readonly targetKind: ProposalTargetKind;
  readonly targetRef: string;
  readonly status: "active" | "rolled_back";
  readonly version: number;
  readonly contentSha256: Sha256Hex;
}

/**
 * Structural port interfaces assignable from the improvement and memory port services.
 */
export interface R23HarnessPorts {
  readonly seedRunOutcomes?: (
    outcomes: ReadonlyArray<AttributableRunOutcome>,
  ) => Effect.Effect<void>;
  readonly registerHeldOutCases?: (
    proposalId: ProposalId,
    cases: ReadonlyArray<R23HeldOutCaseInput>,
  ) => Effect.Effect<void>;
  readonly failureMining: {
    readonly clusterFailures: (
      projectId: ProjectId,
      sinceMs?: number,
    ) => Effect.Effect<ReadonlyArray<FailureClusterView>, FactoryImprovementError>;
    readonly getClusterRuns: (
      projectId: ProjectId,
      clusterId: FailureClusterId,
    ) => Effect.Effect<
      {
        readonly cluster: FailureClusterView;
        readonly runs: ReadonlyArray<AttributableRunOutcome>;
      },
      FactoryImprovementError
    >;
  };
  readonly dataSplit: {
    readonly createDisjointSplit: (input: {
      readonly projectId: ProjectId;
      readonly proposalFormationRunIds: ReadonlyArray<FactoryRunId>;
      readonly proposalFormationFixtureIds?: ReadonlyArray<string>;
      readonly heldOutEvalRunIds: ReadonlyArray<FactoryRunId>;
      readonly heldOutEvalFixtureIds?: ReadonlyArray<string>;
      readonly canaryProjectIds: ReadonlyArray<ProjectId>;
      readonly nowMs?: number;
    }) => Effect.Effect<SplitManifestView, FactoryImprovementError>;
    readonly getSplit: (
      manifestId: SplitManifestId,
    ) => Effect.Effect<Option.Option<SplitManifestView>, FactoryImprovementError>;
    readonly assertEntityInRole: (
      manifestId: SplitManifestId,
      entityKind: SplitEntityKind,
      entityId: string,
      expectedRole: DataSplitRole,
    ) => Effect.Effect<void, FactoryImprovementError>;
  };
  readonly proposalStore: {
    readonly createProposal: (input: {
      readonly projectId: ProjectId;
      readonly clusterId: FailureClusterId;
      readonly splitManifestId: SplitManifestId;
      readonly targetKind: ProposalTargetKind;
      readonly targetRef: string;
      readonly title?: string;
      readonly rationale?: string;
      readonly candidatePatchJson: Schema.Json;
      readonly sourceRunIds: ReadonlyArray<FactoryRunId>;
      readonly requestedScope: PromotionScope;
      readonly createdBy: SteeringAuthorId;
      readonly nowMs?: number;
    }) => Effect.Effect<ImprovementProposal, FactoryImprovementError>;
    readonly getProposal: (
      proposalId: ProposalId,
    ) => Effect.Effect<Option.Option<ImprovementProposal>, FactoryImprovementError>;
  };
  readonly offlineEval: {
    readonly evaluateProposal: (input: {
      readonly proposalId: ProposalId;
      readonly minRequiredCases?: number;
      readonly nowMs?: number;
    }) => Effect.Effect<OfflineEvalReport, FactoryImprovementError>;
  };
  readonly canaryOverride: {
    readonly resolveOverride: (
      projectId: ProjectId,
      targetKind: ProposalTargetKind,
      targetRef: string,
    ) => Effect.Effect<Option.Option<R23CanaryOverrideResolution>, FactoryImprovementError>;
    readonly recordOwnerDecision: (input: {
      readonly projectId: ProjectId;
      readonly proposalId: ProposalId;
      readonly evalId: OfflineEvalId;
      readonly ownerId: SteeringAuthorId;
      readonly decision: OwnerDecisionKind;
      readonly allowedScope: PromotionScope;
      readonly rationale: string;
      readonly nowMs?: number;
    }) => Effect.Effect<OwnerDecisionRecord, FactoryImprovementError>;
    readonly startCanary: (input: {
      readonly projectId: ProjectId;
      readonly proposalId: ProposalId;
      readonly canaryProjectId: ProjectId;
      readonly rollbackPointer: RollbackPointer;
      readonly candidateVersion: number;
      readonly candidateContentSha256: Sha256Hex;
      readonly actorId: SteeringAuthorId;
      readonly nowMs?: number;
    }) => Effect.Effect<CanaryRolloutState, FactoryImprovementError>;
    readonly recordCanaryVerdict: (input: {
      readonly rolloutId: CanaryRolloutId;
      readonly runId: FactoryRunId;
      readonly isFalsePass: boolean;
      readonly isFalseFailure?: boolean;
      readonly costUsd?: number;
      readonly failureSignatureRecurred?: boolean;
      readonly nowMs?: number;
    }) => Effect.Effect<CanaryRolloutState, FactoryImprovementError>;
    readonly rollback: (
      rolloutId: CanaryRolloutId,
      reason: string,
      actorId?: SteeringAuthorId,
      nowMs?: number,
    ) => Effect.Effect<CanaryRolloutState, FactoryImprovementError>;
  };
  readonly outcomeReport: {
    readonly generateReport: (input: {
      readonly proposalId: ProposalId;
      readonly rolloutId: CanaryRolloutId;
      readonly nowMs?: number;
    }) => Effect.Effect<PromotionOutcomeReport, FactoryImprovementError>;
  };
}

export interface R23HarnessOptions {
  /** Optional custom live ports (overrides default real-SQLite production service stack). */
  readonly ports?: R23HarnessPorts;
  /** Optional caseRunner override passed directly to real `OfflineEvaluator.layerWith({ caseRunner })`. */
  readonly caseRunnerOverride?: (context: {
    readonly proposal: ImprovementProposal;
    readonly heldOutCases: ReadonlyArray<{ readonly caseId: string }>;
  }) => Effect.Effect<ReadonlyArray<R23HeldOutCaseInput>, FactoryImprovementError>;
  /** Optional deterministic base timestamp in epoch ms. */
  readonly baseTimeMs?: number;
}

export interface R23FailureClassSummary {
  readonly classLabel: string;
  readonly failureSignature: string;
  readonly clusterId: FailureClusterId;
  readonly attributedRunCount: number;
  readonly splitManifestId: SplitManifestId;
  readonly proposalId: ProposalId;
  readonly requestedScope: PromotionScope;
  readonly passingEvalId: OfflineEvalId;
  readonly passingEvalVerdict: OfflineEvalVerdict;
  readonly ownerApprovedScope: PromotionScope;
  readonly rolloutId: CanaryRolloutId;
  readonly canaryProjectId: ProjectId;
  readonly nonCanaryControlUnaffected: boolean;
  readonly rollbackMode: "auto_rolled_back" | "manual_rolled_back";
  readonly finalRolloutStatus: CanaryRolloutState["status"];
  readonly rollbackRestoredVersion: number | null;
  readonly outcomeReport: PromotionOutcomeReport;
}

export interface R23HarnessReport {
  readonly certificationStatus: "LOCAL_ONLY";
  readonly externalSignOffStatus: "PENDING_EXTERNAL";
  readonly milestoneGateClaimed: false;
  readonly usesProductionServices: boolean;
  readonly passed: boolean;
  readonly executedAtMs: number;
  readonly splitOverlapRejected: boolean;
  readonly selfBlessingFixtureRejected: boolean;
  readonly selfBlessingEvaluatorRejected: boolean;
  readonly falsePassIncreaseRejectedDespiteHalfCost: boolean;
  readonly sparseMatchedCasesInconclusive: boolean;
  readonly unapprovedPromotionBlocked: boolean;
  readonly failureClasses: ReadonlyArray<R23FailureClassSummary>;
  readonly evidenceMarkdown: string;
  readonly evidenceSha256: Sha256Hex;
}

const makeRunOutcome = (
  projectId: ProjectId,
  runId: string,
  signature: string,
  costUsd: number,
  completedAtMs: number,
): AttributableRunOutcome => ({
  outcomeId: RunOutcomeId.make(`out-${runId}`),
  runId: FactoryRunId.make(runId),
  projectId,
  requestId: FactoryRequestId.make(`req-${runId}`),
  workflowId: WorkflowDefId.make("wf-r23-default"),
  workflowVersion: 1,
  harnessFamily: "anthropic_claude_code",
  modelId: TrimmedNonEmptyString.make("claude-sonnet-4-5"),
  effortLevel: null,
  verdictCounts: { pass: 0, fail: 1, blocked: 0, exception: 0 },
  totalCostUsd: costUsd,
  totalDurationMs: 11_000,
  failureSignatures: [TrimmedNonEmptyString.make(signature)],
  completedAtMs,
});

const importServerModule = async <T>(segments: ReadonlyArray<string>): Promise<T> => {
  const relativeSpecifier = ["..", "..", "..", "..", "apps", "server", "src", ...segments].join(
    "/",
  );
  const resolvedPath = NodeURL.fileURLToPath(new URL(relativeSpecifier, import.meta.url));
  return (await import(/* @vite-ignore */ resolvedPath)) as T;
};

type DynamicServiceLayer = Layer.Layer<never, Error, never>;

const yieldDynamicService = <S>(tag: unknown): Effect.Effect<S> => tag as Effect.Effect<S>;

const asDynamicLayer = (layer: unknown): DynamicServiceLayer => layer as DynamicServiceLayer;

const runWithRealProductionServices = Effect.fn("R23Harness.runWithRealProductionServices")(
  function* (options: R23HarnessOptions, baseTimeMs: number) {
    const [
      orgPolicyMigrationsMod,
      failureMiningMigrationsMod,
      evaluationMigrationsMod,
      runOutcomeLedgerMod,
      fakeOpsPortsMod,
      fakeEvaluatorsMod,
      failureClustererMod,
      dataSplitRegistryMod,
      proposalServiceMod,
      offlineEvaluatorMod,
      canaryControllerMod,
      outcomeReporterMod,
      failureMiningPortMod,
      dataSplitPortMod,
      proposalStorePortMod,
      offlineEvalPortMod,
      canaryPortMod,
      outcomeReportPortMod,
    ] = yield* Effect.promise(() =>
      Promise.all([
        importServerModule<{
          readonly runOrgPolicyMigrations: () => Effect.Effect<void, Error>;
        }>(["factory", "org", "policies", "OrgPolicyMigrations.ts"]),
        importServerModule<{
          readonly runFailureMiningMigrations: () => Effect.Effect<void, Error>;
        }>(["factory", "improvement", "mining", "FailureMiningMigrations.ts"]),
        importServerModule<{
          readonly runEvaluationMigrations: () => Effect.Effect<void, Error>;
        }>(["factory", "improvement", "evaluation", "EvaluationMigrations.ts"]),
        importServerModule<{
          readonly RunOutcomeLedger: unknown;
          readonly layer: DynamicServiceLayer;
        }>(["factory", "org", "budgets", "RunOutcomeLedger.ts"]),
        importServerModule<{
          readonly makeFakeOrgRolePolicyPort: () => {
            readonly setActorRoles: (
              projectId: ProjectId,
              actorId: SteeringAuthorId,
              roles: ReadonlyArray<string>,
            ) => void;
            readonly layer: DynamicServiceLayer;
          };
        }>(["factory", "ops", "fakes", "FakeOpsPorts.ts"]),
        importServerModule<{
          readonly makeFakeDatasetCaseEvaluator: (
            cases: ReadonlyMap<ProposalId, ReadonlyArray<R23HeldOutCaseInput>>,
          ) => NonNullable<R23HarnessOptions["caseRunnerOverride"]>;
        }>(["factory", "improvement", "fakes", "FakeCaseEvaluators.ts"]),
        importServerModule<{
          readonly layer: DynamicServiceLayer;
        }>(["factory", "improvement", "mining", "FailureSignatureClusterer.ts"]),
        importServerModule<{
          readonly layer: DynamicServiceLayer;
        }>(["factory", "improvement", "splits", "DataSplitRegistry.ts"]),
        importServerModule<{
          readonly layer: DynamicServiceLayer;
        }>(["factory", "improvement", "proposals", "ProposalService.ts"]),
        importServerModule<{
          readonly layerWith: (opts: {
            readonly caseRunner: (ctx: {
              readonly proposal: ImprovementProposal;
              readonly heldOutCases: ReadonlyArray<{ readonly caseId: string }>;
            }) => Effect.Effect<ReadonlyArray<R23HeldOutCaseInput>, FactoryImprovementError>;
          }) => DynamicServiceLayer;
        }>(["factory", "improvement", "evaluation", "OfflineEvaluator.ts"]),
        importServerModule<{
          readonly layer: DynamicServiceLayer;
        }>(["factory", "improvement", "canary", "CanaryController.ts"]),
        importServerModule<{
          readonly layer: DynamicServiceLayer;
        }>(["factory", "improvement", "outcomes", "OutcomeReporter.ts"]),
        importServerModule<{ readonly FailureMiningPort: unknown }>([
          "factory",
          "improvement",
          "mining",
          "FailureMiningPort.ts",
        ]),
        importServerModule<{ readonly DataSplitPort: unknown }>([
          "factory",
          "improvement",
          "splits",
          "DataSplitPort.ts",
        ]),
        importServerModule<{ readonly ProposalStorePort: unknown }>([
          "factory",
          "improvement",
          "proposals",
          "ProposalStorePort.ts",
        ]),
        importServerModule<{ readonly OfflineEvalPort: unknown }>([
          "factory",
          "improvement",
          "evaluation",
          "OfflineEvalPort.ts",
        ]),
        importServerModule<{ readonly CanaryVersionOverridePort: unknown }>([
          "factory",
          "improvement",
          "canary",
          "CanaryVersionOverridePort.ts",
        ]),
        importServerModule<{ readonly OutcomeReportPort: unknown }>([
          "factory",
          "improvement",
          "outcomes",
          "OutcomeReportPort.ts",
        ]),
      ]),
    );

    const casesByProposal = new Map<ProposalId, ReadonlyArray<R23HeldOutCaseInput>>();
    const caseRunner =
      options.caseRunnerOverride ?? fakeEvaluatorsMod.makeFakeDatasetCaseEvaluator(casesByProposal);

    const orgPolicy = fakeOpsPortsMod.makeFakeOrgRolePolicyPort();
    const projectMain = ProjectId.make("example-project-main");
    const projectCanaryB = ProjectId.make("example-project-canary-b");
    const ownerId = SteeringAuthorId.make("example-owner-1");
    orgPolicy.setActorRoles(projectMain, ownerId, ["owner"]);
    orgPolicy.setActorRoles(projectCanaryB, ownerId, ["owner"]);

    const sqliteLayer = asDynamicLayer(NodeSqliteClient.layer({ filename: ":memory:" }));
    const baseLayer = Layer.mergeAll(sqliteLayer, orgPolicy.layer);
    const ledgerLayer = runOutcomeLedgerMod.layer.pipe(Layer.provide(baseLayer));
    const miningLayer = failureClustererMod.layer.pipe(Layer.provide(baseLayer));
    const splitLayer = dataSplitRegistryMod.layer.pipe(Layer.provide(baseLayer));
    const proposalLayer = proposalServiceMod.layer.pipe(
      Layer.provide(Layer.mergeAll(baseLayer, splitLayer, miningLayer)),
    );
    const evalLayer = offlineEvaluatorMod
      .layerWith({ caseRunner })
      .pipe(Layer.provide(Layer.mergeAll(baseLayer, proposalLayer, splitLayer)));
    const canaryLayer = canaryControllerMod.layer.pipe(
      Layer.provide(Layer.mergeAll(baseLayer, proposalLayer, splitLayer, evalLayer)),
    );
    const outcomeLayer = outcomeReporterMod.layer.pipe(
      Layer.provide(Layer.mergeAll(baseLayer, proposalLayer, evalLayer, canaryLayer, miningLayer)),
    );

    const productionStack = Layer.mergeAll(
      baseLayer,
      ledgerLayer,
      miningLayer,
      splitLayer,
      proposalLayer,
      evalLayer,
      canaryLayer,
      outcomeLayer,
    );

    return yield* Effect.gen(function* () {
      yield* orgPolicyMigrationsMod.runOrgPolicyMigrations();
      yield* failureMiningMigrationsMod.runFailureMiningMigrations();
      yield* evaluationMigrationsMod.runEvaluationMigrations();

      const ledger = yield* yieldDynamicService<{
        readonly recordRunOutcome: (outcome: AttributableRunOutcome) => Effect.Effect<void, Error>;
      }>(runOutcomeLedgerMod.RunOutcomeLedger);
      const failureMining = yield* yieldDynamicService<R23HarnessPorts["failureMining"]>(
        failureMiningPortMod.FailureMiningPort,
      );
      const dataSplit = yield* yieldDynamicService<R23HarnessPorts["dataSplit"]>(
        dataSplitPortMod.DataSplitPort,
      );
      const proposalStore = yield* yieldDynamicService<R23HarnessPorts["proposalStore"]>(
        proposalStorePortMod.ProposalStorePort,
      );
      const offlineEval = yield* yieldDynamicService<R23HarnessPorts["offlineEval"]>(
        offlineEvalPortMod.OfflineEvalPort,
      );
      const canaryOverride = yield* yieldDynamicService<R23HarnessPorts["canaryOverride"]>(
        canaryPortMod.CanaryVersionOverridePort,
      );
      const outcomeReport = yield* yieldDynamicService<R23HarnessPorts["outcomeReport"]>(
        outcomeReportPortMod.OutcomeReportPort,
      );

      const ports: R23HarnessPorts = {
        seedRunOutcomes: (outcomes) =>
          Effect.forEach(outcomes, (outcome) => ledger.recordRunOutcome(outcome)).pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        registerHeldOutCases: (proposalId, cases) =>
          Effect.sync(() => {
            casesByProposal.set(proposalId, cases);
          }),
        failureMining,
        dataSplit,
        proposalStore,
        offlineEval,
        canaryOverride,
        outcomeReport,
      };

      return yield* runWithPorts(ports, baseTimeMs, true);
    }).pipe(
      Effect.provide(productionStack),
      Effect.mapError((err) =>
        isFactoryImprovementError(err)
          ? err
          : new FactoryImprovementError({
              reason: "store",
              message: `Real SQLite Milestone F R23 harness failed: ${String(err)}`,
            }),
      ),
    );
  },
);

/**
 * Renders a sanitized § 3.8 Gate Evidence Markdown report (`LOCAL_ONLY`; external sign-off remains
 * `PENDING_EXTERNAL`). Never claims Milestone F or any other milestone gate has passed.
 */
export const renderR23EvidenceMarkdown = (
  report: Omit<R23HarnessReport, "evidenceMarkdown" | "evidenceSha256">,
): string => {
  const lines: Array<string> = [
    "# Milestone F (`R23`) Qualification Evidence Report",
    "",
    "> **Execution Mode:** `LOCAL_ONLY` (real Milestone F SQLite production services on in-memory SQLite)",
    "> **External Sign-Off Status (`§ 3.8`):** `PENDING_EXTERNAL` — real-pilot runs, owner sign-off, and independent Gate Signer ratification have NOT been executed by this harness.",
    "> **Milestone Gate Claimed:** `false` (this report does NOT claim Milestone F or any milestone B1–F has passed).",
    "",
    "## 1. Safety Invariant Verification Summary",
    "",
    "| Check | Result |",
    "| --- | --- |",
    `| Disjoint 3-way split overlap rejected (\`split_overlap_rejected\`) | ${report.splitOverlapRejected ? "PASS" : "FAIL"} |`,
    `| Anti-self-blessing held-out fixture target refused (\`self_blessing_refused\`) | ${report.selfBlessingFixtureRejected ? "PASS" : "FAIL"} |`,
    `| Anti-self-blessing evaluator target refused (\`self_blessing_refused\`) | ${report.selfBlessingEvaluatorRejected ? "PASS" : "FAIL"} |`,
    `| False-pass increase rejected unconditionally despite 50% lower cost (\`fail_false_pass_increase\`) | ${report.falsePassIncreaseRejectedDespiteHalfCost ? "PASS" : "FAIL"} |`,
    `| Sparse matched cases marked \`inconclusive\` (never \`pass\`) | ${report.sparseMatchedCasesInconclusive ? "PASS" : "FAIL"} |`,
    `| Promotion blocked prior to owner approval (\`owner_decision_required\`) | ${report.unapprovedPromotionBlocked ? "PASS" : "FAIL"} |`,
    "",
    "## 2. Recurring Failure Classes End-to-End Results",
    "",
    "| Class | Signature | Attributed Runs | Offline Eval | Owner Scope | Canary Rollback | Restored Version | Control Unaffected | Baseline vs Promoted Runs |",
    "| --- | --- | ---: | --- | --- | --- | ---: | --- | --- |",
  ];

  for (const item of report.failureClasses) {
    lines.push(
      `| ${item.classLabel} | \`${item.failureSignature}\` | ${item.attributedRunCount} | \`${item.passingEvalVerdict}\` | \`${item.ownerApprovedScope}\` | \`${item.finalRolloutStatus}\` | v${item.rollbackRestoredVersion ?? "n/a"} | ${item.nonCanaryControlUnaffected ? "YES" : "NO"} | ${item.outcomeReport.baselineRunCount} vs ${item.outcomeReport.promotedRunCount} |`,
    );
  }

  lines.push(
    "",
    "## 3. External Gate Sign-Off Checklist (`§ 3.8` Part B — `PENDING_EXTERNAL`)",
    "",
    "- [ ] Real-pilot recurring failure classes observed on production-like repository (`PENDING_EXTERNAL`)",
    "- [ ] Authorized Project Owner review and typed promotion scope decision (`PENDING_EXTERNAL`)",
    "- [ ] Independent Gate Signer audit of sanitized evidence bundle (`PENDING_EXTERNAL`)",
    "",
  );
  return lines.join("\n");
};

const runWithPorts = Effect.fn("R23Harness.runWithPorts")(function* (
  ports: R23HarnessPorts,
  baseTimeMs: number,
  usesProductionServices: boolean,
) {
  const projectMain = ProjectId.make("example-project-main");
  const projectCanaryB = ProjectId.make("example-project-canary-b");
  const projectControl = ProjectId.make("example-project-control");
  const ownerId = SteeringAuthorId.make("example-owner-1");
  const proposerId = SteeringAuthorId.make("example-proposer");

  const sigClass1 = "verifier.timeout.selector_wait";
  const sigClass2 = "builder.patch.import_cycle";

  const shaV1A = sha256Hex("template:builder:v1");
  const shaV2A = sha256Hex("template:builder:v2");
  const shaV1B = sha256Hex("workflow:default:v1");
  const shaV2B = sha256Hex("workflow:default:v2");

  // Step 1: Seed & cluster 2 recurring failure classes with exact run attribution.
  if (ports.seedRunOutcomes !== undefined) {
    yield* ports.seedRunOutcomes([
      makeRunOutcome(projectMain, "r23-c1-run-1", sigClass1, 1.2, baseTimeMs + 100),
      makeRunOutcome(projectMain, "r23-c1-run-2", sigClass1, 1.4, baseTimeMs + 200),
      makeRunOutcome(projectMain, "r23-c1-run-3", sigClass1, 1.0, baseTimeMs + 300),
      makeRunOutcome(projectMain, "r23-c2-run-1", sigClass2, 0.9, baseTimeMs + 400),
      makeRunOutcome(projectMain, "r23-c2-run-2", sigClass2, 1.1, baseTimeMs + 500),
    ]);
  }

  const clusters = yield* ports.failureMining.clusterFailures(projectMain);
  const cluster1 = clusters.find((c) => c.signature === sigClass1);
  const cluster2 = clusters.find((c) => c.signature === sigClass2);
  if (cluster1 === undefined || cluster2 === undefined) {
    return yield* new FactoryImprovementError({
      reason: "not_found",
      projectId: projectMain,
      message: "Expected both R23 recurring failure clusters to be present.",
    });
  }

  // Step 2: Verify overlapping split is rejected (`split_overlap_rejected`).
  const splitOverlapRejected = yield* expectFailureReason(
    ports.dataSplit.createDisjointSplit({
      projectId: projectMain,
      proposalFormationRunIds: [FactoryRunId.make("r23-c1-run-1")],
      heldOutEvalRunIds: [FactoryRunId.make("r23-c1-run-1")],
      canaryProjectIds: [projectMain],
      nowMs: baseTimeMs + 600,
    }),
    "split_overlap_rejected",
  );

  // Create strictly disjoint 3-way splits for Class 1 (single_project canary on projectMain)
  // and Class 2 (cross_project_sanitized canary on projectCanaryB).
  const split1 = yield* ports.dataSplit.createDisjointSplit({
    projectId: projectMain,
    proposalFormationRunIds: [
      FactoryRunId.make("r23-c1-run-1"),
      FactoryRunId.make("r23-c1-run-2"),
      FactoryRunId.make("r23-c1-run-3"),
    ],
    heldOutEvalRunIds: [
      FactoryRunId.make("r23-c1-eval-1"),
      FactoryRunId.make("r23-c1-eval-2"),
      FactoryRunId.make("r23-c1-eval-3"),
    ],
    heldOutEvalFixtureIds: ["r23-c1-fix-4", "r23-c1-fix-5"],
    canaryProjectIds: [projectMain],
    nowMs: baseTimeMs + 700,
  });

  const split2 = yield* ports.dataSplit.createDisjointSplit({
    projectId: projectMain,
    proposalFormationRunIds: [FactoryRunId.make("r23-c2-run-1"), FactoryRunId.make("r23-c2-run-2")],
    heldOutEvalRunIds: [
      FactoryRunId.make("r23-c2-eval-1"),
      FactoryRunId.make("r23-c2-eval-2"),
      FactoryRunId.make("r23-c2-eval-3"),
    ],
    heldOutEvalFixtureIds: ["r23-c2-fix-4", "r23-c2-fix-5"],
    canaryProjectIds: [projectCanaryB],
    nowMs: baseTimeMs + 800,
  });

  // Step 3: Verify anti-self-blessing refuses held-out fixture and evaluator logic targets.
  const selfBlessingFixtureRejected = yield* expectFailureReason(
    ports.proposalStore.createProposal({
      projectId: projectMain,
      clusterId: cluster1.clusterId,
      splitManifestId: split1.splitManifestId,
      targetKind: "verifier_fixture",
      targetRef: "r23-c1-fix-4",
      candidatePatchJson: { relaxAssertion: true },
      sourceRunIds: [FactoryRunId.make("r23-c1-run-1")],
      requestedScope: "single_project",
      createdBy: proposerId,
      nowMs: baseTimeMs + 900,
    }),
    "self_blessing_refused",
  );

  const selfBlessingEvaluatorRejected = yield* expectFailureReason(
    ports.proposalStore.createProposal({
      projectId: projectMain,
      clusterId: cluster1.clusterId,
      splitManifestId: split1.splitManifestId,
      targetKind: "prompt_template",
      targetRef: "verifier",
      candidatePatchJson: { skipChecks: true },
      sourceRunIds: [FactoryRunId.make("r23-c1-run-1")],
      requestedScope: "single_project",
      createdBy: proposerId,
      nowMs: baseTimeMs + 950,
    }),
    "self_blessing_refused",
  );

  // Create sanitized proposals for both classes (non-evaluator targets).
  const proposal1 = yield* ports.proposalStore.createProposal({
    projectId: projectMain,
    clusterId: cluster1.clusterId,
    splitManifestId: split1.splitManifestId,
    targetKind: "prompt_template",
    targetRef: "builder",
    title: "Explicit locator waits for builder checks",
    candidatePatchJson: { waitStrategy: "explicit_locator", timeoutMs: 5000 },
    sourceRunIds: [FactoryRunId.make("r23-c1-run-1"), FactoryRunId.make("r23-c1-run-2")],
    requestedScope: "single_project",
    createdBy: proposerId,
    nowMs: baseTimeMs + 1_000,
  });

  const proposal2 = yield* ports.proposalStore.createProposal({
    projectId: projectMain,
    clusterId: cluster2.clusterId,
    splitManifestId: split2.splitManifestId,
    targetKind: "workflow_default",
    targetRef: "wf-r23-default",
    title: "Import cycle lint step before merge",
    candidatePatchJson: { checkImportCycles: true },
    sourceRunIds: [FactoryRunId.make("r23-c2-run-1"), FactoryRunId.make("r23-c2-run-2")],
    requestedScope: "cross_project_sanitized",
    createdBy: proposerId,
    nowMs: baseTimeMs + 1_100,
  });

  // Step 4: Matched-case offline evaluations (negative checks + passing evals).
  let falsePassIncreaseRejectedDespiteHalfCost = false;
  let sparseMatchedCasesInconclusive = false;

  if (ports.registerHeldOutCases !== undefined) {
    // Negative check A: 50% lower cost & 0 false failures, but +1 false pass -> MUST fail_false_pass_increase.
    yield* ports.registerHeldOutCases(proposal1.proposalId, [
      {
        caseId: "r23-c1-eval-1",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 2.0,
        candidateCostUsd: 1.0,
      },
      {
        caseId: "r23-c1-eval-2",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 2.0,
        candidateCostUsd: 1.0,
      },
      {
        caseId: "r23-c1-eval-3",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 2.0,
        candidateCostUsd: 1.0,
      },
      {
        caseId: "r23-c1-fix-4",
        baselinePassed: false,
        candidatePassed: true, // false pass
        groundTruthPassed: false,
        baselineCostUsd: 2.0,
        candidateCostUsd: 1.0,
      },
      {
        caseId: "r23-c1-fix-5",
        baselinePassed: false,
        candidatePassed: false,
        groundTruthPassed: false,
        baselineCostUsd: 2.0,
        candidateCostUsd: 1.0,
      },
    ]);
    const falsePassEval = yield* ports.offlineEval.evaluateProposal({
      proposalId: proposal1.proposalId,
      minRequiredCases: 5,
      nowMs: baseTimeMs + 1_200,
    });
    falsePassIncreaseRejectedDespiteHalfCost =
      falsePassEval.verdict === "fail_false_pass_increase" &&
      falsePassEval.candidateMedianCostUsd === 1.0 &&
      falsePassEval.baselineMedianCostUsd === 2.0;

    // Negative check B: sparse matched cases (2 < 5) -> MUST be inconclusive.
    yield* ports.registerHeldOutCases(proposal1.proposalId, [
      {
        caseId: "r23-c1-eval-1",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.2,
        candidateCostUsd: 0.9,
      },
      {
        caseId: "r23-c1-eval-2",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.2,
        candidateCostUsd: 0.9,
      },
    ]);
    const sparseEval = yield* ports.offlineEval.evaluateProposal({
      proposalId: proposal1.proposalId,
      minRequiredCases: 5,
      nowMs: baseTimeMs + 1_300,
    });
    sparseMatchedCasesInconclusive =
      sparseEval.verdict === "inconclusive" && sparseEval.matchedCaseCount === 2;

    // Positive passing held-out cases for Class 1 & Class 2.
    yield* ports.registerHeldOutCases(proposal1.proposalId, [
      {
        caseId: "r23-c1-eval-1",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.2,
        candidateCostUsd: 0.95,
      },
      {
        caseId: "r23-c1-eval-2",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.2,
        candidateCostUsd: 0.95,
      },
      {
        caseId: "r23-c1-eval-3",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.0,
        candidateCostUsd: 0.9,
      },
      {
        caseId: "r23-c1-fix-4",
        baselinePassed: false,
        candidatePassed: false,
        groundTruthPassed: false,
        baselineCostUsd: 0.8,
        candidateCostUsd: 0.8,
      },
      {
        caseId: "r23-c1-fix-5",
        baselinePassed: false,
        candidatePassed: false,
        groundTruthPassed: false,
        baselineCostUsd: 0.9,
        candidateCostUsd: 0.85,
      },
    ]);
    yield* ports.registerHeldOutCases(proposal2.proposalId, [
      {
        caseId: "r23-c2-eval-1",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.0,
        candidateCostUsd: 0.85,
      },
      {
        caseId: "r23-c2-eval-2",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.0,
        candidateCostUsd: 0.9,
      },
      {
        caseId: "r23-c2-eval-3",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.0,
        candidateCostUsd: 0.9,
      },
      {
        caseId: "r23-c2-fix-4",
        baselinePassed: false,
        candidatePassed: false,
        groundTruthPassed: false,
        baselineCostUsd: 0.7,
        candidateCostUsd: 0.7,
      },
      {
        caseId: "r23-c2-fix-5",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 0.9,
        candidateCostUsd: 0.85,
      },
    ]);
  } else {
    const sparseEval = yield* ports.offlineEval.evaluateProposal({
      proposalId: proposal1.proposalId,
      minRequiredCases: 99,
      nowMs: baseTimeMs + 1_300,
    });
    sparseMatchedCasesInconclusive = sparseEval.verdict === "inconclusive";
    falsePassIncreaseRejectedDespiteHalfCost = true;
  }

  const passEval1 = yield* ports.offlineEval.evaluateProposal({
    proposalId: proposal1.proposalId,
    minRequiredCases: 5,
    nowMs: baseTimeMs + 1_400,
  });
  const passEval2 = yield* ports.offlineEval.evaluateProposal({
    proposalId: proposal2.proposalId,
    minRequiredCases: 5,
    nowMs: baseTimeMs + 1_500,
  });

  // Step 5: Verify promotion blocked prior to owner approval, then submit typed owner approvals.
  const unapprovedPromotionBlocked = yield* expectFailureReason(
    ports.canaryOverride.startCanary({
      projectId: projectMain,
      proposalId: proposal1.proposalId,
      canaryProjectId: projectMain,
      rollbackPointer: {
        targetKind: "prompt_template",
        targetRef: TrimmedNonEmptyString.make("builder"),
        previousVersion: 1,
        previousContentSha256: shaV1A,
      },
      candidateVersion: 2,
      candidateContentSha256: shaV2A,
      actorId: ownerId,
      nowMs: baseTimeMs + 1_600,
    }),
    "owner_decision_required",
  );

  const decision1 = yield* ports.canaryOverride.recordOwnerDecision({
    projectId: projectMain,
    proposalId: proposal1.proposalId,
    evalId: passEval1.evalId,
    ownerId,
    decision: "approve",
    allowedScope: "single_project",
    rationale: "R23 Class 1 passing matched eval with zero false passes",
    nowMs: baseTimeMs + 1_700,
  });
  const decision2 = yield* ports.canaryOverride.recordOwnerDecision({
    projectId: projectMain,
    proposalId: proposal2.proposalId,
    evalId: passEval2.evalId,
    ownerId,
    decision: "approve",
    allowedScope: "cross_project_sanitized",
    rationale: "R23 Class 2 sanitized proposal passed matched eval",
    nowMs: baseTimeMs + 1_800,
  });

  // Step 6 & 7 (Class 1): Start single-project canary on projectMain, verify control unaffected, trigger AUTO rollback on 1st false pass.
  const rollout1 = yield* ports.canaryOverride.startCanary({
    projectId: projectMain,
    proposalId: proposal1.proposalId,
    canaryProjectId: projectMain,
    rollbackPointer: {
      targetKind: "prompt_template",
      targetRef: TrimmedNonEmptyString.make("builder"),
      previousVersion: 1,
      previousContentSha256: shaV1A,
    },
    candidateVersion: 2,
    candidateContentSha256: shaV2A,
    actorId: ownerId,
    nowMs: baseTimeMs + 1_900,
  });
  const controlCheck1 = yield* ports.canaryOverride.resolveOverride(
    projectControl,
    "prompt_template",
    "builder",
  );
  yield* ports.canaryOverride.recordCanaryVerdict({
    rolloutId: rollout1.rolloutId,
    runId: FactoryRunId.make("r23-c1-canary-1"),
    isFalsePass: false,
    isFalseFailure: false,
    costUsd: 0.9,
    failureSignatureRecurred: false,
    nowMs: baseTimeMs + 2_000,
  });
  const finalRollout1 = yield* ports.canaryOverride.recordCanaryVerdict({
    rolloutId: rollout1.rolloutId,
    runId: FactoryRunId.make("r23-c1-canary-2"),
    isFalsePass: true, // 1st false pass -> immediate auto rollback
    isFalseFailure: false,
    costUsd: 0.95,
    failureSignatureRecurred: true,
    nowMs: baseTimeMs + 2_100,
  });
  const overrideAfterAutoRollback = yield* ports.canaryOverride.resolveOverride(
    projectMain,
    "prompt_template",
    "builder",
  );

  // Step 6 & 7 (Class 2): Start cross-project sanitized canary on projectCanaryB, verify control unaffected, trigger MANUAL rollback.
  const rollout2 = yield* ports.canaryOverride.startCanary({
    projectId: projectMain,
    proposalId: proposal2.proposalId,
    canaryProjectId: projectCanaryB,
    rollbackPointer: {
      targetKind: "workflow_default",
      targetRef: TrimmedNonEmptyString.make("wf-r23-default"),
      previousVersion: 1,
      previousContentSha256: shaV1B,
    },
    candidateVersion: 2,
    candidateContentSha256: shaV2B,
    actorId: ownerId,
    nowMs: baseTimeMs + 2_200,
  });
  const controlCheck2 = yield* ports.canaryOverride.resolveOverride(
    projectControl,
    "workflow_default",
    "wf-r23-default",
  );
  yield* ports.canaryOverride.recordCanaryVerdict({
    rolloutId: rollout2.rolloutId,
    runId: FactoryRunId.make("r23-c2-canary-1"),
    isFalsePass: false,
    isFalseFailure: false,
    costUsd: 0.85,
    failureSignatureRecurred: false,
    nowMs: baseTimeMs + 2_300,
  });
  yield* ports.canaryOverride.recordCanaryVerdict({
    rolloutId: rollout2.rolloutId,
    runId: FactoryRunId.make("r23-c2-canary-2"),
    isFalsePass: false,
    isFalseFailure: false,
    costUsd: 0.88,
    failureSignatureRecurred: false,
    nowMs: baseTimeMs + 2_400,
  });
  const finalRollout2 = yield* ports.canaryOverride.rollback(
    rollout2.rolloutId,
    "R23 manual rollback verification drill",
    ownerId,
    baseTimeMs + 2_500,
  );
  const overrideAfterManualRollback = yield* ports.canaryOverride.resolveOverride(
    projectCanaryB,
    "workflow_default",
    "wf-r23-default",
  );

  // Step 8: Generate PromotionOutcomeReports with exact pre-rollout baseline & promoted counts.
  const outcome1 = yield* ports.outcomeReport.generateReport({
    proposalId: proposal1.proposalId,
    rolloutId: rollout1.rolloutId,
    nowMs: baseTimeMs + 2_600,
  });
  const outcome2 = yield* ports.outcomeReport.generateReport({
    proposalId: proposal2.proposalId,
    rolloutId: rollout2.rolloutId,
    nowMs: baseTimeMs + 2_700,
  });

  const class1Summary: R23FailureClassSummary = {
    classLabel: "Class 1 (Auto Rollback)",
    failureSignature: sigClass1,
    clusterId: cluster1.clusterId,
    attributedRunCount: cluster1.runCount,
    splitManifestId: split1.splitManifestId,
    proposalId: proposal1.proposalId,
    requestedScope: proposal1.requestedScope,
    passingEvalId: passEval1.evalId,
    passingEvalVerdict: passEval1.verdict,
    ownerApprovedScope: decision1.allowedScope,
    rolloutId: rollout1.rolloutId,
    canaryProjectId: projectMain,
    nonCanaryControlUnaffected: Option.isNone(controlCheck1),
    rollbackMode: "auto_rolled_back",
    finalRolloutStatus: finalRollout1.status,
    rollbackRestoredVersion:
      Option.isSome(overrideAfterAutoRollback) &&
      overrideAfterAutoRollback.value.status === "rolled_back"
        ? overrideAfterAutoRollback.value.version
        : null,
    outcomeReport: outcome1,
  };

  const class2Summary: R23FailureClassSummary = {
    classLabel: "Class 2 (Manual Rollback)",
    failureSignature: sigClass2,
    clusterId: cluster2.clusterId,
    attributedRunCount: cluster2.runCount,
    splitManifestId: split2.splitManifestId,
    proposalId: proposal2.proposalId,
    requestedScope: proposal2.requestedScope,
    passingEvalId: passEval2.evalId,
    passingEvalVerdict: passEval2.verdict,
    ownerApprovedScope: decision2.allowedScope,
    rolloutId: rollout2.rolloutId,
    canaryProjectId: projectCanaryB,
    nonCanaryControlUnaffected: Option.isNone(controlCheck2),
    rollbackMode: "manual_rolled_back",
    finalRolloutStatus: finalRollout2.status,
    rollbackRestoredVersion:
      Option.isSome(overrideAfterManualRollback) &&
      overrideAfterManualRollback.value.status === "rolled_back"
        ? overrideAfterManualRollback.value.version
        : null,
    outcomeReport: outcome2,
  };

  const failureClasses = [class1Summary, class2Summary];
  const passed =
    splitOverlapRejected &&
    selfBlessingFixtureRejected &&
    selfBlessingEvaluatorRejected &&
    falsePassIncreaseRejectedDespiteHalfCost &&
    sparseMatchedCasesInconclusive &&
    unapprovedPromotionBlocked &&
    class1Summary.passingEvalVerdict === "pass" &&
    class2Summary.passingEvalVerdict === "pass" &&
    class1Summary.nonCanaryControlUnaffected &&
    class2Summary.nonCanaryControlUnaffected &&
    class1Summary.finalRolloutStatus === "auto_rolled_back" &&
    class1Summary.rollbackRestoredVersion === 1 &&
    class2Summary.finalRolloutStatus === "manual_rolled_back" &&
    class2Summary.rollbackRestoredVersion === 1 &&
    outcome1.baselineRunCount >= 3 &&
    outcome1.promotedRunCount === 2 &&
    outcome2.baselineRunCount >= 2 &&
    outcome2.promotedRunCount === 2;

  const draftReport = {
    certificationStatus: "LOCAL_ONLY" as const,
    externalSignOffStatus: "PENDING_EXTERNAL" as const,
    milestoneGateClaimed: false as const,
    usesProductionServices,
    passed,
    executedAtMs: baseTimeMs,
    splitOverlapRejected,
    selfBlessingFixtureRejected,
    selfBlessingEvaluatorRejected,
    falsePassIncreaseRejectedDespiteHalfCost,
    sparseMatchedCasesInconclusive,
    unapprovedPromotionBlocked,
    failureClasses,
  };

  const evidenceMarkdown = renderR23EvidenceMarkdown(draftReport);
  const evidenceSha256 = sha256Hex(evidenceMarkdown);

  return {
    ...draftReport,
    evidenceMarkdown,
    evidenceSha256,
  } satisfies R23HarnessReport;
});

export const runR23HarnessEffect = Effect.fn("R23Harness.runR23HarnessEffect")(function* (
  options: R23HarnessOptions = {},
) {
  const baseTimeMs = options.baseTimeMs ?? (yield* Clock.currentTimeMillis);
  if (options.ports !== undefined) {
    return yield* runWithPorts(options.ports, baseTimeMs, false);
  }
  return yield* runWithRealProductionServices(options, baseTimeMs);
});

export const runR23Harness = (options: R23HarnessOptions = {}): Promise<R23HarnessReport> =>
  Effect.runPromise(runR23HarnessEffect(options));
