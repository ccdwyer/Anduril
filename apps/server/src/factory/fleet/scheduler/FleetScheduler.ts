import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryWaitId,
  type FactoryEventInput,
} from "@t3tools/contracts/factory";
import {
  FLEET_CHECK_IN_TIMEOUT_MS,
  WorkerCapability,
  WorkerId,
  WorkerOs,
  type AffinityReassignmentReason,
  type RequestPlacementView,
  type SchedulerQueueState,
  type SlotPoolKind,
  type WorkerDescriptor,
  type WorkerIsolationMode,
} from "@t3tools/contracts/factoryFleet";
import { FACTORY_COORDINATOR_EMITTER_PREFIX } from "@t3tools/shared/factoryActivity";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import * as FactoryCoordinator from "../../FactoryCoordinator.ts";
import {
  SchedulerPort,
  SchedulerPortError,
  type RequestSlotResult,
  type SlotRecord,
} from "./SchedulerPort.ts";
import { WorkerRegistryPort, workerMatchesRequirements } from "../registry/WorkerRegistryPort.ts";
import { activeClaimsByWorker } from "../../distributed/JobStore.ts";
import { queueClient } from "../../distributed/QueueClient.ts";
import { HarnessCapabilityPolicyPort } from "../../providers/HarnessCapabilityPolicyPort.ts";
import * as AffinityPolicy from "./AffinityPolicy.ts";
import * as SlotPoolManager from "./SlotPoolManager.ts";

const capabilitiesJsonSchema = Schema.fromJsonString(Schema.Array(WorkerCapability));
const encodeCapabilitiesJson = Schema.encodeSync(capabilitiesJsonSchema);
const decodeCapabilitiesJson = Schema.decodeSync(capabilitiesJsonSchema);
const platformsJsonSchema = Schema.fromJsonString(Schema.Array(WorkerOs));
const encodePlatformsJson = Schema.encodeSync(platformsJsonSchema);
const decodePlatformsJson = Schema.decodeSync(platformsJsonSchema);

const MAX_EVENT_LABEL = 160;
const SCHEDULER_WAIT_WARN_MS = 60_000;

const boundedLabel = (text: string): string =>
  text.length <= MAX_EVENT_LABEL ? text : `${text.slice(0, MAX_EVENT_LABEL - 1)}…`;

interface QueueRow {
  readonly run_id: string | null;
  readonly step_id: string | null;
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
  ...(row.run_id === null ? {} : { runId: FactoryRunId.make(row.run_id) }),
  ...(row.step_id === null ? {} : { stepId: FactoryStepId.make(row.step_id) }),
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
  /** Defaults to the same check-in window used by the fleet panel. */
  readonly workerLivenessTimeoutMs?: number;
  /** Require a first check-in before placing work (default: true). */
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
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const atMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
          let prunedQueueCount = 0;
          const tables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master
            WHERE type = 'table'
              AND name IN ('factory_fleet_leases', 'factory_scheduler_slots', 'factory_fleet_workers', 'factory_scheduler_queue')
          `;
          const tableSet = new Set(tables.map((t) => t.name));

          const reapedLeaseIds: Array<string> = [];
          const releasedSlotIds: Array<string> = [];

          if (tableSet.has("factory_fleet_leases") && tableSet.has("factory_fleet_workers")) {
            const lost = yield* sql<{ readonly lease_id: string }>`
              UPDATE factory_fleet_leases SET active = 0, revoked_at_ms = ${atMs}
              WHERE active = 1 AND worker_id IN (
                SELECT worker_id FROM factory_fleet_workers WHERE status IN ('offline','revoked')
              )
              RETURNING lease_id
            `;
            for (const row of lost) reapedLeaseIds.push(row.lease_id);
          }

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
                    occupied_lease_id = NULL,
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

            // A retry can reuse the same slot and step within one clock tick.
            if (tableSet.has("factory_fleet_leases")) {
              const orphanedSlots = yield* sql<{ readonly slot_id: string }>`
                UPDATE factory_scheduler_slots
                SET occupied_by_request_id = NULL,
                    occupied_by_run_id = NULL,
                    occupied_by_step_id = NULL,
                    occupied_by_project_id = NULL,
                    occupied_lease_id = NULL,
                    assigned_at_ms = NULL
                WHERE occupied_by_request_id IS NOT NULL
                  AND occupied_lease_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM factory_fleet_leases active_l
                    WHERE active_l.lease_id = factory_scheduler_slots.occupied_lease_id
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
            const coordinator = yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator);
            prunedQueueCount = yield* pruneQueue(
              sql,
              coordinatorEmitter(coordinator),
              sql`COALESCE(last_polled_at_ms, enqueued_at_ms) <= ${cutoffMs}`,
              atMs,
            );
          }

          return {
            prunedQueueCount,
            reapedLeaseCount: reapedLeaseIds.length,
            releasedSlotCount: releasedSlotIds.length,
            reapedLeaseIds,
            releasedSlotIds,
          };
        }),
      )
      .pipe(Effect.mapError(storeError));
  },
);

type QueuedRequirements = Pick<
  QueueRow,
  "project_id" | "required_pool" | "required_capabilities_json"
> & {
  readonly required_isolation_mode: WorkerIsolationMode | null;
  readonly eligible_platforms_json: string | null;
};

const matchesQueuedRequirements = (row: QueuedRequirements) => {
  const caps = decodeCapabilitiesJson(row.required_capabilities_json);
  const platforms =
    row.eligible_platforms_json === null ? null : decodePlatformsJson(row.eligible_platforms_json);
  const project = ProjectId.make(row.project_id);
  return (worker: WorkerDescriptor) =>
    (platforms === null || platforms.includes(worker.os)) &&
    workerMatchesRequirements(
      worker,
      project,
      row.required_pool,
      caps,
      row.required_isolation_mode ?? undefined,
    );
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

const coordinatorEmitter = (
  coordinatorOpt: Option.Option<FactoryCoordinator.FactoryCoordinatorShape>,
) =>
  Effect.fn("FleetScheduler.emitCoordinatorEvent")(function* (input: {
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
    const append = Effect.gen(function* () {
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
    });
    // Idempotent polls skip publication, so commit admission and completion with their queue edits.
    if (input.kind === "wait_opened" || input.kind === "wait_closed") {
      return yield* append.pipe(Effect.mapError(storeError));
    }
    yield* append.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.fleet.scheduler.coordinator-event-failed", {
          requestId: input.requestId,
          kind: input.kind,
          cause,
        }),
      ),
    );
  });

type PrunedWait = Pick<QueueRow, "request_id" | "wait_id" | "run_id" | "step_id">;

const cancelWait = Effect.fn("FleetScheduler.cancelWait")(function* (
  emit: ReturnType<typeof coordinatorEmitter>,
  row: PrunedWait,
  observedAt: number,
) {
  if (row.wait_id === null) return;
  yield* emit({
    requestId: FactoryRequestId.make(row.request_id),
    runId: row.run_id === null ? null : FactoryRunId.make(row.run_id),
    stepId: row.step_id === null ? null : FactoryStepId.make(row.step_id),
    observedAt,
    kind: "wait_closed",
    label: "Cancelled",
    payload: {
      type: "wait_closed",
      waitId: FactoryWaitId.make(row.wait_id),
      outcome: "cancelled",
    },
  });
});

const pruneQueue = Effect.fn("FleetScheduler.pruneQueue")(function* (
  sql: SqlClient.SqlClient,
  emit: ReturnType<typeof coordinatorEmitter>,
  stale: Statement.Fragment,
  atMs: number,
) {
  const rows = yield* sql<PrunedWait>`
    SELECT request_id, wait_id, run_id, step_id FROM factory_scheduler_queue WHERE ${stale}`;
  let removed = 0;
  for (const row of rows) {
    // Keep a failed cancellation for the next sweep without rolling back other workers' cleanup.
    if (row.wait_id !== null) {
      const closed = yield* Effect.result(sql.withTransaction(cancelWait(emit, row, atMs)));
      if (closed._tag === "Failure") {
        yield* Effect.logWarning("factory.fleet.scheduler.wait-cancellation-failed", {
          requestId: row.request_id,
          cause: closed.failure,
        });
        continue;
      }
    }
    yield* sql`DELETE FROM factory_scheduler_queue
      WHERE request_id = ${row.request_id} AND step_id IS ${row.step_id}`;
    removed++;
  }
  return removed;
});

const make = Effect.fn("FleetScheduler.make")(function* (options: FleetSchedulerOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const registry = yield* WorkerRegistryPort;
  const queue = yield* queueClient;
  const slotPools = yield* SlotPoolManager.SlotPoolManager;
  const affinity = yield* AffinityPolicy.AffinityPolicy;
  const coordinatorOpt = yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator);
  const constructedHarnessPolicy = yield* Effect.serviceOption(HarnessCapabilityPolicyPort);

  const emitCoordinatorEvent = coordinatorEmitter(coordinatorOpt);
  const closeAssignedWait = Effect.fn("FleetScheduler.closeAssignedWait")(function* (
    slot: SlotRecord,
    waitId: FactoryWaitId,
    observedAt: number,
  ) {
    if (slot.occupiedByRequestId === null) return;
    yield* emitCoordinatorEvent({
      requestId: slot.occupiedByRequestId,
      runId: slot.occupiedByRunId,
      stepId: slot.occupiedByStepId,
      observedAt,
      kind: "wait_closed",
      label: `Assigned ${slot.poolKind} slot on ${slot.workerId}`,
      payload: { type: "wait_closed", waitId, outcome: "completed" },
    });
  });
  const timeoutMs = options.workerLivenessTimeoutMs ?? FLEET_CHECK_IN_TIMEOUT_MS;
  const readWorkers = Effect.fn("FleetScheduler.readWorkers")(function* (nowMs?: number) {
    const registered = yield* registry.listWorkers().pipe(
      Effect.mapError(
        (err) =>
          new SchedulerPortError({
            reason: "worker_unavailable",
            message: `Failed to list workers from registry: ${err.message}`,
          }),
      ),
    );
    const atMs = nowMs ?? (yield* Clock.currentTimeMillis);
    // Derive health without persisting offline status. A check-in can restore capacity
    // without undoing an operator drain or revocation, or fencing an occupied slot.
    return registered.map((worker): WorkerDescriptor => {
      if (worker.status !== "active" || timeoutMs <= 0) return worker;
      const last = worker.lastCheckInAtMs;
      const stale =
        last === null
          ? (options.requireCheckInForLiveness ?? true)
          : last > atMs || atMs - last > timeoutMs;
      return stale ? { ...worker, status: "offline" } : worker;
    });
  });

  const syncAllWorkers = Effect.fn("FleetScheduler.syncAllWorkers")(function* (nowMs?: number) {
    const workers = yield* readWorkers(nowMs);
    yield* slotPools.syncWorkerSlots(workers, nowMs);
    return workers;
  });

  const checkStepLease = Effect.fn("FleetScheduler.checkStepLease")(function* (
    requestId: FactoryRequestId,
    stepId: FactoryStepId,
    atMs: number,
    source?: SlotRecord,
  ) {
    const [leases] =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_fleet_leases'`;
    if (!leases) return;
    const [held] = yield* sql<{ slot_id: string; worker_id: string }>`
      SELECT slot_id, worker_id FROM factory_fleet_leases
      WHERE request_id = ${requestId} AND step_id = ${stepId}
        AND active = 1 AND revoked_at_ms IS NULL AND released_at_ms IS NULL
        AND expires_at_ms > ${atMs}`;
    if (held && (held.slot_id !== source?.slotId || held.worker_id !== source.workerId)) {
      return yield* new SchedulerPortError({
        reason: "slot_unavailable",
        message: "Release or transfer the previous run's placement before retrying this step.",
      });
    }
  });

  const requestSlot: SchedulerPort["Service"]["requestSlot"] = Effect.fn(
    "FleetScheduler.requestSlot",
  )(function* (input) {
    const matches = (worker: WorkerDescriptor) =>
      workerMatchesRequirements(
        worker,
        input.projectId,
        input.requiredPool,
        input.requiredCapabilities,
        input.requiredIsolationMode,
      );
    let eligiblePlatforms: Set<WorkerDescriptor["os"]> | undefined;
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
        const candidates = (yield* readWorkers(input.nowMs)).filter(matches);
        eligiblePlatforms = new Set();
        for (const os of new Set(candidates.map((worker) => worker.os))) {
          const check = yield* harnessPolicy.value
            .assertEligibleForRole({
              family: harnessFamily,
              os,
              role,
              interactiveRequired,
              ...(input.harnessName === undefined ? {} : { harnessName: input.harnessName }),
            })
            .pipe(
              Effect.map((result) => ({ _tag: "Ok" as const, result })),
              Effect.catch((error) => Effect.succeed({ _tag: "Err" as const, error })),
            );
          if (check._tag === "Ok" && check.result.eligible) {
            eligiblePlatforms.add(os);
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
      }
    }
    // Execute idempotency check, slot claim, queue update, and placement recording atomically in ONE transaction.
    type TxOutcome =
      | {
          readonly _tag: "Assigned";
          readonly slot: SlotRecord;
          readonly workerId: WorkerId;
          readonly reassignmentReason: AffinityReassignmentReason | null;
          readonly reassignmentMessage: string | null;
        }
      | {
          readonly _tag: "Queued";
          readonly queueState: SchedulerQueueState;
        };

    const txOutcome: TxOutcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const eligibleWorker = (worker: WorkerDescriptor) =>
            matches(worker) &&
            (eligiblePlatforms === undefined || eligiblePlatforms.has(worker.os));

          // Lease fences are scoped to a request and step across all runs.
          const existing = yield* slotPools.findActiveSlotForRequestStep(
            input.requestId,
            input.stepId,
          );
          if (Option.isSome(existing)) {
            const held = existing.value;
            if (held.occupiedByRunId !== input.runId) {
              return yield* new SchedulerPortError({
                reason: "slot_unavailable",
                slotId: held.slotId,
                message:
                  "Release or transfer the previous run's placement before retrying this step.",
              });
            }
            if (
              held.poolKind !== input.requiredPool ||
              held.occupiedByProjectId !== input.projectId
            ) {
              return yield* new SchedulerPortError({
                reason: "invalid_input",
                message: "Release the existing placement before changing project or pool.",
              });
            }
            const current = yield* readWorkers(input.nowMs);
            if (
              !current.some((worker) => worker.workerId === held.workerId && eligibleWorker(worker))
            ) {
              return yield* new SchedulerPortError({
                reason: "worker_unavailable",
                slotId: held.slotId,
                message:
                  "The assigned worker is no longer eligible. Reconcile the previous attempt before retrying.",
              });
            }
            return {
              _tag: "Assigned" as const,
              slot: held,
              workerId: held.workerId,
              reassignmentReason: null,
              reassignmentMessage: null,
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
          let [existingQueueRow] = yield* sql<
            QueueRow & {
              readonly queue_order: number;
              readonly last_polled_at_ms: number;
            }
          >`
            SELECT run_id, step_id, queue_order, COALESCE(last_polled_at_ms, enqueued_at_ms) AS last_polled_at_ms,
                   request_id, project_id, required_pool, required_capabilities_json,
                   waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id
            FROM factory_scheduler_queue
            WHERE request_id = ${input.requestId}
              AND (step_id = ${input.stepId} OR step_id IS NULL OR project_id <> ${input.projectId})
            ORDER BY (project_id <> ${input.projectId}) DESC LIMIT 1
          `.pipe(Effect.mapError(storeError));

          if (
            (Option.isSome(storedAffinityOpt) &&
              storedAffinityOpt.value.projectId !== input.projectId) ||
            (existingQueueRow !== undefined && existingQueueRow.project_id !== input.projectId)
          ) {
            return yield* new SchedulerPortError({
              reason: "invalid_input",
              message: "The request belongs to a different project.",
            });
          }

          // Before migration 6 each request had at most one, unidentified waiter.
          if (existingQueueRow?.step_id === null) {
            yield* sql`UPDATE factory_scheduler_queue SET step_id = ${input.stepId}, run_id = ${input.runId}
              WHERE request_id = ${input.requestId} AND step_id IS NULL`;
          }
          const thisStep = sql`(request_id = ${input.requestId} AND step_id IS ${input.stepId})`;

          let chosenSlotOpt: Option.Option<SlotRecord> = Option.none();
          let reassignmentReason: AffinityReassignmentReason | null = null;
          let reassignmentMessage: string | null = null;
          let movedFromWorkerId: WorkerId | null = null;
          let waitingForPreferredWithinGrace = false;

          // N-4: Evict expired abandoned queue rows before FIFO evaluation so a single abandoned
          // waiter can never block later requests for the pool forever.
          const sweepAt = input.nowMs ?? (yield* Clock.currentTimeMillis);
          const staleQueueTtlMs = options?.staleQueueTtlMs ?? DEFAULT_STALE_QUEUE_TTL_MS;
          let position = existingQueueRow;
          let liveQueue = sql`TRUE`;
          if (Number.isFinite(staleQueueTtlMs) && staleQueueTtlMs > 0) {
            const staleCutoffMs = sweepAt - Math.trunc(staleQueueTtlMs);
            // Preserve the coordinator wait, but renew neither FIFO priority nor elapsed grace.
            if (position && position.last_polled_at_ms <= staleCutoffMs) position = undefined;
            liveQueue = sql`COALESCE(last_polled_at_ms, enqueued_at_ms) > ${staleCutoffMs}`;
            yield* pruneQueue(
              sql,
              emitCoordinatorEvent,
              sql`required_pool = ${input.requiredPool} AND NOT ${thisStep} AND NOT (${liveQueue})`,
              sweepAt,
            ).pipe(Effect.mapError(storeError));
          }

          if (
            existingQueueRow &&
            existingQueueRow.run_id !== null &&
            existingQueueRow.run_id !== input.runId
          ) {
            if (position) {
              return yield* new SchedulerPortError({
                reason: "slot_unavailable",
                message: "The destination step is already queued for another run.",
              });
            }
            yield* sql`DELETE FROM factory_scheduler_queue WHERE ${thisStep}`;
            yield* cancelWait(emitCoordinatorEvent, existingQueueRow, sweepAt);
            existingQueueRow = undefined;
          }

          // Qualification and queue cleanup can both outlast a heartbeat. Read the roster
          // inside the claim transaction after cleanup, least specialized workers first.
          const allWorkers = (yield* syncAllWorkers(input.nowMs)).toSorted(
            (a, b) => a.capabilities.length - b.capabilities.length,
          );
          const atMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
          yield* checkStepLease(input.requestId, input.stepId, atMs);
          const workersById = new Map(allWorkers.map((worker) => [worker.workerId, worker]));
          const matchingWorkerIds = allWorkers
            .filter(eligibleWorker)
            .map((worker) => worker.workerId);
          const matchingWorkerIdSet = new Set(matchingWorkerIds);

          // R2-S2-12: Enforce FIFO queue ordering so later requests cannot jump ahead of earlier
          // queued requests waiting for the same matching pool/workers.
          const myEnqueuedAtMs = position?.enqueued_at_ms ?? atMs;
          const aheadAtSameTime = position ? sql`queue_order < ${position.queue_order}` : sql`TRUE`;
          const earlierQueueRows = yield* sql<
            QueuedRequirements & {
              readonly preferred_worker_id: WorkerId | null;
              readonly preferred_until_ms: number | null;
            }
          >`
            SELECT required_isolation_mode, eligible_platforms_json, project_id, required_pool, required_capabilities_json,
                   preferred_worker_id, preferred_until_ms
            FROM factory_scheduler_queue
            WHERE required_pool = ${input.requiredPool}
              AND NOT ${thisStep}
              AND ${liveQueue}
              AND (
                enqueued_at_ms < ${myEnqueuedAtMs}
                OR (enqueued_at_ms = ${myEnqueuedAtMs} AND ${aheadAtSameTime})
              )
            ORDER BY enqueued_at_ms ASC, queue_order ASC
          `.pipe(Effect.mapError(storeError));

          // Reserve concrete capacity. Counting waiters alone lets a flexible job take
          // the only simulator while a general-purpose slot sits idle.
          let availableIds = matchingWorkerIds;
          let fifoBlocked = false;
          let preferredReserved = false;
          if (earlierQueueRows.length > 0 && matchingWorkerIds.length > 0) {
            const free = new Map<WorkerId, number>();
            for (const slot of yield* slotPools.listSlots({ poolKind: input.requiredPool })) {
              if (slot.occupiedByRequestId === null) {
                free.set(slot.workerId, (free.get(slot.workerId) ?? 0) + 1);
              }
            }
            const hadCapacity = matchingWorkerIds.some((id) => free.has(id));
            const preferredWasFree =
              preferredWorkerId !== null &&
              matchingWorkerIdSet.has(preferredWorkerId) &&
              free.has(preferredWorkerId);
            for (const earlier of earlierQueueRows) {
              if (free.size === 0) break;
              const eligible = matchesQueuedRequirements(earlier);
              const preferred =
                earlier.preferred_worker_id !== null && (earlier.preferred_until_ms ?? 0) > atMs
                  ? workersById.get(earlier.preferred_worker_id)
                  : undefined;
              const reserved =
                preferred && eligible(preferred)
                  ? preferred
                  : allWorkers.find((worker) => free.has(worker.workerId) && eligible(worker));
              if (!reserved || !free.has(reserved.workerId)) continue;
              const remaining = (free.get(reserved.workerId) ?? 0) - 1;
              if (remaining === 0) free.delete(reserved.workerId);
              else free.set(reserved.workerId, remaining);
            }
            availableIds = matchingWorkerIds.filter((id) => free.has(id));
            preferredReserved = preferredWasFree && !free.has(preferredWorkerId);
            fifoBlocked = hadCapacity && availableIds.length === 0;
          }

          if (fifoBlocked) {
            // Preserve strict FIFO ordering: remain queued behind earlier waiters.
          } else if (preferredWorkerId !== null) {
            // 1. Try preferred worker first if it still qualifies.
            if (availableIds.includes(preferredWorkerId)) {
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
              const elapsedMs = Math.max(0, atMs - myEnqueuedAtMs);

              if (preferredIsHealthyAndCapable && graceWindowMs > 0 && elapsedMs < graceWindowMs) {
                waitingForPreferredWithinGrace = true;
              } else {
                const alternateWorkerIds = availableIds.filter((id) => id !== preferredWorkerId);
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
                  const preferredWorker = workersById.get(preferredWorkerId);
                  const decision = affinity.evaluateReassignment({
                    preferredWorkerId,
                    preferredWorker,
                    explicitReason:
                      preferredWorker?.status === "active" && !preferredIsHealthyAndCapable
                        ? "capability_mismatch"
                        : null,
                    targetWorkerId: alternateOpt.value.workerId,
                    projectId: input.projectId,
                    requiredCapabilities: input.requiredCapabilities,
                  });
                  reassignmentReason = decision.reason;
                  reassignmentMessage = preferredReserved
                    ? `Moved from ${preferredWorkerId} to ${alternateOpt.value.workerId} because earlier requests have priority on the preferred worker.`
                    : decision.message;
                  movedFromWorkerId = preferredWorkerId;
                }
              }
            }
          } else {
            // No preferred worker yet -> claim first available matching slot in requiredPool.
            chosenSlotOpt = yield* slotPools.claimFirstAvailableSlot({
              candidateWorkerIds: availableIds,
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
            const counts = yield* slotPools.getPoolOccupancy({
              workerIds: matchingWorkerIds,
              nowMs: atMs,
            });
            const totalMatchingSlots = counts[`${input.requiredPool}Total`];
            const occupiedCount = counts[`${input.requiredPool}Occupied`];

            const waitingReason = fifoBlocked
              ? TrimmedNonEmptyString.make("Waiting for earlier requests to claim matching slots.")
              : buildSchedulerWaitingReason({
                  requiredPool: input.requiredPool,
                  requiredCapabilities: input.requiredCapabilities,
                  occupiedCount,
                  totalMatchingSlots,
                  waitingForPreferredWorkerId: waitingForPreferredWithinGrace
                    ? preferredWorkerId
                    : null,
                });

            const enqueuedAtMs = myEnqueuedAtMs;
            const waitId =
              existingQueueRow?.wait_id !== undefined && existingQueueRow.wait_id !== null
                ? FactoryWaitId.make(existingQueueRow.wait_id)
                : FactoryWaitId.make(`scheduler:wait:${SecureRandom.uuidV4Unsafe()}`);

            const capabilitiesJson = encodeCapabilitiesJson([...input.requiredCapabilities]);
            yield* sql`
              INSERT INTO factory_scheduler_queue (
                request_id, project_id, required_pool, required_capabilities_json,
                waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id, last_polled_at_ms,
                required_isolation_mode, eligible_platforms_json, run_id, step_id,
                preferred_worker_id, preferred_until_ms, queue_order
              ) VALUES (
                ${input.requestId},
                ${input.projectId},
                ${input.requiredPool},
                ${capabilitiesJson},
                ${waitingReason},
                ${occupiedCount},
                ${totalMatchingSlots},
                ${enqueuedAtMs},
                ${waitId}, ${atMs}, ${input.requiredIsolationMode ?? null},
                ${eligiblePlatforms === undefined ? null : encodePlatformsJson([...eligiblePlatforms])},
                ${input.runId}, ${input.stepId},
                ${preferredWorkerId}, ${preferredWorkerId ? enqueuedAtMs + (input.graceWindowMs ?? 0) : null},
                (SELECT COALESCE(MAX(queue_order), 0) + 1 FROM factory_scheduler_queue)
              )
              ON CONFLICT (request_id, step_id) DO UPDATE SET
                run_id = excluded.run_id,
                wait_id = excluded.wait_id,
                queue_order = ${position?.queue_order ?? sql`excluded.queue_order`},
                enqueued_at_ms = excluded.enqueued_at_ms,
                last_polled_at_ms = excluded.last_polled_at_ms,
                required_isolation_mode = excluded.required_isolation_mode,
                eligible_platforms_json = excluded.eligible_platforms_json,
                preferred_worker_id = excluded.preferred_worker_id,
                preferred_until_ms = excluded.preferred_until_ms,
                project_id = excluded.project_id,
                required_pool = excluded.required_pool,
                required_capabilities_json = excluded.required_capabilities_json,
                waiting_reason = excluded.waiting_reason,
                occupied_count = excluded.occupied_count,
                total_matching_slots = excluded.total_matching_slots
            `.pipe(Effect.mapError(storeError));

            const queueState: SchedulerQueueState = {
              requestId: input.requestId,
              runId: input.runId,
              stepId: input.stepId,
              projectId: input.projectId,
              requiredPool: input.requiredPool,
              requiredCapabilities: [...input.requiredCapabilities],
              waitingReason,
              occupiedCount,
              totalMatchingSlots,
              enqueuedAtMs,
            };
            // The next poll can close this wait as soon as the queue row commits.
            if (!existingQueueRow?.wait_id || existingQueueRow.waiting_reason !== waitingReason) {
              yield* emitCoordinatorEvent({
                requestId: input.requestId,
                runId: input.runId,
                stepId: input.stepId,
                observedAt: atMs,
                kind: "wait_opened",
                label: waitingReason,
                payload: {
                  type: "wait_opened",
                  waitId,
                  waitClass: "scheduler_slot",
                  unblocker: boundedLabel(waitingReason),
                  warnMs: SCHEDULER_WAIT_WARN_MS,
                  deadlineMs: null,
                },
              });
            }
            return { _tag: "Queued" as const, queueState };
          }

          // Slot claimed -> remove any queue wait & record placement atomically in the same transaction.
          const assignedSlot = chosenSlotOpt.value;
          if (existingQueueRow !== undefined) {
            yield* sql`
              DELETE FROM factory_scheduler_queue WHERE ${thisStep}
            `.pipe(Effect.mapError(storeError));
            if (existingQueueRow.wait_id !== null) {
              yield* closeAssignedWait(
                assignedSlot,
                FactoryWaitId.make(existingQueueRow.wait_id),
                atMs,
              );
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
          };
        }),
      )
      .pipe(
        Effect.catchIf(
          (err): err is Exclude<typeof err, SchedulerPortError> => !isSchedulerPortError(err),
          (cause) => Effect.fail(storeError(cause)),
        ),
      );

    const atMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    if (txOutcome._tag === "Queued") {
      return { _tag: "Queued", queueState: txOutcome.queueState } satisfies RequestSlotResult;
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

  const fencePreviousOwner = Effect.fn("FleetScheduler.fencePreviousOwner")(function* (
    slot: SlotRecord,
    nowMs?: number,
  ) {
    const tables =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_fleet_leases'`;
    if (tables.length === 0) return;
    const atMs = nowMs ?? (yield* Clock.currentTimeMillis);
    const end =
      slot.occupiedByRunId === null
        ? sql`released_at_ms = CASE WHEN expires_at_ms > ${atMs} THEN ${atMs} END`
        : sql`revoked_at_ms = ${atMs}`;
    yield* sql`
      UPDATE factory_fleet_leases SET active = 0, ${end}
      WHERE worker_id = ${slot.workerId} AND slot_id = ${slot.slotId} AND active = 1
        AND (request_id IS NOT ${slot.occupiedByRequestId} OR run_id IS NOT ${slot.occupiedByRunId}
          OR step_id IS NOT ${slot.occupiedByStepId} OR project_id IS NOT ${slot.occupiedByProjectId})
    `;
  });

  const releaseSlot: SchedulerPort["Service"]["releaseSlot"] = Effect.fn(
    "FleetScheduler.releaseSlot",
  )(function* (slotId, expectedRunIdOrNowMs, nowMs) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const atMs =
            typeof expectedRunIdOrNowMs === "number"
              ? expectedRunIdOrNowMs
              : typeof expectedRunIdOrNowMs === "object"
                ? expectedRunIdOrNowMs.nowMs
                : nowMs;
          yield* syncAllWorkers(atMs);
          const slot = yield* slotPools.releaseSlot(slotId, expectedRunIdOrNowMs, nowMs);
          yield* fencePreviousOwner(slot, atMs);
          return slot;
        }),
      )
      .pipe(Effect.mapError((error) => (isSchedulerPortError(error) ? error : storeError(error))));
  });

  const transferSlot: SchedulerPort["Service"]["transferSlot"] = Effect.fn(
    "FleetScheduler.transferSlot",
  )(function* (input) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const workers = yield* syncAllWorkers(input.nowMs);
          const slot = yield* slotPools.transferSlot(input);
          const worker = workers.find((candidate) => candidate.workerId === slot.workerId);
          const [queued] = yield* sql<QueuedRequirements & Pick<QueueRow, "wait_id" | "run_id">>`
            DELETE FROM factory_scheduler_queue
            WHERE request_id = ${slot.occupiedByRequestId} AND project_id = ${input.projectId}
              AND step_id = ${input.toStepId}
            RETURNING wait_id, run_id, project_id, required_pool, required_capabilities_json, required_isolation_mode, eligible_platforms_json
          `;
          if (queued && queued.run_id !== input.toRunId) {
            return yield* new SchedulerPortError({
              reason: "slot_unavailable",
              slotId: input.slotId,
              message: "The destination step is already queued for another run.",
            });
          }
          if (
            !worker ||
            (queued
              ? queued.required_pool !== slot.poolKind || !matchesQueuedRequirements(queued)(worker)
              : !workerMatchesRequirements(worker, input.projectId, slot.poolKind, []))
          ) {
            return yield* new SchedulerPortError({
              reason: "worker_unavailable",
              slotId: input.slotId,
              message: "The assigned worker is unavailable for a new run.",
            });
          }
          const atMs = slot.assignedAtMs ?? (yield* Clock.currentTimeMillis);
          if (slot.occupiedByRequestId !== null)
            yield* checkStepLease(slot.occupiedByRequestId, input.toStepId, atMs, slot);
          yield* fencePreviousOwner(slot, input.nowMs);
          if (input.toRequestId !== undefined && input.fromRunId !== input.toRunId) {
            yield* affinity.recordPlacement({
              requestId: input.toRequestId,
              projectId: input.projectId,
              workerId: slot.workerId,
              slotId: slot.slotId,
              poolKind: slot.poolKind,
              recordedAtMs: atMs,
            });
          }
          if (queued?.wait_id)
            yield* closeAssignedWait(slot, FactoryWaitId.make(queued.wait_id), atMs);
          return slot;
        }),
      )
      .pipe(Effect.mapError((error) => (isSchedulerPortError(error) ? error : storeError(error))));
  });

  const getQueueState: SchedulerPort["Service"]["getQueueState"] = Effect.fn(
    "FleetScheduler.getQueueState",
  )(function* (filter) {
    const rows =
      filter?.projectId !== undefined
        ? yield* sql<QueueRow>`
              SELECT request_id, run_id, step_id, project_id, required_pool, required_capabilities_json,
                     waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id
              FROM factory_scheduler_queue
              WHERE project_id = ${filter.projectId}
              ORDER BY enqueued_at_ms ASC, queue_order ASC
            `
        : yield* sql<QueueRow>`
              SELECT request_id, run_id, step_id, project_id, required_pool, required_capabilities_json,
                     waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id
              FROM factory_scheduler_queue
              ORDER BY enqueued_at_ms ASC, queue_order ASC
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
  )(
    function* (requestId) {
      const [queueRow] = yield* sql<QueueRow>`
      SELECT request_id, run_id, step_id, project_id, required_pool, required_capabilities_json,
             waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id
      FROM factory_scheduler_queue
      WHERE request_id = ${requestId}
      ORDER BY enqueued_at_ms ASC, queue_order ASC LIMIT 1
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
    },
    (read) =>
      sql
        .withTransaction(read)
        .pipe(
          Effect.mapError((error) => (isSchedulerPortError(error) ? error : storeError(error))),
        ),
  );

  return SchedulerPort.of({
    requestSlot,
    releaseSlot,
    transferSlot,
    getQueueState,
    getPoolOccupancy: Effect.fn("FleetScheduler.getPoolOccupancy")(function* (filter) {
      const workers = yield* syncAllWorkers();
      const counts = yield* slotPools.getPoolOccupancy(filter);
      // Distributed slots contribute to fleet totals but never to placement candidates.
      const scope = filter?.workerIds && new Set(filter.workerIds);
      const distributed = workers.filter(
        (worker) =>
          worker.labels.dispatch === "distributed" && (!scope || scope.has(worker.workerId)),
      );
      if (!distributed.length) return counts;
      const claims = yield* activeClaimsByWorker(
        distributed.map((worker) => worker.workerId),
        filter?.projectId,
      ).pipe(Effect.provideService(SqlClient.SqlClient, queue), Effect.mapError(storeError));
      let { headlessOccupied, headlessTotal } = counts;
      const projectCheckLeases = [];
      for (const worker of distributed) {
        const claim = claims.get(worker.workerId);
        const busy = claim?.busy ?? 0;
        if (claim?.project)
          projectCheckLeases.push({ workerId: worker.workerId, ...claim.project });
        const available =
          worker.status === "active" &&
          !worker.blockedPools?.includes("headless") &&
          worker.allowedProjectIds?.length &&
          (worker.isolationMode !== "one_worker_per_project" ||
            worker.allowedProjectIds.length === 1);
        headlessOccupied += busy;
        headlessTotal += available ? Math.max(busy, worker.headlessSlotsTotal) : busy;
      }
      return {
        ...counts,
        headlessOccupied,
        headlessTotal,
        ...(filter?.projectId ? { projectCheckLeases } : {}),
      };
    }),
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
export const liveLayerWith = (options?: FleetSchedulerOptions) =>
  layerWith(options).pipe(
    Layer.provideMerge(Layer.mergeAll(SlotPoolManager.layer, AffinityPolicy.layer)),
  );

/** Self-contained live layer providing `SchedulerPort`, `SlotPoolManager`, and `AffinityPolicy` for C1 Wave 2 wiring. */
export const liveLayer = liveLayerWith();
