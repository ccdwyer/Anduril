import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type {
  BackupId,
  CoordinatorRecoveryMode,
  RecoveryModeKind,
} from "@t3tools/contracts/factoryCompliance";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ReadOnlyRecoveryGuardPortError extends Schema.TaggedError<ReadOnlyRecoveryGuardPortError>()(
  "ReadOnlyRecoveryGuardPortError",
  {
    reason: Schema.Literals(["read_only_recovery", "not_found", "invalid_input", "store"]),
    message: Schema.String,
  },
) {}

export interface RecoveryWriteCheckResult {
  readonly allowed: boolean;
  readonly mode: RecoveryModeKind;
  readonly reason: string | null;
}

export interface EnterReadOnlyRecoveryInput {
  readonly backupId: BackupId;
  readonly pendingRequestIds: ReadonlyArray<FactoryRequestId>;
  readonly missingBlobCount?: number;
  readonly enteredAtMs?: number;
}

export interface ReconcileRequestManualInput {
  readonly requestId: FactoryRequestId;
  readonly actorId: SteeringAuthorId;
  readonly note: string;
  readonly reconciledAtMs?: number;
}

/**
 * E-10 (F4 ruling) port: enforces read-only recovery mode after point-in-time restore.
 * Post-snapshot effects must be reconciled via readback or explicit manual reconciliation before
 * affected requests may issue new effects or state mutations.
 */
export class ReadOnlyRecoveryGuardPort extends Context.Service<
  ReadOnlyRecoveryGuardPort,
  {
    readonly getRecoveryStatus: () => Effect.Effect<
      CoordinatorRecoveryMode,
      ReadOnlyRecoveryGuardPortError
    >;
    readonly assertWriteAllowed: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<RecoveryWriteCheckResult, ReadOnlyRecoveryGuardPortError>;
    readonly enterReadOnlyRecovery: (
      input: EnterReadOnlyRecoveryInput,
    ) => Effect.Effect<CoordinatorRecoveryMode, ReadOnlyRecoveryGuardPortError>;
    readonly reconcileRequestManual: (
      input: ReconcileRequestManualInput,
    ) => Effect.Effect<CoordinatorRecoveryMode, ReadOnlyRecoveryGuardPortError>;
  }
>()("t3/factory/ops/backup/ReadOnlyRecoveryGuardPort") {}
