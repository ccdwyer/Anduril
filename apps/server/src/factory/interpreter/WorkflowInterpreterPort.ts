import { FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import type { WorkflowDefId, WorkflowNodeId } from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

export class InterpreterIdentityMismatch extends FactoryAuthoringError.extend<InterpreterIdentityMismatch>(
  "InterpreterIdentityMismatch",
)({}) {}

export type InterpretedRunStatus =
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "budget_exceeded"
  | "cancelled";

export interface StartInterpretedRunInput {
  readonly projectId: ProjectId;
  readonly workflowId: WorkflowDefId;
  readonly input: Schema.Json;
  readonly idempotencyKey: string;
  /** Optional pre-allocated interpreted run ID so ExecutionLedgerStore correlations bind BEFORE execution starts (`H-1`). */
  readonly runId?: FactoryRunId;
  /** When admission is durable, the starter must still be active at the instant of pinning. */
  readonly starterRunId?: FactoryRunId;
  /** Optional real FactoryRequestId so approval gates bind to the real request instead of synthetic `req:<runId>` (`C-3`). */
  readonly requestId?: FactoryRequestId;
  /** A continuation on an inactive version must find the original run. Never create one. */
  readonly resumeDigest?: Sha256Hex;
  /** Optional explicit version override; defaults to the workflow's active published pointer. */
  readonly version?: number;
  readonly nowMs?: number;
}

/** Immutable definition & template pin recorded when an interpreted workflow run launches (`D-9`). */
export interface InterpretedRunPin {
  readonly runId: FactoryRunId;
  readonly projectId: ProjectId;
  readonly workflowId: WorkflowDefId;
  readonly version: number;
  readonly canonicalSha256: Sha256Hex;
  readonly pinnedTemplates: Readonly<Record<string, number>>;
  readonly nodeIds: ReadonlyArray<WorkflowNodeId>;
  readonly pinnedAtMs: number;
}

export interface InterpretedRunRecord {
  readonly runId: FactoryRunId;
  readonly pin: InterpretedRunPin;
  readonly status: InterpretedRunStatus;
  readonly currentNodeId: WorkflowNodeId | null;
  readonly completedNodeIds: ReadonlyArray<WorkflowNodeId>;
  readonly idempotencyKey: string;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly failureReason: string | null;
}

/**
 * D-1 / D-5 / D-6 / D-9 port: factory-owned declarative workflow interpreter.
 * Pins `(workflowId, version, canonicalSha256, pinnedTemplates, nodeIds)` on launch so in-flight
 * v1 runs complete under v1 even after v2 is published and rolled back.
 */
export class WorkflowInterpreterPort extends Context.Service<
  WorkflowInterpreterPort,
  {
    readonly startInterpretedRun: (
      input: StartInterpretedRunInput,
    ) => Effect.Effect<InterpretedRunRecord, FactoryAuthoringError>;
    readonly resumeRun: (
      runId: FactoryRunId,
    ) => Effect.Effect<InterpretedRunRecord, FactoryAuthoringError>;
    readonly getRunNodePin: (
      runId: FactoryRunId,
    ) => Effect.Effect<Option.Option<InterpretedRunPin>, FactoryAuthoringError>;
  }
>()("t3/factory/interpreter/WorkflowInterpreterPort") {}
