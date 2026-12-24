import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type {
  CanaryRolloutId,
  CanaryRolloutState,
  FactoryImprovementError,
  OfflineEvalId,
  OwnerDecisionKind,
  OwnerDecisionRecord,
  PromotionScope,
  ProposalId,
  ProposalTargetKind,
  RollbackPointer,
} from "@t3tools/contracts/factoryImprovement";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

/**
 * Resolution returned to D-2 (`PromptTemplateStore`) and D-9 (`PublishController`) for a project.
 * - When `"active"`, routes ONLY `canaryProjectId` to the candidate version.
 * - When `"rolled_back"`, routes `canaryProjectId` directly back to `rollbackPointer.previousVersion`
 *   so rollback is instantaneous even if the candidate version row remains immutable in SQLite.
 */
export interface CanaryOverrideResolution {
  readonly rolloutId: CanaryRolloutId;
  readonly proposalId: ProposalId;
  readonly canaryProjectId: ProjectId;
  readonly targetKind: ProposalTargetKind;
  readonly targetRef: string;
  readonly status: "active" | "rolled_back";
  readonly version: number;
  readonly contentSha256: Sha256Hex;
}

export interface RecordOwnerDecisionInput {
  readonly projectId: ProjectId;
  readonly proposalId: ProposalId;
  readonly evalId: OfflineEvalId;
  readonly ownerId: SteeringAuthorId;
  readonly decision: OwnerDecisionKind;
  readonly allowedScope: PromotionScope;
  readonly rationale: string;
  readonly nowMs?: number;
}

export interface StartCanaryInput {
  readonly projectId: ProjectId;
  readonly proposalId: ProposalId;
  readonly canaryProjectId: ProjectId;
  readonly rollbackPointer: RollbackPointer;
  readonly candidateVersion: number;
  readonly candidateContentSha256: Sha256Hex;
  readonly actorId: SteeringAuthorId;
  readonly nowMs?: number;
}

export interface RecordCanaryVerdictInput {
  readonly rolloutId: CanaryRolloutId;
  readonly runId: FactoryRunId;
  readonly isFalsePass: boolean;
  readonly isFalseFailure?: boolean;
  readonly costUsd?: number;
  readonly failureSignatureRecurred?: boolean;
  readonly nowMs?: number;
}

/**
 * F-8 / F-9 port: owner review gate, single-project canary override resolution, and automatic
 * rollback on the very first false pass (`falsePassCount >= 1`).
 */
export class CanaryVersionOverridePort extends Context.Service<
  CanaryVersionOverridePort,
  {
    readonly resolveOverride: (
      projectId: ProjectId,
      targetKind: ProposalTargetKind,
      targetRef: string,
    ) => Effect.Effect<Option.Option<CanaryOverrideResolution>, FactoryImprovementError>;
    readonly recordOwnerDecision: (
      input: RecordOwnerDecisionInput,
    ) => Effect.Effect<OwnerDecisionRecord, FactoryImprovementError>;
    readonly getOwnerDecision: (
      proposalId: ProposalId,
    ) => Effect.Effect<Option.Option<OwnerDecisionRecord>, FactoryImprovementError>;
    readonly startCanary: (
      input: StartCanaryInput,
    ) => Effect.Effect<CanaryRolloutState, FactoryImprovementError>;
    readonly recordCanaryVerdict: (
      input: RecordCanaryVerdictInput,
    ) => Effect.Effect<CanaryRolloutState, FactoryImprovementError>;
    readonly rollback: (
      rolloutId: CanaryRolloutId,
      reason: string,
      actorId?: SteeringAuthorId,
      nowMs?: number,
    ) => Effect.Effect<CanaryRolloutState, FactoryImprovementError>;
    readonly getRollout: (
      rolloutId: CanaryRolloutId,
    ) => Effect.Effect<Option.Option<CanaryRolloutState>, FactoryImprovementError>;
  }
>()("t3/factory/improvement/canary/CanaryVersionOverridePort") {}
