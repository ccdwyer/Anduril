import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import type {
  DataSplitRole,
  FactoryImprovementError,
  SplitEntityKind,
  SplitManifestId,
  SplitManifestView,
} from "@t3tools/contracts/factoryImprovement";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

export interface CreateDisjointSplitInput {
  readonly projectId: ProjectId;
  readonly proposalFormationRunIds: ReadonlyArray<FactoryRunId>;
  readonly proposalFormationFixtureIds?: ReadonlyArray<string>;
  readonly heldOutEvalRunIds: ReadonlyArray<FactoryRunId>;
  readonly heldOutEvalFixtureIds?: ReadonlyArray<string>;
  readonly canaryProjectIds: ReadonlyArray<ProjectId>;
  readonly nowMs?: number;
}

/**
 * F-5 port: immutable three-way data split registry (`proposal_formation`, `held_out_eval`,
 * `canary_project`). Any overlap of runs, fixtures, or projects across sets MUST be rejected with
 * `FactoryImprovementError(reason: "split_overlap_rejected")`.
 */
export class DataSplitPort extends Context.Service<
  DataSplitPort,
  {
    readonly createDisjointSplit: (
      input: CreateDisjointSplitInput,
    ) => Effect.Effect<SplitManifestView, FactoryImprovementError>;
    readonly getSplit: (
      manifestId: SplitManifestId,
    ) => Effect.Effect<Option.Option<SplitManifestView>, FactoryImprovementError>;
    readonly assertEntityInRole: (
      manifestId: SplitManifestId,
      entityKind: SplitEntityKind,
      entityId: string,
      expectedRole: DataSplitRole,
    ) => Effect.Effect<void, FactoryImprovementError>;
  }
>()("t3/factory/improvement/splits/DataSplitPort") {}
