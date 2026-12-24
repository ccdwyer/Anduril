// oxlint-disable-next-line effecttsgo/node-builtin-import -- Mandatory default filesystem wipe and post-wipe existence check on revocation.
import * as NodeFS from "node:fs";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type {
  CheckpointManifest,
  CheckpointOpenWait,
  FactoryCheckpointId,
} from "@t3tools/contracts/factoryCheckpoints";
import type {
  LeaseId,
  LeaseRecord,
  SlotId,
  SlotPoolKind,
  WorkerCapability,
  WorkerDescriptor,
  WorkerId,
  WorkerIsolationMode,
  WorkerOs,
} from "@t3tools/contracts/factoryFleet";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as TxReentrantLock from "effect/TxReentrantLock";

import {
  CheckpointPort,
  type CheckpointPortError,
  type RestoreCheckpointResult,
} from "../checkpoints/CheckpointPort.ts";
import {
  IsolationProbePort,
  type HostIsolationProbeResult,
  type IsolationProbeError,
  type PreparedProjectBoundary,
} from "../isolation/IsolationProbePort.ts";
import { LeasePort, type LeasePortError } from "../leases/LeasePort.ts";
import {
  WorkerRegistryPort,
  type WorkerCheckInResult,
  type WorkerRegistryError,
  type WorkerWorkspaceWipeRecord,
} from "../registry/WorkerRegistryPort.ts";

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
  "chromium_missing",
  "session_probe_failed",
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
  /** Operators may require a dedicated host even when the probe supports sharing. */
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

  if (signal === "chromium_missing") {
    deduped.delete("browser.chromium");
  } else if (signal === "lost_capture_permission") {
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
    case "session_probe_failed":
    case "chromium_missing":
      return { signal, detail, detectedAtMs, blocksInteractive: true, blocksHeadless: false };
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
  // Distinct slots can prepare concurrently, but a wipe must include every in-flight workspace.
  const identity = yield* TxReentrantLock.make();

  const now = options?.now ?? (() => DateTime.toEpochMillis(DateTime.nowUnsafe()));
  const checkInIntervalMs = options?.checkInIntervalMs ?? DEFAULT_WORKER_CHECKIN_INTERVAL_MS;
  const customMeasureRoundTripMs = options?.measureRoundTripMs;

  let worker: WorkerDescriptor | null = null;
  let bearerToken: string | null = null;
  let baseCapabilities: ReadonlyArray<WorkerCapability> = [];
  let revoked = false;
  let checkInSequence = 0;
  let appliedCheckIn = 0;
  let clockOffsetMs: number | null = null;
  let clockUncertaintyMs: number | null = null;
  let health: WorkerHealthReport = buildHealthReport("healthy", null, now());
  let lastWipe: WorkerWorkspaceWipeRecord | null = null;

  const activeLeases = new Map<LeaseId, LeaseRecord>();
  const trackedWorkspaces = new Map<string, SlotId | null>();
  const activeInteractiveSlots = new Set<SlotId>();
  const leaseResources = new Map<
    LeaseId,
    {
      workspaceDir: string;
      renewals: Semaphore.Semaphore;
    }
  >();
  const slotLocks = new Map<SlotId, Semaphore.Semaphore>();
  const forgetLease = (leaseId: LeaseId) => {
    activeLeases.delete(leaseId);
    leaseResources.delete(leaseId);
  };
  const forgetLostLease = (leaseId: LeaseId) => (error: LeasePortError) =>
    Effect.sync(() => {
      if (
        error.reason === "lease_expired" ||
        error.reason === "stale_fence" ||
        error.reason === "not_found" ||
        error.reason === "worker_revoked"
      )
        forgetLease(leaseId);
    });
  // Restore, release and preparation must not overlap on the same physical workspace.
  const withWorkspace =
    (resolveSlot: () => SlotId | undefined) =>
    <A>(task: Effect.Effect<A, WorkerAgentError>) =>
      TxReentrantLock.withReadLock(
        identity,
        Effect.suspend(() => {
          const slotId = resolveSlot();
          if (slotId === undefined) return task;
          let lock = slotLocks.get(slotId);
          if (!lock) {
            lock = Semaphore.makeUnsafe(1);
            slotLocks.set(slotId, lock);
          }
          return lock.withPermits(1)(task);
        }),
      );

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

  const staleCheckIn = () =>
    new WorkerAgentError({
      reason: "registry_error",
      message: "Worker enrollment or heartbeat changed while check-in was pending.",
    });
  const wipe = Effect.fn("WorkerAgent.executeRevocationWipe")(function* (
    reason: string | undefined,
    expectedToken: string | null,
  ) {
    if (bearerToken !== expectedToken) {
      return yield* staleCheckIn();
    }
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
      if (clean) {
        activeInteractiveSlots.delete(slotId);
      } else {
        allClean = false;
      }
    }

    const defaultWipeWorkspace = (workspaceDir: string): boolean => {
      try {
        NodeFS.rmSync(workspaceDir, { recursive: true, force: true });
        return !NodeFS.existsSync(workspaceDir);
      } catch {
        return false;
      }
    };

    const wipeWorkspace = options?.onWipeWorkspace ?? defaultWipeWorkspace;
    for (const [workspaceDir, slotId] of trackedWorkspaces) {
      // An unfinished teardown may still need the simulator identity in this directory.
      if (slotId !== null && activeInteractiveSlots.has(slotId)) continue;
      let wiped = yield* Effect.try({
        try: () => wipeWorkspace(workspaceDir),
        catch: () => false as const,
      }).pipe(Effect.orElseSucceed(() => false));
      // Post-wipe verification: if the path still exists on disk when using default FS wipe, never claim clean.
      if (wiped && options?.onWipeWorkspace === undefined && NodeFS.existsSync(workspaceDir)) {
        wiped = false;
      }
      if (wiped) {
        trackedWorkspaces.delete(workspaceDir);
      } else {
        allClean = false;
      }
    }

    activeLeases.clear();
    slotLocks.clear();
    leaseResources.clear();
    revoked = true;
    bearerToken = null;
    worker = { ...worker, status: "revoked" };

    const wipeRecord = yield* registry
      .recordWorkspaceWipe({
        workerId,
        verifiedClean: allClean,
        note:
          reason ??
          (allClean
            ? "Reachable workspace and interactive slot teardown completed following revocation."
            : null),
        wipedAtMs: now(),
      })
      .pipe(Effect.mapError(mapRegistryError));

    lastWipe = wipeRecord;
    return wipeRecord;
  });
  const executeRevocationWipe = (reason: string | undefined, expectedToken: string | null) =>
    TxReentrantLock.withWriteLock(identity, wipe(reason, expectedToken)).pipe(
      Effect.uninterruptible,
    );

  return WorkerAgent.of({
    enroll: Effect.fn("WorkerAgent.enroll")((config: WorkerAgentEnrollConfig) =>
      Effect.gen(function* () {
        if (worker !== null && (!revoked || !lastWipe?.verifiedClean)) {
          return yield* new WorkerAgentError({
            reason: "isolation_error",
            message: `Revoke worker ${worker.workerId} and verify workspace cleanup before enrolling another identity.`,
          });
        }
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
        // Enrollment pins capabilities. Temporary pool restrictions travel with each heartbeat.
        const advertisedCapabilities = normalizeWorkerCapabilities(config.os, config.capabilities);
        const effectiveIsolationMode =
          config.isolationMode === "one_worker_per_project"
            ? config.isolationMode
            : probe.recommendedMode;

        return yield* registry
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
          .pipe(
            Effect.mapError(mapRegistryError),
            Effect.map((enrolled) => {
              worker = enrolled.worker;
              bearerToken = enrolled.enrollmentToken;
              baseCapabilities = advertisedCapabilities;
              revoked = false;
              lastWipe = null;
              clockOffsetMs = null;
              clockUncertaintyMs = null;
              return { worker: enrolled.worker, probe, advertisedCapabilities };
            }),
            Effect.uninterruptible,
          );
      }).pipe((task) => TxReentrantLock.withWriteLock(identity, task)),
    ),

    checkIn: Effect.fn("WorkerAgent.checkIn")(() =>
      Effect.gen(function* () {
        const enrolled = yield* requireEnrolled();
        const sequence = ++checkInSequence;
        const previousCheckIn = appliedCheckIn;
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

        if (bearerToken !== enrolled.token) {
          return yield* staleCheckIn();
        }
        if (attempt._tag === "Err") {
          if (attempt.error.reason === "worker_revoked") {
            const wipeExecuted = yield* executeRevocationWipe(
              "Worker check-in returned worker_revoked; executed local workspace wipe.",
              enrolled.token,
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
        // Compare only overlapping calls. Sequential heartbeats can span a server clock adjustment.
        const latest = worker?.lastCheckInAtMs;
        if (
          !result.wipePending &&
          previousCheckIn !== appliedCheckIn &&
          latest != null &&
          (result.serverTimeMs < latest ||
            (result.serverTimeMs === latest && sequence < appliedCheckIn))
        ) {
          return yield* staleCheckIn();
        }
        appliedCheckIn = sequence;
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
            enrolled.token,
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
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const enrolled = yield* requireEnrolled();
          if (enrolled.worker.status === "draining") {
            return yield* new WorkerAgentError({
              reason: "worker_draining",
              message: `Worker ${enrolled.worker.workerId} is draining and cannot accept new leases.`,
            });
          }
          const blocked = () =>
            input.poolKind === "interactive" ? health.blocksInteractive : health.blocksHeadless;
          const degraded = () =>
            new WorkerAgentError({
              reason: "host_degraded",
              message: `Worker ${enrolled.worker.workerId} cannot acquire ${input.poolKind} lease during ${health.signal}: ${health.detail ?? "host degraded"}.`,
            });
          if (blocked()) return yield* degraded();

          const lease = yield* leases
            .acquire({
              slotPolicy: "exclusive",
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

          for (const previous of activeLeases.values()) {
            if (previous.slotId === input.slotId) {
              forgetLease(previous.leaseId);
            }
          }

          const releaseOnFailure = () => leases.release(lease).pipe(Effect.mapError(mapLeaseError));
          // A failed clean boot can leave simulator data that a revocation wipe must retry.
          if (input.poolKind === "interactive") activeInteractiveSlots.add(input.slotId);
          // Preparation removes the previous browser profile, so it requires exclusive ownership.
          const trackWorkspace = (dir: string) =>
            trackedWorkspaces.set(dir, input.poolKind === "interactive" ? input.slotId : null);
          const boundary = yield* isolation
            .prepareProjectBoundary(input.projectId, input.poolKind, input.slotId)
            .pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (error.pendingWorkspaceDir) trackWorkspace(error.pendingWorkspaceDir);
                }),
              ),
              Effect.mapError(mapIsolationError),
              Effect.tapCause(releaseOnFailure),
            );
          trackWorkspace(boundary.workspaceDir);
          if (
            enrolled.worker.isolationMode === "os_user_and_exclusive_slot" &&
            boundary.isolationMode === "one_worker_per_project"
          ) {
            yield* releaseOnFailure();
            return yield* new WorkerAgentError({
              reason: "isolation_error",
              message: "The host no longer supports the enrolled isolation mode.",
            });
          }

          // Finish tracking the workspace before honoring cancellation and returning the slot.
          const fence = yield* restore(leases.verifyActiveFence({ ...lease, nowMs: now() })).pipe(
            Effect.mapError(mapLeaseError),
            Effect.tapCause(releaseOnFailure),
          );
          if (!fence.valid) {
            return yield* new WorkerAgentError({
              reason: "lease_not_held",
              message: fence.message ?? `Lease ${lease.leaseId} expired during preparation.`,
            });
          }
          if (blocked()) {
            yield* releaseOnFailure();
            return yield* degraded();
          }
          activeLeases.set(lease.leaseId, lease);
          leaseResources.set(lease.leaseId, {
            workspaceDir: boundary.workspaceDir,
            renewals: Semaphore.makeUnsafe(1),
          });
          return { lease, boundary };
        }),
      ).pipe(withWorkspace(() => input.slotId)),
    ),

    renewLease: Effect.fn("WorkerAgent.renewLease")(
      (leaseId: LeaseId, extendTtlMs: number) =>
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
            .pipe(Effect.tapError(forgetLostLease(leaseId)), Effect.mapError(mapLeaseError));
          if (!activeLeases.has(leaseId)) {
            return yield* new WorkerAgentError({
              reason: "lease_not_held",
              message: `Lease ${leaseId} was relinquished during renewal.`,
            });
          }
          activeLeases.set(leaseId, renewed);
          return renewed;
        }).pipe(Effect.uninterruptible),
      // Shorter renewals are valid. Replies must be applied in order even during a restore.
      (task, leaseId) =>
        Effect.suspend(() => {
          const lock = leaseResources.get(leaseId)?.renewals;
          return lock ? lock.withPermits(1)(task) : task;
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
          const fence = yield* leases
            .verifyActiveFence({ ...existing, nowMs: now() })
            .pipe(Effect.mapError(mapLeaseError));
          if (!fence.valid || !activeLeases.has(leaseId)) {
            forgetLease(leaseId);
            return yield* new WorkerAgentError({
              reason: "lease_not_held",
              message: fence.message ?? `Lease ${leaseId} no longer owns the slot.`,
            });
          }
          const teardown = yield* isolation
            .teardownInteractiveSlot(existing.slotId)
            .pipe(Effect.mapError(mapIsolationError));
          if (!teardown.clean) {
            return yield* new WorkerAgentError({
              reason: "isolation_error",
              message: `Interactive slot ${existing.slotId} cleanup is incomplete. Retry release.`,
            });
          }
          activeInteractiveSlots.delete(existing.slotId);
        }

        return yield* leases
          .release({
            leaseId,
            workerId: enrolled.worker.workerId,
            fenceToken: existing.fenceToken,
            nowMs: now(),
          })
          .pipe(
            Effect.tapError(forgetLostLease(leaseId)),
            Effect.mapError(mapLeaseError),
            Effect.tap(() => Effect.sync(() => forgetLease(leaseId))),
            Effect.uninterruptible,
          );
      }).pipe(withWorkspace(() => activeLeases.get(leaseId)?.slotId)),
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
          if (
            manifest.projectId !== lease.projectId ||
            manifest.requestId !== lease.requestId ||
            manifest.stepId !== lease.stepId
          ) {
            return yield* new WorkerAgentError({
              reason: "checkpoint_error",
              message: `Checkpoint ${input.checkpointId} does not match the project, request and step of lease ${lease.leaseId}.`,
            });
          }
          const workspacePath = leaseResources.get(input.leaseId)?.workspaceDir;
          if (
            workspacePath === undefined ||
            (input.targetWorkspacePath !== undefined && input.targetWorkspacePath !== workspacePath)
          ) {
            return yield* new WorkerAgentError({
              reason: "isolation_error",
              message: `Checkpoint restore requires the workspace prepared for lease ${input.leaseId}.`,
            });
          }
          return yield* checkpoints
            .restoreToWorkspace({
              checkpointId: input.checkpointId,
              targetWorkerId: enrolled.worker.workerId,
              targetWorkspacePath: workspacePath,
              leaseFence: lease.fenceToken,
              restoredAtMs: now(),
            })
            .pipe(Effect.mapError(mapCheckpointError));
        }).pipe(withWorkspace(() => activeLeases.get(input.leaseId)?.slotId)),
    ),

    handleRevocationWipe: Effect.fn("WorkerAgent.handleRevocationWipe")(function* (
      reason?: string,
    ) {
      const expectedToken = bearerToken;
      if (worker !== null && !revoked) {
        const current = yield* registry
          .getWorker(worker.workerId)
          .pipe(Effect.mapError(mapRegistryError));
        if (Option.isNone(current) || current.value.status !== "revoked") {
          return yield* new WorkerAgentError({
            reason: "registry_error",
            message: "Workspace cleanup requires a confirmed worker revocation.",
          });
        }
      }
      return yield* executeRevocationWipe(reason, expectedToken);
    }),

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
