// oxlint-disable-next-line effecttsgo/node-builtin-import -- Collision-free UUIDs for durable slot transfer records across restarts.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import type { LeaseId, LeaseRecord, SlotId } from "@t3tools/contracts/factoryFleet";
import {
  FactoryWorkflowCompError,
  type SlotHandoffMode,
  type WorkflowEdgeId,
} from "@t3tools/contracts/factoryWorkflows";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { SchedulerPort, type SlotRecord } from "../fleet/scheduler/SchedulerPort.ts";

export interface TrackedWorkflowHold {
  readonly holdId: string;
  readonly kind: "steering" | "publication" | "resource";
  readonly release?: () => Effect.Effect<void>;
}

export interface PrepareSlotHandoffInput {
  readonly edgeId: WorkflowEdgeId;
  readonly parentRunId: FactoryRunId;
  readonly childRunId: FactoryRunId;
  readonly childStepId: FactoryStepId;
  readonly childRequestId?: FactoryRequestId;
  readonly projectId: ProjectId;
  readonly slotHandoff: SlotHandoffMode;
  readonly slotId: SlotId | null;
}

export interface PrepareSlotHandoffResult {
  readonly slotTransferred: boolean;
  readonly releasedBeforeCall: boolean;
  readonly transferId: string | null;
  readonly slot: SlotRecord | null;
}

export interface ReleaseRunResourcesResult {
  readonly releasedSlotIds: ReadonlyArray<SlotId>;
  readonly releasedLeaseIds: ReadonlyArray<LeaseId>;
  readonly releasedHoldIds: ReadonlyArray<string>;
}

export interface ActiveWorkflowResourcesSnapshot {
  readonly activeSlots: ReadonlyArray<SlotRecord>;
  readonly activeLeases: ReadonlyArray<LeaseRecord>;
  readonly activeHolds: ReadonlyArray<{
    readonly runId: FactoryRunId;
    readonly holdId: string;
    readonly kind: TrackedWorkflowHold["kind"];
  }>;
}

/**
 * C2-11 cross-child resource & slot manager.
 * Prevents single-interactive-slot deadlocks by releasing or atomically transferring parent slots
 * via C1 `SchedulerPort.transferSlot` before child execution, and guarantees via `Effect.ensuring`
 * that cancellation or timeout leaves `0` slots, leases (`LeasePort.release`), or active holds.
 */
export class WorkflowResourceManager extends Context.Service<
  WorkflowResourceManager,
  {
    readonly registerSlot: (runId: FactoryRunId, slotId: SlotId) => Effect.Effect<void>;
    readonly registerLease: (runId: FactoryRunId, lease: LeaseRecord) => Effect.Effect<void>;
    readonly registerHold: (runId: FactoryRunId, hold: TrackedWorkflowHold) => Effect.Effect<void>;
    readonly bindChildRunAliases: (
      temporaryRunId: FactoryRunId,
      actualRunId: FactoryRunId,
    ) => Effect.Effect<void>;
    readonly prepareSlotHandoff: (
      input: PrepareSlotHandoffInput,
    ) => Effect.Effect<PrepareSlotHandoffResult, FactoryWorkflowCompError>;
    readonly releaseRunResources: (
      runId: FactoryRunId,
      reason: string,
    ) => Effect.Effect<ReleaseRunResourcesResult, FactoryWorkflowCompError>;
    readonly withGuaranteedCleanup: <A, E, R>(
      runIds: ReadonlyArray<FactoryRunId>,
      reason: string,
      effect: Effect.Effect<A, E, R>,
      options?: { readonly onFailureOrInterruptOnly?: boolean },
    ) => Effect.Effect<A, E, R>;
    readonly inspectActiveResources: (
      runId?: FactoryRunId,
    ) => Effect.Effect<ActiveWorkflowResourcesSnapshot, FactoryWorkflowCompError>;
    readonly reconcileStaleSlotTransfers: () => Effect.Effect<number, FactoryWorkflowCompError>;
  }
>()("t3/factory/workflows/WorkflowResourceManager") {}

const storeError = (message: string, cause: unknown): FactoryWorkflowCompError =>
  new FactoryWorkflowCompError({
    reason: "store",
    message: `${message}: ${String(cause)}`,
  });

const make = Effect.gen(function* () {
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const schedulerOpt = yield* Effect.serviceOption(SchedulerPort);
  const leasePortOpt = yield* Effect.serviceOption(LeasePort);

  const slotsByRun = new Map<FactoryRunId, Set<SlotId>>();
  const leasesByRun = new Map<FactoryRunId, Map<LeaseId, LeaseRecord>>();
  const holdsByRun = new Map<FactoryRunId, Map<string, TrackedWorkflowHold>>();
  const runAliases = new Map<FactoryRunId, Set<FactoryRunId>>();

  const addSlotTracking = (runId: FactoryRunId, slotId: SlotId) => {
    const existing = slotsByRun.get(runId) ?? new Set<SlotId>();
    existing.add(slotId);
    slotsByRun.set(runId, existing);
  };

  const removeSlotTracking = (runId: FactoryRunId, slotId: SlotId) => {
    const existing = slotsByRun.get(runId);
    if (existing === undefined) return;
    existing.delete(slotId);
    if (existing.size === 0) {
      slotsByRun.delete(runId);
    }
  };

  const expandRunIds = (runId: FactoryRunId): ReadonlySet<FactoryRunId> => {
    const expanded = new Set<FactoryRunId>([runId]);
    const aliases = runAliases.get(runId);
    if (aliases !== undefined) {
      for (const alias of aliases) {
        expanded.add(alias);
      }
    }
    return expanded;
  };

  const registerSlot: WorkflowResourceManager["Service"]["registerSlot"] = Effect.fn(
    "WorkflowResourceManager.registerSlot",
  )((runId, slotId) =>
    Effect.sync(() => {
      addSlotTracking(runId, slotId);
    }),
  );

  const registerLease: WorkflowResourceManager["Service"]["registerLease"] = Effect.fn(
    "WorkflowResourceManager.registerLease",
  )((runId, lease) =>
    Effect.sync(() => {
      const existing = leasesByRun.get(runId) ?? new Map<LeaseId, LeaseRecord>();
      existing.set(lease.leaseId, lease);
      leasesByRun.set(runId, existing);
      addSlotTracking(runId, lease.slotId);
    }),
  );

  const registerHold: WorkflowResourceManager["Service"]["registerHold"] = Effect.fn(
    "WorkflowResourceManager.registerHold",
  )((runId, hold) =>
    Effect.sync(() => {
      const existing = holdsByRun.get(runId) ?? new Map<string, TrackedWorkflowHold>();
      existing.set(hold.holdId, hold);
      holdsByRun.set(runId, existing);
    }),
  );

  const bindChildRunAliases: WorkflowResourceManager["Service"]["bindChildRunAliases"] = Effect.fn(
    "WorkflowResourceManager.bindChildRunAliases",
  )((temporaryRunId, actualRunId) =>
    Effect.sync(() => {
      if (temporaryRunId === actualRunId) return;
      const forActual = runAliases.get(actualRunId) ?? new Set<FactoryRunId>();
      forActual.add(temporaryRunId);
      runAliases.set(actualRunId, forActual);

      const forTemp = runAliases.get(temporaryRunId) ?? new Set<FactoryRunId>();
      forTemp.add(actualRunId);
      runAliases.set(temporaryRunId, forTemp);

      const tempSlots = slotsByRun.get(temporaryRunId);
      if (tempSlots !== undefined) {
        for (const slotId of tempSlots) {
          addSlotTracking(actualRunId, slotId);
        }
      }
    }),
  );

  const persistTransferRow = Effect.fn("WorkflowResourceManager.persistTransferRow")(
    function* (input: {
      readonly transferId: string;
      readonly edgeId: WorkflowEdgeId;
      readonly slotId: SlotId;
      readonly projectId: ProjectId;
      readonly fromRunId: FactoryRunId;
      readonly toRunId: FactoryRunId | null;
      readonly handoffMode: "release_before_call" | "transfer_to_child";
      readonly state: "active" | "transferred" | "released";
      readonly createdAtMs: number;
      readonly releasedAtMs: number | null;
    }) {
      if (Option.isNone(sqlOpt)) return;
      const sql = sqlOpt.value;
      yield* sql`
        INSERT INTO factory_workflow_slot_transfers (
          transfer_id, edge_id, slot_id, project_id, from_run_id, to_run_id,
          handoff_mode, state, created_at_ms, released_at_ms
        ) VALUES (
          ${input.transferId}, ${input.edgeId}, ${input.slotId}, ${input.projectId},
          ${input.fromRunId}, ${input.toRunId}, ${input.handoffMode}, ${input.state},
          ${input.createdAtMs}, ${input.releasedAtMs}
        )
      `.pipe(
        Effect.mapError((cause) =>
          storeError("Failed to persist workflow slot transfer record", cause),
        ),
      );
    },
  );

  const markSlotTransfersReleased = Effect.fn("WorkflowResourceManager.markSlotTransfersReleased")(
    function* (
      slotIds: ReadonlyArray<SlotId>,
      owners: ReadonlySet<FactoryRunId>,
      releasedAtMs: number,
    ) {
      if (Option.isNone(sqlOpt) || slotIds.length === 0) return;
      const sql = sqlOpt.value;
      for (const slotId of slotIds) {
        yield* sql`
          UPDATE factory_workflow_slot_transfers
          SET state = 'released', released_at_ms = COALESCE(released_at_ms, ${releasedAtMs})
          WHERE slot_id = ${slotId} AND to_run_id IN ${sql.in([...owners])} AND state != 'released'
        `.pipe(
          Effect.mapError((cause) =>
            storeError(`Failed to mark slot transfer released for ${slotId}`, cause),
          ),
        );
      }
    },
  );

  const prepareSlotHandoff: WorkflowResourceManager["Service"]["prepareSlotHandoff"] = Effect.fn(
    "WorkflowResourceManager.prepareSlotHandoff",
  )(function* (input) {
    if (input.slotHandoff === "none" || input.slotId === null) {
      return {
        slotTransferred: false,
        releasedBeforeCall: false,
        transferId: null,
        slot: null,
      };
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const transferId = `slot-xfer:${NodeCrypto.randomUUID()}`;

    if (Option.isNone(schedulerOpt)) {
      return yield* new FactoryWorkflowCompError({
        reason: "slot_handoff_failed",
        message: `Cannot perform slot handoff "${input.slotHandoff}" for slot "${input.slotId}" without SchedulerPort.`,
      });
    }

    const scheduler = schedulerOpt.value;

    if (input.slotHandoff === "release_before_call") {
      // CAS release: only release the slot if currently owned by parentRunId.
      const released = yield* scheduler.releaseSlot(input.slotId, input.parentRunId, nowMs).pipe(
        Effect.mapError(
          (err) =>
            new FactoryWorkflowCompError({
              reason: "slot_handoff_failed",
              message: `Failed to release parent slot "${input.slotId}" before child Call: ${err.message}`,
            }),
        ),
      );
      removeSlotTracking(input.parentRunId, input.slotId);
      yield* persistTransferRow({
        transferId,
        edgeId: input.edgeId,
        slotId: input.slotId,
        projectId: input.projectId,
        fromRunId: input.parentRunId,
        toRunId: null,
        handoffMode: "release_before_call",
        state: "released",
        createdAtMs: nowMs,
        releasedAtMs: nowMs,
      });
      return {
        slotTransferred: false,
        releasedBeforeCall: true,
        transferId,
        slot: released,
      };
    }

    // `transfer_to_child`: atomically hand the parent's slot to the child run via C1 SchedulerPort.
    const transferred = yield* scheduler
      .transferSlot({
        slotId: input.slotId,
        fromRunId: input.parentRunId,
        toRunId: input.childRunId,
        toStepId: input.childStepId,
        ...(input.childRequestId === undefined ? {} : { toRequestId: input.childRequestId }),
        projectId: input.projectId,
        nowMs,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new FactoryWorkflowCompError({
              reason: "slot_handoff_failed",
              message: `Failed to transfer slot "${input.slotId}" from "${input.parentRunId}" to "${input.childRunId}": ${err.message}`,
            }),
        ),
      );

    removeSlotTracking(input.parentRunId, input.slotId);
    addSlotTracking(input.childRunId, input.slotId);

    yield* persistTransferRow({
      transferId,
      edgeId: input.edgeId,
      slotId: input.slotId,
      projectId: input.projectId,
      fromRunId: input.parentRunId,
      toRunId: input.childRunId,
      handoffMode: "transfer_to_child",
      state: "transferred",
      createdAtMs: nowMs,
      releasedAtMs: null,
    });

    return {
      slotTransferred: true,
      releasedBeforeCall: false,
      transferId,
      slot: transferred,
    };
  });

  const releaseRunResources: WorkflowResourceManager["Service"]["releaseRunResources"] = Effect.fn(
    "WorkflowResourceManager.releaseRunResources",
  )(function* (runId, _reason) {
    const nowMs = yield* Clock.currentTimeMillis;
    const targetRunIds = expandRunIds(runId);

    const releasedSlotSet = new Set<SlotId>();
    const releasedLeaseSet = new Set<LeaseId>();
    const releasedHoldIds: Array<string> = [];
    let cleanupError: FactoryWorkflowCompError | undefined;
    const rememberStoreError = (error: { reason: string; message: string }) =>
      Effect.sync(() => {
        if (error.reason === "store")
          cleanupError ??= storeError("Workflow cleanup could not be confirmed", error.message);
      });

    // 1. Collect tracked leases + any active leases reported by C1 LeasePort for this run.
    const leasesToRelease = new Map<LeaseId, LeaseRecord>();
    for (const id of targetRunIds) {
      const tracked = leasesByRun.get(id);
      if (tracked !== undefined) {
        for (const [leaseId, lease] of tracked.entries()) {
          leasesToRelease.set(leaseId, lease);
        }
        leasesByRun.delete(id);
      }
    }

    if (Option.isSome(leasePortOpt)) {
      const activeLeases = yield* leasePortOpt.value.listLeases({ activeOnly: true }).pipe(
        Effect.tapError(rememberStoreError),
        Effect.orElseSucceed(() => [] as ReadonlyArray<LeaseRecord>),
      );
      for (const lease of activeLeases) {
        if (targetRunIds.has(lease.runId)) {
          leasesToRelease.set(lease.leaseId, lease);
        }
      }

      for (const lease of leasesToRelease.values()) {
        if (lease.releasedAtMs !== null || lease.revokedAtMs !== null) continue;
        yield* leasePortOpt.value
          .release({
            leaseId: lease.leaseId,
            workerId: lease.workerId,
            fenceToken: lease.fenceToken,
            nowMs,
          })
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                releasedLeaseSet.add(lease.leaseId);
              }),
            ),
            // Already released/revoked/expired leases should never block releasing other resources.
            Effect.catch(rememberStoreError),
          );
      }
      // A slot cannot be reassigned while its previous lease may still be active.
      if (cleanupError) return yield* cleanupError;
    } else {
      for (const leaseId of leasesToRelease.keys()) {
        releasedLeaseSet.add(leaseId);
      }
    }

    // 2. Collect tracked slots + any occupied slots reported by C1 SchedulerPort for this run.
    const candidateSlots = new Set<SlotId>();
    const noLongerOwned: SlotId[] = [];
    for (const id of targetRunIds) {
      const tracked = slotsByRun.get(id);
      if (tracked !== undefined) {
        for (const slotId of tracked) {
          candidateSlots.add(slotId);
        }
      }
    }
    for (const lease of leasesToRelease.values()) {
      candidateSlots.add(lease.slotId);
    }

    if (Option.isSome(schedulerOpt)) {
      const occupied = yield* schedulerOpt.value.listSlots({ occupiedOnly: true }).pipe(
        Effect.tapError(rememberStoreError),
        Effect.orElseSucceed(() => [] as ReadonlyArray<SlotRecord>),
      );
      for (const slot of occupied) {
        if (slot.occupiedByRunId !== null && targetRunIds.has(slot.occupiedByRunId)) {
          candidateSlots.add(slot.slotId);
        }
      }

      for (const slotId of candidateSlots) {
        const currentSlots = yield* schedulerOpt.value.listSlots({ occupiedOnly: true }).pipe(
          Effect.tapError(rememberStoreError),
          Effect.orElseSucceed(() => [] as ReadonlyArray<SlotRecord>),
        );
        const match = currentSlots.find((s) => s.slotId === slotId);
        // Only release if currently owned by one of targetRunIds using atomic CAS (never steal a slot reclaimed by another run).
        if (
          match === undefined ||
          match.occupiedByRunId === null ||
          !targetRunIds.has(match.occupiedByRunId)
        ) {
          noLongerOwned.push(slotId);
          continue;
        }
        const ownerRunId = match.occupiedByRunId;
        yield* schedulerOpt.value.releaseSlot(slotId, ownerRunId, nowMs).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              releasedSlotSet.add(slotId);
            }),
          ),
          Effect.catch(rememberStoreError),
        );
      }
    } else {
      for (const slotId of candidateSlots) {
        releasedSlotSet.add(slotId);
      }
    }

    // 3. Release all active holds tracked for this run.
    for (const id of targetRunIds) {
      const holds = holdsByRun.get(id);
      if (holds === undefined) continue;
      holdsByRun.delete(id);
      for (const hold of holds.values()) {
        if (hold.release !== undefined) {
          yield* hold.release().pipe(Effect.ignore);
        }
        releasedHoldIds.push(hold.holdId);
      }
    }

    const releasedSlotIds = [...releasedSlotSet];
    if (cleanupError) return yield* cleanupError;
    // A retry can find a free slot after the scheduler succeeded but the transfer write failed.
    yield* markSlotTransfersReleased([...releasedSlotIds, ...noLongerOwned], targetRunIds, nowMs);
    for (const id of targetRunIds) {
      for (const slotId of candidateSlots) removeSlotTracking(id, slotId);
      for (const alias of runAliases.get(id) ?? []) runAliases.get(alias)?.delete(id);
      runAliases.delete(id);
    }

    return {
      releasedSlotIds,
      releasedLeaseIds: [...releasedLeaseSet],
      releasedHoldIds,
    };
  });

  const withGuaranteedCleanup: WorkflowResourceManager["Service"]["withGuaranteedCleanup"] = (
    runIds,
    reason,
    effect,
    options,
  ) => {
    const cleanupAll = Effect.forEach(
      runIds,
      (id) => releaseRunResources(id, reason).pipe(Effect.ignore),
      { discard: true },
    );
    if (options?.onFailureOrInterruptOnly === true) {
      return effect.pipe(Effect.onError(() => cleanupAll));
    }
    return effect.pipe(Effect.ensuring(cleanupAll));
  };

  const inspectActiveResources: WorkflowResourceManager["Service"]["inspectActiveResources"] =
    Effect.fn("WorkflowResourceManager.inspectActiveResources")(function* (runId) {
      const filterSet = runId === undefined ? null : expandRunIds(runId);

      const allOccupiedSlots = Option.isSome(schedulerOpt)
        ? yield* schedulerOpt.value
            .listSlots({ occupiedOnly: true })
            .pipe(
              Effect.mapError((err) =>
                storeError("Failed to inspect active scheduler slots", err.message),
              ),
            )
        : [];
      const activeSlots =
        filterSet === null
          ? allOccupiedSlots
          : allOccupiedSlots.filter(
              (slot) => slot.occupiedByRunId !== null && filterSet.has(slot.occupiedByRunId),
            );

      const allActiveLeases = Option.isSome(leasePortOpt)
        ? yield* leasePortOpt.value
            .listLeases({ activeOnly: true })
            .pipe(
              Effect.mapError((err) => storeError("Failed to inspect active leases", err.message)),
            )
        : [];
      const activeLeases =
        filterSet === null
          ? allActiveLeases
          : allActiveLeases.filter((lease) => filterSet.has(lease.runId));

      const activeHolds: Array<{
        readonly runId: FactoryRunId;
        readonly holdId: string;
        readonly kind: TrackedWorkflowHold["kind"];
      }> = [];
      for (const [trackedRunId, holds] of holdsByRun.entries()) {
        if (filterSet !== null && !filterSet.has(trackedRunId)) continue;
        for (const hold of holds.values()) {
          activeHolds.push({
            runId: trackedRunId,
            holdId: hold.holdId,
            kind: hold.kind,
          });
        }
      }

      return {
        activeSlots,
        activeLeases,
        activeHolds,
      };
    });

  const reconcileStaleSlotTransfers: WorkflowResourceManager["Service"]["reconcileStaleSlotTransfers"] =
    Effect.fn("WorkflowResourceManager.reconcileStaleSlotTransfers")(function* () {
      if (Option.isNone(sqlOpt) || Option.isNone(schedulerOpt)) return 0;
      const sql = sqlOpt.value;
      const tableCheck = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_workflow_slot_transfers'
      `.pipe(Effect.mapError((cause) => storeError("Failed checking slot transfers table", cause)));
      if (tableCheck.length === 0) return 0;

      const openTransfers = yield* sql<{
        readonly transfer_id: string;
        readonly slot_id: SlotId;
        readonly to_run_id: FactoryRunId | null;
      }>`
        SELECT transfer_id, slot_id, to_run_id
        FROM factory_workflow_slot_transfers
        WHERE state = 'transferred'
      `.pipe(Effect.mapError((cause) => storeError("Failed listing transferred slots", cause)));
      if (openTransfers.length === 0) return 0;

      // A free slot disappears from scheduler listings even when its release receipt is still due.
      for (const row of openTransfers) {
        if (row.to_run_id !== null) addSlotTracking(row.to_run_id, row.slot_id);
      }
      const occupiedSlots = yield* schedulerOpt.value
        .listSlots({ occupiedOnly: true })
        .pipe(Effect.mapError((cause) => storeError("Failed checking transferred slots", cause)));
      const ownerBySlot = new Map<string, string | null>(
        occupiedSlots.map((slot) => [slot.slotId, slot.occupiedByRunId]),
      );

      const nowMs = yield* Clock.currentTimeMillis;
      let reconciled = 0;
      for (const row of openTransfers) {
        const currentOwner = ownerBySlot.get(row.slot_id) ?? null;
        if (row.to_run_id === null || currentOwner !== row.to_run_id) {
          yield* sql`
            UPDATE factory_workflow_slot_transfers
            SET state = 'released', released_at_ms = COALESCE(released_at_ms, ${nowMs})
            WHERE transfer_id = ${row.transfer_id} AND state = 'transferred'
          `.pipe(
            Effect.mapError((cause) => storeError("Failed reconciling stale transfer", cause)),
          );
          if (row.to_run_id !== null) removeSlotTracking(row.to_run_id, row.slot_id);
          reconciled += 1;
        }
      }
      return reconciled;
    });

  // Startup reconciliation for any transferred slots orphaned across restarts.
  yield* reconcileStaleSlotTransfers().pipe(Effect.ignore);

  return WorkflowResourceManager.of({
    registerSlot,
    registerLease,
    registerHold,
    bindChildRunAliases,
    prepareSlotHandoff,
    releaseRunResources,
    withGuaranteedCleanup,
    inspectActiveResources,
    reconcileStaleSlotTransfers,
  });
});

export const layer = Layer.effect(WorkflowResourceManager, make);
