import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  SlotId,
  SlotPoolKind,
  WorkerIsolationMode,
  WorkerOs,
} from "@t3tools/contracts/factoryFleet";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class IsolationProbeError extends Schema.TaggedError<IsolationProbeError>()(
  "IsolationProbeError",
  {
    reason: Schema.Literals([
      "unsupported_host",
      "boundary_prepare_failed",
      "teardown_failed",
      "invalid_input",
      "store",
    ]),
    message: Schema.String,
    pendingWorkspaceDir: Schema.optionalKey(Schema.String),
  },
) {}

export interface HostIsolationProbeResult {
  readonly os: WorkerOs;
  readonly supportsOsUserPerProject: boolean;
  readonly supportsExclusiveInteractiveSlot: boolean;
  readonly recommendedMode: WorkerIsolationMode;
  readonly details: ReadonlyArray<string>;
  readonly probedAtMs: number;
}

export interface PreparedProjectBoundary {
  readonly projectId: ProjectId;
  readonly poolKind: SlotPoolKind;
  readonly isolationMode: WorkerIsolationMode;
  /** Dedicated per-project OS user for headless jobs when `os_user_and_exclusive_slot` is supported. */
  readonly osUser: string | null;
  readonly workspaceDir: string;
  readonly scrubbedEnvKeys: ReadonlyArray<string>;
  readonly preparedAtMs: number;
}

export interface InteractiveSlotTeardownReport {
  readonly slotId: SlotId;
  readonly wipedBrowserProfile: boolean;
  readonly wipedSimulatorData: boolean;
  readonly wipedClipboard: boolean;
  readonly wipedTempDir: boolean;
  readonly clean: boolean;
  readonly completedAtMs: number;
}

/**
 * C1-5 port: empirical OS isolation probe, per-project boundary preparation, and interactive
 * slot teardown between projects (N10 fallback to `one_worker_per_project` when unsupported).
 */
export class IsolationProbePort extends Context.Service<
  IsolationProbePort,
  {
    readonly probeHost: (
      os: WorkerOs,
    ) => Effect.Effect<HostIsolationProbeResult, IsolationProbeError>;
    readonly prepareProjectBoundary: (
      projectId: ProjectId,
      poolKind: SlotPoolKind,
      slotId?: SlotId,
    ) => Effect.Effect<PreparedProjectBoundary, IsolationProbeError>;
    readonly teardownInteractiveSlot: (
      slotId: SlotId,
    ) => Effect.Effect<InteractiveSlotTeardownReport, IsolationProbeError>;
  }
>()("t3/factory/fleet/isolation/IsolationProbePort") {}
