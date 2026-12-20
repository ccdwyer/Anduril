import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  FactoryQueueProblem,
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "./factory.ts";

/**
 * C1-1 / C1-2 / C1-3 / C1-8: Shared Machine Fleet contracts.
 * Branded IDs keep worker, slot, lease, and credential identifiers distinct at compile time.
 * `SlotPoolKind` strictly partitions interactive (GUI/simulator) and headless (build/test) pools.
 */

// The cursor names the last visible job, never a database row or worker lease.
export const RemoteCheckCursor = Schema.NonEmptyString.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^[^\p{Cc}\s\ud800-\udfff]+$/u),
);

export const WorkerId = TrimmedNonEmptyString.check(
  // A lone surrogate changes identity when encoded as UTF-8 for persistence.
  Schema.isPattern(/^[^\ud800-\udfff]+$/u),
).pipe(Schema.brand("FactoryWorkerId"));
export type WorkerId = typeof WorkerId.Type;
/** The server's own worker, enrolled on first use. It runs steps in-process and never checks in. */
export const LOCAL_COORDINATOR_WORKER_ID = WorkerId.make("worker:local-coordinator");

export const SlotId = TrimmedNonEmptyString.pipe(Schema.brand("FactorySlotId"));
export type SlotId = typeof SlotId.Type;

export const LeaseId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryLeaseId"));
export type LeaseId = typeof LeaseId.Type;

export const WorkerCredentialId = TrimmedNonEmptyString.pipe(
  Schema.brand("FactoryWorkerCredentialId"),
);
export type WorkerCredentialId = typeof WorkerCredentialId.Type;

export const WorkerOs = Schema.Literals(["macos", "linux", "windows"]);
export type WorkerOs = typeof WorkerOs.Type;

export const FLEET_CHECK_IN_TIMEOUT_MS = 60_000;

export const WorkerStatus = Schema.Literals(["active", "draining", "revoked", "offline"]);
export type WorkerStatus = typeof WorkerStatus.Type;

/** Compile-time separation between interactive GUI/simulator slots and headless build/test slots. */
export const SlotPoolKind = Schema.Literals(["interactive", "headless"]);
export type SlotPoolKind = typeof SlotPoolKind.Type;

export const KnownWorkerCapability = Schema.Literals([
  "os.macos",
  "os.linux",
  "os.windows",
  "browser.chromium",
  "ios.simulator",
  "android.emulator",
  "node.build",
  "xcode.build",
  "capture.window",
]);
export type KnownWorkerCapability = typeof KnownWorkerCapability.Type;

/** Well-known capability tags plus extensible custom capability tags. */
export const WorkerCapability = Schema.Union([KnownWorkerCapability, TrimmedNonEmptyString]);
export type WorkerCapability = typeof WorkerCapability.Type;

/** N10 empirical isolation mode: per-project OS user + exclusive interactive slot, or dedicated host fallback. */
export const WorkerIsolationMode = Schema.Literals([
  "os_user_and_exclusive_slot",
  "one_worker_per_project",
]);
export type WorkerIsolationMode = typeof WorkerIsolationMode.Type;

export const WorkerDescriptor = Schema.Struct({
  workerId: WorkerId,
  hostName: TrimmedNonEmptyString,
  os: WorkerOs,
  labels: Schema.Record(Schema.String, TrimmedNonEmptyString),
  /** Null allows any project; non-null restricts the worker to the named projects. */
  allowedProjectIds: Schema.NullOr(Schema.Array(ProjectId)),
  capabilities: Schema.Array(WorkerCapability),
  interactiveSlotsTotal: NonNegativeInt,
  headlessSlotsTotal: NonNegativeInt,
  blockedPools: Schema.optional(Schema.Array(SlotPoolKind)),
  setup: Schema.optionalKey(Schema.Struct({ expiresAtMs: NonNegativeInt, used: Schema.Boolean })),
  workspaceWipe: Schema.optionalKey(
    Schema.Struct({
      requestedAtMs: NonNegativeInt,
      verifiedClean: Schema.NullOr(Schema.Boolean),
      setupCancelled: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  status: WorkerStatus,
  isolationMode: WorkerIsolationMode,
  enrolledAtMs: NonNegativeInt,
  lastCheckInAtMs: Schema.NullOr(NonNegativeInt),
  /** When the worker last acquired a lease, absent if it never has. */
  lastLeaseAtMs: Schema.optionalKey(NonNegativeInt),
  clockOffsetMs: Schema.NullOr(Schema.Number),
  clockUncertaintyMs: Schema.NullOr(Schema.Number),
});
export type WorkerDescriptor = typeof WorkerDescriptor.Type;

export const LeaseRecord = Schema.Struct({
  leaseId: LeaseId,
  workerId: WorkerId,
  projectId: ProjectId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  attemptId: FactoryAttemptId,
  slotId: SlotId,
  poolKind: SlotPoolKind,
  fenceToken: FactoryLeaseFence,
  emitterId: FactoryEmitterId,
  emitterEpoch: FactoryEmitterEpoch,
  acquiredAtMs: NonNegativeInt,
  expiresAtMs: NonNegativeInt,
  revokedAtMs: Schema.NullOr(NonNegativeInt),
  releasedAtMs: Schema.NullOr(NonNegativeInt),
});
export type LeaseRecord = typeof LeaseRecord.Type;

/** Live queue wait descriptor powering dynamic PM-visible scheduler waits (C1-2). */
export const SchedulerQueueState = Schema.Struct({
  requestId: FactoryRequestId,
  runId: Schema.optionalKey(FactoryRunId),
  stepId: Schema.optionalKey(FactoryStepId),
  projectId: ProjectId,
  requiredPool: SlotPoolKind,
  requiredCapabilities: Schema.Array(WorkerCapability),
  waitingReason: TrimmedNonEmptyString,
  occupiedCount: NonNegativeInt,
  totalMatchingSlots: NonNegativeInt,
  enqueuedAtMs: NonNegativeInt,
});
export type SchedulerQueueState = typeof SchedulerQueueState.Type;

export const AffinityReassignmentReason = Schema.Literals([
  "preferred_worker_draining",
  "preferred_worker_revoked",
  "preferred_worker_offline",
  "slot_occupied_timeout",
  "capability_mismatch",
  "lease_expired",
  "operator_override",
]);
export type AffinityReassignmentReason = typeof AffinityReassignmentReason.Type;

export const PlacementHistoryEntry = Schema.Struct({
  workerId: WorkerId,
  slotId: Schema.NullOr(SlotId),
  poolKind: SlotPoolKind,
  fromWorkerId: Schema.NullOr(WorkerId),
  reassignmentReason: Schema.NullOr(AffinityReassignmentReason),
  reasonText: Schema.NullOr(Schema.String),
  recordedAtMs: NonNegativeInt,
});
export type PlacementHistoryEntry = typeof PlacementHistoryEntry.Type;

export const RequestPlacementView = Schema.Struct({
  requestId: FactoryRequestId,
  projectId: ProjectId,
  preferredWorkerId: Schema.NullOr(WorkerId),
  activeWorkerId: Schema.NullOr(WorkerId),
  activeSlotId: Schema.NullOr(SlotId),
  activePoolKind: Schema.NullOr(SlotPoolKind),
  lastReassignmentReason: Schema.NullOr(AffinityReassignmentReason),
  lastReassignmentMessage: Schema.NullOr(Schema.String),
  queueWait: Schema.NullOr(SchedulerQueueState),
  history: Schema.Array(PlacementHistoryEntry),
});
export type RequestPlacementView = typeof RequestPlacementView.Type;

export const FACTORY_FLEET_WS_METHODS = {
  listWorkers: "factory.fleet.listWorkers",
  enrollWorker: "factory.fleet.enrollWorker",
  updateLabels: "factory.fleet.updateLabels",
  drainWorker: "factory.fleet.drainWorker",
  resumeWorker: "factory.fleet.resumeWorker",
  revokeWorker: "factory.fleet.revokeWorker",
  listLeases: "factory.fleet.listLeases",
  getSchedulerState: "factory.fleet.getSchedulerState",
  getRequestPlacement: "factory.fleet.getRequestPlacement",
  registerCheck: "factory.fleet.registerCheck",
  removeCheck: "factory.fleet.removeCheck",
  setBuilder: "factory.fleet.setBuilder",
  setCheckRoute: "factory.fleet.setCheckRoute",
  listCheckScripts: "factory.fleet.listCheckScripts",
  reissueWorkerSetup: "factory.fleet.reissueWorkerSetup",
} as const;

const WorkerAddressProblem = Schema.Literals([
  "install",
  "login",
  "permission",
  "occupied",
  "target",
  "stale",
  "managed",
  "denied",
  "busy",
  "policy",
  "unavailable",
  "disabled",
  "missing",
  "starting",
  "different",
]);
export const WorkerAddress = Schema.Union([
  WorkerAddressProblem,
  Schema.Struct({ origin: Schema.String }),
]);
export type WorkerAddress = typeof WorkerAddress.Type;

export const FactoryFleetListWorkersInput = Schema.Struct({
  checkWorkerAddress: Schema.optionalKey(Schema.Boolean),
  useCoordinatorCheckout: Schema.optionalKey(Schema.Boolean),
  status: Schema.optional(WorkerStatus),
  os: Schema.optional(WorkerOs),
  projectId: Schema.optional(ProjectId),
});
export type FactoryFleetListWorkersInput = typeof FactoryFleetListWorkersInput.Type;

const QuarantineDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

/** A flaky test held out of blocking runs, with the person who will fix it, until `expiresOn`. */
export const FactoryTestQuarantineEntry = Schema.Struct({
  /** The test file or test id, as the project's test runner names it. */
  test: TrimmedNonEmptyString,
  /** One person, such as a GitHub login, not a team. */
  owner: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
  /** UTC dates. The entry may last at most 14 days; on the day after `expiresOn` it lapses. */
  quarantinedOn: QuarantineDate,
  expiresOn: QuarantineDate,
});
export type FactoryTestQuarantineEntry = typeof FactoryTestQuarantineEntry.Type;

/** The quarantine list on the base branch, which is the one in effect, plus what a head proposes. */
export const FactoryTestQuarantineStatus = Schema.Struct({
  quarantined: Schema.Array(FactoryTestQuarantineEntry),
  /** Lapsed entries: checks fail until each is removed, so the test runs again. */
  expired: Schema.Array(FactoryTestQuarantineEntry),
  /** Entries the change under check adds or alters: shown, never in effect. */
  proposed: Schema.Array(FactoryTestQuarantineEntry),
  /** What is wrong with the list itself, such as an entry longer than 14 days. Checks fail too. */
  problems: Schema.Array(Schema.String),
});
export type FactoryTestQuarantineStatus = typeof FactoryTestQuarantineStatus.Type;

export const FactoryFleetSetBuilderInput = Schema.Struct({
  projectId: ProjectId,
  workerId: Schema.NullOr(WorkerId),
});
export type FactoryFleetSetBuilderInput = typeof FactoryFleetSetBuilderInput.Type;
export const FactoryFleetSetBuilderResult = Schema.Struct({ workerId: Schema.NullOr(WorkerId) });
export type FactoryFleetSetBuilderResult = typeof FactoryFleetSetBuilderResult.Type;

export function builderRepairCommand(profile: string) {
  return /^[a-f0-9]{24}$/.test(profile)
    ? 'sh "$HOME/.anduril-workers/' + profile + '.json.repair"'
    : null;
}

export const FactoryFleetListWorkersResult = Schema.Struct({
  builder: Schema.optionalKey(
    Schema.Struct({
      fixed: Schema.Boolean,
      setupModel: Schema.optionalKey(Schema.String),
      selected: Schema.NullOr(
        Schema.Struct({
          workerId: WorkerId,
          name: Schema.String,
          needsConfirmation: Schema.optionalKey(Schema.Literal(true)),
        }),
      ),
      choices: Schema.Array(
        Schema.Struct({
          workerId: WorkerId,
          repairProfile: Schema.optionalKey(
            Schema.String.check(Schema.isPattern(/^[a-f0-9]{24}$/)),
          ),
          updated: Schema.optionalKey(Schema.Literal(true)),
          requiredModel: Schema.optionalKey(Schema.String),
          builderModel: Schema.optionalKey(Schema.String),
          status: Schema.Literals([
            "ready",
            "offline",
            "setup",
            "login",
            "reviewer",
            "membership",
            "project",
            "model",
            "paused",
            "trust",
          ]),
        }),
      ),
    }),
  ),
  workerPairCommand: Schema.optionalKey(Schema.String),
  workerAddress: Schema.optionalKey(WorkerAddress),
  localWorkerScript: Schema.optionalKey(Schema.String),
  workerInstallerAvailable: Schema.optionalKey(Schema.Boolean),
  canManageFleet: Schema.optionalKey(Schema.Boolean),
  manageableWorkerIds: Schema.optionalKey(Schema.Array(WorkerId)),
  /** Whether the project's repository is confirmed, which registering a check needs. Operators only. */
  repositoryConfirmed: Schema.optionalKey(Schema.Boolean),
  checkSetup: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        reason: Schema.Literals(["invalid_routes", "no_routes", "not_registered"]),
        /** Routed checks an owner can register from the project checkout. */
        pending: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              actionId: Schema.String,
              version: Schema.Number,
              contentSha256: Schema.String,
            }),
          ),
        ),
      }),
      Schema.Struct({
        capabilities: Schema.Array(WorkerCapability),
        /** Routed checks registered without a recorded checkout. Register them again. */
        reregister: Schema.optionalKey(
          Schema.Array(Schema.Struct({ actionId: Schema.String, contentSha256: Schema.String })),
        ),
        /** Other routed checks still waiting to be registered. */
        pending: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              actionId: Schema.String,
              version: Schema.Number,
              contentSha256: Schema.String,
            }),
          ),
        ),
      }),
    ]),
  ),
  /** For a project's readers: can its remote checks run now, and is This server starting steps. */
  health: Schema.optionalKey(
    Schema.Struct({
      queueUnavailable: Schema.optionalKey(FactoryQueueProblem),
      /** `none`: the project has no remote checks, so they run on This server. */
      remoteChecks: Schema.Literals(["none", "ready", "unavailable"]),
      /** `paused` and `draining` start no new step; `draining` still has one finishing. */
      thisServer: Schema.Literals(["running", "paused", "draining"]),
      /** Queued remote jobs that only a draining worker could take, until their earliest deadline. */
      held: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({ workerId: Schema.String, jobs: Schema.Number, untilMs: Schema.Number }),
        ),
      ),
    }),
  ),
  /** For a project's readers: its quarantined tests, when the project commits a quarantine list. */
  testQuarantine: Schema.optionalKey(FactoryTestQuarantineStatus),
  workers: Schema.Array(WorkerDescriptor),
});
export type FactoryFleetListWorkersResult = typeof FactoryFleetListWorkersResult.Type;

export const FactoryFleetEnrollWorkerInput = Schema.Struct({
  expectedWorkerAddress: Schema.optionalKey(Schema.String),
  oneTimeSetup: Schema.optionalKey(Schema.Boolean),
  useCoordinatorCheckout: Schema.optionalKey(Schema.Boolean),
  workerId: Schema.optional(WorkerId),
  hostName: TrimmedNonEmptyString,
  os: WorkerOs,
  labels: Schema.optional(Schema.Record(Schema.String, TrimmedNonEmptyString)),
  allowedProjectIds: Schema.optional(Schema.NullOr(Schema.Array(ProjectId))),
  capabilities: Schema.Array(WorkerCapability),
  interactiveSlotsTotal: NonNegativeInt,
  headlessSlotsTotal: NonNegativeInt,
  isolationMode: Schema.optional(WorkerIsolationMode),
});
export type FactoryFleetEnrollWorkerInput = typeof FactoryFleetEnrollWorkerInput.Type;

export const FactoryFleetEnrollWorkerResult = Schema.Struct({
  verifiedWorkerAddress: Schema.optionalKey(Schema.String),
  worker: WorkerDescriptor,
  localWorkerScript: Schema.optionalKey(Schema.String),
  workerInstallerAvailable: Schema.optionalKey(Schema.Boolean),
  setupExpiresAtMs: Schema.optionalKey(NonNegativeInt),
  enrollmentToken: TrimmedNonEmptyString,
  credentialId: WorkerCredentialId,
});
export type FactoryFleetEnrollWorkerResult = typeof FactoryFleetEnrollWorkerResult.Type;

/** A fresh setup command for a worker whose command was lost. The previous one stops working. */
export const FactoryFleetReissueWorkerSetupInput = Schema.Struct({
  expectedWorkerAddress: Schema.optionalKey(Schema.String),
  workerId: WorkerId,
  useCoordinatorCheckout: Schema.optionalKey(Schema.Boolean),
});
export type FactoryFleetReissueWorkerSetupInput = typeof FactoryFleetReissueWorkerSetupInput.Type;

export const FactoryFleetUpdateLabelsInput = Schema.Struct({
  workerId: WorkerId,
  labels: Schema.Record(Schema.String, TrimmedNonEmptyString),
  allowedProjectIds: Schema.optional(Schema.NullOr(Schema.Array(ProjectId))),
  capabilities: Schema.optional(Schema.Array(WorkerCapability)),
});
export type FactoryFleetUpdateLabelsInput = typeof FactoryFleetUpdateLabelsInput.Type;

export const FactoryFleetUpdateLabelsResult = Schema.Struct({
  worker: WorkerDescriptor,
});
export type FactoryFleetUpdateLabelsResult = typeof FactoryFleetUpdateLabelsResult.Type;

export const FactoryFleetDrainWorkerInput = Schema.Struct({
  workerId: WorkerId,
  reason: Schema.optional(Schema.String),
});
export type FactoryFleetDrainWorkerInput = typeof FactoryFleetDrainWorkerInput.Type;

export const FactoryFleetDrainWorkerResult = Schema.Struct({
  worker: WorkerDescriptor,
});
export type FactoryFleetDrainWorkerResult = typeof FactoryFleetDrainWorkerResult.Type;

export const FactoryFleetResumeWorkerInput = Schema.Struct({ workerId: WorkerId });
export type FactoryFleetResumeWorkerInput = typeof FactoryFleetResumeWorkerInput.Type;

export const FactoryFleetResumeWorkerResult = FactoryFleetDrainWorkerResult;
export type FactoryFleetResumeWorkerResult = typeof FactoryFleetResumeWorkerResult.Type;

export const FactoryFleetRevokeWorkerInput = Schema.Struct({
  workerId: WorkerId,
  reason: TrimmedNonEmptyString,
});
export type FactoryFleetRevokeWorkerInput = typeof FactoryFleetRevokeWorkerInput.Type;

export const FactoryFleetRevokeWorkerResult = Schema.Struct({
  worker: WorkerDescriptor,
  revokedLeasesCount: NonNegativeInt,
  wipeRequested: Schema.Boolean,
  /** Explicit honest revocation guarantee: bytes downloaded prior to revocation cannot be cryptographically recalled. */
  auditNote: Schema.String,
});
export type FactoryFleetRevokeWorkerResult = typeof FactoryFleetRevokeWorkerResult.Type;

const CheckDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
/** Sends a project's registered check to added workers that report `capability`. */
export const FactoryFleetCheckRoute = Schema.Struct({
  capability: TrimmedNonEmptyString,
  /** Send the coordinator's snapshot of the revision instead of using the worker's own checkout. */
  syncFromCoordinator: Schema.optionalKey(Schema.Boolean),
});
export const FactoryFleetRegisterCheckInput = Schema.Struct({
  projectId: ProjectId,
  actionId: TrimmedNonEmptyString,
  /** Omitted: the version already registered for these bytes, otherwise the next one. */
  version: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  ),
  route: Schema.optionalKey(FactoryFleetCheckRoute),
  /** Path of a committed, executable file in the project checkout. */
  scriptRelPath: TrimmedNonEmptyString,
  displayLabel: Schema.optional(TrimmedNonEmptyString),
  /** The digest the operator reviewed. Registration is refused if the bytes differ. */
  contentSha256: Schema.optional(CheckDigest),
  /** Also publish each project workflow with this check right after its build step. */
  afterBuild: Schema.optionalKey(Schema.Boolean),
});
export type FactoryFleetRegisterCheckInput = typeof FactoryFleetRegisterCheckInput.Type;

/** What adding the check after each build step changed: published versions, and why any were not. */
export const FactoryFleetCheckAfterBuild = Schema.Struct({
  published: Schema.Array(Schema.String),
  skipped: Schema.optionalKey(Schema.String),
});
export type FactoryFleetCheckAfterBuild = typeof FactoryFleetCheckAfterBuild.Type;

export const FactoryFleetRegisterCheckResult = Schema.Struct({
  actionId: Schema.String,
  version: Schema.Number,
  contentSha256: Schema.String,
  scriptRelPath: Schema.String,
  afterBuild: Schema.optionalKey(FactoryFleetCheckAfterBuild),
});
export type FactoryFleetRegisterCheckResult = typeof FactoryFleetRegisterCheckResult.Type;

export const FactoryFleetRemoveCheckInput = Schema.Struct({
  projectId: ProjectId,
  actionId: TrimmedNonEmptyString,
  contentSha256: CheckDigest,
});
export type FactoryFleetRemoveCheckInput = typeof FactoryFleetRemoveCheckInput.Type;

export const FactoryFleetRemoveCheckResult = Schema.Struct({
  removed: Schema.Boolean,
  cancelledJobs: NonNegativeInt,
});
export type FactoryFleetRemoveCheckResult = typeof FactoryFleetRemoveCheckResult.Type;

export const FactoryFleetListCheckScriptsInput = Schema.Struct({ projectId: ProjectId });
export type FactoryFleetListCheckScriptsInput = typeof FactoryFleetListCheckScriptsInput.Type;

/** Committed, executable files in the project checkout that could be checks, likeliest first. */
export const FactoryFleetListCheckScriptsResult = Schema.Struct({
  scripts: Schema.Array(Schema.String),
});
export type FactoryFleetListCheckScriptsResult = typeof FactoryFleetListCheckScriptsResult.Type;

/** Adds, changes or (with `route: null`) removes the project's route for its latest registered version. */
export const FactoryFleetSetCheckRouteInput = Schema.Struct({
  projectId: ProjectId,
  actionId: TrimmedNonEmptyString,
  route: Schema.NullOr(FactoryFleetCheckRoute),
});
export type FactoryFleetSetCheckRouteInput = typeof FactoryFleetSetCheckRouteInput.Type;

export const FactoryFleetSetCheckRouteResult = Schema.Struct({
  route: Schema.NullOr(
    Schema.Struct({
      version: Schema.Number,
      contentSha256: Schema.String,
      capability: Schema.String,
      syncFromCoordinator: Schema.Boolean,
    }),
  ),
  /** T3CODE_FACTORY_REMOTE_CHECKS routes this check for the project, so its route is the one in effect. */
  overriddenBySetting: Schema.Boolean,
});
export type FactoryFleetSetCheckRouteResult = typeof FactoryFleetSetCheckRouteResult.Type;

export const FactoryFleetListLeasesInput = Schema.Struct({
  workerId: Schema.optional(WorkerId),
  projectId: Schema.optional(ProjectId),
  requestId: Schema.optional(FactoryRequestId),
  activeOnly: Schema.optional(Schema.Boolean),
});
export type FactoryFleetListLeasesInput = typeof FactoryFleetListLeasesInput.Type;

export const FactoryFleetListLeasesResult = Schema.Struct({
  leases: Schema.Array(LeaseRecord),
});
export type FactoryFleetListLeasesResult = typeof FactoryFleetListLeasesResult.Type;

export const FactoryFleetGetSchedulerStateInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
});
export type FactoryFleetGetSchedulerStateInput = typeof FactoryFleetGetSchedulerStateInput.Type;

export const FactoryFleetGetSchedulerStateResult = Schema.Struct({
  queues: Schema.Array(SchedulerQueueState),
  projectCheckLeases: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ workerId: WorkerId, count: NonNegativeInt, nextExpiryAtMs: NonNegativeInt }),
    ),
  ),
  interactiveOccupied: NonNegativeInt,
  interactiveTotal: NonNegativeInt,
  headlessOccupied: NonNegativeInt,
  headlessTotal: NonNegativeInt,
});
export type FactoryFleetGetSchedulerStateResult = typeof FactoryFleetGetSchedulerStateResult.Type;

export const FactoryFleetGetRequestPlacementInput = Schema.Struct({
  requestId: FactoryRequestId,
});
export type FactoryFleetGetRequestPlacementInput = typeof FactoryFleetGetRequestPlacementInput.Type;

export const FactoryFleetGetRequestPlacementResult = Schema.Struct({
  placement: Schema.NullOr(RequestPlacementView),
});
export type FactoryFleetGetRequestPlacementResult =
  typeof FactoryFleetGetRequestPlacementResult.Type;

export class FactoryFleetError extends Schema.TaggedError<FactoryFleetError>()(
  "FactoryFleetError",
  {
    workerAddressProblem: Schema.optionalKey(WorkerAddressProblem),
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "operator_required",
      "worker_revoked",
      "worker_draining",
      "stale_fence",
      "lease_conflict",
      "slot_unavailable",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}
