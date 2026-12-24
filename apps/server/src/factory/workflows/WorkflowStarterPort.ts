import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import type {
  FactoryAuthoringError,
  PublishedWorkflowRecord,
  WorkflowDefId,
} from "@t3tools/contracts/factoryAuthoring";
import type {
  WorkflowCompositionNodeStatus,
  WorkflowPin,
} from "@t3tools/contracts/factoryWorkflows";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { WorkflowDefinitionStorePort } from "../authoring/registry/WorkflowDefinitionStorePort.ts";
import type { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";

export class WorkflowStarterError extends Schema.TaggedError<WorkflowStarterError>()(
  "WorkflowStarterError",
  {
    reason: Schema.Literals([
      "not_found",
      "version_mismatch",
      "timeout",
      "cancelled",
      "invalid_input",
      "engine",
    ]),
    message: Schema.String,
  },
) {}

export interface StartWorkflowInput {
  readonly runId?: FactoryRunId;
  readonly fromIntake?: boolean;
  readonly workflowName: string;
  readonly version?: number;
  readonly idempotencyKey: string;
  readonly input: Schema.Json;
  readonly parentRunId?: FactoryRunId | null;
  readonly projectId?: ProjectId;
}

export interface StartWorkflowResult {
  readonly runId: FactoryRunId;
  readonly deduplicated: boolean;
  readonly version: number;
}

export interface InvokeChildWorkflowInput {
  readonly childRunId?: FactoryRunId;
  readonly parentRunId: FactoryRunId;
  readonly parentStepId: FactoryStepId;
  readonly projectId: ProjectId;
  readonly child: WorkflowPin;
  readonly input: Schema.Json;
  readonly timeoutMs: number;
  readonly idempotencyKey: string;
}

export interface InvokeChildWorkflowResult {
  readonly runId: FactoryRunId;
  readonly version: number;
  readonly output: Schema.Json;
  readonly status: WorkflowCompositionNodeStatus;
}

export interface WorkflowRunStatusRecord {
  readonly runId: FactoryRunId;
  readonly workflowName: string;
  readonly version: number;
  readonly status: WorkflowCompositionNodeStatus;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly output?: Schema.Json;
  readonly errorMessage?: string | null;
}

/**
 * Narrow adapter wrapping upstream durable workflow primitives (`Runs.start`, `Runs.cancel`,
 * `invoke`), allowing intake outbox workers (`C2-3`) and workflow composition (`C2-9`, `C2-10`)
 * to execute and test deterministically without spinning up full upstream workflow threads.
 */
export class WorkflowStarterPort extends Context.Service<
  WorkflowStarterPort,
  {
    readonly startWorkflow: (
      input: StartWorkflowInput,
    ) => Effect.Effect<StartWorkflowResult, WorkflowStarterError>;
    readonly invokeChildWorkflow: (
      input: InvokeChildWorkflowInput,
    ) => Effect.Effect<InvokeChildWorkflowResult, WorkflowStarterError>;
    readonly cancelRun: (
      runId: FactoryRunId,
      reason: string,
    ) => Effect.Effect<void, WorkflowStarterError>;
    readonly getRunStatus: (
      runId: FactoryRunId,
    ) => Effect.Effect<Option.Option<WorkflowRunStatusRecord>, WorkflowStarterError>;
  }
>()("t3/factory/workflows/WorkflowStarterPort") {}

/**
 * Runtime delegate registered by `DRuntime` onto `WorkflowExecutionBridge` so `C2Runtime`'s
 * `WorkflowStarterPort` invokes live Milestone D `PublishController.resolveEffectiveVersion`
 * (honoring F-9 workflow canaries) and `WorkflowInterpreterPort.startInterpretedRun` without
 * circular Effect layer dependencies (`R2-S2-02`, `R2-S2-03`, `R2-S4-09`).
 */
export interface WorkflowExecutionDelegate {
  readonly getVersion?: WorkflowDefinitionStorePort["Service"]["getVersion"];
  readonly resolveEffectiveVersion: (
    projectId: ProjectId,
    workflowId: WorkflowDefId,
  ) => Effect.Effect<Option.Option<PublishedWorkflowRecord>, FactoryAuthoringError>;
  readonly startInterpretedRun: WorkflowInterpreterPort["Service"]["startInterpretedRun"];
  readonly getRunNodePin: WorkflowInterpreterPort["Service"]["getRunNodePin"];
}

export class WorkflowExecutionBridge extends Context.Service<
  WorkflowExecutionBridge,
  {
    readonly setDelegate: (delegate: WorkflowExecutionDelegate) => void;
    readonly getDelegate: () => WorkflowExecutionDelegate | null;
  }
>()("t3/factory/workflows/WorkflowStarterPort/WorkflowExecutionBridge") {}

export const makeWorkflowExecutionBridgeLayer = (): Layer.Layer<WorkflowExecutionBridge> =>
  Layer.sync(WorkflowExecutionBridge, () => {
    let delegate: WorkflowExecutionDelegate | null = null;
    return WorkflowExecutionBridge.of({
      setDelegate: (next) => {
        delegate = next;
      },
      getDelegate: () => delegate,
    });
  });
