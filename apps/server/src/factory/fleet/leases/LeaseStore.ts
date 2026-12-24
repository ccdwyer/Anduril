// oxlint-disable-next-line effecttsgo/node-builtin-import -- Random UUID generation for lease identifiers.
import * as NodeCrypto from "node:crypto";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  FLEET_CHECK_IN_TIMEOUT_MS,
  LeaseId,
  SlotId,
  type LeaseRecord,
  type SlotPoolKind,
  WorkerId,
  type WorkerIsolationMode,
  type WorkerStatus,
} from "@t3tools/contracts/factoryFleet";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { LeaseFenceVerificationResult } from "./LeaseFenceVerifierPort.ts";
import { LeasePort, LeasePortError } from "./LeasePort.ts";
import {
  WorkerRegistryPort,
  effectiveWorkerProjects,
  workerPoolHealth,
} from "../registry/WorkerRegistryPort.ts";

const allowedProjectsJsonSchema = Schema.fromJsonString(Schema.Array(ProjectId));
const decodeAllowedProjectsJson = Schema.decodeSync(allowedProjectsJsonSchema);
const isLeasePortError = Schema.is(LeasePortError);

export const MAX_LEASE_TTL_MS = 300_000;

export interface LeaseStoreOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
  /** Maximum allowed lease TTL/extension in milliseconds (defaults to `MAX_LEASE_TTL_MS`). */
  readonly maxLeaseTtlMs?: number;
}

interface LeaseRow {
  readonly lease_id: string;
  readonly worker_id: string;
  readonly project_id: string;
  readonly request_id: string;
  readonly run_id: string;
  readonly step_id: string;
  readonly attempt_id: string;
  readonly slot_id: string;
  readonly pool_kind: SlotPoolKind;
  readonly fence_token: number;
  readonly emitter_id: string;
  readonly emitter_epoch: number;
  readonly acquired_at_ms: number;
  readonly expires_at_ms: number;
  readonly revoked_at_ms: number | null;
  readonly released_at_ms: number | null;
  readonly active: number;
}

interface WorkerStatusRow {
  readonly dispatch: string | null;
  readonly headless_slots_total: number;
  readonly interactive_slots_total: number;
  readonly isolation_mode: WorkerIsolationMode;
  readonly health_note: string | null;
  readonly last_check_in_at_ms: number | null;
  readonly status: WorkerStatus;
  readonly allowed_project_ids_json: string | null;
}

const leaseOfRow = (row: LeaseRow): LeaseRecord => ({
  leaseId: LeaseId.make(row.lease_id),
  workerId: WorkerId.make(row.worker_id),
  projectId: ProjectId.make(row.project_id),
  requestId: FactoryRequestId.make(row.request_id),
  runId: FactoryRunId.make(row.run_id),
  stepId: FactoryStepId.make(row.step_id),
  attemptId: FactoryAttemptId.make(row.attempt_id),
  slotId: SlotId.make(row.slot_id),
  poolKind: row.pool_kind,
  fenceToken: FactoryLeaseFence.make(row.fence_token),
  emitterId: FactoryEmitterId.make(row.emitter_id),
  emitterEpoch: FactoryEmitterEpoch.make(row.emitter_epoch),
  acquiredAtMs: row.acquired_at_ms,
  expiresAtMs: row.expires_at_ms,
  revokedAtMs: row.revoked_at_ms,
  releasedAtMs: row.released_at_ms,
});

const canContinue = (
  worker: {
    readonly status: WorkerStatus;
    readonly allowedProjectIds: readonly string[] | null;
  } | null,
  projectId: string,
) =>
  worker !== null &&
  (worker.status === "active" || worker.status === "draining") &&
  (worker.allowedProjectIds === null || worker.allowedProjectIds.includes(projectId));

const isActiveAt = (row: LeaseRow, atMs: number): boolean =>
  row.active === 1 &&
  row.revoked_at_ms === null &&
  row.released_at_ms === null &&
  row.expires_at_ms > atMs;

const isSqliteUniqueConflict = (cause: unknown): boolean => {
  const text = String(cause);
  return (
    text.includes("UNIQUE constraint failed") &&
    (text.includes("factory_fleet_leases") ||
      text.includes("step_id") ||
      text.includes("request_id"))
  );
};

const mapLeaseStoreError =
  (operation: string, leaseId?: string) =>
  (cause: unknown): LeasePortError => {
    if (isLeasePortError(cause)) return cause;
    if (isSqliteUniqueConflict(cause)) {
      return new LeasePortError({
        reason: "lease_conflict",
        ...(leaseId === undefined ? {} : { leaseId }),
        message: `${operation} conflicted with an existing active lease.`,
      });
    }
    return new LeasePortError({
      reason: "store",
      ...(leaseId === undefined ? {} : { leaseId }),
      message: `${operation} failed: ${String(cause)}`,
    });
  };

const make = Effect.fn("LeaseStore.make")(function* (options: LeaseStoreOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const constructedRegistry = yield* Effect.serviceOption(WorkerRegistryPort);
  const maxLeaseTtlMs =
    options.maxLeaseTtlMs !== undefined &&
    Number.isFinite(options.maxLeaseTtlMs) &&
    options.maxLeaseTtlMs >= 1
      ? Math.trunc(options.maxLeaseTtlMs)
      : MAX_LEASE_TTL_MS;

  const serverTimeMs = (): Effect.Effect<number> =>
    options.now !== undefined ? Effect.sync(options.now) : Clock.currentTimeMillis;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined ? Effect.succeed(override) : serverTimeMs();

  const lookupWorkerState = Effect.fn("LeaseStore.lookupWorkerState")(function* (
    workerId: WorkerId,
  ) {
    // Check SQLite directly so status checks participate in the same BEGIN IMMEDIATE snapshot.
    // Never swallow database errors: fail closed so unreadable worker state cannot obtain a lease.
    const dbRows = yield* sql<WorkerStatusRow>`
        SELECT status, isolation_mode, allowed_project_ids_json, last_check_in_at_ms, health_note,
               headless_slots_total, interactive_slots_total, json_extract(labels_json, '$.dispatch') AS dispatch
        FROM factory_fleet_workers
        WHERE worker_id = ${workerId}
      `;

    if (dbRows[0] !== undefined) {
      return {
        status: dbRows[0].status,
        dispatch: dbRows[0].dispatch,
        headlessSlotsTotal: dbRows[0].headless_slots_total,
        interactiveSlotsTotal: dbRows[0].interactive_slots_total,
        ...workerPoolHealth(dbRows[0].health_note),
        lastCheckInAtMs: dbRows[0].last_check_in_at_ms,
        allowedProjectIds: effectiveWorkerProjects(
          dbRows[0].isolation_mode,
          dbRows[0].allowed_project_ids_json === null
            ? null
            : decodeAllowedProjectsJson(dbRows[0].allowed_project_ids_json),
        ),
      };
    }

    const registryOpt = Option.orElse(
      yield* Effect.serviceOption(WorkerRegistryPort),
      () => constructedRegistry,
    );
    if (Option.isSome(registryOpt)) {
      const workerOpt = yield* registryOpt.value.getWorker(workerId);
      if (Option.isSome(workerOpt)) {
        return {
          status: workerOpt.value.status,
          dispatch: workerOpt.value.labels.dispatch,
          headlessSlotsTotal: workerOpt.value.headlessSlotsTotal,
          interactiveSlotsTotal: workerOpt.value.interactiveSlotsTotal,
          blockedPools: workerOpt.value.blockedPools,
          lastCheckInAtMs: workerOpt.value.lastCheckInAtMs,
          allowedProjectIds: effectiveWorkerProjects(
            workerOpt.value.isolationMode,
            workerOpt.value.allowedProjectIds,
          ),
        };
      }
    }

    return null;
  });

  const acquire: LeasePort["Service"]["acquire"] = Effect.fn("LeaseStore.acquire")(
    function* (input) {
      if (!Number.isFinite(input.ttlMs) || input.ttlMs < 1) {
        return yield* new LeasePortError({
          reason: "invalid_input",
          message: `Lease ttlMs must be positive (got ${input.ttlMs}).`,
        });
      }
      const clampedTtlMs = Math.min(Math.trunc(input.ttlMs), maxLeaseTtlMs);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const atMs = yield* serverTimeMs();
            const expiresAtMs = atMs + clampedTtlMs;
            const workerState = yield* lookupWorkerState(input.workerId);
            if (workerState === null) {
              return yield* new LeasePortError({
                reason: "not_found",
                message: `Worker ${input.workerId} is not registered and cannot acquire a lease.`,
              });
            }
            if (workerState.status === "revoked") {
              return yield* new LeasePortError({
                reason: "worker_revoked",
                message: `Revoked worker ${input.workerId} cannot acquire a lease.`,
              });
            }
            if (workerState.status === "draining") {
              return yield* new LeasePortError({
                reason: "worker_draining",
                message: `Draining worker ${input.workerId} cannot acquire new leases.`,
              });
            }
            if (workerState.blockedPools?.includes(input.poolKind)) {
              return yield* new LeasePortError({
                reason: "lease_conflict",
                message: `Worker ${input.workerId} cannot accept ${input.poolKind} leases while degraded.`,
              });
            }
            if (workerState.status !== "active") {
              return yield* new LeasePortError({
                reason: "invalid_input",
                message: `Worker ${input.workerId} has status "${workerState.status}" and cannot acquire a lease.`,
              });
            }
            if (
              workerState.allowedProjectIds !== null &&
              !workerState.allowedProjectIds.includes(input.projectId)
            ) {
              return yield* new LeasePortError({
                reason: "invalid_input",
                message: `Worker ${input.workerId} is not allowed to lease work for project ${input.projectId}.`,
              });
            }

            // Local verification can use synthetic slots. A persisted placement, when
            // present, is authoritative even if a worker sends a different slot ID.
            const scheduler =
              yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_scheduler_slots'`;
            const placements =
              scheduler.length === 0
                ? []
                : yield* sql<{ readonly matches: number }>`
                SELECT CASE WHEN worker_id = ${input.workerId} AND slot_id = ${input.slotId}
                    AND pool_kind = ${input.poolKind}
                    AND occupied_by_request_id = ${input.requestId}
                    AND occupied_by_project_id = ${input.projectId}
                    AND occupied_by_run_id = ${input.runId}
                    AND occupied_by_step_id = ${input.stepId}
                  THEN 1 ELSE 0 END AS matches
                FROM factory_scheduler_slots
                WHERE slot_id = ${input.slotId} OR
                  (occupied_by_request_id = ${input.requestId} AND occupied_by_step_id = ${input.stepId})
                LIMIT 2
              `;
            if (
              placements.some((row) => !row.matches) ||
              (input.slotPolicy === "scheduled" && placements.length === 0)
            ) {
              return yield* new LeasePortError({
                reason: "lease_conflict",
                message: "The lease does not match the scheduler assignment.",
              });
            }
            const last = workerState.lastCheckInAtMs;
            if (
              input.slotPolicy === "scheduled" &&
              (last === null || last > atMs || atMs - last > FLEET_CHECK_IN_TIMEOUT_MS)
            ) {
              return yield* new LeasePortError({
                reason: "lease_conflict",
                message: "Check in before acquiring a lease.",
              });
            }
            if (input.slotPolicy !== undefined) {
              if (workerState.dispatch === "distributed") {
                return yield* new LeasePortError({
                  reason: "lease_conflict",
                  message: "Distributed workers reserve capacity through the job queue.",
                });
              }
              const capacity =
                input.poolKind === "interactive"
                  ? workerState.interactiveSlotsTotal
                  : workerState.headlessSlotsTotal;
              // A reservation consumes capacity before its worker acquires the matching lease.
              const reservations =
                scheduler.length === 0
                  ? sql``
                  : sql`
                UNION SELECT slot_id FROM factory_scheduler_slots
                WHERE worker_id = ${input.workerId} AND pool_kind = ${input.poolKind}
                  AND occupied_by_request_id IS NOT NULL AND slot_id <> ${input.slotId}`;
              const occupied = yield* sql`
                SELECT COUNT(*) FROM (
                  SELECT slot_id FROM factory_fleet_leases
                  WHERE worker_id = ${input.workerId}
                    AND (pool_kind = ${input.poolKind} OR slot_id = ${input.slotId})
                    AND active = 1 AND released_at_ms IS NULL AND revoked_at_ms IS NULL
                    AND expires_at_ms > ${atMs}
                  ${reservations}
                )
                HAVING COUNT(*) >= ${capacity} OR MAX(slot_id = ${input.slotId}) = 1
              `;
              if (occupied.length > 0) {
                return yield* new LeasePortError({
                  reason: "lease_conflict",
                  message: "The worker slot or pool has no remaining capacity.",
                });
              }
            }
            const existingRows = yield* sql<LeaseRow>`
                SELECT
                  lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                  slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                  acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
                FROM factory_fleet_leases
                WHERE request_id = ${input.requestId} AND step_id = ${input.stepId} AND active = 1
              `;
            const existing = existingRows[0];
            if (existing !== undefined) {
              if (isActiveAt(existing, atMs)) {
                return yield* new LeasePortError({
                  reason: "lease_conflict",
                  leaseId: existing.lease_id,
                  message: `Request ${input.requestId} step ${input.stepId} already has active lease ${existing.lease_id} (fence ${existing.fence_token}).`,
                });
              }
              yield* sql`
                  UPDATE factory_fleet_leases
                  SET active = 0
                  WHERE lease_id = ${existing.lease_id}
                `;
            }

            // Reconcile fence monotonicity with coordinator attempts when factory_attempts exists.
            const attemptsTable = yield* sql<{ readonly name: string }>`
              SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_attempts'
            `;
            let coordMaxFence = 0;
            if (attemptsTable.length > 0) {
              const coordRows = yield* sql<{ readonly max_fence: number | null }>`
                SELECT MAX(lease_fence) AS max_fence
                FROM factory_attempts
                WHERE request_id = ${input.requestId} AND step_id = ${input.stepId}
              `;
              coordMaxFence = coordRows[0]?.max_fence ?? 0;
            }
            const floorNextFence = coordMaxFence + 1;
            const fenceRows = yield* sql<{ readonly current_fence: number }>`
                INSERT INTO factory_fleet_request_step_fences (
                  request_id, step_id, current_fence, updated_at_ms
                )
                VALUES (${input.requestId}, ${input.stepId}, ${floorNextFence}, ${atMs})
                ON CONFLICT(request_id, step_id) DO UPDATE SET
                  current_fence = MAX(current_fence + 1, ${floorNextFence}),
                  updated_at_ms = excluded.updated_at_ms
                RETURNING current_fence
              `;
            const nextFence = fenceRows[0]?.current_fence ?? 1;
            const leaseId = LeaseId.make(`lease:${NodeCrypto.randomUUID()}`);

            yield* sql`
                INSERT INTO factory_fleet_leases (
                  lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                  slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                  acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
                ) VALUES (
                  ${leaseId}, ${input.workerId}, ${input.projectId}, ${input.requestId},
                  ${input.runId}, ${input.stepId}, ${input.attemptId}, ${input.slotId},
                  ${input.poolKind}, ${nextFence}, ${input.emitterId}, ${input.emitterEpoch},
                  ${atMs}, ${expiresAtMs}, ${null}, ${null}, 1
                )
              `;

            if (placements.length > 0) {
              yield* sql`UPDATE factory_scheduler_slots SET occupied_lease_id = ${leaseId}
                WHERE slot_id = ${input.slotId}`;
            }
            const record: LeaseRecord = {
              leaseId,
              workerId: input.workerId,
              projectId: input.projectId,
              requestId: input.requestId,
              runId: input.runId,
              stepId: input.stepId,
              attemptId: input.attemptId,
              slotId: input.slotId,
              poolKind: input.poolKind,
              fenceToken: FactoryLeaseFence.make(nextFence),
              emitterId: input.emitterId,
              emitterEpoch: input.emitterEpoch,
              acquiredAtMs: atMs,
              expiresAtMs,
              revokedAtMs: null,
              releasedAtMs: null,
            };
            return record;
          }),
        )
        .pipe(Effect.mapError(mapLeaseStoreError("Acquire lease")));
    },
  );

  const renew: LeasePort["Service"]["renew"] = Effect.fn("LeaseStore.renew")(function* (input) {
    if (!Number.isFinite(input.extendTtlMs) || input.extendTtlMs < 1) {
      return yield* new LeasePortError({
        reason: "invalid_input",
        leaseId: input.leaseId,
        message: `Lease extendTtlMs must be positive (got ${input.extendTtlMs}).`,
      });
    }
    const clampedExtendTtlMs = Math.min(Math.trunc(input.extendTtlMs), maxLeaseTtlMs);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<LeaseRow>`
              SELECT
                lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
              FROM factory_fleet_leases
              WHERE lease_id = ${input.leaseId}
            `;
          const existing = rows[0];
          if (existing === undefined) {
            return yield* new LeasePortError({
              reason: "not_found",
              leaseId: input.leaseId,
              message: `Lease ${input.leaseId} not found.`,
            });
          }

          const workerState = yield* lookupWorkerState(input.workerId);
          if (workerState?.status === "revoked") {
            return yield* new LeasePortError({
              reason: "worker_revoked",
              leaseId: input.leaseId,
              message: `Worker ${input.workerId} is revoked.`,
            });
          }

          if (
            existing.worker_id !== input.workerId ||
            existing.fence_token !== input.fenceToken ||
            existing.active !== 1 ||
            existing.revoked_at_ms !== null ||
            existing.released_at_ms !== null
          ) {
            return yield* new LeasePortError({
              reason: "stale_fence",
              leaseId: input.leaseId,
              message: `Fence ${input.fenceToken} is stale or inactive for lease ${input.leaseId}.`,
            });
          }

          if (!canContinue(workerState, existing.project_id)) {
            return yield* new LeasePortError({
              reason: "stale_fence",
              leaseId: input.leaseId,
              message: "Worker is no longer eligible for this project.",
            });
          }
          // A renewal can wait for the SQLite writer past its expiry.
          const atMs = yield* serverTimeMs();
          if (existing.expires_at_ms <= atMs) {
            return yield* new LeasePortError({
              reason: "lease_expired",
              leaseId: input.leaseId,
              message: `Lease ${input.leaseId} expired at ${existing.expires_at_ms} before renewal.`,
            });
          }

          const nextExpiresAtMs = atMs + clampedExtendTtlMs;
          yield* sql`
              UPDATE factory_fleet_leases
              SET expires_at_ms = ${nextExpiresAtMs}
              WHERE lease_id = ${input.leaseId}
            `;

          return leaseOfRow({
            ...existing,
            expires_at_ms: nextExpiresAtMs,
          });
        }),
      )
      .pipe(Effect.mapError(mapLeaseStoreError("Renew lease", input.leaseId)));
  });

  const release: LeasePort["Service"]["release"] = Effect.fn("LeaseStore.release")(
    function* (input) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<LeaseRow>`
                SELECT
                  lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                  slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                  acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
                FROM factory_fleet_leases
                WHERE lease_id = ${input.leaseId}
              `;
            const existing = rows[0];
            if (existing === undefined) {
              return yield* new LeasePortError({
                reason: "not_found",
                leaseId: input.leaseId,
                message: `Lease ${input.leaseId} not found.`,
              });
            }

            // A slot release can commit before the worker acknowledges the same lease.
            if (
              existing.worker_id === input.workerId &&
              existing.fence_token === input.fenceToken &&
              existing.active === 0 &&
              existing.revoked_at_ms === null &&
              existing.released_at_ms !== null
            )
              return leaseOfRow(existing);

            if (
              existing.worker_id !== input.workerId ||
              existing.fence_token !== input.fenceToken ||
              existing.active !== 1 ||
              existing.revoked_at_ms !== null ||
              existing.released_at_ms !== null
            ) {
              return yield* new LeasePortError({
                reason: "stale_fence",
                leaseId: input.leaseId,
                message: `Stale fence, wrong worker, or inactive lease releasing ${input.leaseId}.`,
              });
            }

            const releasedAtMs = yield* serverTimeMs();
            if (existing.expires_at_ms <= releasedAtMs) {
              return yield* new LeasePortError({
                reason: "lease_expired",
                leaseId: input.leaseId,
                message: `Lease ${input.leaseId} expired at ${existing.expires_at_ms} before release.`,
              });
            }

            const updatedRows = yield* sql<{ readonly lease_id: string }>`
                UPDATE factory_fleet_leases
                SET released_at_ms = ${releasedAtMs}, active = 0
                WHERE lease_id = ${input.leaseId}
                  AND active = 1
                  AND revoked_at_ms IS NULL
                  AND released_at_ms IS NULL
                RETURNING lease_id
              `;
            if (updatedRows.length === 0) {
              return yield* new LeasePortError({
                reason: "stale_fence",
                leaseId: input.leaseId,
                message: `Lease ${input.leaseId} is no longer active.`,
              });
            }

            return leaseOfRow({
              ...existing,
              released_at_ms: releasedAtMs,
              active: 0,
            });
          }),
        )
        .pipe(Effect.mapError(mapLeaseStoreError("Release lease", input.leaseId)));
    },
  );

  const revokeForWorker: LeasePort["Service"]["revokeForWorker"] = Effect.fn(
    "LeaseStore.revokeForWorker",
  )(function* (workerId, nowMs) {
    const atMs = yield* currentTimeMs(nowMs);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const activeRows = yield* sql<LeaseRow>`
              SELECT
                lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
              FROM factory_fleet_leases
              WHERE worker_id = ${workerId}
                AND revoked_at_ms IS NULL
                AND released_at_ms IS NULL
                AND active = 1
              ORDER BY acquired_at_ms ASC, lease_id ASC
            `;

          if (activeRows.length === 0) return [];

          yield* sql`
              UPDATE factory_fleet_leases
              SET revoked_at_ms = ${atMs}, active = 0
              WHERE worker_id = ${workerId}
                AND revoked_at_ms IS NULL
                AND released_at_ms IS NULL
                AND active = 1
            `;

          return activeRows.map((row) =>
            leaseOfRow({
              ...row,
              revoked_at_ms: atMs,
              active: 0,
            }),
          );
        }),
      )
      .pipe(Effect.mapError(mapLeaseStoreError("Revoke leases for worker")));
  });

  const verifyActiveFence: LeasePort["Service"]["verifyActiveFence"] = Effect.fn(
    "LeaseStore.verifyActiveFence",
  )(
    function* (input) {
      if (input.workerId !== undefined) {
        const callerState = yield* lookupWorkerState(input.workerId).pipe(
          Effect.mapError(mapLeaseStoreError("Verify caller worker state")),
        );
        if (callerState?.status === "revoked") {
          const result: LeaseFenceVerificationResult = {
            valid: false,
            reason: "worker_revoked",
            message: `Worker ${input.workerId} is revoked.`,
          };
          return result;
        }
      }

      const scopedRequestId = input.requestId;
      const activeRows =
        scopedRequestId !== undefined
          ? yield* sql<LeaseRow>`
            SELECT
              lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
              slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
              acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
            FROM factory_fleet_leases
            WHERE request_id = ${scopedRequestId} AND step_id = ${input.stepId} AND active = 1
          `.pipe(Effect.mapError(mapLeaseStoreError("Verify active fence")))
          : yield* sql<LeaseRow>`
            SELECT
              lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
              slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
              acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
            FROM factory_fleet_leases
            WHERE step_id = ${input.stepId} AND active = 1
          `.pipe(Effect.mapError(mapLeaseStoreError("Verify active fence")));

      const candidates = activeRows.filter(
        (row) =>
          (input.attemptId === undefined || row.attempt_id === input.attemptId) &&
          (input.workerId === undefined || row.worker_id === input.workerId) &&
          (input.emitterId === undefined || row.emitter_id === input.emitterId),
      );
      if (activeRows.length > 1 && candidates.length !== 1) {
        return {
          valid: false,
          reason: "stale_fence",
          message: "A unique request is required to verify this step.",
        } as const;
      }
      const active = candidates[0] ?? activeRows[0];

      if (active === undefined) {
        const historyRows =
          scopedRequestId !== undefined
            ? yield* sql<LeaseRow>`
              SELECT
                lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
              FROM factory_fleet_leases
              WHERE request_id = ${scopedRequestId} AND step_id = ${input.stepId} AND fence_token = ${input.fenceToken}
            `.pipe(Effect.mapError(mapLeaseStoreError("Verify historical fence")))
            : yield* sql<LeaseRow>`
              SELECT
                lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
              FROM factory_fleet_leases
              WHERE step_id = ${input.stepId} AND fence_token = ${input.fenceToken}
            `.pipe(Effect.mapError(mapLeaseStoreError("Verify historical fence")));

        const historical =
          historyRows.find(
            (row) =>
              (input.attemptId === undefined || row.attempt_id === input.attemptId) &&
              (input.workerId === undefined || row.worker_id === input.workerId),
          ) ?? historyRows[0];
        if (historical !== undefined) {
          if (historical.revoked_at_ms !== null) {
            return {
              valid: false,
              reason: "lease_revoked",
              message: `Lease ${historical.lease_id} for step ${input.stepId} was revoked.`,
            } as const;
          }
          if (historical.released_at_ms !== null) {
            return {
              valid: false,
              reason: "stale_fence",
              message: `Lease ${historical.lease_id} for step ${input.stepId} was already released.`,
            } as const;
          }
          if (historical.expires_at_ms <= (yield* serverTimeMs())) {
            return {
              valid: false,
              reason: "lease_expired",
              message: `Lease ${historical.lease_id} for step ${input.stepId} has expired.`,
            } as const;
          }
        }

        return {
          valid: false,
          reason: "not_found",
          message: `No active lease exists for step ${input.stepId}.`,
        } as const;
      }

      const ownerState = yield* lookupWorkerState(WorkerId.make(active.worker_id)).pipe(
        Effect.mapError(mapLeaseStoreError("Verify lease owner state")),
      );
      if (ownerState?.status === "revoked") {
        return {
          valid: false,
          reason: "worker_revoked",
          message: `Lease owner worker ${active.worker_id} is revoked.`,
        } as const;
      }

      if (!canContinue(ownerState, active.project_id)) {
        return {
          valid: false,
          reason: "stale_fence",
          message: "Lease owner is no longer eligible for this project.",
        } as const;
      }
      if (active.revoked_at_ms !== null) {
        return {
          valid: false,
          reason: "lease_revoked",
          message: `Lease ${active.lease_id} has been revoked.`,
        } as const;
      }

      if (active.expires_at_ms <= (yield* serverTimeMs())) {
        return {
          valid: false,
          reason: "lease_expired",
          message: `Lease ${active.lease_id} expired at ${active.expires_at_ms}.`,
        } as const;
      }

      if (active.fence_token !== input.fenceToken) {
        return {
          valid: false,
          reason: "stale_fence",
          message: `Stale fence ${input.fenceToken}; current active fence for ${input.stepId} is ${active.fence_token}.`,
        } as const;
      }

      if (input.attemptId !== undefined && active.attempt_id !== input.attemptId) {
        return {
          valid: false,
          reason: "stale_fence",
          message: `Attempt ${input.attemptId} does not match active lease attempt ${active.attempt_id}.`,
        } as const;
      }

      if (input.workerId !== undefined && active.worker_id !== input.workerId) {
        return {
          valid: false,
          reason: "stale_fence",
          message: `Worker ${input.workerId} does not own active lease for ${input.stepId}.`,
        } as const;
      }

      if (input.emitterId !== undefined && active.emitter_id !== input.emitterId) {
        return {
          valid: false,
          reason: "stale_fence",
          message: `Emitter ${input.emitterId} does not match active lease emitter ${active.emitter_id}.`,
        } as const;
      }

      return { valid: true } as const;
    },
    // A released lease and its newly re-authorized owner must never form a valid pair.
    (effect) =>
      sql
        .withTransaction(effect)
        .pipe(Effect.mapError(mapLeaseStoreError("Verify active lease fence"))),
  );

  const getActiveLease: LeasePort["Service"]["getActiveLease"] = Effect.fn(
    "LeaseStore.getActiveLease",
  )(function* (stepId, requestId) {
    const rows =
      requestId !== undefined
        ? yield* sql<LeaseRow>`
            SELECT
              lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
              slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
              acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
            FROM factory_fleet_leases
            WHERE request_id = ${requestId} AND step_id = ${stepId} AND active = 1
          `.pipe(Effect.mapError(mapLeaseStoreError("Get active lease")))
        : yield* sql<LeaseRow>`
            SELECT
              lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
              slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
              acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
            FROM factory_fleet_leases
            WHERE step_id = ${stepId} AND active = 1
          `.pipe(Effect.mapError(mapLeaseStoreError("Get active lease")));

    const atMs = yield* serverTimeMs();
    const live = rows.filter((row) => isActiveAt(row, atMs));
    const row = live[0];
    if (live.length !== 1 || row === undefined) return Option.none();
    return Option.some(leaseOfRow(row));
  });

  const listLeases: LeasePort["Service"]["listLeases"] = Effect.fn("LeaseStore.listLeases")(
    function* (filter) {
      let rows: ReadonlyArray<LeaseRow>;
      if (filter?.requestId !== undefined) {
        rows =
          filter.activeOnly === true
            ? yield* sql<LeaseRow>`
                SELECT
                  lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                  slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                  acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
                FROM factory_fleet_leases
                WHERE request_id = ${filter.requestId} AND active = 1
                ORDER BY acquired_at_ms ASC, lease_id ASC
              `.pipe(Effect.mapError(mapLeaseStoreError("List leases")))
            : yield* sql<LeaseRow>`
                SELECT
                  lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                  slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                  acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
                FROM factory_fleet_leases
                WHERE request_id = ${filter.requestId}
                ORDER BY acquired_at_ms ASC, lease_id ASC
              `.pipe(Effect.mapError(mapLeaseStoreError("List leases")));
      } else if (filter?.workerId !== undefined) {
        rows =
          filter.activeOnly === true
            ? yield* sql<LeaseRow>`
                SELECT
                  lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                  slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                  acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
                FROM factory_fleet_leases
                WHERE worker_id = ${filter.workerId} AND active = 1
                ORDER BY acquired_at_ms ASC, lease_id ASC
              `.pipe(Effect.mapError(mapLeaseStoreError("List leases")))
            : yield* sql<LeaseRow>`
                SELECT
                  lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                  slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                  acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
                FROM factory_fleet_leases
                WHERE worker_id = ${filter.workerId}
                ORDER BY acquired_at_ms ASC, lease_id ASC
              `.pipe(Effect.mapError(mapLeaseStoreError("List leases")));
      } else if (filter?.projectId !== undefined) {
        rows =
          filter.activeOnly === true
            ? yield* sql<LeaseRow>`
                SELECT
                  lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                  slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                  acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
                FROM factory_fleet_leases
                WHERE project_id = ${filter.projectId} AND active = 1
                ORDER BY acquired_at_ms ASC, lease_id ASC
              `.pipe(Effect.mapError(mapLeaseStoreError("List leases")))
            : yield* sql<LeaseRow>`
                SELECT
                  lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
                  slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
                  acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
                FROM factory_fleet_leases
                WHERE project_id = ${filter.projectId}
                ORDER BY acquired_at_ms ASC, lease_id ASC
              `.pipe(Effect.mapError(mapLeaseStoreError("List leases")));
      } else {
        rows = yield* sql<LeaseRow>`
            SELECT
              lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
              slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
              acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
            FROM factory_fleet_leases
            ORDER BY acquired_at_ms ASC, lease_id ASC
          `.pipe(Effect.mapError(mapLeaseStoreError("List leases")));
      }

      const atMs = yield* serverTimeMs();
      return rows
        .filter((row) => {
          if (filter?.workerId !== undefined && row.worker_id !== filter.workerId) return false;
          if (filter?.projectId !== undefined && row.project_id !== filter.projectId) {
            return false;
          }
          if (filter?.requestId !== undefined && row.request_id !== filter.requestId) {
            return false;
          }
          if (filter?.activeOnly && !isActiveAt(row, atMs)) return false;
          return true;
        })
        .map(leaseOfRow);
    },
  );

  return LeasePort.of({
    acquire,
    renew,
    release,
    revokeForWorker,
    verifyActiveFence,
    getActiveLease,
    listLeases,
  });
});

export const layerWith = (
  options?: LeaseStoreOptions,
): Layer.Layer<LeasePort, never, SqlClient.SqlClient> => Layer.effect(LeasePort, make(options));

export const layer: Layer.Layer<LeasePort, never, SqlClient.SqlClient> = layerWith();
