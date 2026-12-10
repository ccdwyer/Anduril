import type {
  ProjectId,
  WorkerCapability,
  WorkerCredentialId,
  WorkerDescriptor,
  WorkerId,
  WorkerIsolationMode,
  WorkerOs,
  WorkerStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class WorkerRegistryError extends Schema.TaggedError<WorkerRegistryError>()(
  "WorkerRegistryError",
  {
    reason: Schema.Literals([
      "not_found",
      "already_exists",
      "worker_revoked",
      "worker_draining",
      "invalid_token",
      "invalid_input",
      "store",
    ]),
    message: Schema.String,
    workerId: Schema.optional(Schema.String),
  },
) {}

export interface EnrollWorkerInput {
  readonly workerId?: WorkerId;
  readonly hostName: string;
  readonly os: WorkerOs;
  readonly labels?: Readonly<Record<string, string>>;
  readonly allowedProjectIds?: ReadonlyArray<ProjectId> | null;
  readonly capabilities: ReadonlyArray<WorkerCapability>;
  readonly interactiveSlotsTotal: number;
  readonly headlessSlotsTotal: number;
  readonly isolationMode?: WorkerIsolationMode;
  readonly enrolledAtMs?: number;
}

export interface EnrollWorkerResult {
  readonly worker: WorkerDescriptor;
  readonly enrollmentToken: string;
  readonly credentialId: WorkerCredentialId;
}

export interface WorkerCheckInInput {
  readonly workerId: WorkerId;
  readonly bearerToken: string;
  readonly clockOffsetMs?: number | null;
  readonly clockUncertaintyMs?: number | null;
  readonly reportedCapabilities?: ReadonlyArray<WorkerCapability>;
  readonly healthNote?: string | null;
  readonly checkedInAtMs?: number;
}

export interface WorkerCheckInResult {
  readonly worker: WorkerDescriptor;
  readonly wipePending: boolean;
  readonly serverTimeMs: number;
}

export interface UpdateWorkerLabelsInput {
  readonly workerId: WorkerId;
  readonly labels: Readonly<Record<string, string>>;
  readonly allowedProjectIds?: ReadonlyArray<ProjectId> | null;
  readonly capabilities?: ReadonlyArray<WorkerCapability>;
}

export interface WorkerRevokeResult {
  readonly worker: WorkerDescriptor;
  readonly wipeRequested: boolean;
  readonly auditNote: string;
}

export interface WorkerWorkspaceWipeRecord {
  readonly workerId: WorkerId;
  readonly wipedAtMs: number;
  readonly verifiedClean: boolean;
  readonly note: string | null;
}

export interface IssuedWorkerCredential {
  readonly credentialId: WorkerCredentialId;
  readonly workerId: WorkerId;
  readonly projectId: ProjectId;
  readonly token: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface ListWorkersFilter {
  readonly status?: WorkerStatus;
  readonly os?: WorkerOs;
  readonly projectId?: ProjectId;
}

/**
 * C1-1 port: worker enrollment, labels, drain, immediate revocation, workspace wipe confirmation,
 * and short-lived project-scoped credential issuance.
 */
export class WorkerRegistryPort extends Context.Service<
  WorkerRegistryPort,
  {
    readonly enroll: (
      input: EnrollWorkerInput,
    ) => Effect.Effect<EnrollWorkerResult, WorkerRegistryError>;
    readonly checkIn: (
      input: WorkerCheckInInput,
    ) => Effect.Effect<WorkerCheckInResult, WorkerRegistryError>;
    readonly updateLabels: (
      input: UpdateWorkerLabelsInput,
    ) => Effect.Effect<WorkerDescriptor, WorkerRegistryError>;
    readonly drain: (
      workerId: WorkerId,
      reason?: string,
    ) => Effect.Effect<WorkerDescriptor, WorkerRegistryError>;
    readonly revoke: (
      workerId: WorkerId,
      reason: string,
    ) => Effect.Effect<WorkerRevokeResult, WorkerRegistryError>;
    readonly recordWorkspaceWipe: (input: {
      readonly workerId: WorkerId;
      readonly verifiedClean: boolean;
      readonly note?: string | null;
      readonly wipedAtMs?: number;
    }) => Effect.Effect<WorkerWorkspaceWipeRecord, WorkerRegistryError>;
    readonly getWorker: (
      workerId: WorkerId,
    ) => Effect.Effect<Option.Option<WorkerDescriptor>, WorkerRegistryError>;
    readonly listWorkers: (
      filter?: ListWorkersFilter,
    ) => Effect.Effect<ReadonlyArray<WorkerDescriptor>, WorkerRegistryError>;
    readonly issueShortLivedCredential: (input: {
      readonly workerId: WorkerId;
      readonly projectId: ProjectId;
      readonly ttlMs?: number;
      readonly nowMs?: number;
    }) => Effect.Effect<IssuedWorkerCredential, WorkerRegistryError>;
    readonly authenticateWorkerToken: (
      workerId: WorkerId,
      bearerToken: string,
      options?: {
        readonly requiredKind?: "enrollment" | "short_lived";
        readonly projectId?: ProjectId;
        readonly allowRevoked?: boolean;
      },
    ) => Effect.Effect<WorkerDescriptor, WorkerRegistryError>;
  }
>()("t3/factory/c1/ports/WorkerRegistryPort") {}
