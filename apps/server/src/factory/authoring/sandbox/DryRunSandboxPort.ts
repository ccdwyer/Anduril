import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  DryRunReport,
  DryRunId,
  DryRunTarget,
  FactoryAuthoringError,
  WorkflowDefinitionV1,
} from "@t3tools/contracts/factoryAuthoring";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

export interface DryRunSandboxOptions {
  readonly timeoutMs?: number;
  /** Optional synthetic external URLs that simulated plugins attempt to reach (must be blocked). */
  readonly simulatedEgressTargets?: ReadonlyArray<string>;
  readonly nowMs?: number;
}

export interface ExecuteDryRunInput {
  readonly definition: WorkflowDefinitionV1;
  readonly draftOrVersion: DryRunTarget;
  readonly sampleInput: Schema.Json;
  readonly options?: DryRunSandboxOptions;
}

/**
 * D-8 port: sandboxed dry-run executor.
 * Runs declarative workflow definitions inside an isolated sandbox with synthetic credentials,
 * fake plugin bindings, and blocked external egress (`tripwireHitCount === 0`).
 */
export class DryRunSandboxPort extends Context.Service<
  DryRunSandboxPort,
  {
    readonly getDraftReview: (
      projectId: ProjectId,
      dryRunId: DryRunId,
    ) => Effect.Effect<DryRunReport | undefined, FactoryAuthoringError>;
    readonly executeDryRun: (
      input: ExecuteDryRunInput,
    ) => Effect.Effect<DryRunReport, FactoryAuthoringError>;
  }
>()("t3/factory/authoring/sandbox/DryRunSandboxPort") {}
