import type {
  FactoryImprovementError,
  OfflineEvalId,
  OfflineEvalReport,
  ProposalId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

export interface EvaluateProposalInput {
  readonly proposalId: ProposalId;
  readonly minRequiredCases?: number;
  readonly nowMs?: number;
}

/**
 * F-7 port: matched-case offline evaluator on `held_out_eval` enforcing `inconclusive` when
 * `matchedCaseCount < minRequiredCases` and unconditional `fail_false_pass_increase` on any false-pass rise.
 */
export class OfflineEvalPort extends Context.Service<
  OfflineEvalPort,
  {
    readonly evaluateProposal: (
      input: EvaluateProposalInput,
    ) => Effect.Effect<OfflineEvalReport, FactoryImprovementError>;
    readonly getReport: (
      evalId: OfflineEvalId,
    ) => Effect.Effect<Option.Option<OfflineEvalReport>, FactoryImprovementError>;
    readonly getLatestReportForProposal: (
      proposalId: ProposalId,
    ) => Effect.Effect<Option.Option<OfflineEvalReport>, FactoryImprovementError>;
  }
>()("t3/factory/improvement/evaluation/OfflineEvalPort") {}
