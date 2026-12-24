import type { FactoryRunId } from "@t3tools/contracts/factory";
import type { SlotId } from "@t3tools/contracts/factoryFleet";
import type {
  DetachedTaskId,
  FactoryWorkflowCompError,
  PilotWorkflowSummary,
  WorkflowCallSpec,
  WorkflowCompositionNode,
  WorkflowCompositionNodeStatus,
  WorkflowEdgeId,
  WorkflowSendTaskSpec,
} from "@t3tools/contracts/factoryWorkflows";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

export interface WorkflowCallResult {
  readonly edgeId: WorkflowEdgeId;
  readonly childRunId: FactoryRunId;
  readonly version: number;
  readonly output: Schema.Json;
  readonly slotTransferred: boolean;
  readonly status: WorkflowCompositionNodeStatus;
}

export interface WorkflowSendTaskResult {
  readonly taskId: DetachedTaskId;
  readonly edgeId: WorkflowEdgeId;
  readonly childRunId: FactoryRunId;
  readonly deduplicated: boolean;
}

export interface CancelRunCascadeResult {
  readonly cancelledRunIds: ReadonlyArray<FactoryRunId>;
  readonly releasedSlotIds: ReadonlyArray<SlotId>;
}

/**
 * C2-9 / C2-10 / C2-11 / C2-12 reusable workflow composition port.
 * Exposes version-pinned child `callChild`, deduplicated detached `sendTask`, cascade cancellation
 * with deterministic slot/lease cleanup, composition tree inspection, and pilot workflow listings.
 */
export class WorkflowCompositionPort extends Context.Service<
  WorkflowCompositionPort,
  {
    readonly callChild: (
      spec: WorkflowCallSpec,
    ) => Effect.Effect<WorkflowCallResult, FactoryWorkflowCompError>;
    readonly sendTask: (
      spec: WorkflowSendTaskSpec,
    ) => Effect.Effect<WorkflowSendTaskResult, FactoryWorkflowCompError>;
    readonly cancelRunCascade: (
      runId: FactoryRunId,
      reason: string,
    ) => Effect.Effect<CancelRunCascadeResult, FactoryWorkflowCompError>;
    readonly getCompositionTree: (
      rootRunId: FactoryRunId,
    ) => Effect.Effect<ReadonlyArray<WorkflowCompositionNode>, FactoryWorkflowCompError>;
    readonly listPilotWorkflows: () => Effect.Effect<
      ReadonlyArray<PilotWorkflowSummary>,
      FactoryWorkflowCompError
    >;
  }
>()("t3/factory/workflows/WorkflowCompositionPort") {}
