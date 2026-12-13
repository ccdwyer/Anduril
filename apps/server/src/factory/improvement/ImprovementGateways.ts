import {
  type FactoryImprovementCreateDataSplitInput,
  type FactoryImprovementCreateDataSplitResult,
  type FactoryImprovementCreateProposalInput,
  type FactoryImprovementCreateProposalResult,
  FactoryImprovementError,
  type FactoryImprovementGetClusterRunsInput,
  type FactoryImprovementGetClusterRunsResult,
  type FactoryImprovementGetOutcomeReportInput,
  type FactoryImprovementGetOutcomeReportResult,
  type FactoryImprovementListFailureClustersInput,
  type FactoryImprovementListFailureClustersResult,
  type FactoryImprovementRecordOwnerDecisionInput,
  type FactoryImprovementRecordOwnerDecisionResult,
  type FactoryImprovementRollbackCanaryInput,
  type FactoryImprovementRollbackCanaryResult,
  type FactoryImprovementRunOfflineEvalInput,
  type FactoryImprovementRunOfflineEvalResult,
  type FactoryImprovementStartCanaryInput,
  type FactoryImprovementStartCanaryResult,
  type FactoryMemoryDeleteDecisionInput,
  type FactoryMemoryDeleteDecisionResult,
  FactoryMemoryError,
  type FactoryMemoryRetrieveDecisionsInput,
  type FactoryMemoryRetrieveDecisionsResult,
  type FactoryMemorySetDecisionProtectionInput,
  type FactoryMemorySetDecisionProtectionResult,
  type FactoryMemorySetProjectRetrievalEnabledInput,
  type FactoryMemorySetProjectRetrievalEnabledResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";

export type FRpcSession = Pick<AuthenticatedSession, "scopes" | "subject">;

/**
 * Single gateway for all 13 Milestone F WS RPC methods (`factory.memory.*` and
 * `factory.improvement.*`), routed from `apps/server/src/ws.ts` via `FactoryMemoryWsRpcGroup`.
 */
export class FRpcGateway extends Context.Service<
  FRpcGateway,
  {
    readonly retrieveDecisions: (
      input: FactoryMemoryRetrieveDecisionsInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryMemoryRetrieveDecisionsResult, FactoryMemoryError>;
    readonly setProjectRetrievalEnabled: (
      input: FactoryMemorySetProjectRetrievalEnabledInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryMemorySetProjectRetrievalEnabledResult, FactoryMemoryError>;
    readonly deleteDecisionFromMemory: (
      input: FactoryMemoryDeleteDecisionInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryMemoryDeleteDecisionResult, FactoryMemoryError>;
    readonly setDecisionProtection: (
      input: FactoryMemorySetDecisionProtectionInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryMemorySetDecisionProtectionResult, FactoryMemoryError>;

    readonly listFailureClusters: (
      input: FactoryImprovementListFailureClustersInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementListFailureClustersResult, FactoryImprovementError>;
    readonly getClusterRuns: (
      input: FactoryImprovementGetClusterRunsInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementGetClusterRunsResult, FactoryImprovementError>;
    readonly createDataSplit: (
      input: FactoryImprovementCreateDataSplitInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementCreateDataSplitResult, FactoryImprovementError>;
    readonly createProposal: (
      input: FactoryImprovementCreateProposalInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementCreateProposalResult, FactoryImprovementError>;
    readonly runOfflineEval: (
      input: FactoryImprovementRunOfflineEvalInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementRunOfflineEvalResult, FactoryImprovementError>;
    readonly recordOwnerDecision: (
      input: FactoryImprovementRecordOwnerDecisionInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementRecordOwnerDecisionResult, FactoryImprovementError>;
    readonly startCanary: (
      input: FactoryImprovementStartCanaryInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementStartCanaryResult, FactoryImprovementError>;
    readonly rollbackCanary: (
      input: FactoryImprovementRollbackCanaryInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementRollbackCanaryResult, FactoryImprovementError>;
    readonly getOutcomeReport: (
      input: FactoryImprovementGetOutcomeReportInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementGetOutcomeReportResult, FactoryImprovementError>;
  }
>()("t3/factory/improvement/ImprovementGateways/FRpcGateway") {}

const unimplementedMemory = (method: string) =>
  Effect.fail(
    new FactoryMemoryError({
      reason: "unimplemented",
      message: `${method} is not wired yet (F Wave 0 stub).`,
    }),
  );

const unimplementedImprovement = (method: string) =>
  Effect.fail(
    new FactoryImprovementError({
      reason: "unimplemented",
      message: `${method} is not wired yet (F Wave 0 stub).`,
    }),
  );

/** Wave 0 stub layer; replaced in F Wave 2 with live Builder 1/2/3 RPC implementations. */
export const layerRpcStub = Layer.succeed(
  FRpcGateway,
  FRpcGateway.of({
    retrieveDecisions: Effect.fn("FRpcGateway.retrieveDecisions")(() =>
      unimplementedMemory("factory.memory.retrieveDecisions"),
    ),
    setProjectRetrievalEnabled: Effect.fn("FRpcGateway.setProjectRetrievalEnabled")(() =>
      unimplementedMemory("factory.memory.setProjectRetrievalEnabled"),
    ),
    deleteDecisionFromMemory: Effect.fn("FRpcGateway.deleteDecisionFromMemory")(() =>
      unimplementedMemory("factory.memory.deleteDecisionFromMemory"),
    ),
    setDecisionProtection: Effect.fn("FRpcGateway.setDecisionProtection")(() =>
      unimplementedMemory("factory.memory.setDecisionProtection"),
    ),
    listFailureClusters: Effect.fn("FRpcGateway.listFailureClusters")(() =>
      unimplementedImprovement("factory.improvement.listFailureClusters"),
    ),
    getClusterRuns: Effect.fn("FRpcGateway.getClusterRuns")(() =>
      unimplementedImprovement("factory.improvement.getClusterRuns"),
    ),
    createDataSplit: Effect.fn("FRpcGateway.createDataSplit")(() =>
      unimplementedImprovement("factory.improvement.createDataSplit"),
    ),
    createProposal: Effect.fn("FRpcGateway.createProposal")(() =>
      unimplementedImprovement("factory.improvement.createProposal"),
    ),
    runOfflineEval: Effect.fn("FRpcGateway.runOfflineEval")(() =>
      unimplementedImprovement("factory.improvement.runOfflineEval"),
    ),
    recordOwnerDecision: Effect.fn("FRpcGateway.recordOwnerDecision")(() =>
      unimplementedImprovement("factory.improvement.recordOwnerDecision"),
    ),
    startCanary: Effect.fn("FRpcGateway.startCanary")(() =>
      unimplementedImprovement("factory.improvement.startCanary"),
    ),
    rollbackCanary: Effect.fn("FRpcGateway.rollbackCanary")(() =>
      unimplementedImprovement("factory.improvement.rollbackCanary"),
    ),
    getOutcomeReport: Effect.fn("FRpcGateway.getOutcomeReport")(() =>
      unimplementedImprovement("factory.improvement.getOutcomeReport"),
    ),
  }),
);
