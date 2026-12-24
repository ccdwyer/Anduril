import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryImprovementError,
  FailureClusterId,
  FailureClusterView,
} from "@t3tools/contracts/factoryImprovement";
import type { AttributableRunOutcome } from "@t3tools/contracts/factoryOrg";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface ListFailureClustersInput {
  readonly projectId: ProjectId;
  readonly sinceMs?: number;
  readonly limit?: number;
}

export interface ClusterRunsResult {
  readonly cluster: FailureClusterView;
  readonly runs: ReadonlyArray<AttributableRunOutcome>;
}

/**
 * F-4 port: deterministic recurring failure signature clustering backed by E-7 attributable run
 * outcomes and B2 verifier failure traces.
 */
export class FailureMiningPort extends Context.Service<
  FailureMiningPort,
  {
    readonly clusterFailures: (
      projectId: ProjectId,
      sinceMs?: number,
    ) => Effect.Effect<ReadonlyArray<FailureClusterView>, FactoryImprovementError>;
    readonly listClusters: (
      input: ListFailureClustersInput,
    ) => Effect.Effect<ReadonlyArray<FailureClusterView>, FactoryImprovementError>;
    readonly getClusterRuns: (
      projectId: ProjectId,
      clusterId: FailureClusterId,
    ) => Effect.Effect<ClusterRunsResult, FactoryImprovementError>;
  }
>()("t3/factory/improvement/mining/FailureMiningPort") {}
