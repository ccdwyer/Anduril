import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  SlotId,
  WorkerId,
  type AffinityReassignmentReason,
  type PlacementHistoryEntry,
  type SlotPoolKind,
  type WorkerCapability,
  type WorkerDescriptor,
} from "@t3tools/contracts/factoryFleet";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { SchedulerPortError, type RecordPlacementInput } from "./SchedulerPort.ts";

interface AffinityRow {
  readonly request_id: string;
  readonly project_id: string;
  readonly preferred_worker_id: string;
  readonly updated_at_ms: number;
}

interface PlacementRow {
  readonly request_id: string;
  readonly project_id: string;
  readonly worker_id: string;
  readonly slot_id: string | null;
  readonly pool_kind: SlotPoolKind;
  readonly from_worker_id: string | null;
  readonly reassignment_reason: AffinityReassignmentReason | null;
  readonly reason_text: string | null;
  readonly recorded_at_ms: number;
}

export interface RequestAffinityRecord {
  readonly requestId: FactoryRequestId;
  readonly projectId: ProjectId;
  readonly preferredWorkerId: WorkerId;
  readonly updatedAtMs: number;
}

export interface EvaluateReassignmentInput {
  readonly preferredWorkerId: WorkerId;
  readonly preferredWorker: WorkerDescriptor | undefined;
  readonly targetWorkerId: WorkerId;
  readonly projectId: ProjectId;
  readonly requiredCapabilities: ReadonlyArray<WorkerCapability>;
  readonly explicitReason?: AffinityReassignmentReason | null;
}

export interface ReassignmentDecision {
  readonly reason: AffinityReassignmentReason;
  readonly message: string;
}

const storeError = (cause: unknown): SchedulerPortError =>
  new SchedulerPortError({
    reason: "store",
    message: `Affinity policy store operation failed: ${String(cause)}`,
  });

const placementOfRow = (row: PlacementRow): PlacementHistoryEntry => ({
  workerId: WorkerId.make(row.worker_id),
  slotId: row.slot_id === null ? null : SlotId.make(row.slot_id),
  poolKind: row.pool_kind,
  fromWorkerId: row.from_worker_id === null ? null : WorkerId.make(row.from_worker_id),
  reassignmentReason: row.reassignment_reason,
  reasonText: row.reason_text,
  recordedAtMs: row.recorded_at_ms,
});

/** Produces a concise, PM-visible host move summary for the activity panel and placement history. */
export const formatReassignmentMessage = (
  fromWorkerId: WorkerId,
  toWorkerId: WorkerId,
  reason: AffinityReassignmentReason,
): string => {
  switch (reason) {
    case "preferred_worker_draining":
      return `Moved from ${fromWorkerId} to ${toWorkerId} (${fromWorkerId} is paused).`;
    case "preferred_worker_revoked":
      return `Moved from ${fromWorkerId} to ${toWorkerId} (${fromWorkerId} was revoked).`;
    case "preferred_worker_offline":
      return `Moved from ${fromWorkerId} to ${toWorkerId} (${fromWorkerId} is offline).`;
    case "slot_occupied_timeout":
      return `Moved from ${fromWorkerId} to ${toWorkerId} (${fromWorkerId} slot remained occupied past grace window).`;
    case "capability_mismatch":
      return `Moved from ${fromWorkerId} to ${toWorkerId} (${fromWorkerId} no longer matches required capabilities or project allowlist).`;
    case "lease_expired":
      return `Moved from ${fromWorkerId} to ${toWorkerId} (previous lease on ${fromWorkerId} expired).`;
    case "operator_override":
      return `Moved from ${fromWorkerId} to ${toWorkerId} (operator override).`;
  }
};

/** Derives the exact `AffinityReassignmentReason` and human-readable move summary. */
export const classifyReassignment = (input: EvaluateReassignmentInput): ReassignmentDecision => {
  if (input.explicitReason !== undefined && input.explicitReason !== null) {
    return {
      reason: input.explicitReason,
      message: formatReassignmentMessage(
        input.preferredWorkerId,
        input.targetWorkerId,
        input.explicitReason,
      ),
    };
  }

  let reason: AffinityReassignmentReason;
  const preferred = input.preferredWorker;
  if (preferred === undefined || preferred.status === "offline") {
    reason = "preferred_worker_offline";
  } else if (preferred.status === "draining") {
    reason = "preferred_worker_draining";
  } else if (preferred.status === "revoked") {
    reason = "preferred_worker_revoked";
  } else if (
    (preferred.allowedProjectIds !== null &&
      !preferred.allowedProjectIds.includes(input.projectId)) ||
    !input.requiredCapabilities.every((cap) => preferred.capabilities.includes(cap))
  ) {
    reason = "capability_mismatch";
  } else {
    reason = "slot_occupied_timeout";
  }

  return {
    reason,
    message: formatReassignmentMessage(input.preferredWorkerId, input.targetWorkerId, reason),
  };
};

/**
 * C1-8 sticky machine affinity & placement history service backed by
 * `factory_request_affinity` and `factory_placement_history`.
 */
export class AffinityPolicy extends Context.Service<
  AffinityPolicy,
  {
    readonly getPreferredWorker: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<Option.Option<RequestAffinityRecord>, SchedulerPortError>;
    readonly setPreferredWorker: (input: {
      readonly requestId: FactoryRequestId;
      readonly projectId: ProjectId;
      readonly workerId: WorkerId;
      readonly updatedAtMs?: number;
    }) => Effect.Effect<RequestAffinityRecord, SchedulerPortError>;
    readonly evaluateReassignment: (input: EvaluateReassignmentInput) => ReassignmentDecision;
    readonly recordPlacement: (
      input: RecordPlacementInput,
    ) => Effect.Effect<PlacementHistoryEntry, SchedulerPortError>;
    readonly getPlacementHistory: (requestId: FactoryRequestId) => Effect.Effect<
      {
        readonly projectId: ProjectId | null;
        readonly entries: ReadonlyArray<PlacementHistoryEntry>;
      },
      SchedulerPortError
    >;
  }
>()("t3/factory/fleet/scheduler/AffinityPolicy") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const getPreferredWorker: AffinityPolicy["Service"]["getPreferredWorker"] = Effect.fn(
    "AffinityPolicy.getPreferredWorker",
  )(function* (requestId) {
    const [row] = yield* sql<AffinityRow>`
      SELECT request_id, project_id, preferred_worker_id, updated_at_ms
      FROM factory_request_affinity
      WHERE request_id = ${requestId}
    `.pipe(Effect.mapError(storeError));

    if (row === undefined) return Option.none();
    return Option.some({
      requestId,
      projectId: ProjectId.make(row.project_id),
      preferredWorkerId: WorkerId.make(row.preferred_worker_id),
      updatedAtMs: row.updated_at_ms,
    });
  });

  const setPreferredWorker: AffinityPolicy["Service"]["setPreferredWorker"] = Effect.fn(
    "AffinityPolicy.setPreferredWorker",
  )(function* (input) {
    const updatedAtMs = input.updatedAtMs ?? (yield* Clock.currentTimeMillis);
    yield* sql`
      INSERT INTO factory_request_affinity (
        request_id, project_id, preferred_worker_id, updated_at_ms
      ) VALUES (
        ${input.requestId}, ${input.projectId}, ${input.workerId}, ${updatedAtMs}
      )
      ON CONFLICT (request_id) DO UPDATE SET
        project_id = excluded.project_id,
        preferred_worker_id = excluded.preferred_worker_id,
        updated_at_ms = excluded.updated_at_ms
    `.pipe(Effect.mapError(storeError));

    return {
      requestId: input.requestId,
      projectId: input.projectId,
      preferredWorkerId: input.workerId,
      updatedAtMs,
    };
  });

  const recordPlacement: AffinityPolicy["Service"]["recordPlacement"] = Effect.fn(
    "AffinityPolicy.recordPlacement",
  )(function* (input) {
    const recordedAtMs = input.recordedAtMs ?? (yield* Clock.currentTimeMillis);
    const fromWorkerId = input.fromWorkerId ?? null;
    const reassignmentReason = input.reassignmentReason ?? null;
    const reasonText =
      input.reasonText ??
      (fromWorkerId !== null && reassignmentReason !== null
        ? formatReassignmentMessage(fromWorkerId, input.workerId, reassignmentReason)
        : null);

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO factory_request_affinity (
              request_id, project_id, preferred_worker_id, updated_at_ms
            ) VALUES (
              ${input.requestId}, ${input.projectId}, ${input.workerId}, ${recordedAtMs}
            )
            ON CONFLICT (request_id) DO UPDATE SET
              project_id = excluded.project_id,
              preferred_worker_id = excluded.preferred_worker_id,
              updated_at_ms = excluded.updated_at_ms
          `;

          yield* sql`
            INSERT INTO factory_placement_history (
              request_id, project_id, worker_id, slot_id, pool_kind,
              from_worker_id, reassignment_reason, reason_text, recorded_at_ms
            ) VALUES (
              ${input.requestId},
              ${input.projectId},
              ${input.workerId},
              ${input.slotId},
              ${input.poolKind},
              ${fromWorkerId},
              ${reassignmentReason},
              ${reasonText},
              ${recordedAtMs}
            )
          `;
        }),
      )
      .pipe(Effect.mapError(storeError));

    return {
      workerId: input.workerId,
      slotId: input.slotId,
      poolKind: input.poolKind,
      fromWorkerId,
      reassignmentReason,
      reasonText,
      recordedAtMs,
    };
  });

  const getPlacementHistory: AffinityPolicy["Service"]["getPlacementHistory"] = Effect.fn(
    "AffinityPolicy.getPlacementHistory",
  )(function* (requestId) {
    const rows = yield* sql<PlacementRow>`
      SELECT request_id, project_id, worker_id, slot_id, pool_kind,
             from_worker_id, reassignment_reason, reason_text, recorded_at_ms
      FROM factory_placement_history
      WHERE request_id = ${requestId}
      ORDER BY recorded_at_ms ASC, placement_id ASC
    `.pipe(Effect.mapError(storeError));

    const firstRow = rows[0];
    return {
      projectId: firstRow === undefined ? null : ProjectId.make(firstRow.project_id),
      entries: rows.map(placementOfRow),
    };
  });

  return AffinityPolicy.of({
    getPreferredWorker,
    setPreferredWorker,
    evaluateReassignment: classifyReassignment,
    recordPlacement,
    getPlacementHistory,
  });
});

export const layer = Layer.effect(AffinityPolicy, make);
