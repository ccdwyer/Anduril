import {
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryRequestId,
  FactoryWaitId,
  ProjectId,
  TrimmedNonEmptyString,
  WorkerCapability,
  WorkerId,
  type AffinityReassignmentReason,
  type FactoryEventInput,
  type RequestPlacementView,
  type SchedulerQueueState,
  type SlotPoolKind,
  type WorkerDescriptor,
  type WorkerIsolationMode,
} from "@t3tools/contracts";
import { FACTORY_COORDINATOR_EMITTER_PREFIX } from "@t3tools/shared/factoryActivity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../../FactoryCoordinator.ts";
import {
  SchedulerPort,
  SchedulerPortError,
  type RequestSlotResult,
  type SlotRecord,
} from "../../c1/ports/SchedulerPort.ts";
import { WorkerRegistryPort } from "../../c1/ports/WorkerRegistryPort.ts";
import { HarnessCapabilityPolicyPort } from "../../e/ports/HarnessCapabilityPolicyPort.ts";
import * as AffinityPolicy from "./AffinityPolicy.ts";
import * as SlotPoolManager from "./SlotPoolManager.ts";

const capabilitiesJsonSchema = Schema.fromJsonString(Schema.Array(WorkerCapability));
const encodeCapabilitiesJson = Schema.encodeSync(capabilitiesJsonSchema);
const decodeCapabilitiesJson = Schema.decodeSync(capabilitiesJsonSchema);

const MAX_EVENT_LABEL = 160;
const SCHEDULER_WAIT_WARN_MS = 60_000;

const boundedLabel = (text: string): string =>
  text.length <= MAX_EVENT_LABEL ? text : `${text.slice(0, MAX_EVENT_LABEL - 1)}…`;

interface QueueRow {
  readonly request_id: string;
  readonly project_id: string;
  readonly required_pool: SlotPoolKind;
  readonly required_capabilities_json: string;
  readonly waiting_reason: string;
  readonly occupied_count: number;
  readonly total_matching_slots: number;
  readonly enqueued_at_ms: number;
  readonly wait_id: string | null;
}

const queueStateOfRow = (row: QueueRow): SchedulerQueueState => ({
  requestId: FactoryRequestId.make(row.request_id),
  projectId: ProjectId.make(row.project_id),
  requiredPool: row.required_pool,
  requiredCapabilities: [...decodeCapabilitiesJson(row.required_capabilities_json)],
  waitingReason: TrimmedNonEmptyString.make(row.waiting_reason),
  occupiedCount: row.occupied_count,
  totalMatchingSlots: row.total_matching_slots,
  enqueuedAtMs: row.enqueued_at_ms,
});

const storeError = (cause: unknown): SchedulerPortError =>
  new SchedulerPortError({
    reason: "store",
    message: `Fleet scheduler store operation failed: ${String(cause)}`,
  });

const isSchedulerPortError = Schema.is(SchedulerPortError);

export const DEFAULT_STALE_QUEUE_TTL_MS = 5 * 60 * 1_000;

export interface FleetSchedulerOptions {
  /** Optional max age (ms) since last worker check-in before excluding a worker as stale (R2-S2-12). */
  readonly workerLivenessTimeoutMs?: number;
  /** When true (alongside `workerLivenessTimeoutMs`), workers that have never checked in are also excluded. */
  readonly requireCheckInForLiveness?: boolean;
  /** Max age (ms) before abandoned FIFO queue rows are pruned/skipped during `requestSlot` (default: 5 minutes, N-4). */
  readonly staleQueueTtlMs?: number;
}

export interface ReapExpiredLeasesAndSlotsOptions {
  readonly nowMs?: number;
  readonly staleQueueTtlMs?: number;
}

export interface ReapExpiredLeasesAndSlotsResult {
  readonly reapedLeaseCount: number;
  readonly releasedSlotCount: number;
  readonly prunedQueueCount: number;
  readonly reapedLeaseIds: ReadonlyArray<string>;
  readonly releasedSlotIds: ReadonlyArray<string>;
}

/**
 * R2-S2-12: Reaps expired active leases in `factory_fleet_leases`, releases any slots still held by
 * expired/revoked/released leases or revoked/offline workers, and optionally prunes abandoned queue rows.
 * Exported for periodic scheduling in Wave 2 `C1Runtime.ts`.
 */
export const reapExpiredLeasesAndSlots = Effect.fn("FleetScheduler.reapExpiredLeasesAndSlots")(
  function* (
    options?: ReapExpiredLeasesAndSlotsOptions,
  ): Effect.fn.Return<ReapExpiredLeasesAndSlotsResult, SchedulerPortError, SqlClient.SqlClient> {
    const sql = yield* SqlClient.SqlClient;
    const atMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const tables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master
            WHERE type = 'table'
              AND name IN ('factory_fleet_leases', 'factory_scheduler_slots', 'factory_fleet_workers', 'factory_scheduler_queue')
          `;
          const tableSet = new Set(tables.map((t) => t.name));

          const reapedLeaseIds: Array<string> = [];
          const releasedSlotIds: Array<string> = [];
          let prunedQueueCount = 0;

          if (tableSet.has("factory_fleet_leases")) {
            const expiredRows = yield* sql<{
              readonly lease_id: string;
              readonly slot_id: string;
            }>`
              UPDATE factory_fleet_leases
              SET active = 0
              WHERE active = 1
                AND expires_at_ms <= ${atMs}
              RETURNING lease_id, slot_id
            `;
            for (const row of expiredRows) {
              reapedLeaseIds.push(row.lease_id);
            }
          }

          if (tableSet.has("factory_scheduler_slots")) {
            // Release slots whose occupying worker is revoked/offline.
            if (tableSet.has("factory_fleet_workers")) {
              const deadWorkerSlots = yield* sql<{ readonly slot_id: string }>`
                UPDATE factory_scheduler_slots
                SET occupied_by_request_id = NULL,
                    occupied_by_run_id = NULL,
                    occupied_by_step_id = NULL,
                    occupied_by_project_id = NULL,
                    assigned_at_ms = NULL
                WHERE occupied_by_request_id IS NOT NULL
                  AND worker_id IN (
                    SELECT worker_id
                    FROM factory_fleet_workers
                    WHERE status IN ('revoked', 'offline')
                  )
                RETURNING slot_id
              `;
              for (const row of deadWorkerSlots) {
                releasedSlotIds.push(row.slot_id);
              }
            }

            // Release slots whose (request_id, step_id) had a C1 lease that is now inactive/expired and has no active lease.
            if (tableSet.has("factory_fleet_leases")) {
              const orphanedSlots = yield* sql<{ readonly slot_id: string }>`
                UPDATE factory_scheduler_slots
                SET occupied_by_request_id = NULL,
                    occupied_by_run_id = NULL,
                    occupied_by_step_id = NULL,
                    occupied_by_project_id = NULL,
                    assigned_at_ms = NULL
                WHERE occupied_by_request_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM factory_fleet_leases l
                    WHERE l.request_id = factory_scheduler_slots.occupied_by_request_id
                      AND l.step_id = factory_scheduler_slots.occupied_by_step_id
                      AND l.slot_id = factory_scheduler_slots.slot_id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM factory_fleet_leases active_l
                    WHERE active_l.request_id = factory_scheduler_slots.occupied_by_request_id
                      AND active_l.step_id = factory_scheduler_slots.occupied_by_step_id
                      AND active_l.slot_id = factory_scheduler_slots.slot_id
                      AND active_l.active = 1
                      AND active_l.revoked_at_ms IS NULL
                      AND active_l.released_at_ms IS NULL
                      AND active_l.expires_at_ms > ${atMs}
                  )
                RETURNING slot_id
              `;
              for (const row of orphanedSlots) {
                releasedSlotIds.push(row.slot_id);
              }
            }
          }

          const effectiveStaleQueueTtlMs = options?.staleQueueTtlMs ?? DEFAULT_STALE_QUEUE_TTL_MS;
          if (
            tableSet.has("factory_scheduler_queue") &&
            Number.isFinite(effectiveStaleQueueTtlMs) &&
            effectiveStaleQueueTtlMs > 0
          ) {
            const cutoffMs = atMs - Math.trunc(effectiveStaleQueueTtlMs);
            const prunedRows = yield* sql<{ readonly request_id: string }>`
              DELETE FROM factory_scheduler_queue
              WHERE enqueued_at_ms <= ${cutoffMs}
              RETURNING request_id
            `;
            prunedQueueCount = prunedRows.length;
          }

          return {
            reapedLeaseCount: reapedLeaseIds.length,
            releasedSlotCount: releasedSlotIds.length,
            prunedQueueCount,
            reapedLeaseIds,
            releasedSlotIds,
          } satisfies ReapExpiredLeasesAndSlotsResult;
        }),
      )
      .pipe(Effect.mapError(storeError));
  },
);

const workerMatchesRequirements = (
  worker: WorkerDescriptor,
  projectId: ProjectId,
  requiredCapabilities: ReadonlyArray<WorkerCapability>,
  requiredIsolationMode?: WorkerIsolationMode,
  liveness?: {
    readonly atMs: number;
    readonly timeoutMs?: number;
    readonly requireCheckIn?: boolean;
  },
): boolean => {
  if (worker.status !== "active") return false;
  if (liveness?.timeoutMs !== undefined && liveness.timeoutMs > 0) {
    if (worker.lastCheckInAtMs === null) {
      if (liveness.requireCheckIn === true) return false;
    } else if (liveness.atMs - worker.lastCheckInAtMs > liveness.timeoutMs) {
      return false;
    }
  }
  if (worker.allowedProjectIds !== null && !worker.allowedProjectIds.includes(projectId)) {
    return false;
  }
  if (requiredIsolationMode !== undefined && worker.isolationMode !== requiredIsolationMode) {
    return false;
  }
  return requiredCapabilities.every((cap) => worker.capabilities.includes(cap));
};

/**
 * Derives a real, PM-visible dynamic unblocker message from live slot pool occupancy.
 * Never claims an incompatible host is available (zero forced fallback).
 */
export const buildSchedulerWaitingReason = (input: {
  readonly requiredPool: SlotPoolKind;
  readonly requiredCapabilities: ReadonlyArray<WorkerCapability>;
  readonly occupiedCount: number;
  readonly totalMatchingSlots: number;
  readonly waitingForPreferredWorkerId?: WorkerId | null;
}): string => {
  if (input.totalMatchingSlots === 0) {
    const caps = input.requiredCapabilities.join(", ") || input.requiredPool;
    return TrimmedNonEmptyString.make(
      `Waiting for a compatible ${input.requiredPool} worker (${caps}). No active matching slots available.`,
    );
  }

  if (input.waitingForPreferredWorkerId) {
    return TrimmedNonEmptyString.make(
      `Waiting for preferred worker ${input.waitingForPreferredWorkerId} (${input.occupiedCount}/${input.totalMatchingSlots} matching ${input.requiredPool} slots occupied).`,
    );
  }

  if (input.requiredCapabilities.includes("ios.simulator")) {
    const slotPhrase =
      input.totalMatchingSlots === 1
        ? "The Mac slot is"
        : input.totalMatchingSlots === 2
          ? "Both Mac slots are"
          : `All ${input.totalMatchingSlots} Mac slots are`;
    return TrimmedNonEmptyString.make(`Waiting for an iOS simulator. ${slotPhrase} occupied.`);
  }

  if (input.requiredCapabilities.includes("browser.chromium")) {
    const slotPhrase =
      input.totalMatchingSlots === 1
        ? "The browser slot is"
        : input.totalMatchingSlots === 2
          ? "Both browser slots are"
          : `All ${input.totalMatchingSlots} browser slots are`;
    return TrimmedNonEmptyString.make(`Waiting for a browser slot. ${slotPhrase} occupied.`);
  }

  return TrimmedNonEmptyString.make(
    `Waiting for a ${input.requiredPool} slot (${input.occupiedCount}/${input.totalMatchingSlots} matching slots occupied).`,
  );
};

const make = Effect.fn("FleetScheduler.make")(function* (options: FleetSchedulerOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const registry = yield* WorkerRegistryPort;
  const slotPools = yield* SlotPoolManager.SlotPoolManager;
  const affinity = yield* AffinityPolicy.AffinityPolicy;
  const coordinatorOpt = yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator);
  const constructedHarnessPolicy = yield* Effect.serviceOption(HarnessCapabilityPolicyPort);

  const emitCoordinatorEvent = Effect.fn("FleetScheduler.emitCoordinatorEvent")(function* (input: {
    readonly requestId: FactoryRequestId;
    readonly runId: FactoryEventInput["runId"];
    readonly stepId: FactoryEventInput["stepId"];
    readonly observedAt: number;
    readonly kind: FactoryEventInput["kind"];
    readonly label: string;
    readonly payload: FactoryEventInput["payload"];
  }) {
    if (Option.isNone(coordinatorOpt)) return;
    const coordinator = coordinatorOpt.value;
    yield* Effect.gen(function* () {
      const emitterId = FactoryEmitterId.make(
        `${FACTORY_COORDINATOR_EMITTER_PREFIX}scheduler:${input.requestId}`,
      );
      const emitterEpoch = FactoryEmitterEpoch.make(1);
      const sourceSeq = yield* coordinator.allocateSourceSeq(emitterId, emitterEpoch);
      yield* coordinator.appendEvent({
        eventId: FactoryEventId.make(`scheduler:${input.requestId}:${sourceSeq}`),
        requestId: input.requestId,
        runId: input.runId,
        stepId: input.stepId,
        attemptId: null,
        turnEpoch: null,
        leaseFence: null,
        emitterId,
        emitterEpoch,
        sourceSeq,
        observedAt: input.observedAt,
        replayed: false,
        kind: input.kind,
        label: boundedLabel(input.label),
        payload: input.payload,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.fleet.scheduler.coordinator-event-failed", {
          requestId: input.requestId,
          kind: input.kind,
          cause,
        }),
      ),
    );
  });

  const syncAllWorkers = Effect.fn("FleetScheduler.syncAllWorkers")(function* () {
    const workers = yield* registry.listWorkers().pipe(
      Effect.mapError(
        (err) =>
          new SchedulerPortError({
            reason: "worker_unavailable",
            message: `Failed to list workers from registry: ${err.message}`,
          }),
      ),
    );
    yield* slotPools.syncWorkerSlots(workers);
    return workers;
  });

  const requestSlot: SchedulerPort["Service"]["requestSlot"] = Effect.fn(
    "FleetScheduler.requestSlot",
  )(function* (input) {
    const allWorkers = yield* syncAllWorkers();
    const atMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const workersById = new Map<WorkerId, WorkerDescriptor>(
      allWorkers.map((worker) => [worker.workerId, worker]),
    );

    // Zero forced fallback: ONLY active, live workers matching project allowlist, isolation mode, and ALL required capabilities qualify.
    let matchingWorkers = allWorkers.filter((worker) =>
      workerMatchesRequirements(
        worker,
        input.projectId,
        input.requiredCapabilities,
        input.requiredIsolationMode,
        options.workerLivenessTimeoutMs === undefined
          ? undefined
          : {
              atMs,
              timeoutMs: options.workerLivenessTimeoutMs,
              ...(options.requireCheckInForLiveness === undefined
                ? {}
                : { requireCheckIn: options.requireCheckInForLiveness }),
            },
      ),
    );
    const harnessPolicy = Option.orElse(
      yield* Effect.serviceOption(HarnessCapabilityPolicyPort),
      () => constructedHarnessPolicy,
    );
    if (Option.isSome(harnessPolicy)) {
      if (
        input.harnessFamily === undefined &&
        (input.agentRole !== undefined || input.harnessName !== undefined)
      ) {
        return yield* new SchedulerPortError({
          reason: "invalid_input",
          message:
            "harnessFamily is required when agentRole or harnessName is supplied while HarnessCapabilityPolicyPort is active.",
        });
      }
      if (input.harnessFamily !== undefined) {
        const role = input.agentRole ?? "builder";
        const interactiveRequired = input.requiredPool === "interactive";
        const harnessFamily = input.harnessFamily;
        const eligibleWorkers: Array<WorkerDescriptor> = [];
        for (const worker of matchingWorkers) {
          const check = yield* harnessPolicy.value
            .assertEligibleForRole({
              family: harnessFamily,
              os: worker.os,
              role,
              interactiveRequired,
              ...(input.harnessName === undefined ? {} : { harnessName: input.harnessName }),
            })
            .pipe(
              Effect.map((result) => ({ _tag: "Ok" as const, result })),
              Effect.catch((error) => Effect.succeed({ _tag: "Err" as const, error })),
            );
          if (check._tag === "Ok" && check.result.eligible) {
            eligibleWorkers.push(worker);
          } else if (
            check._tag === "Err" &&
            check.error.reason === "noninteractive_builder_forbidden"
          ) {
            return yield* new SchedulerPortError({
              reason: "capability_mismatch",
              message: check.error.message,
            });
          }
        }
        matchingWorkers = eligibleWorkers;
      }
    }
    const matchingWorkerIds = matchingWorkers.map((worker) => worker.workerId);
    const matchingWorkerIdSet = new Set<WorkerId>(matchingWorkerIds);

    // Execute idempotency check, slot claim, queue update, and placement recording atomically in ONE transaction.
    type TxOutcome =
      | {
          readonly _tag: "Assigned";
          readonly slot: SlotRecord;
          readonly workerId: WorkerId;
          readonly reassignmentReason: AffinityReassignmentReason | null;
          readonly reassignmentMessage: string | null;
          readonly closedWaitId: FactoryWaitId | null;
        }
      | {
          readonly _tag: "Queued";
          readonly queueState: SchedulerQueueState;
          readonly waitId: FactoryWaitId;
          readonly shouldEmitWaitOpened: boolean;
        };

    const txOutcome: TxOutcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // Idempotent per (requestId, runId, stepId): return existing occupied slot without claiming a second slot.
          const existingForRunStep = yield* slotPools.findActiveSlotForRunStep(
            input.runId,
            input.stepId,
            input.requestId,
          );
          if (
            Option.isSome(existingForRunStep) &&
            existingForRunStep.value.poolKind === input.requiredPool &&
            existingForRunStep.value.occupiedByProjectId === input.projectId
          ) {
            return {
              _tag: "Assigned" as const,
              slot: existingForRunStep.value,
              workerId: existingForRunStep.value.workerId,
              reassignmentReason: null,
              reassignmentMessage: null,
              closedWaitId: null,
            };
          }

          // Determine sticky vs explicit preferred worker.
          const storedAffinityOpt = yield* affinity.getPreferredWorker(input.requestId);
          const storedPreferredWorkerId = Option.isSome(storedAffinityOpt)
            ? storedAffinityOpt.value.preferredWorkerId
            : null;
          const explicitPreferred =
            input.preferredWorkerId !== undefined && input.preferredWorkerId !== null
              ? input.preferredWorkerId
              : null;
          const preferredWorkerId = explicitPreferred ?? storedPreferredWorkerId;

          // Check existing queue row (tracks grace window elapsed time and open coordinator waitId).
          const [existingQueueRow] = yield* sql<QueueRow>`
            SELECT request_id, project_id, required_pool, required_capabilities_json,
                   waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id
            FROM factory_scheduler_queue
            WHERE request_id = ${input.requestId}
          `.pipe(Effect.mapError(storeError));

          let chosenSlotOpt: Option.Option<SlotRecord> = Option.none();
          let reassignmentReason: AffinityReassignmentReason | null = null;
          let reassignmentMessage: string | null = null;
          let movedFromWorkerId: WorkerId | null = null;
          let waitingForPreferredWithinGrace = false;

          // N-4: Evict expired abandoned queue rows before FIFO evaluation so a single abandoned
          // waiter can never block later requests for the pool forever.
          const staleQueueTtlMs = options?.staleQueueTtlMs ?? DEFAULT_STALE_QUEUE_TTL_MS;
          if (Number.isFinite(staleQueueTtlMs) && staleQueueTtlMs > 0) {
            const staleCutoffMs = atMs - Math.trunc(staleQueueTtlMs);
            yield* sql`
              DELETE FROM factory_scheduler_queue
              WHERE required_pool = ${input.requiredPool}
                AND request_id != ${input.requestId}
                AND enqueued_at_ms <= ${staleCutoffMs}
            `.pipe(Effect.mapError(storeError));
          }

          // R2-S2-12: Enforce FIFO queue ordering so later requests cannot jump ahead of earlier
          // queued requests waiting for the same matching pool/workers.
          const myEnqueuedAtMs = existingQueueRow?.enqueued_at_ms ?? atMs;
          const earlierQueueRows = yield* sql<QueueRow>`
            SELECT request_id, project_id, required_pool, required_capabilities_json,
                   waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id
            FROM factory_scheduler_queue
            WHERE required_pool = ${input.requiredPool}
              AND request_id != ${input.requestId}
              AND (
                enqueued_at_ms < ${myEnqueuedAtMs}
                OR (enqueued_at_ms = ${myEnqueuedAtMs} AND request_id < ${input.requestId})
              )
            ORDER BY enqueued_at_ms ASC, request_id ASC
          `.pipe(Effect.mapError(storeError));

          let fifoBlocked = false;
          if (earlierQueueRows.length > 0 && matchingWorkers.length > 0) {
            const matchingPoolSlots = (yield* slotPools.listSlots({
              poolKind: input.requiredPool,
            })).filter((slot) => matchingWorkerIdSet.has(slot.workerId));
            const freeMatchingSlots = matchingPoolSlots.filter(
              (slot) => slot.occupiedByRequestId === null,
            );
            const freeWorkerIds = new Set(freeMatchingSlots.map((slot) => slot.workerId));
            const freeMatchingWorkers = matchingWorkers.filter((worker) =>
              freeWorkerIds.has(worker.workerId),
            );
            let competingEarlierCount = 0;
            for (const earlier of earlierQueueRows) {
              const earlierCaps = decodeCapabilitiesJson(earlier.required_capabilities_json);
              const earlierProjectId = ProjectId.make(earlier.project_id);
              const earlierCanUseFreeWorker = freeMatchingWorkers.some((worker) =>
                workerMatchesRequirements(worker, earlierProjectId, earlierCaps),
              );
              if (earlierCanUseFreeWorker) {
                competingEarlierCount += 1;
              }
            }
            if (freeMatchingSlots.length <= competingEarlierCount && competingEarlierCount > 0) {
              fifoBlocked = true;
            }
          }

          if (fifoBlocked) {
            // Preserve strict FIFO ordering: remain queued behind earlier waiters.
          } else if (preferredWorkerId !== null) {
            // 1. Try preferred worker first if it still qualifies.
            if (matchingWorkerIdSet.has(preferredWorkerId)) {
              chosenSlotOpt = yield* slotPools.claimFirstAvailableSlot({
                candidateWorkerIds: [preferredWorkerId],
                requiredPool: input.requiredPool,
                requestId: input.requestId,
                runId: input.runId,
                stepId: input.stepId,
                projectId: input.projectId,
                assignedAtMs: atMs,
              });

              if (
                Option.isSome(chosenSlotOpt) &&
                explicitPreferred !== null &&
                storedPreferredWorkerId !== null &&
                explicitPreferred !== storedPreferredWorkerId
              ) {
                const decision = affinity.evaluateReassignment({
                  preferredWorkerId: storedPreferredWorkerId,
                  preferredWorker: workersById.get(storedPreferredWorkerId),
                  targetWorkerId: explicitPreferred,
                  projectId: input.projectId,
                  requiredCapabilities: input.requiredCapabilities,
                  explicitReason: "operator_override",
                });
                reassignmentReason = decision.reason;
                reassignmentMessage = decision.message;
                movedFromWorkerId = storedPreferredWorkerId;
              }
            }

            // 2. Preferred worker had no available matching slot -> check grace window before moving if still healthy.
            if (Option.isNone(chosenSlotOpt)) {
              const preferredIsHealthyAndCapable = matchingWorkerIdSet.has(preferredWorkerId);
              const graceWindowMs = input.graceWindowMs ?? 0;
              const elapsedMs =
                existingQueueRow === undefined
                  ? 0
                  : Math.max(0, atMs - existingQueueRow.enqueued_at_ms);

              if (preferredIsHealthyAndCapable && graceWindowMs > 0 && elapsedMs < graceWindowMs) {
                waitingForPreferredWithinGrace = true;
              } else {
                const alternateWorkerIds = matchingWorkerIds.filter(
                  (id) => id !== preferredWorkerId,
                );
                const alternateOpt = yield* slotPools.claimFirstAvailableSlot({
                  candidateWorkerIds: alternateWorkerIds,
                  requiredPool: input.requiredPool,
                  requestId: input.requestId,
                  runId: input.runId,
                  stepId: input.stepId,
                  projectId: input.projectId,
                  assignedAtMs: atMs,
                });
                if (Option.isSome(alternateOpt)) {
                  chosenSlotOpt = alternateOpt;
                  const decision = affinity.evaluateReassignment({
                    preferredWorkerId,
                    preferredWorker: workersById.get(preferredWorkerId),
                    targetWorkerId: alternateOpt.value.workerId,
                    projectId: input.projectId,
                    requiredCapabilities: input.requiredCapabilities,
                  });
                  reassignmentReason = decision.reason;
                  reassignmentMessage = decision.message;
                  movedFromWorkerId = preferredWorkerId;
                }
              }
            }
          } else {
            // No preferred worker yet -> claim first available matching slot in requiredPool.
            chosenSlotOpt = yield* slotPools.claimFirstAvailableSlot({
              candidateWorkerIds: matchingWorkerIds,
              requiredPool: input.requiredPool,
              requestId: input.requestId,
              runId: input.runId,
              stepId: input.stepId,
              projectId: input.projectId,
              assignedAtMs: atMs,
            });
          }

          // No slot claimed -> persist queue wait.
          if (Option.isNone(chosenSlotOpt)) {
            const matchingPoolSlots = (yield* slotPools.listSlots({
              poolKind: input.requiredPool,
            })).filter((slot) => matchingWorkerIdSet.has(slot.workerId));
            const totalMatchingSlots = matchingPoolSlots.length;
            const occupiedCount = matchingPoolSlots.filter(
              (slot) => slot.occupiedByRequestId !== null,
            ).length;

            const waitingReason = buildSchedulerWaitingReason({
              requiredPool: input.requiredPool,
              requiredCapabilities: input.requiredCapabilities,
              occupiedCount,
              totalMatchingSlots,
              waitingForPreferredWorkerId: waitingForPreferredWithinGrace
                ? preferredWorkerId
                : null,
            });

            const enqueuedAtMs = existingQueueRow?.enqueued_at_ms ?? atMs;
            const waitId =
              existingQueueRow?.wait_id !== undefined && existingQueueRow.wait_id !== null
                ? FactoryWaitId.make(existingQueueRow.wait_id)
                : FactoryWaitId.make(`scheduler:wait:${input.requestId}:${enqueuedAtMs}`);

            const capabilitiesJson = encodeCapabilitiesJson([...input.requiredCapabilities]);
            yield* sql`
              INSERT INTO factory_scheduler_queue (
                request_id, project_id, required_pool, required_capabilities_json,
                waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id
              ) VALUES (
                ${input.requestId},
                ${input.projectId},
                ${input.requiredPool},
                ${capabilitiesJson},
                ${waitingReason},
                ${occupiedCount},
                ${totalMatchingSlots},
                ${enqueuedAtMs},
                ${waitId}
              )
              ON CONFLICT (request_id) DO UPDATE SET
                project_id = excluded.project_id,
                required_pool = excluded.required_pool,
                required_capabilities_json = excluded.required_capabilities_json,
                waiting_reason = excluded.waiting_reason,
                occupied_count = excluded.occupied_count,
                total_matching_slots = excluded.total_matching_slots
            `.pipe(Effect.mapError(storeError));

            const queueState: SchedulerQueueState = {
              requestId: input.requestId,
              projectId: input.projectId,
              requiredPool: input.requiredPool,
              requiredCapabilities: [...input.requiredCapabilities],
              waitingReason,
              occupiedCount,
              totalMatchingSlots,
              enqueuedAtMs,
            };
            return {
              _tag: "Queued" as const,
              queueState,
              waitId,
              shouldEmitWaitOpened:
                existingQueueRow === undefined || existingQueueRow.waiting_reason !== waitingReason,
            };
          }

          // Slot claimed -> remove any queue wait & record placement atomically in the same transaction.
          const assignedSlot = chosenSlotOpt.value;
          let closedWaitId: FactoryWaitId | null = null;
          if (existingQueueRow !== undefined) {
            yield* sql`
              DELETE FROM factory_scheduler_queue WHERE request_id = ${input.requestId}
            `.pipe(Effect.mapError(storeError));
            if (existingQueueRow.wait_id !== null) {
              closedWaitId = FactoryWaitId.make(existingQueueRow.wait_id);
            }
          }

          yield* affinity.recordPlacement({
            requestId: input.requestId,
            projectId: input.projectId,
            workerId: assignedSlot.workerId,
            slotId: assignedSlot.slotId,
            poolKind: assignedSlot.poolKind,
            fromWorkerId: movedFromWorkerId,
            reassignmentReason,
            reasonText: reassignmentMessage,
            recordedAtMs: atMs,
          });

          return {
            _tag: "Assigned" as const,
            slot: assignedSlot,
            workerId: assignedSlot.workerId,
            reassignmentReason,
            reassignmentMessage,
            closedWaitId,
          };
        }),
      )
      .pipe(
        Effect.catchIf(
          (err): err is Exclude<typeof err, SchedulerPortError> => !isSchedulerPortError(err),
          (cause) => Effect.fail(storeError(cause)),
        ),
      );

    if (txOutcome._tag === "Queued") {
      if (txOutcome.shouldEmitWaitOpened) {
        yield* emitCoordinatorEvent({
          requestId: input.requestId,
          runId: input.runId,
          stepId: input.stepId,
          observedAt: atMs,
          kind: "wait_opened",
          label: txOutcome.queueState.waitingReason,
          payload: {
            type: "wait_opened",
            waitId: txOutcome.waitId,
            waitClass: "scheduler_slot",
            unblocker: boundedLabel(txOutcome.queueState.waitingReason),
            warnMs: SCHEDULER_WAIT_WARN_MS,
            deadlineMs: null,
          },
        });
      }
      return { _tag: "Queued", queueState: txOutcome.queueState } satisfies RequestSlotResult;
    }

    if (txOutcome.closedWaitId !== null) {
      yield* emitCoordinatorEvent({
        requestId: input.requestId,
        runId: input.runId,
        stepId: input.stepId,
        observedAt: atMs,
        kind: "wait_closed",
        label: `Assigned ${txOutcome.slot.poolKind} slot on ${txOutcome.slot.workerId}`,
        payload: {
          type: "wait_closed",
          waitId: txOutcome.closedWaitId,
          outcome: "completed",
        },
      });
    }

    if (txOutcome.reassignmentReason !== null && txOutcome.reassignmentMessage !== null) {
      yield* emitCoordinatorEvent({
        requestId: input.requestId,
        runId: input.runId,
        stepId: input.stepId,
        observedAt: atMs,
        kind: "action",
        label: txOutcome.reassignmentMessage,
        payload: {
          type: "action",
          itemKind: TrimmedNonEmptyString.make("host_reassignment"),
        },
      });
    }

    return {
      _tag: "Assigned",
      slot: txOutcome.slot,
      workerId: txOutcome.workerId,
      reassignmentReason: txOutcome.reassignmentReason,
      reassignmentMessage: txOutcome.reassignmentMessage,
    } satisfies RequestSlotResult;
  });

  const releaseSlot: SchedulerPort["Service"]["releaseSlot"] = Effect.fn(
    "FleetScheduler.releaseSlot",
  )(function* (slotId, expectedRunIdOrNowMs, nowMs) {
    yield* syncAllWorkers();
    return yield* slotPools.releaseSlot(slotId, expectedRunIdOrNowMs, nowMs);
  });

  const transferSlot: SchedulerPort["Service"]["transferSlot"] = Effect.fn(
    "FleetScheduler.transferSlot",
  )(function* (input) {
    yield* syncAllWorkers();
    return yield* slotPools.transferSlot(input);
  });

  const getQueueState: SchedulerPort["Service"]["getQueueState"] = Effect.fn(
    "FleetScheduler.getQueueState",
  )(function* (filter) {
    const rows =
      filter?.projectId !== undefined
        ? yield* sql<QueueRow>`
              SELECT request_id, project_id, required_pool, required_capabilities_json,
                     waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id
              FROM factory_scheduler_queue
              WHERE project_id = ${filter.projectId}
              ORDER BY enqueued_at_ms ASC, request_id ASC
            `
        : yield* sql<QueueRow>`
              SELECT request_id, project_id, required_pool, required_capabilities_json,
                     waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id
              FROM factory_scheduler_queue
              ORDER BY enqueued_at_ms ASC, request_id ASC
            `;

    return rows.map(queueStateOfRow);
  }, Effect.mapError(storeError));

  const listSlots: SchedulerPort["Service"]["listSlots"] = Effect.fn("FleetScheduler.listSlots")(
    function* (filter) {
      yield* syncAllWorkers();
      return yield* slotPools.listSlots(filter);
    },
  );

  const recordPlacement: SchedulerPort["Service"]["recordPlacement"] = Effect.fn(
    "FleetScheduler.recordPlacement",
  )(function* (input) {
    const entry = yield* affinity.recordPlacement(input);
    if (entry.reassignmentReason !== null && entry.reasonText !== null) {
      yield* emitCoordinatorEvent({
        requestId: input.requestId,
        runId: null,
        stepId: null,
        observedAt: entry.recordedAtMs,
        kind: "action",
        label: entry.reasonText,
        payload: {
          type: "action",
          itemKind: TrimmedNonEmptyString.make("host_reassignment"),
        },
      });
    }
    return entry;
  });

  const getRequestPlacement: SchedulerPort["Service"]["getRequestPlacement"] = Effect.fn(
    "FleetScheduler.getRequestPlacement",
  )(function* (requestId) {
    const [queueRow] = yield* sql<QueueRow>`
      SELECT request_id, project_id, required_pool, required_capabilities_json,
             waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id
      FROM factory_scheduler_queue
      WHERE request_id = ${requestId}
    `.pipe(Effect.mapError(storeError));

    const affinityOpt = yield* affinity.getPreferredWorker(requestId);
    const historyResult = yield* affinity.getPlacementHistory(requestId);
    const activeSlotOpt = yield* slotPools.findActiveSlotForRequest(requestId);

    const projectId =
      (Option.isSome(affinityOpt) ? affinityOpt.value.projectId : null) ??
      historyResult.projectId ??
      (queueRow === undefined ? null : ProjectId.make(queueRow.project_id)) ??
      (Option.isSome(activeSlotOpt) ? activeSlotOpt.value.occupiedByProjectId : null);

    if (projectId === null) return Option.none();

    const lastMove = [...historyResult.entries]
      .reverse()
      .find((entry) => entry.reassignmentReason !== null);

    const view: RequestPlacementView = {
      requestId,
      projectId,
      preferredWorkerId: Option.isSome(affinityOpt) ? affinityOpt.value.preferredWorkerId : null,
      activeWorkerId: Option.isSome(activeSlotOpt) ? activeSlotOpt.value.workerId : null,
      activeSlotId: Option.isSome(activeSlotOpt) ? activeSlotOpt.value.slotId : null,
      activePoolKind: Option.isSome(activeSlotOpt) ? activeSlotOpt.value.poolKind : null,
      lastReassignmentReason: lastMove?.reassignmentReason ?? null,
      lastReassignmentMessage: lastMove?.reasonText ?? null,
      queueWait: queueRow === undefined ? null : queueStateOfRow(queueRow),
      history: [...historyResult.entries],
    };

    return Option.some(view);
  });

  return SchedulerPort.of({
    requestSlot,
    releaseSlot,
    transferSlot,
    getQueueState,
    listSlots,
    recordPlacement,
    getRequestPlacement,
  });
});

/** Provides `SchedulerPort` with custom options (`workerLivenessTimeoutMs`, etc.). */
const layerWith = (options?: FleetSchedulerOptions) => Layer.effect(SchedulerPort, make(options));

/** Provides `SchedulerPort` given `SqlClient`, `WorkerRegistryPort`, `SlotPoolManager`, and `AffinityPolicy`. */
export const layer = layerWith();

/** Self-contained live layer with custom options providing `SchedulerPort`, `SlotPoolManager`, and `AffinityPolicy`. */
const liveLayerWith = (options?: FleetSchedulerOptions) =>
  layerWith(options).pipe(
    Layer.provideMerge(Layer.mergeAll(SlotPoolManager.layer, AffinityPolicy.layer)),
  );

/** Self-contained live layer providing `SchedulerPort`, `SlotPoolManager`, and `AffinityPolicy` for C1 Wave 2 wiring. */
export const liveLayer = liveLayerWith();
