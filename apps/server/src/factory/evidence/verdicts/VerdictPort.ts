import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type {
  ArtifactId,
  BlockedCause,
  CriterionId,
  CriterionPlatform,
  CriterionSpec,
  ExceptionWaiver,
  RunAcceptance,
  SuiteAccounting,
  VerdictId,
  VerdictRecord,
} from "@t3tools/contracts/factoryEvidence";
import type { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class VerdictPortError extends Schema.TaggedError<VerdictPortError>()("VerdictPortError", {
  reason: Schema.Literals([
    "criteria_already_frozen",
    "criterion_not_found",
    "artifact_not_found_in_verification_store",
    "invalid_artifact_binding",
    "owner_required",
    "invalid_state",
    "store",
  ]),
  message: Schema.String,
}) {}

export interface FreezeCriteriaInput {
  readonly requestId: FactoryRequestId;
  readonly intentRevision: FactoryIntentRevision;
  readonly criteria: ReadonlyArray<CriterionSpec>;
}

/** Verifier plugins submit pass, fail, or blocked; exception waivers use `grantException`. */
export interface SubmitVerdictInput {
  readonly verdictId?: VerdictId;
  readonly criterionId: CriterionId;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly attemptId: FactoryAttemptId;
  readonly intentRevision: FactoryIntentRevision;
  readonly headRevision?: string | null;
  readonly buildId?: string | null;
  readonly pluginName: string;
  readonly pluginVersion: string;
  readonly verdict: "pass" | "fail" | "blocked";
  readonly executed: boolean;
  readonly expectedSummary: string;
  readonly observedSummary: string;
  readonly blockedCause?: BlockedCause | null;
  readonly artifactIds: ReadonlyArray<ArtifactId>;
  readonly recordedAtMs?: number;
}

export interface GrantExceptionInput {
  readonly commandId: CommandId;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly attemptId?: FactoryAttemptId;
  readonly headRevision?: string | null;
  readonly buildId?: string | null;
  readonly criterionId: CriterionId;
  readonly actor: SteeringAuthorId;
  readonly decisionId: SteeringDecisionId;
  readonly rationale: string;
  readonly alternativesConsidered: ReadonlyArray<string>;
  readonly grantedAtMs?: number;
}

export interface EvaluateRunInput {
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly intentRevision?: FactoryIntentRevision;
  readonly expectedIntentRevision?: FactoryIntentRevision;
  readonly expectedHeadRevision?: string;
  readonly expectedBuildId?: string;
  readonly disabledPlatforms?: ReadonlyArray<CriterionPlatform>;
  /** Set true in R13 scored runs where exception waivers are disallowed (0 allowed). */
  readonly disallowExceptions?: boolean;
}

export interface EvaluateRunResult {
  readonly criteria: ReadonlyArray<CriterionSpec>;
  readonly verdicts: ReadonlyArray<VerdictRecord>;
  readonly accounting: SuiteAccounting;
  readonly acceptance: RunAcceptance;
}

export interface InvalidateVerdictsInput {
  readonly requestId: FactoryRequestId;
  readonly stepIds: ReadonlyArray<FactoryStepId>;
  readonly commandId: CommandId;
  readonly invalidatedAtMs?: number;
}

/**
 * B2-3 port: frozen criteria, N7 verdicts (`pass | fail | blocked | exception`), derived run
 * acceptance, revision-bound exception waivers, and material-steer invalidation.
 */
export class VerdictPort extends Context.Service<
  VerdictPort,
  {
    readonly freezeCriteria: (
      input: FreezeCriteriaInput,
    ) => Effect.Effect<ReadonlyArray<CriterionSpec>, VerdictPortError>;
    readonly listCriteria: (
      requestId: FactoryRequestId,
      intentRevision?: FactoryIntentRevision,
    ) => Effect.Effect<ReadonlyArray<CriterionSpec>, VerdictPortError>;
    readonly submit: (input: SubmitVerdictInput) => Effect.Effect<VerdictRecord, VerdictPortError>;
    readonly grantException: (
      input: GrantExceptionInput,
    ) => Effect.Effect<
      { readonly verdict: VerdictRecord; readonly waiver: ExceptionWaiver },
      VerdictPortError
    >;
    readonly evaluateRun: (
      input: EvaluateRunInput,
    ) => Effect.Effect<EvaluateRunResult, VerdictPortError>;
    readonly invalidateForSteps: (
      input: InvalidateVerdictsInput,
    ) => Effect.Effect<number, VerdictPortError>;
  }
>()("t3/factory/evidence/verdicts/VerdictPort") {}
