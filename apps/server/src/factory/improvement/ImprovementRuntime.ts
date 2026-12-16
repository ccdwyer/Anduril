import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { PromptTemplateStorePort } from "../authoring/templates/PromptTemplateStorePort.ts";
import { WorkflowDefinitionStorePort } from "../authoring/registry/WorkflowDefinitionStorePort.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import { OrgRolePolicyPort } from "../org/policies/OrgRolePolicyPort.ts";
import { RetentionDeletionPort } from "../ops/retention/RetentionDeletionPort.ts";
import * as CanaryController from "./canary/CanaryController.ts";
import * as OfflineEvaluator from "./evaluation/OfflineEvaluator.ts";
import * as FailureSignatureClusterer from "./mining/FailureSignatureClusterer.ts";
import * as ImprovementRpc from "./outcomes/ImprovementRpc.ts";
import * as LessonRegressionCheck from "./lessons/LessonRegressionCheck.ts";
import * as BuilderLessons from "./lessons/LessonService.ts";
import * as OutcomeReporter from "./outcomes/OutcomeReporter.ts";
import * as ProposalService from "./proposals/ProposalService.ts";
import * as DataSplitRegistry from "./splits/DataSplitRegistry.ts";
import * as DecisionMemoryStore from "../memory/DecisionMemoryStore.ts";
import * as MemoryPurger from "../memory/MemoryPurger.ts";
import * as MemoryRpc from "../memory/MemoryRpc.ts";
import { DecisionRetrievalPort } from "../memory/DecisionRetrievalPort.ts";
import * as FGateways from "./ImprovementGateways.ts";
import { MemoryDeletionSubscriberPort } from "../memory/MemoryDeletionSubscriberPort.ts";

export interface FRuntimeOptions {
  readonly decisionMemoryStore?: DecisionMemoryStore.DecisionMemoryStoreOptions;
  readonly memoryPurger?: MemoryPurger.MemoryPurgerOptions;
  readonly memoryRpc?: MemoryRpc.MemoryRpcOptions;
  readonly failureClusterer?: FailureSignatureClusterer.FailureSignatureClustererOptions;
  readonly offlineEvaluator?: OfflineEvaluator.OfflineEvaluatorOptions;
  readonly canaryController?: CanaryController.CanaryControllerOptions;
  readonly improvementRpc?: ImprovementRpc.ImprovementRpcOptions;
  readonly outcomeReporter?: OutcomeReporter.OutcomeReporterOptions;
}

const layerRpcGateway = Layer.effect(
  FGateways.FRpcGateway,
  Effect.gen(function* () {
    const memoryRpc = yield* MemoryRpc.MemoryRpc;
    const improvementRpc = yield* ImprovementRpc.ImprovementRpc;

    return FGateways.FRpcGateway.of({
      // Builder 1: Scoped decision memory (4 WS RPC methods)
      retrieveDecisions: memoryRpc.retrieveDecisions,
      setProjectRetrievalEnabled: memoryRpc.setProjectRetrievalEnabled,
      deleteDecisionFromMemory: memoryRpc.deleteDecisionFromMemory,
      setDecisionProtection: memoryRpc.setDecisionProtection,

      // Builders 2 & 3: Failure mining, splits, proposals, offline eval, owner gate, canary, outcomes (9 WS RPC methods)
      listFailureClusters: improvementRpc.listFailureClusters,
      getClusterRuns: improvementRpc.getClusterRuns,
      createDataSplit: improvementRpc.createDataSplit,
      createProposal: improvementRpc.createProposal,
      runOfflineEval: improvementRpc.runOfflineEval,
      recordOwnerDecision: improvementRpc.recordOwnerDecision,
      startCanary: improvementRpc.startCanary,
      rollbackCanary: improvementRpc.rollbackCanary,
      getOutcomeReport: improvementRpc.getOutcomeReport,
      listLessons: improvementRpc.listLessons,
      decideLesson: improvementRpc.decideLesson,
      withdrawLesson: improvementRpc.withdrawLesson,
    });
  }),
);

const forwardAmbientOrgRolePolicy = Layer.unwrap(
  Effect.serviceOption(OrgRolePolicyPort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(OrgRolePolicyPort, opt.value) : Layer.empty,
    ),
  ),
);

const forwardAmbientAuditLog = Layer.unwrap(
  Effect.serviceOption(AuditLogPort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(AuditLogPort, opt.value) : Layer.empty,
    ),
  ),
);

const forwardAmbientProjectRoles = Layer.unwrap(
  Effect.serviceOption(ProjectRolePort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(ProjectRolePort, opt.value) : Layer.empty,
    ),
  ),
);

const forwardAmbientRetentionDeletion = Layer.unwrap(
  Effect.serviceOption(RetentionDeletionPort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(RetentionDeletionPort, opt.value) : Layer.empty,
    ),
  ),
);

const forwardAmbientBudgetEnforcement = Layer.unwrap(
  Effect.serviceOption(BudgetEnforcementPort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(BudgetEnforcementPort, opt.value) : Layer.empty,
    ),
  ),
);

const forwardAmbientPromptTemplateStore = Layer.unwrap(
  Effect.serviceOption(PromptTemplateStorePort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(PromptTemplateStorePort, opt.value) : Layer.empty,
    ),
  ),
);

const forwardAmbientWorkflowDefinitionStore = Layer.unwrap(
  Effect.serviceOption(WorkflowDefinitionStorePort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(WorkflowDefinitionStorePort, opt.value) : Layer.empty,
    ),
  ),
);

/**
 * Thin Milestone F memory & deletion subscriber layer (`DecisionMemoryStore`, `DecisionRetrievalPort`,
 * and `MemoryDeletionSubscriberPort`). Mounted ahead of `ERuntime` in `runtimeLayer.ts` so live
 * `CascadingDeleter` captures `MemoryPurger` at build time without circular layer dependencies,
 * while `MemoryPurger` captures `DecisionMemoryStore` for synchronous cache invalidation.
 */
export const layerMemoryWith = (
  options: Pick<FRuntimeOptions, "decisionMemoryStore" | "memoryPurger"> = {},
): Layer.Layer<
  DecisionMemoryStore.DecisionMemoryStore | DecisionRetrievalPort | MemoryDeletionSubscriberPort,
  never,
  SqlClient.SqlClient
> => {
  // R2-S4-14: Forward AuditLogPort into both DecisionMemoryStore & MemoryPurger so purges,
  // protection changes, and retrieval toggles are audited.
  const layerDecisionMemory: Layer.Layer<
    DecisionMemoryStore.DecisionMemoryStore | DecisionRetrievalPort,
    never,
    SqlClient.SqlClient
  > = (
    options.decisionMemoryStore === undefined
      ? DecisionMemoryStore.layer
      : DecisionMemoryStore.layerWith(options.decisionMemoryStore)
  ).pipe(Layer.provide(Layer.mergeAll(forwardAmbientOrgRolePolicy, forwardAmbientAuditLog)));

  const layerMemoryPurger: Layer.Layer<MemoryDeletionSubscriberPort, never, SqlClient.SqlClient> = (
    options.memoryPurger === undefined
      ? MemoryPurger.layer
      : MemoryPurger.layerWith(options.memoryPurger)
  ).pipe(Layer.provide(Layer.mergeAll(layerDecisionMemory, forwardAmbientAuditLog)));

  return Layer.mergeAll(layerDecisionMemory, layerMemoryPurger);
};

export const layerMemory: Layer.Layer<
  DecisionMemoryStore.DecisionMemoryStore | DecisionRetrievalPort | MemoryDeletionSubscriberPort,
  never,
  SqlClient.SqlClient
> = layerMemoryWith();

/**
 * Composes all live SQLite Milestone F services (`F-1`..`F-10`) and the 13-method `FRpcGateway`.
 * Reuses ambient `layerMemory` services so `CascadingDeleter` and `FRpcGateway` share one cache.
 */
export const layerWith = (options: FRuntimeOptions = {}) => {
  const layerDecisionMemory: Layer.Layer<
    DecisionMemoryStore.DecisionMemoryStore | DecisionRetrievalPort,
    never,
    SqlClient.SqlClient
  > =
    options.decisionMemoryStore !== undefined
      ? DecisionMemoryStore.layerWith(options.decisionMemoryStore).pipe(
          Layer.provide(Layer.mergeAll(forwardAmbientOrgRolePolicy, forwardAmbientAuditLog)),
        )
      : Layer.unwrap(
          Effect.gen(function* () {
            const storeOpt = yield* Effect.serviceOption(DecisionMemoryStore.DecisionMemoryStore);
            const portOpt = yield* Effect.serviceOption(DecisionRetrievalPort);
            if (Option.isSome(storeOpt) && Option.isSome(portOpt)) {
              return Layer.mergeAll(
                Layer.succeed(DecisionMemoryStore.DecisionMemoryStore, storeOpt.value),
                Layer.succeed(DecisionRetrievalPort, portOpt.value),
              );
            }
            return DecisionMemoryStore.layer.pipe(
              Layer.provide(Layer.mergeAll(forwardAmbientOrgRolePolicy, forwardAmbientAuditLog)),
            );
          }),
        );

  const layerMemoryPurger: Layer.Layer<MemoryDeletionSubscriberPort, never, SqlClient.SqlClient> =
    options.memoryPurger !== undefined
      ? MemoryPurger.layerWith(options.memoryPurger).pipe(
          Layer.provide(Layer.mergeAll(layerDecisionMemory, forwardAmbientAuditLog)),
        )
      : Layer.unwrap(
          Effect.serviceOption(MemoryDeletionSubscriberPort).pipe(
            Effect.map((opt) =>
              Option.isSome(opt)
                ? Layer.succeed(MemoryDeletionSubscriberPort, opt.value)
                : MemoryPurger.layer.pipe(
                    Layer.provide(Layer.mergeAll(layerDecisionMemory, forwardAmbientAuditLog)),
                  ),
            ),
          ),
        );

  // Builder 2: Failure mining, immutable disjoint 3-way splits, sanitized proposals
  const layerFailureMining = (
    options.failureClusterer === undefined
      ? FailureSignatureClusterer.layer
      : FailureSignatureClusterer.makeFailureSignatureClustererLayer(options.failureClusterer)
  ).pipe(Layer.provide(forwardAmbientBudgetEnforcement));

  const layerDataSplit = DataSplitRegistry.layer;

  const layerProposalStore = ProposalService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerDataSplit, layerFailureMining)),
  );

  // Builder 3: Matched-case offline eval (fail-closed OfflineEvaluator.layer when no real replay
  // caseRunner is configured), owner review gate, single-project canary/rollback (R2-S4-15:
  // requireTargetStore: true), outcomes.
  const layerOfflineEval = (
    options.offlineEvaluator === undefined
      ? OfflineEvaluator.layer
      : OfflineEvaluator.layerWith(options.offlineEvaluator)
  ).pipe(Layer.provide(Layer.mergeAll(layerProposalStore, layerDataSplit)));

  const layerCanaryController = CanaryController.layerWith({
    requireTargetStore: true,
    ...options.canaryController,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProposalStore,
        layerDataSplit,
        layerOfflineEval,
        forwardAmbientOrgRolePolicy,
        forwardAmbientAuditLog,
        forwardAmbientPromptTemplateStore,
        forwardAmbientWorkflowDefinitionStore,
      ),
    ),
  );

  const layerOutcomeReporter = (
    options.outcomeReporter === undefined
      ? OutcomeReporter.layer
      : OutcomeReporter.layerWith(options.outcomeReporter)
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProposalStore,
        layerOfflineEval,
        layerCanaryController,
        layerFailureMining,
      ),
    ),
  );

  const layerBuilderLessons = BuilderLessons.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerFailureMining,
        layerProposalStore,
        layerOfflineEval,
        forwardAmbientOrgRolePolicy,
        forwardAmbientAuditLog,
      ),
    ),
  );

  // Live WS RPC handlers + combined 13-method FRpcGateway
  const layerMemoryRpc = (
    options.memoryRpc === undefined ? MemoryRpc.layer : MemoryRpc.layerWith(options.memoryRpc)
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDecisionMemory,
        layerMemoryPurger,
        forwardAmbientProjectRoles,
        forwardAmbientOrgRolePolicy,
        forwardAmbientRetentionDeletion,
      ),
    ),
  );

  const layerImprovementRpc = ImprovementRpc.layerWith({
    requireTargetStore: true,
    ...options.improvementRpc,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerFailureMining,
        layerDataSplit,
        layerProposalStore,
        layerOfflineEval,
        layerCanaryController,
        layerOutcomeReporter,
        layerBuilderLessons,
        forwardAmbientProjectRoles,
        forwardAmbientOrgRolePolicy,
        forwardAmbientPromptTemplateStore,
        forwardAmbientWorkflowDefinitionStore,
      ),
    ),
  );

  const layerFRpc = layerRpcGateway.pipe(
    Layer.provide(Layer.mergeAll(layerMemoryRpc, layerImprovementRpc)),
  );

  return Layer.mergeAll(
    layerFRpc,
    layerDecisionMemory,
    layerMemoryPurger,
    layerFailureMining,
    layerDataSplit,
    layerProposalStore,
    layerOfflineEval,
    layerCanaryController,
    layerOutcomeReporter,
    layerBuilderLessons,
    LessonRegressionCheck.layer.pipe(Layer.provide(layerBuilderLessons)),
    layerMemoryRpc,
    layerImprovementRpc,
  );
};

/**
 * Live Milestone F runtime layer mounted in `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 */
export const layer = layerWith();
