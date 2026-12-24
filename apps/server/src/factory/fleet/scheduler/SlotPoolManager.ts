import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import {
  SlotId,
  WorkerId,
  type SlotPoolKind,
  type WorkerDescriptor,
} from "@t3tools/contracts/factoryFleet";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  SchedulerPortError,
  type ListSlotsFilter,
  type PoolOccupancyCounts,
  type SlotRecord,
  type TransferSlotInput,
} from "./SchedulerPort.ts";

const isSchedulerPortError = Schema.is(SchedulerPortError);

/** Hard upper bound per pool per worker so worker-declared slot totals cannot DoS SQLite (R2-S2-12). */
export const MAX_SLOTS_PER_POOL_PER_WORKER = 64;

const clampSlotTotal = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_SLOTS_PER_POOL_PER_WORKER, Math.floor(value));
};

interface SlotRow {
  readonly slot_id: string;
  readonly worker_id: string;
  readonly pool_kind: SlotPoolKind;
  readonly occupied_by_request_id: string | null;
  readonly occupied_by_run_id: string | null;
  readonly occupied_by_step_id: string | null;
  readonly occupied_by_project_id: string | null;
  readonly assigned_at_ms: number | null;
}

const slotOfRow = (row: SlotRow): SlotRecord => ({
  slotId: SlotId.make(row.slot_id),
  workerId: WorkerId.make(row.worker_id),
  poolKind: row.pool_kind,
  occupiedByRequestId:
    row.occupied_by_request_id === null ? null : FactoryRequestId.make(row.occupied_by_request_id),
  occupiedByRunId:
    row.occupied_by_run_id === null ? null : FactoryRunId.make(row.occupied_by_run_id),
  occupiedByStepId:
    row.occupied_by_step_id === null ? null : FactoryStepId.make(row.occupied_by_step_id),
  occupiedByProjectId:
    row.occupied_by_project_id === null ? null : ProjectId.make(row.occupied_by_project_id),
  assignedAtMs: row.assigned_at_ms,
});

const storeError =
  (slotId?: string) =>
  (cause: unknown): SchedulerPortError =>
    new SchedulerPortError({
      reason: "store",
      ...(slotId === undefined ? {} : { slotId }),
      message: `Slot pool store operation failed: ${String(cause)}`,
    });

export interface ClaimSlotInput {
  readonly slotId: SlotId;
  readonly requiredPool: SlotPoolKind;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly projectId: ProjectId;
  readonly assignedAtMs?: number;
}

export interface ClaimFirstAvailableSlotInput {
  readonly candidateWorkerIds: ReadonlyArray<WorkerId>;
  readonly requiredPool: SlotPoolKind;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly projectId: ProjectId;
  readonly assignedAtMs?: number;
}

/**
 * C1-2 / C2-11 slot pool manager backed by `factory_scheduler_slots`.
 * Enforces strict partition between `interactive` (GUI/simulator) and `headless` (build/test)
 * slot pools, plus atomic parent-to-child slot transfer for reusable workflow composition.
 */
export class SlotPoolManager extends Context.Service<
  SlotPoolManager,
  {
    readonly syncWorkerSlots: (
      workers: ReadonlyArray<WorkerDescriptor>,
      nowMs?: number,
    ) => Effect.Effect<void, SchedulerPortError>;
    readonly claimSlot: (input: ClaimSlotInput) => Effect.Effect<SlotRecord, SchedulerPortError>;
    readonly claimFirstAvailableSlot: (
      input: ClaimFirstAvailableSlotInput,
    ) => Effect.Effect<Option.Option<SlotRecord>, SchedulerPortError>;
    readonly releaseSlot: (
      slotId: SlotId,
      expectedRunIdOrNowMs?:
        | FactoryRunId
        | number
        | { readonly expectedRunId?: FactoryRunId; readonly nowMs?: number },
      nowMs?: number,
    ) => Effect.Effect<SlotRecord, SchedulerPortError>;
    readonly transferSlot: (
      input: TransferSlotInput,
    ) => Effect.Effect<SlotRecord, SchedulerPortError>;
    readonly listSlots: (
      filter?: ListSlotsFilter,
    ) => Effect.Effect<ReadonlyArray<SlotRecord>, SchedulerPortError>;
    readonly findActiveSlotForRequest: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<Option.Option<SlotRecord>, SchedulerPortError>;
    readonly findActiveSlotForRequestStep: (
      requestId: FactoryRequestId,
      stepId: FactoryStepId,
    ) => Effect.Effect<Option.Option<SlotRecord>, SchedulerPortError>;
    readonly getPoolOccupancy: (filter?: {
      readonly workerIds?: ReadonlyArray<WorkerId>;
      readonly nowMs?: number;
    }) => Effect.Effect<PoolOccupancyCounts, SchedulerPortError>;
  }
>()("t3/factory/fleet/scheduler/SlotPoolManager") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const occupiedSlots = Effect.fn("SlotPoolManager.occupiedSlots")(function* (
    workerIds?: ReadonlyArray<WorkerId>,
    nowMs?: number,
  ) {
    const atMs = nowMs ?? (yield* Clock.currentTimeMillis);
    const scope = workerIds ? sql`worker_id IN ${sql.in([...workerIds])}` : sql`TRUE`;
    const [leases] =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_fleet_leases'`;
    // Local work can hold a lease without a scheduler reservation. Count each slot once.
    const leased = leases
      ? sql`
      UNION SELECT worker_id, pool_kind, slot_id FROM factory_fleet_leases
      WHERE active = 1 AND released_at_ms IS NULL AND revoked_at_ms IS NULL
        AND expires_at_ms > ${atMs} AND ${scope}`
      : sql``;
    return sql`
      SELECT worker_id, pool_kind, slot_id FROM factory_scheduler_slots
      WHERE occupied_by_request_id IS NOT NULL AND ${scope}
      ${leased}`;
  });

  const syncWorkerSlots: SlotPoolManager["Service"]["syncWorkerSlots"] = Effect.fn(
    "SlotPoolManager.syncWorkerSlots",
  )(function* (workers, nowMs) {
    if (workers.length === 0) return;

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const busy = yield* occupiedSlots(
            workers.map((worker) => worker.workerId),
            nowMs,
          );
          const occupied = yield* sql<
            Pick<SlotRow, "worker_id" | "pool_kind" | "slot_id">
          >`${busy}`;
          const busyByPool = Map.groupBy(occupied, (row) => `${row.worker_id}:${row.pool_kind}`);
          for (const worker of workers) {
            const desiredSlotIds: Array<string> = [];
            // Stop advertising free capacity immediately. Keep occupied slots
            // until their current owners finish or the lease reaper fences them.
            const schedulable =
              worker.status === "active" &&
              worker.labels.dispatch !== "distributed" &&
              worker.allowedProjectIds?.length !== 0;
            for (const pool of ["interactive", "headless"] as const) {
              if (!schedulable || worker.blockedPools?.includes(pool)) continue;
              const prefix = `${worker.workerId}:${pool}`;
              const busy = new Set(busyByPool.get(prefix)?.map((row) => row.slot_id));
              // Occupied slots above a reduced limit still consume physical capacity.
              let remaining = clampSlotTotal(worker[`${pool}SlotsTotal`]) - busy.size;
              for (let i = 1; remaining > 0; i++) {
                const slotId = `${prefix}:${i}`;
                if (busy.has(slotId)) continue;
                remaining--;
                desiredSlotIds.push(slotId);
                yield* sql`
                  INSERT INTO factory_scheduler_slots (slot_id, worker_id, pool_kind)
                  VALUES (${slotId}, ${worker.workerId}, ${pool})
                  ON CONFLICT (slot_id) DO NOTHING
                `;
              }
            }

            // Prune unoccupied slots beyond the worker's declared totals; occupied slots stay until released.
            if (desiredSlotIds.length === 0) {
              yield* sql`
                DELETE FROM factory_scheduler_slots
                WHERE worker_id = ${worker.workerId}
                  AND occupied_by_request_id IS NULL
              `;
            } else {
              yield* sql`
                DELETE FROM factory_scheduler_slots
                WHERE worker_id = ${worker.workerId}
                  AND occupied_by_request_id IS NULL
                  AND slot_id NOT IN ${sql.in(desiredSlotIds)}
              `;
            }
          }
        }),
      )
      .pipe(Effect.mapError(storeError()));
  });

  const claimSlot: SlotPoolManager["Service"]["claimSlot"] = Effect.fn("SlotPoolManager.claimSlot")(
    function* (input) {
      const assignedAtMs = input.assignedAtMs ?? (yield* Clock.currentTimeMillis);
      const [existing] = yield* sql<SlotRow>`
        SELECT slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id,
               occupied_by_step_id, occupied_by_project_id, assigned_at_ms
        FROM factory_scheduler_slots
        WHERE slot_id = ${input.slotId}
      `.pipe(Effect.mapError(storeError(input.slotId)));

      if (existing === undefined) {
        return yield* new SchedulerPortError({
          reason: "not_found",
          slotId: input.slotId,
          message: `Slot ${input.slotId} not found.`,
        });
      }

      // Hard invariant: headless jobs can NEVER claim an interactive slot (and vice versa).
      if (existing.pool_kind !== input.requiredPool) {
        return yield* new SchedulerPortError({
          reason: "pool_mismatch",
          slotId: input.slotId,
          message: `Slot ${input.slotId} belongs to the '${existing.pool_kind}' pool and cannot be claimed by a '${input.requiredPool}' job.`,
        });
      }

      const [claimed] = yield* sql<SlotRow>`
        UPDATE factory_scheduler_slots
        SET occupied_by_request_id = ${input.requestId},
            occupied_by_run_id = ${input.runId},
            occupied_by_step_id = ${input.stepId},
            occupied_by_project_id = ${input.projectId},
            assigned_at_ms = ${assignedAtMs}
        WHERE slot_id = ${input.slotId}
          AND pool_kind = ${input.requiredPool}
          AND occupied_by_request_id IS NULL
        RETURNING slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id,
                  occupied_by_step_id, occupied_by_project_id, assigned_at_ms
      `.pipe(Effect.mapError(storeError(input.slotId)));

      if (claimed === undefined) {
        return yield* new SchedulerPortError({
          reason: "slot_unavailable",
          slotId: input.slotId,
          message: `Slot ${input.slotId} is already occupied.`,
        });
      }

      return slotOfRow(claimed);
    },
  );

  const claimFirstAvailableSlot: SlotPoolManager["Service"]["claimFirstAvailableSlot"] = Effect.fn(
    "SlotPoolManager.claimFirstAvailableSlot",
  )(function* (input) {
    if (input.candidateWorkerIds.length === 0) return Option.none();
    const assignedAtMs = input.assignedAtMs ?? (yield* Clock.currentTimeMillis);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // Probe candidate workers in strict caller-provided priority order (e.g., preferred worker first).
          for (const workerId of input.candidateWorkerIds) {
            const [candidate] = yield* sql<{ readonly slot_id: string }>`
              SELECT slot_id
              FROM factory_scheduler_slots
              WHERE worker_id = ${workerId}
                AND pool_kind = ${input.requiredPool}
                AND occupied_by_request_id IS NULL
              ORDER BY slot_id ASC
              LIMIT 1
            `;
            if (candidate === undefined) continue;

            const [claimed] = yield* sql<SlotRow>`
              UPDATE factory_scheduler_slots
              SET occupied_by_request_id = ${input.requestId},
                  occupied_by_run_id = ${input.runId},
                  occupied_by_step_id = ${input.stepId},
                  occupied_by_project_id = ${input.projectId},
                  assigned_at_ms = ${assignedAtMs}
              WHERE slot_id = ${candidate.slot_id}
                AND pool_kind = ${input.requiredPool}
                AND occupied_by_request_id IS NULL
              RETURNING slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id,
                        occupied_by_step_id, occupied_by_project_id, assigned_at_ms
            `;
            if (claimed !== undefined) {
              return Option.some(slotOfRow(claimed));
            }
          }
          return Option.none();
        }),
      )
      .pipe(Effect.mapError(storeError()));
  });

  const releaseSlot: SlotPoolManager["Service"]["releaseSlot"] = Effect.fn(
    "SlotPoolManager.releaseSlot",
  )(function* (slotId, expectedRunIdOrNowMs) {
    const expectedRunId: FactoryRunId | undefined =
      typeof expectedRunIdOrNowMs === "string"
        ? expectedRunIdOrNowMs
        : typeof expectedRunIdOrNowMs === "object" && expectedRunIdOrNowMs !== null
          ? expectedRunIdOrNowMs.expectedRunId
          : undefined;

    if (expectedRunId !== undefined) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [released] = yield* sql<SlotRow>`
              UPDATE factory_scheduler_slots
              SET occupied_by_request_id = NULL,
                  occupied_by_run_id = NULL,
                  occupied_by_step_id = NULL,
                  occupied_by_project_id = NULL,
                  occupied_lease_id = NULL,
                  assigned_at_ms = NULL
              WHERE slot_id = ${slotId}
                AND occupied_by_run_id = ${expectedRunId}
              RETURNING slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id,
                        occupied_by_step_id, occupied_by_project_id, assigned_at_ms
            `;
            if (released !== undefined) {
              return slotOfRow(released);
            }
            const [existing] = yield* sql<{ readonly occupied_by_run_id: string | null }>`
              SELECT occupied_by_run_id
              FROM factory_scheduler_slots
              WHERE slot_id = ${slotId}
            `;
            if (existing === undefined) {
              return yield* new SchedulerPortError({
                reason: "not_found",
                slotId,
                message: `Slot ${slotId} not found.`,
              });
            }
            return yield* new SchedulerPortError({
              reason: "invalid_input",
              slotId,
              message: `Slot ${slotId} is not owned by run ${expectedRunId} (current owner: ${existing.occupied_by_run_id ?? "none"}).`,
            });
          }),
        )
        .pipe(
          Effect.catchIf(
            (err): err is Exclude<typeof err, SchedulerPortError> => !isSchedulerPortError(err),
            (cause) => Effect.fail(storeError(slotId)(cause)),
          ),
        );
    }

    const [released] = yield* sql<SlotRow>`
      UPDATE factory_scheduler_slots
      SET occupied_by_request_id = NULL,
          occupied_by_run_id = NULL,
          occupied_by_step_id = NULL,
          occupied_by_project_id = NULL,
          occupied_lease_id = NULL,
          assigned_at_ms = NULL
      WHERE slot_id = ${slotId}
      RETURNING slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id,
                occupied_by_step_id, occupied_by_project_id, assigned_at_ms
    `.pipe(Effect.mapError(storeError(slotId)));

    if (released === undefined) {
      return yield* new SchedulerPortError({
        reason: "not_found",
        slotId,
        message: `Slot ${slotId} not found.`,
      });
    }
    return slotOfRow(released);
  });

  const transferSlot: SlotPoolManager["Service"]["transferSlot"] = Effect.fn(
    "SlotPoolManager.transferSlot",
  )(function* (input) {
    const assignedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [existing] = yield* sql<SlotRow>`
            SELECT slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id,
                   occupied_by_step_id, occupied_by_project_id, assigned_at_ms
            FROM factory_scheduler_slots
            WHERE slot_id = ${input.slotId}
          `.pipe(Effect.mapError(storeError(input.slotId)));

          if (existing === undefined) {
            return yield* new SchedulerPortError({
              reason: "not_found",
              slotId: input.slotId,
              message: `Slot ${input.slotId} not found.`,
            });
          }

          if (existing.occupied_by_run_id !== input.fromRunId) {
            return yield* new SchedulerPortError({
              reason: "invalid_input",
              slotId: input.slotId,
              message: `Slot ${input.slotId} is not owned by run ${input.fromRunId}.`,
            });
          }

          if (existing.occupied_by_project_id !== input.projectId) {
            return yield* new SchedulerPortError({
              reason: "project_not_allowed",
              slotId: input.slotId,
              message: `Cannot transfer slot ${input.slotId} across projects (${existing.occupied_by_project_id} -> ${input.projectId}).`,
            });
          }

          const nextRequestId = input.toRequestId ?? existing.occupied_by_request_id;
          if (nextRequestId !== existing.occupied_by_request_id) {
            const [foreignProject] = yield* sql`
              SELECT 1 FROM factory_request_affinity
              WHERE request_id = ${nextRequestId} AND project_id <> ${input.projectId}
              UNION ALL
              SELECT 1 FROM factory_scheduler_queue
              WHERE request_id = ${nextRequestId} AND project_id <> ${input.projectId}
              UNION ALL
              SELECT 1 FROM factory_scheduler_slots
              WHERE occupied_by_request_id = ${nextRequestId} AND occupied_by_project_id <> ${input.projectId}
              LIMIT 1
            `;
            if (foreignProject) {
              return yield* new SchedulerPortError({
                reason: "project_not_allowed",
                slotId: input.slotId,
                message: "The request belongs to a different project.",
              });
            }
          }
          const [occupied] = yield* sql<{ readonly slot_id: string }>`
            SELECT slot_id FROM factory_scheduler_slots
            WHERE occupied_by_request_id = ${nextRequestId}
              AND occupied_by_step_id = ${input.toStepId}
              AND slot_id <> ${input.slotId}
            LIMIT 1
          `;
          if (occupied) {
            return yield* new SchedulerPortError({
              reason: "slot_unavailable",
              slotId: input.slotId,
              message: `The destination step already holds slot ${occupied.slot_id}.`,
            });
          }
          const [transferred] = yield* sql<SlotRow>`
            UPDATE factory_scheduler_slots
            SET occupied_by_request_id = ${nextRequestId},
                occupied_lease_id = CASE WHEN occupied_by_request_id = ${nextRequestId}
                  AND occupied_by_run_id = ${input.toRunId} AND occupied_by_step_id = ${input.toStepId}
                  THEN occupied_lease_id END,
                occupied_by_run_id = ${input.toRunId},
                occupied_by_step_id = ${input.toStepId},
                assigned_at_ms = ${assignedAtMs}
            WHERE slot_id = ${input.slotId}
              AND occupied_by_run_id = ${input.fromRunId}
              AND occupied_by_project_id = ${input.projectId}
            RETURNING slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id,
                      occupied_by_step_id, occupied_by_project_id, assigned_at_ms
          `.pipe(Effect.mapError(storeError(input.slotId)));

          if (transferred === undefined) {
            return yield* new SchedulerPortError({
              reason: "invalid_input",
              slotId: input.slotId,
              message: `Atomic slot transfer failed for ${input.slotId}; ownership changed concurrently.`,
            });
          }

          return slotOfRow(transferred);
        }),
      )
      .pipe(
        Effect.catchIf(
          (err): err is Exclude<typeof err, SchedulerPortError> => !isSchedulerPortError(err),
          (cause) => Effect.fail(storeError(input.slotId)(cause)),
        ),
      );
  });

  const listSlots: SlotPoolManager["Service"]["listSlots"] = Effect.fn("SlotPoolManager.listSlots")(
    function* (filter) {
      const rows = yield* sql<SlotRow>`
      SELECT slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id,
             occupied_by_step_id, occupied_by_project_id, assigned_at_ms
      FROM factory_scheduler_slots
      ORDER BY worker_id ASC, pool_kind ASC, slot_id ASC
    `.pipe(Effect.mapError(storeError()));

      return rows
        .filter((row) => {
          if (filter?.workerId !== undefined && row.worker_id !== filter.workerId) return false;
          if (filter?.poolKind !== undefined && row.pool_kind !== filter.poolKind) return false;
          if (filter?.occupiedOnly && row.occupied_by_request_id === null) return false;
          return true;
        })
        .map(slotOfRow);
    },
  );

  const findActiveSlotForRequest: SlotPoolManager["Service"]["findActiveSlotForRequest"] =
    Effect.fn("SlotPoolManager.findActiveSlotForRequest")(function* (requestId) {
      const [row] = yield* sql<SlotRow>`
        SELECT slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id,
               occupied_by_step_id, occupied_by_project_id, assigned_at_ms
        FROM factory_scheduler_slots
        WHERE occupied_by_request_id = ${requestId}
        ORDER BY assigned_at_ms DESC, slot_id ASC
        LIMIT 1
      `.pipe(Effect.mapError(storeError()));
      return Option.fromNullishOr(row === undefined ? null : slotOfRow(row));
    });

  const findActiveSlotForRequestStep: SlotPoolManager["Service"]["findActiveSlotForRequestStep"] =
    Effect.fn("SlotPoolManager.findActiveSlotForRequestStep")(function* (requestId, stepId) {
      const [row] = yield* sql<SlotRow>`
        SELECT slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id,
               occupied_by_step_id, occupied_by_project_id, assigned_at_ms
        FROM factory_scheduler_slots
        WHERE occupied_by_request_id = ${requestId} AND occupied_by_step_id = ${stepId}
        ORDER BY assigned_at_ms ASC, slot_id ASC
        LIMIT 1
      `;
      return Option.fromNullishOr(row === undefined ? null : slotOfRow(row));
    }, Effect.mapError(storeError()));

  const getPoolOccupancy: SlotPoolManager["Service"]["getPoolOccupancy"] = Effect.fn(
    "SlotPoolManager.getPoolOccupancy",
  )(function* (filter) {
    if (filter?.workerIds !== undefined && filter.workerIds.length === 0) {
      return {
        interactiveOccupied: 0,
        interactiveTotal: 0,
        headlessOccupied: 0,
        headlessTotal: 0,
      };
    }

    const busy = yield* occupiedSlots(filter?.workerIds, filter?.nowMs);
    const scope = filter?.workerIds
      ? sql`worker_id IN ${sql.in([...filter.workerIds])}`
      : sql`TRUE`;
    const rows = yield* sql<{ pool_kind: SlotPoolKind; total: number; occupied: number }>`
      SELECT pool_kind, COUNT(*) AS total, SUM(busy) AS occupied FROM (
        SELECT pool_kind, 1 AS busy FROM (${busy})
        UNION ALL
        SELECT pool_kind, 0 AS busy FROM factory_scheduler_slots
        WHERE occupied_by_request_id IS NULL AND ${scope}
      ) GROUP BY pool_kind`;

    let interactiveOccupied = 0;
    let interactiveTotal = 0;
    let headlessOccupied = 0;
    let headlessTotal = 0;

    for (const row of rows) {
      if (row.pool_kind === "interactive") {
        interactiveTotal = Number(row.total);
        interactiveOccupied = Number(row.occupied ?? 0);
      } else {
        headlessTotal = Number(row.total);
        headlessOccupied = Number(row.occupied ?? 0);
      }
    }

    return {
      interactiveOccupied,
      interactiveTotal,
      headlessOccupied,
      headlessTotal,
    };
  }, Effect.mapError(storeError()));

  return SlotPoolManager.of({
    syncWorkerSlots,
    claimSlot,
    claimFirstAvailableSlot,
    releaseSlot,
    transferSlot,
    listSlots,
    findActiveSlotForRequest,
    findActiveSlotForRequestStep,
    getPoolOccupancy,
  });
});

export const layer = Layer.effect(SlotPoolManager, make);
