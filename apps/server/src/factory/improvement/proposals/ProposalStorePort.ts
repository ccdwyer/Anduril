import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import type {
  FactoryImprovementError,
  FailureClusterId,
  ImprovementProposal,
  PromotionScope,
  ProposalId,
  ProposalTargetKind,
  SplitManifestId,
} from "@t3tools/contracts/factoryImprovement";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

export interface CreateProposalInput {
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
}

/**
 * F-6 port: concrete improvement proposals enforcing mandatory sanitization, `proposal_formation`-only
 * source runs, and the anti-self-blessing guard (`self_blessing_refused` on held-out/evaluator targets).
 */
export class ProposalStorePort extends Context.Service<
  ProposalStorePort,
  {
    readonly createProposal: (
      input: CreateProposalInput,
    ) => Effect.Effect<ImprovementProposal, FactoryImprovementError>;
    readonly getProposal: (
      proposalId: ProposalId,
    ) => Effect.Effect<Option.Option<ImprovementProposal>, FactoryImprovementError>;
    readonly listProposals: (
      projectId: ProjectId,
      clusterId?: FailureClusterId,
    ) => Effect.Effect<ReadonlyArray<ImprovementProposal>, FactoryImprovementError>;
  }
>()("t3/factory/improvement/proposals/ProposalStorePort") {}
