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
  type FactoryImprovementDecideLessonInput,
  type FactoryImprovementLessonResult,
  type FactoryImprovementListLessonsInput,
  type FactoryImprovementListLessonsResult,
  type FactoryImprovementRecordOwnerDecisionInput,
  type FactoryImprovementRecordOwnerDecisionResult,
  type FactoryImprovementRollbackCanaryInput,
  type FactoryImprovementRollbackCanaryResult,
  type FactoryImprovementRunOfflineEvalInput,
  type FactoryImprovementRunOfflineEvalResult,
  type FactoryImprovementStartCanaryInput,
  type FactoryImprovementStartCanaryResult,
  type FactoryImprovementWithdrawLessonInput,
} from "@t3tools/contracts/factoryImprovement";
import {
  type FactoryMemoryDeleteDecisionInput,
  type FactoryMemoryDeleteDecisionResult,
  FactoryMemoryError,
  type FactoryMemoryRetrieveDecisionsInput,
  type FactoryMemoryRetrieveDecisionsResult,
  type FactoryMemorySetDecisionProtectionInput,
  type FactoryMemorySetDecisionProtectionResult,
  type FactoryMemorySetProjectRetrievalEnabledInput,
  type FactoryMemorySetProjectRetrievalEnabledResult,
} from "@t3tools/contracts/factoryMemory";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";

export type FRpcSession = Pick<AuthenticatedSession, "scopes" | "subject">;

/**
 * Single gateway for all Milestone F WS RPC methods (`factory.memory.*` and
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
    readonly listLessons: (
      input: FactoryImprovementListLessonsInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementListLessonsResult, FactoryImprovementError>;
    readonly decideLesson: (
      input: FactoryImprovementDecideLessonInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementLessonResult, FactoryImprovementError>;
    readonly withdrawLesson: (
      input: FactoryImprovementWithdrawLessonInput,
      session: FRpcSession,
    ) => Effect.Effect<FactoryImprovementLessonResult, FactoryImprovementError>;
  }
>()("t3/factory/improvement/ImprovementGateways/FRpcGateway") {}
