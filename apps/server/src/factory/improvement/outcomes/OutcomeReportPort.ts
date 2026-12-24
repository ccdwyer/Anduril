import type {
  CanaryRolloutId,
  FactoryImprovementError,
  OutcomeReportId,
  PromotionOutcomeReport,
  ProposalId,
} from "@t3tools/contracts/factoryImprovement";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

export interface GenerateOutcomeReportInput {
  readonly proposalId: ProposalId;
  readonly rolloutId: CanaryRolloutId;
  readonly nowMs?: number;
}

/**
 * F-10 port: post-promotion outcome reporter comparing baseline vs promoted runs on recurrence
 * rate, false passes, false failures, and mean cost with exact run counts.
 */
export class OutcomeReportPort extends Context.Service<
  OutcomeReportPort,
  {
    readonly generateReport: (
      input: GenerateOutcomeReportInput,
    ) => Effect.Effect<PromotionOutcomeReport, FactoryImprovementError>;
    readonly getReport: (
      reportId: OutcomeReportId,
    ) => Effect.Effect<Option.Option<PromotionOutcomeReport>, FactoryImprovementError>;
    readonly getReportByRollout: (
      proposalId: ProposalId,
      rolloutId: CanaryRolloutId,
    ) => Effect.Effect<Option.Option<PromotionOutcomeReport>, FactoryImprovementError>;
  }
>()("t3/factory/improvement/outcomes/OutcomeReportPort") {}
