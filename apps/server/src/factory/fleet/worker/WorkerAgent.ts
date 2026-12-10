// @effect-diagnostics-next-line nodeBuiltinImport:off -- Mandatory default filesystem wipe and post-wipe existence check on revocation.
import * as NodeFS from "node:fs";

import {
  type CheckpointManifest,
  type CheckpointOpenWait,
  type FactoryAttemptId,
  type FactoryCheckpointId,
  type FactoryEmitterEpoch,
  type FactoryEmitterId,
  type FactoryIntentRevision,
  type FactoryRequestId,
  type FactoryRunId,
  type FactoryStepId,
  type LeaseId,
  type LeaseRecord,
  type ProjectId,
  type SlotId,
  type SlotPoolKind,
  type WorkerCapability,
  type WorkerDescriptor,
  type WorkerId,
  type WorkerIsolationMode,
  type WorkerOs,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  CheckpointPort,
  type CheckpointPortError,
  type RestoreCheckpointResult,
} from "../../c1/ports/CheckpointPort.ts";
import {
  IsolationProbePort,
  type HostIsolationProbeResult,
  type IsolationProbeError,
  type PreparedProjectBoundary,
} from "../../c1/ports/IsolationProbePort.ts";
import { LeasePort, type LeasePortError } from "../../c1/ports/LeasePort.ts";
import {
  WorkerRegistryPort,
  type WorkerCheckInResult,
  type WorkerRegistryError,
  type WorkerWorkspaceWipeRecord,
} from "../../c1/ports/WorkerRegistryPort.ts";

/** Default 10-second worker heartbeat / check-in interval (C1-6). */
export const DEFAULT_WORKER_CHECKIN_INTERVAL_MS = 10_000;

/** Strict web-only capabilities advertised by Linux React-Web workers (C1-7). */
export const LINUX_WEB_ONLY_CAPABILITIES: ReadonlyArray<WorkerCapability> = [
  "os.linux",
  "browser.chromium",
  "node.build",
];

const MACOS_ONLY_CAPABILITIES = new Set<string>(["os.macos", "ios.simulator", "xcode.build"]);

export const WorkerHealthSignal = Schema.Literals([
  "healthy",
  "sleep",
  "screen_lock",
  "lost_capture_permission",
  "simulator_contention",
]);
export type WorkerHealthSignal = typeof WorkerHealthSignal.Type;

export interface WorkerHealthReport {
  readonly signal: WorkerHealthSignal;
  readonly detail: string | null;
  readonly detectedAtMs: number;
  readonly blocksInteractive: boolean;
  readonly blocksHeadless: boolean;
}

export class WorkerAgentError extends Schema.TaggedError<WorkerAgentError>()("WorkerAgentError", {
  reason: Schema.Literals([
    "not_enrolled",
    "worker_revoked",
    "worker_draining",
    "host_degraded",
    "lease_not_held",
    "invalid_capability_profile",
    "registry_error",
    "lease_error",
    "checkpoint_error",
    "isolation_error",
  ]),
  message: Schema.String,
}) {}

export interface WorkerAgentEnrollConfig {
  readonly workerId?: WorkerId;
  readonly hostName: string;
  readonly os: WorkerOs;
  readonly labels?: Readonly<Record<string, string>>;
  readonly allowedProjectIds?: ReadonlyArray<ProjectId> | null;
  readonly capabilities: ReadonlyArray<WorkerCapability>;
  readonly interactiveSlotsTotal: number;
  readonly headlessSlotsTotal: number;
  /** Optional explicit override; otherwise determined empirically via `IsolationProbePort.probeHost`. */
  readonly isolationMode?: WorkerIsolationMode;
}

export interface WorkerAgentEnrollOutput {
  readonly worker: WorkerDescriptor;
  readonly probe: HostIsolationProbeResult;
  readonly advertisedCapabilities: ReadonlyArray<WorkerCapability>;
}

export interface WorkerAgentCheckInOutput {
  readonly checkIn: WorkerCheckInResult | null;
  readonly revoked: boolean;
  readonly wipeExecuted: WorkerWorkspaceWipeRecord | null;
  readonly clockOffsetMs: number | null;
  readonly clockUncertaintyMs: number | null;
  readonly healthReport: WorkerHealthReport;
}

export interface WorkerAgentAcquireLeaseInput {
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly slotId: SlotId;
  readonly poolKind: SlotPoolKind;
  readonly emitterId: FactoryEmitterId;
  readonly emitterEpoch: FactoryEmitterEpoch;
  readonly ttlMs: number;
}

export interface WorkerAgentUploadCheckpointInput {
  readonly leaseId: LeaseId;
  readonly checkpointId?: FactoryCheckpointId;
  readonly sourceCommit: string;
  readonly dependencyLockHash: string;
  readonly uncommittedDiffBytes: Uint8Array;
  readonly intentRevision: FactoryIntentRevision;
  readonly turnSummary: string;
  readonly openWaits: ReadonlyArray<CheckpointOpenWait>;
}

export interface WorkerAgentRestoreCheckpointInput {
  readonly leaseId: LeaseId;
  readonly checkpointId: FactoryCheckpointId;
  readonly targetWorkspacePath?: string;
}

export interface WorkerAgentSnapshot {
  readonly enrolled: boolean;
  readonly worker: WorkerDescriptor | null;
  readonly revoked: boolean;
  readonly checkInIntervalMs: number;
  readonly health: WorkerHealthReport;
  readonly clockOffsetMs: number | null;
  readonly clockUncertaintyMs: number | null;
  readonly activeLeases: ReadonlyArray<LeaseRecord>;
  readonly trackedWorkspaces: ReadonlyArray<string>;
  readonly lastWipe: WorkerWorkspaceWipeRecord | null;
}

export interface WorkerAgentOptions {
  readonly checkInIntervalMs?: number;
  /** Clock used for local timestamps and RTT clock-offset estimation. */
  readonly now?: () => number;
  /** Optional RTT injector (ms) for deterministic NTP-style offset/uncertainty measurement. */
  readonly measureRoundTripMs?: () => number;
  /** Optional local workspace wipe callback invoked during reachable revocation wipe. */
  readonly onWipeWorkspace?: (workspaceDir: string) => boolean;
}

/** Enforces non-macOS capability hygiene and degrades capabilities on host signals. */
export function normalizeWorkerCapabilities(
  os: WorkerOs,
  requested: ReadonlyArray<WorkerCapability>,
  signal: WorkerHealthSignal = "healthy",
): ReadonlyArray<WorkerCapability> {
  const base =
    os === "linux" || os === "windows"
      ? requested.filter((cap) => !MACOS_ONLY_CAPABILITIES.has(cap))
      : [...requested];

  const deduped = new Set<WorkerCapability>(
    os === "linux" && base.length === 0
      ? LINUX_WEB_ONLY_CAPABILITIES
      : os === "windows" && base.length === 0
        ? (["os.windows", "browser.chromium", "node.build"] as const)
        : base,
  );
  if (os === "linux") {
    deduped.add("os.linux");
    if (!deduped.has("browser.chromium")) deduped.add("browser.chromium");
    if (!deduped.has("node.build")) deduped.add("node.build");
  } else if (os === "windows") {
    deduped.add("os.windows");
    if (!deduped.has("browser.chromium")) deduped.add("browser.chromium");
    if (!deduped.has("node.build")) deduped.add("node.build");
  }

  if (signal === "lost_capture_permission") {
    deduped.delete("capture.window");
  } else if (signal === "simulator_contention") {
    deduped.delete("ios.simulator");
  } else if (signal === "sleep" || signal === "screen_lock") {
    deduped.delete("capture.window");
    deduped.delete("ios.simulator");
    deduped.delete("browser.chromium");
  }

  return [...deduped];
}

function buildHealthReport(
  signal: WorkerHealthSignal,
  detail: string | null,
  detectedAtMs: number,
): WorkerHealthReport {
  switch (signal) {
    case "healthy":
      return {
        signal,
        detail,
        detectedAtMs,
        blocksInteractive: false,
        blocksHeadless: false,
      };
    case "sleep":
      return {
        signal,
        detail:
          detail ?? "Host entered sleep/suspend; pausing new interactive and headless leases.",
        detectedAtMs,
        blocksInteractive: true,
        blocksHeadless: true,
      };
    case "screen_lock":
      return {
        signal,
        detail:
          detail ??
          "Graphical session locked; interactive browser/simulator capture is unavailable.",
        detectedAtMs,
        blocksInteractive: true,
        blocksHeadless: false,
      };
    case "lost_capture_permission":
      return {
        signal,
        detail:
          detail ??
          "OS screen capture permission revoked (e.g. after OS update); dropping capture.window capability.",
        detectedAtMs,
        blocksInteractive: true,
        blocksHeadless: false,
      };
    case "simulator_contention":
      return {
        signal,
        detail:
          detail ??
          "iOS Simulator runtime contention detected; holding interactive simulator slots until clean.",
        detectedAtMs,
        blocksInteractive: true,
        blocksHeadless: false,
      };
  }
}

function formatHealthNote(report: WorkerHealthReport): string | null {
  if (report.signal === "healthy") return null;
  return `health:${report.signal}${report.detail ? `: ${report.detail}` : ""}`;
}

export interface WorkerAgentService {
  readonly enroll: (
    config: WorkerAgentEnrollConfig,
  ) => Effect.Effect<WorkerAgentEnrollOutput, WorkerAgentError>;
  readonly checkIn: () => Effect.Effect<WorkerAgentCheckInOutput, WorkerAgentError>;
  readonly acquireLease: (
    input: WorkerAgentAcquireLeaseInput,
  ) => Effect.Effect<
    { readonly lease: LeaseRecord; readonly boundary: PreparedProjectBoundary },
    WorkerAgentError
  >;
  readonly renewLease: (
    leaseId: LeaseId,
    extendTtlMs: number,
  ) => Effect.Effect<LeaseRecord, WorkerAgentError>;
  readonly releaseLease: (leaseId: LeaseId) => Effect.Effect<LeaseRecord, WorkerAgentError>;
  readonly uploadCheckpoint: (
    input: WorkerAgentUploadCheckpointInput,
  ) => Effect.Effect<CheckpointManifest, WorkerAgentError>;
  readonly restoreCheckpoint: (
    input: WorkerAgentRestoreCheckpointInput,
  ) => Effect.Effect<RestoreCheckpointResult, WorkerAgentError>;
  readonly handleRevocationWipe: (
    reason?: string,
  ) => Effect.Effect<WorkerWorkspaceWipeRecord, WorkerAgentError>;
  readonly reportHealthSignal: (
    signal: WorkerHealthSignal,
    detail?: string,
  ) => Effect.Effect<WorkerHealthReport>;
  readonly getState: () => Effect.Effect<WorkerAgentSnapshot>;
}

/**
 * C1-6 / C1-7 portable Mac & Linux Worker Agent daemon service.
 * Handles enrollment, 10 s check-ins with clock-offset estimation, lease lifecycle,
 * cross-host checkpoint upload/restore, reachable workspace wipe on revoke, and explicit
 * reporting for sleep, screen_lock, lost_capture_permission, and simulator_contention.
 */
export class WorkerAgent extends Context.Service<WorkerAgent, WorkerAgentService>()(
  "t3/factory/fleet/worker/WorkerAgent",
) {}

const mapRegistryError = (err: WorkerRegistryError): WorkerAgentError =>
  new WorkerAgentError({
    reason:
      err.reason === "worker_revoked"
        ? "worker_revoked"
        : err.reason === "worker_draining"
          ? "worker_draining"
          : "registry_error",
    message: err.message,
  });

const mapLeaseError = (err: LeasePortError): WorkerAgentError =>
  new WorkerAgentError({
    reason:
      err.reason === "worker_revoked"
        ? "worker_revoked"
        : err.reason === "worker_draining"
          ? "worker_draining"
          : "lease_error",
    message: err.message,
  });

const mapCheckpointError = (err: CheckpointPortError): WorkerAgentError =>
  new WorkerAgentError({
    reason: err.reason === "worker_revoked" ? "worker_revoked" : "checkpoint_error",
    message: err.message,
  });

const mapIsolationError = (err: IsolationProbeError): WorkerAgentError =>
  new WorkerAgentError({
    reason: "isolation_error",
    message: err.message,
  });

export const makeWorkerAgent = Effect.fn("WorkerAgent.make")(function* (
  options?: WorkerAgentOptions,
) {
  const registry = yield* WorkerRegistryPort;
  const leases = yield* LeasePort;
  const checkpoints = yield* CheckpointPort;
  const isolation = yield* IsolationProbePort;

  const now = options?.now ?? (() => DateTime.toEpochMillis(DateTime.nowUnsafe()));
  const checkInIntervalMs = options?.checkInIntervalMs ?? DEFAULT_WORKER_CHECKIN_INTERVAL_MS;
  const customMeasureRoundTripMs = options?.measureRoundTripMs;

  let worker: WorkerDescriptor | null = null;
  let bearerToken: string | null = null;
  let baseCapabilities: ReadonlyArray<WorkerCapability> = [];
  let revoked = false;
  let clockOffsetMs: number | null = null;
  let clockUncertaintyMs: number | null = null;
  let health: WorkerHealthReport = buildHealthReport("healthy", null, now());
  let lastWipe: WorkerWorkspaceWipeRecord | null = null;

  const activeLeases = new Map<LeaseId, LeaseRecord>();
  const trackedWorkspaces = new Map<string, ProjectId>();
  const activeInteractiveSlots = new Set<SlotId>();
  const boundaryByLease = new Map<LeaseId, PreparedProjectBoundary>();

  const requireEnrolled = (): Effect.Effect<
    { readonly worker: WorkerDescriptor; readonly token: string },
    WorkerAgentError
  > => {
    if (worker === null || bearerToken === null) {
      return Effect.fail(
        new WorkerAgentError({
          reason: revoked ? "worker_revoked" : "not_enrolled",
          message: revoked
            ? "Worker has been revoked and wiped."
            : "WorkerAgent must be enrolled before performing fleet operations.",
        }),
      );
    }
    return Effect.succeed({ worker, token: bearerToken });
  };

  const executeRevocationWipe = Effect.fn("WorkerAgent.executeRevocationWipe")(function* (
    reason?: string,
  ) {
    if (worker === null) {
      return yield* new WorkerAgentError({
        reason: "not_enrolled",
        message: "Cannot run revocation wipe before worker enrollment.",
      });
    }
    const workerId = worker.workerId;
    let allClean = true;

    for (const slotId of activeInteractiveSlots) {
      const clean = yield* isolation.teardownInteractiveSlot(slotId).pipe(
        Effect.map((report) => report.clean),
        Effect.orElseSucceed(() => false),
      );
      if (!clean) {
        allClean = false;
      }
    }
    activeInteractiveSlots.clear();

    const defaultWipeWorkspace = (workspaceDir: string): boolean => {
      try {
        NodeFS.rmSync(workspaceDir, { recursive: true, force: true });
        return !NodeFS.existsSync(workspaceDir);
      } catch {
        return false;
      }
    };

    const wipeWorkspace = options?.onWipeWorkspace ?? defaultWipeWorkspace;
    for (const workspaceDir of trackedWorkspaces.keys()) {
      let wiped = yield* Effect.try({
        try: () => wipeWorkspace(workspaceDir),
        catch: () => false as const,
      }).pipe(Effect.orElseSucceed(() => false));
      // Post-wipe verification: if the path still exists on disk when using default FS wipe, never claim clean.
      if (wiped && options?.onWipeWorkspace === undefined && NodeFS.existsSync(workspaceDir)) {
        wiped = false;
      }
      if (!wiped) {
        allClean = false;
      }
    }
    trackedWorkspaces.clear();

    activeLeases.clear();
    boundaryByLease.clear();
    revoked = true;
    bearerToken = null;
    worker = { ...worker, status: "revoked" };

    const wipeRecord = yield* registry
      .recordWorkspaceWipe({
        workerId,
        verifiedClean: allClean,
        note:
          reason ??
          "Reachable workspace and interactive slot teardown completed following revocation.",
        wipedAtMs: now(),
      })
      .pipe(Effect.mapError(mapRegistryError));

    lastWipe = wipeRecord;
    return wipeRecord;
  });

  return WorkerAgent.of({
    enroll: Effect.fn("WorkerAgent.enroll")((config: WorkerAgentEnrollConfig) =>
      Effect.gen(function* () {
        if (
          config.os === "linux" &&
          config.capabilities.some((cap) => cap === "ios.simulator" || cap === "xcode.build")
        ) {
          return yield* new WorkerAgentError({
            reason: "invalid_capability_profile",
            message:
              "Linux workers (C1-7) are strictly React-Web only and must never advertise ios.simulator or xcode.build.",
          });
        }

        const probe = yield* isolation
          .probeHost(config.os)
          .pipe(Effect.mapError(mapIsolationError));
        const advertisedCapabilities = normalizeWorkerCapabilities(
          config.os,
          config.capabilities,
          health.signal,
        );
        const effectiveIsolationMode = config.isolationMode ?? probe.recommendedMode;

        const enrolled = yield* registry
          .enroll({
            ...(config.workerId !== undefined ? { workerId: config.workerId } : {}),
            hostName: config.hostName,
            os: config.os,
            ...(config.labels !== undefined ? { labels: config.labels } : {}),
            ...(config.allowedProjectIds !== undefined
              ? { allowedProjectIds: config.allowedProjectIds }
              : {}),
            capabilities: advertisedCapabilities,
            interactiveSlotsTotal: config.interactiveSlotsTotal,
            headlessSlotsTotal: config.headlessSlotsTotal,
            isolationMode: effectiveIsolationMode,
            enrolledAtMs: now(),
          })
          .pipe(Effect.mapError(mapRegistryError));

        worker = enrolled.worker;
        bearerToken = enrolled.enrollmentToken;
        baseCapabilities = advertisedCapabilities;
        revoked = false;

        return {
          worker: enrolled.worker,
          probe,
          advertisedCapabilities,
        };
      }),
    ),

    checkIn: Effect.fn("WorkerAgent.checkIn")(() =>
      Effect.gen(function* () {
        const enrolled = yield* requireEnrolled();
        const t0 = now();
        const reportedCapabilities = normalizeWorkerCapabilities(
          enrolled.worker.os,
          baseCapabilities,
          health.signal,
        );

        const attempt = yield* registry
          .checkIn({
            workerId: enrolled.worker.workerId,
            bearerToken: enrolled.token,
            clockOffsetMs,
            clockUncertaintyMs,
            reportedCapabilities,
            healthNote: formatHealthNote(health),
          })
          .pipe(
            Effect.map((value) => ({ _tag: "Ok" as const, value })),
            Effect.catch((error) => Effect.succeed({ _tag: "Err" as const, error })),
          );

        if (attempt._tag === "Err") {
          if (attempt.error.reason === "worker_revoked") {
            const wipeExecuted = yield* executeRevocationWipe(
              "Worker check-in returned worker_revoked; executed local workspace wipe.",
            );
            return {
              checkIn: null,
              revoked: true,
              wipeExecuted,
              clockOffsetMs,
              clockUncertaintyMs,
              healthReport: health,
            };
          }
          return yield* mapRegistryError(attempt.error);
        }

        const result = attempt.value;
        const measuredT1 = now();
        const rttMs =
          customMeasureRoundTripMs !== undefined
            ? Math.max(0, customMeasureRoundTripMs())
            : Math.max(0, measuredT1 - t0);
        const t1 = t0 + rttMs;
        const midpointMs = t0 + rttMs / 2;
        clockOffsetMs = Math.round(result.serverTimeMs - midpointMs);
        clockUncertaintyMs = Math.ceil((t1 - t0) / 2);
        worker = {
          ...result.worker,
          clockOffsetMs,
          clockUncertaintyMs,
        };

        let wipeExecuted: WorkerWorkspaceWipeRecord | null = null;
        if (result.wipePending) {
          wipeExecuted = yield* executeRevocationWipe(
            "Coordinator signaled wipePending during check-in; executed local workspace wipe.",
          );
        }

        return {
          checkIn: result,
          revoked: wipeExecuted !== null,
          wipeExecuted,
          clockOffsetMs,
          clockUncertaintyMs,
          healthReport: health,
        };
      }),
    ),

    acquireLease: Effect.fn("WorkerAgent.acquireLease")((input: WorkerAgentAcquireLeaseInput) =>
      Effect.gen(function* () {
        const enrolled = yield* requireEnrolled();
        if (enrolled.worker.status === "draining") {
          return yield* new WorkerAgentError({
            reason: "worker_draining",
            message: `Worker ${enrolled.worker.workerId} is draining and cannot accept new leases.`,
          });
        }
        if (
          (input.poolKind === "interactive" && health.blocksInteractive) ||
          (input.poolKind === "headless" && health.blocksHeadless)
        ) {
          return yield* new WorkerAgentError({
            reason: "host_degraded",
            message: `Worker ${enrolled.worker.workerId} cannot acquire ${input.poolKind} lease during ${health.signal}: ${health.detail ?? "host degraded"}.`,
          });
        }

        const boundary = yield* isolation
          .prepareProjectBoundary(input.projectId, input.poolKind, input.slotId)
          .pipe(Effect.mapError(mapIsolationError));

        const lease = yield* leases
          .acquire({
            workerId: enrolled.worker.workerId,
            projectId: input.projectId,
            requestId: input.requestId,
            runId: input.runId,
            stepId: input.stepId,
            attemptId: input.attemptId,
            slotId: input.slotId,
            poolKind: input.poolKind,
            emitterId: input.emitterId,
            emitterEpoch: input.emitterEpoch,
            ttlMs: input.ttlMs,
            nowMs: now(),
          })
          .pipe(Effect.mapError(mapLeaseError));

        activeLeases.set(lease.leaseId, lease);
        boundaryByLease.set(lease.leaseId, boundary);
        trackedWorkspaces.set(boundary.workspaceDir, input.projectId);
        if (input.poolKind === "interactive") {
          activeInteractiveSlots.add(input.slotId);
        }

        return { lease, boundary };
      }),
    ),

    renewLease: Effect.fn("WorkerAgent.renewLease")((leaseId: LeaseId, extendTtlMs: number) =>
      Effect.gen(function* () {
        const enrolled = yield* requireEnrolled();
        const existing = activeLeases.get(leaseId);
        if (existing === undefined) {
          return yield* new WorkerAgentError({
            reason: "lease_not_held",
            message: `Lease ${leaseId} is not held by worker ${enrolled.worker.workerId}.`,
          });
        }
        const renewed = yield* leases
          .renew({
            leaseId,
            workerId: enrolled.worker.workerId,
            fenceToken: existing.fenceToken,
            extendTtlMs,
            nowMs: now(),
          })
          .pipe(Effect.mapError(mapLeaseError));
        activeLeases.set(leaseId, renewed);
        return renewed;
      }),
    ),

    releaseLease: Effect.fn("WorkerAgent.releaseLease")((leaseId: LeaseId) =>
      Effect.gen(function* () {
        const enrolled = yield* requireEnrolled();
        const existing = activeLeases.get(leaseId);
        if (existing === undefined) {
          return yield* new WorkerAgentError({
            reason: "lease_not_held",
            message: `Lease ${leaseId} is not held by worker ${enrolled.worker.workerId}.`,
          });
        }

        if (existing.poolKind === "interactive") {
          yield* isolation
            .teardownInteractiveSlot(existing.slotId)
            .pipe(Effect.mapError(mapIsolationError));
          activeInteractiveSlots.delete(existing.slotId);
        }

        const released = yield* leases
          .release({
            leaseId,
            workerId: enrolled.worker.workerId,
            fenceToken: existing.fenceToken,
            nowMs: now(),
          })
          .pipe(Effect.mapError(mapLeaseError));

        activeLeases.delete(leaseId);
        boundaryByLease.delete(leaseId);
        return released;
      }),
    ),

    uploadCheckpoint: Effect.fn("WorkerAgent.uploadCheckpoint")(
      (input: WorkerAgentUploadCheckpointInput) =>
        Effect.gen(function* () {
          const enrolled = yield* requireEnrolled();
          const lease = activeLeases.get(input.leaseId);
          if (lease === undefined) {
            return yield* new WorkerAgentError({
              reason: "lease_not_held",
              message: `Cannot upload checkpoint: lease ${input.leaseId} is not held.`,
            });
          }
          return yield* checkpoints
            .save({
              ...(input.checkpointId !== undefined ? { checkpointId: input.checkpointId } : {}),
              projectId: lease.projectId,
              requestId: lease.requestId,
              runId: lease.runId,
              stepId: lease.stepId,
              attemptId: lease.attemptId,
              sourceWorkerId: enrolled.worker.workerId,
              leaseFence: lease.fenceToken,
              sourceCommit: input.sourceCommit,
              dependencyLockHash: input.dependencyLockHash,
              uncommittedDiffBytes: input.uncommittedDiffBytes,
              intentRevision: input.intentRevision,
              turnSummary: input.turnSummary,
              openWaits: input.openWaits,
              createdAtMs: now(),
            })
            .pipe(Effect.mapError(mapCheckpointError));
        }),
    ),

    restoreCheckpoint: Effect.fn("WorkerAgent.restoreCheckpoint")(
      (input: WorkerAgentRestoreCheckpointInput) =>
        Effect.gen(function* () {
          const enrolled = yield* requireEnrolled();
          const lease = activeLeases.get(input.leaseId);
          if (lease === undefined) {
            return yield* new WorkerAgentError({
              reason: "lease_not_held",
              message: `Cannot restore checkpoint: lease ${input.leaseId} is not held.`,
            });
          }
          const manifestOpt = yield* checkpoints
            .get(input.checkpointId)
            .pipe(Effect.mapError(mapCheckpointError));
          if (Option.isNone(manifestOpt)) {
            return yield* new WorkerAgentError({
              reason: "checkpoint_error",
              message: `Checkpoint ${input.checkpointId} not found.`,
            });
          }
          const manifest = manifestOpt.value;
          if (manifest.projectId !== lease.projectId || manifest.stepId !== lease.stepId) {
            return yield* new WorkerAgentError({
              reason: "checkpoint_error",
              message: `Checkpoint ${input.checkpointId} (project=${manifest.projectId}, step=${manifest.stepId}) does not match lease ${lease.leaseId} (project=${lease.projectId}, step=${lease.stepId}).`,
            });
          }
          const workspacePath =
            input.targetWorkspacePath ??
            boundaryByLease.get(input.leaseId)?.workspaceDir ??
            `/tmp/factory-restore/${lease.projectId}`;
          return yield* checkpoints
            .restoreToWorkspace({
              checkpointId: input.checkpointId,
              targetWorkerId: enrolled.worker.workerId,
              targetWorkspacePath: workspacePath,
              leaseFence: lease.fenceToken,
              restoredAtMs: now(),
            })
            .pipe(Effect.mapError(mapCheckpointError));
        }),
    ),

    handleRevocationWipe: Effect.fn("WorkerAgent.handleRevocationWipe")((reason?: string) =>
      executeRevocationWipe(reason),
    ),

    reportHealthSignal: Effect.fn("WorkerAgent.reportHealthSignal")(
      (signal: WorkerHealthSignal, detail?: string) =>
        Effect.sync(() => {
          health = buildHealthReport(signal, detail ?? null, now());
          return health;
        }),
    ),

    getState: Effect.fn("WorkerAgent.getState")(() =>
      Effect.sync((): WorkerAgentSnapshot => ({
        enrolled: worker !== null && !revoked,
        worker,
        revoked,
        checkInIntervalMs,
        health,
        clockOffsetMs,
        clockUncertaintyMs,
        activeLeases: [...activeLeases.values()],
        trackedWorkspaces: [...trackedWorkspaces.keys()],
        lastWipe,
      })),
    ),
  });
});

/** Creates an Effect Layer providing `WorkerAgent` with custom daemon options. */
export const makeLayer = (
  options?: WorkerAgentOptions,
): Layer.Layer<
  WorkerAgent,
  never,
  WorkerRegistryPort | LeasePort | CheckpointPort | IsolationProbePort
> => Layer.effect(WorkerAgent, makeWorkerAgent(options));

/** Live Effect Layer providing `WorkerAgent` for C1 Wave 2 runtime wiring. */
export const layer: Layer.Layer<
  WorkerAgent,
  never,
  WorkerRegistryPort | LeasePort | CheckpointPort | IsolationProbePort
> = makeLayer();
