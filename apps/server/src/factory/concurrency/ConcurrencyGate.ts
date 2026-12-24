/**
 * Overlap-aware admission and fair local slots (M5-4). Runs before a step's lease is taken and only
 * holds work back: an admitted step still needs its own lease and fence. Overlap admission lasts
 * until the request's change lands or it stops, since a writer on the old base would conflict.
 */
import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import {
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryRequestId,
  FactoryStepId,
  FactoryRunId,
  FactoryWaitId,
} from "@t3tools/contracts/factory";
import { FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import {
  FACTORY_COORDINATOR_EMITTER_PREFIX,
  FACTORY_WAIT_THRESHOLDS,
} from "@t3tools/shared/factoryActivity";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isRequestSettled } from "../collaboration/RequestSettled.ts";
import { LOCAL_COORDINATOR_WORKER_ID } from "../execution/LocalCoordinatorWorker.ts";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import type { StepHandler } from "../interpreter/ControlFlowExecutor.ts";
import {
  allocateSlots,
  holdOverlapping,
  type AdmissionCandidate,
  type AdmissionHold,
  type AdmissionWaitingFor,
} from "./AdmissionQueue.ts";

export class ConcurrencyGateError extends Schema.TaggedError<ConcurrencyGateError>()(
  "ConcurrencyGateError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export type PoolKind = "interactive" | "headless";

export type GateOutcome =
  | { readonly _tag: "Proceed" }
  | {
      readonly _tag: "Hold";
      readonly waitClass: "path_overlap" | "scheduler_slot";
      readonly reason: string;
      readonly unblocker: string;
      readonly waitingFor: AdmissionWaitingFor;
    };

export interface GateStepInput {
  readonly runId: FactoryRunId;
  readonly requestId?: string;
  readonly stepId: string;
  readonly poolKind: PoolKind;
  readonly nowMs?: number;
}

export interface ConcurrencyWaitEvent {
  readonly kind: "wait_opened" | "wait_closed";
  readonly requestId: string;
  readonly runId: FactoryRunId;
  readonly stepId: string;
  readonly waitId: string;
  readonly waitClass: "path_overlap" | "scheduler_slot";
  /** What the request waits on, by name; null on close. */
  readonly unblocker: string | null;
  /** On close: "completed" when the step starts, "cancelled" when it stopped waiting. */
  readonly outcome?: "completed" | "cancelled";
  readonly observedAt: number;
}

/** Where wait events go: the coordinator's event log in production, a recorder in tests. */
export class ConcurrencyWaitEvents extends Context.Service<
  ConcurrencyWaitEvents,
  {
    readonly emit: (event: ConcurrencyWaitEvent) => Effect.Effect<void, ConcurrencyGateError>;
  }
>()("t3/factory/concurrency/ConcurrencyGate/ConcurrencyWaitEvents") {}

export interface ConcurrencyGateShape {
  readonly gateStep: (input: GateStepInput) => Effect.Effect<GateOutcome, ConcurrencyGateError>;
  /** Records the paths a request says it will change. Replaces any earlier declaration. */
  readonly declarePaths: (input: {
    readonly requestId: string;
    readonly paths: ReadonlyArray<string>;
  }) => Effect.Effect<void, ConcurrencyGateError>;
  readonly wrapStepHandler: (inner: StepHandler) => StepHandler;
}

export class ConcurrencyGate extends Context.Service<ConcurrencyGate, ConcurrencyGateShape>()(
  "t3/factory/concurrency/ConcurrencyGate",
) {}

/**
 * A request stops holding others back once its change has landed or it can no longer write. A
 * closed pull request is not here: it can be reopened and merged, so it holds until settled.
 */
export const RELEASED_STATUSES = [
  "merged",
  "cancelled",
  "failed",
  "timed_out",
  "budget_exceeded",
  "superseded",
] as const;

const DEFAULT_SLOTS: Readonly<Record<PoolKind, number>> = { headless: 8, interactive: 1 };
/** A slot waiter that stopped asking for this long gives up its place. */
export const SLOT_WAITER_STALE_MS = 10 * 60_000;
/** A claimant given a slot holds it this long without leasing, then queues again at the back. */
export const SLOT_ADMISSION_TTL_MS = 2 * 60_000;

const isFinished = (status: string) =>
  (RELEASED_STATUSES as ReadonlyArray<string>).includes(status);
/** Its run is done and its change waits to land: a pull request, or delivery still to come. */
const isLanding = (status: string) => status === "completed" || status.startsWith("pr_");

const TITLE_LIMIT = 80;

interface RequestRow {
  readonly request_id: string;
  readonly project_id: string;
  readonly requester_id: string;
  readonly title: string;
  readonly declared_paths_json: string | null;
  readonly queue_order: number;
  readonly state: "waiting" | "admitted" | "released";
  readonly wait_id: string | null;
  readonly waiting_reason: string | null;
  readonly waiting_for_json: string | null;
  readonly wait_unblocker: string | null;
  readonly wait_run_id: string | null;
  readonly wait_step_id: string | null;
  readonly wait_opened_at_ms: number | null;
  readonly run_id: string | null;
}

interface Correlation {
  readonly request_id: string;
  readonly project_id: string;
  readonly pm_actor_id: string | null;
  readonly status: string;
  readonly interpreted_run_id: string | null;
}

const storeError = (message: string) => (cause: unknown) =>
  new ConcurrencyGateError({ message, cause });

const PathsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodePaths = Schema.decodeUnknownOption(PathsJson);
const encodePaths = Schema.encodeEffect(PathsJson);
const encodeWaitingFor = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isGateError = Schema.is(ConcurrencyGateError);
const decodeBlocker = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ requestId: Schema.optional(Schema.String) })),
);
/** The request a stored overlap wait names, so a reworded reason can be told from a new blocker. */
const blockerOf = (json: string | null) =>
  json === null ? undefined : Option.getOrUndefined(decodeBlocker(json))?.requestId;

/** Unreadable stored paths count as none, which fails closed: an unknown footprint overlaps all. */
const parsePaths = (json: string | null): ReadonlyArray<string> =>
  json === null ? [] : Option.getOrElse(decodePaths(json), () => []);

const hasCollab = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_collab_shared'
  `.pipe(Effect.map((rows) => rows.length > 0));

/** A request holds nothing once it can no longer write or its owner settled it. */
const stoppedRequest = (sql: SqlClient.SqlClient, alias: "r" | "w" | "h", collab: boolean) => sql`(
  NOT EXISTS (
    SELECT 1 FROM factory_execution_correlations c
    WHERE c.request_id = ${sql(alias)}.request_id
      AND c.status NOT IN ${sql.in(RELEASED_STATUSES)}
  )
  ${
    collab
      ? sql`OR EXISTS (
          SELECT 1 FROM factory_collab_shared s
          WHERE s.request = ${sql(alias)}.request_id AND s.settled_through IS NOT NULL
        )`
      : sql``
  }
)`;

/**
 * The requests waiting on this one's files, longest first, so its owner can see what it holds up
 * and end the hold by landing or settling it. Empty once it or they stop.
 */
export const requestsWaitingOn = Effect.fn("ConcurrencyGate.requestsWaitingOn")(function* (
  sql: SqlClient.SqlClient,
  requestId: string,
) {
  const collab = yield* hasCollab(sql);
  const rows = yield* sql<{
    readonly request_id: string;
    readonly title: string;
    readonly wait_opened_at_ms: number | null;
    readonly updated_at_ms: number;
  }>`
    SELECT w.request_id, w.title, w.wait_opened_at_ms, w.updated_at_ms
    FROM factory_concurrency_requests w
    JOIN factory_concurrency_requests h ON h.request_id = ${requestId}
    WHERE w.state = 'waiting' AND w.wait_id IS NOT NULL
      AND json_extract(w.waiting_for_json, '$.requestId') = h.request_id
      AND h.state != 'released'
      AND NOT ${stoppedRequest(sql, "w", collab)} AND NOT ${stoppedRequest(sql, "h", collab)}
    ORDER BY COALESCE(w.wait_opened_at_ms, w.updated_at_ms), w.queue_order
  `;
  return rows.map((row) => ({
    requestId: row.request_id,
    title: row.title,
    waitingSinceMs: row.wait_opened_at_ms ?? row.updated_at_ms,
  }));
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventsOpt = yield* Effect.serviceOption(ConcurrencyWaitEvents);
  const emit = (event: ConcurrencyWaitEvent) =>
    Option.isSome(eventsOpt) ? eventsOpt.value.emit(event) : Effect.void;

  const readCorrelation = (input: { readonly runId: string; readonly requestId?: string }) =>
    Effect.map(
      input.requestId !== undefined
        ? sql<Correlation>`
            SELECT request_id, project_id, pm_actor_id, status, interpreted_run_id
            FROM factory_execution_correlations WHERE request_id = ${input.requestId}
          `
        : sql<Correlation>`
            SELECT request_id, project_id, pm_actor_id, status, interpreted_run_id
            FROM factory_execution_correlations WHERE interpreted_run_id = ${input.runId}
          `,
      (rows) => Option.fromNullishOr(rows[0]),
    );

  const titleOf = Effect.fn("ConcurrencyGate.titleOf")(function* (requestId: string) {
    const [table] = yield* sql`
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_work_items'
    `;
    if (table !== undefined) {
      const [item] = yield* sql<{ readonly redacted_summary: string }>`
        SELECT redacted_summary FROM factory_work_items
        WHERE request_id = ${requestId} ORDER BY created_at_ms LIMIT 1
      `;
      const firstLine = item?.redacted_summary.split("\n")[0]?.trim() ?? "";
      if (firstLine.length > 0) {
        return firstLine.length > TITLE_LIMIT
          ? `${firstLine.slice(0, TITLE_LIMIT - 1).trimEnd()}…`
          : firstLine;
      }
    }
    return `request ${requestId}`;
  });

  const collabPresent = hasCollab(sql);
  const stopped = (alias: "r" | "w", collab: boolean) => stoppedRequest(sql, alias, collab);

  const closeWait = (
    requestId: string,
    wait: {
      readonly waitId: string | null;
      readonly runId: string | null;
      readonly stepId: string | null;
    },
    waitClass: ConcurrencyWaitEvent["waitClass"],
    outcome: "completed" | "cancelled",
    nowMs: number,
  ) =>
    wait.waitId === null || wait.runId === null || wait.stepId === null
      ? Effect.void
      : emit({
          kind: "wait_closed",
          requestId,
          runId: FactoryRunId.make(wait.runId),
          stepId: wait.stepId,
          waitId: wait.waitId,
          waitClass,
          unblocker: null,
          outcome,
          observedAt: nowMs,
        });

  const dropSlotClaims = Effect.fn("ConcurrencyGate.dropSlotClaims")(function* (
    requestId: string,
    nowMs: number,
  ) {
    const claims = yield* sql<{
      readonly step_id: string;
      readonly wait_id: string | null;
      readonly wait_run_id: string | null;
    }>`
      DELETE FROM factory_concurrency_slot_waiters WHERE request_id = ${requestId}
      RETURNING step_id, wait_id, wait_run_id
    `;
    for (const claim of claims) {
      yield* closeWait(
        requestId,
        { waitId: claim.wait_id, runId: claim.wait_run_id, stepId: claim.step_id },
        "scheduler_slot",
        "cancelled",
        nowMs,
      );
    }
  });

  const ensureRequestRow = Effect.fn("ConcurrencyGate.ensureRequestRow")(function* (
    correlation: Correlation,
    nowMs: number,
  ) {
    const runId = correlation.interpreted_run_id;
    const [existing] = yield* sql<RequestRow>`
      SELECT * FROM factory_concurrency_requests WHERE request_id = ${correlation.request_id}
    `;
    if (existing !== undefined) {
      const restarted =
        existing.state === "released" ||
        (existing.run_id !== null && runId !== null && existing.run_id !== runId);
      if (!restarted || isFinished(correlation.status)) {
        if (existing.run_id !== null || runId === null) return existing;
        const [bound] = yield* sql<RequestRow>`
          UPDATE factory_concurrency_requests SET run_id = ${runId}
          WHERE request_id = ${existing.request_id}
          RETURNING *
        `;
        return bound!;
      }
      // A restart or reopen is a new arrival: behind everyone waiting now, with its old claims gone.
      if (existing.state === "waiting") {
        yield* closeWait(
          existing.request_id,
          { waitId: existing.wait_id, runId: existing.wait_run_id, stepId: existing.wait_step_id },
          "path_overlap",
          "cancelled",
          nowMs,
        );
      }
      yield* dropSlotClaims(existing.request_id, nowMs);
      const [again] = yield* sql<RequestRow>`
        UPDATE factory_concurrency_requests
        SET state = 'waiting', waiting_reason = 'Waiting for admission.', wait_id = NULL,
            waiting_for_json = NULL, wait_run_id = NULL, wait_step_id = NULL,
            wait_unblocker = NULL, admitted_at_ms = NULL, released_at_ms = NULL,
            run_id = ${runId}, enqueued_at_ms = ${nowMs}, updated_at_ms = ${nowMs},
            queue_order = (SELECT COALESCE(MAX(queue_order), 0) + 1 FROM factory_concurrency_requests)
        WHERE request_id = ${existing.request_id}
        RETURNING *
      `;
      return again!;
    }
    const title = yield* titleOf(correlation.request_id);
    const [row] = yield* sql<RequestRow>`
      INSERT INTO factory_concurrency_requests (
        request_id, project_id, requester_id, title, queue_order, state, waiting_reason,
        run_id, enqueued_at_ms, updated_at_ms
      ) VALUES (
        ${correlation.request_id}, ${correlation.project_id},
        ${correlation.pm_actor_id ?? "unknown"}, ${title},
        (SELECT COALESCE(MAX(queue_order), 0) + 1 FROM factory_concurrency_requests),
        'waiting', 'Waiting for admission.', ${runId}, ${nowMs}, ${nowMs}
      )
      RETURNING *
    `;
    return row!;
  });

  /** Releases every stopped request in any project, closing the waits it still had open. */
  const releaseFinished = Effect.fn("ConcurrencyGate.releaseFinished")(function* (nowMs: number) {
    const ending = yield* sql<RequestRow>`
      SELECT * FROM factory_concurrency_requests r
      WHERE r.state != 'released' AND ${stopped("r", yield* collabPresent)}
    `;
    if (ending.length === 0) return;
    yield* sql`
      UPDATE factory_concurrency_requests
      SET state = 'released', released_at_ms = ${nowMs}, updated_at_ms = ${nowMs},
          wait_id = NULL, waiting_reason = NULL, wait_run_id = NULL, wait_step_id = NULL,
          wait_unblocker = NULL
      WHERE request_id IN ${sql.in(ending.map((row) => row.request_id))}
    `;
    for (const row of ending) {
      if (row.state !== "waiting") continue;
      yield* closeWait(
        row.request_id,
        { waitId: row.wait_id, runId: row.wait_run_id, stepId: row.wait_step_id },
        "path_overlap",
        "cancelled",
        nowMs,
      );
    }
  });

  const candidatesOf = Effect.fn("ConcurrencyGate.candidatesOf")(function* (
    rows: ReadonlyArray<RequestRow>,
  ) {
    if (rows.length === 0) return [];
    const observed = yield* sql<{
      readonly request_id: string;
      readonly changed_paths_json: string;
    }>`
      SELECT request_id, changed_paths_json FROM factory_candidate_manifests
      WHERE request_id IN ${sql.in(rows.map((row) => row.request_id))}
    `;
    const statuses = yield* sql<{ readonly request_id: string; readonly status: string }>`
      SELECT request_id, status FROM factory_execution_correlations
      WHERE request_id IN ${sql.in(rows.map((row) => row.request_id))}
    `;
    const landing = new Set(
      statuses.filter((row) => isLanding(row.status)).map((row) => row.request_id),
    );
    const observedBy = new Map<string, Array<string>>();
    for (const manifest of observed) {
      const paths = observedBy.get(manifest.request_id) ?? [];
      paths.push(...parsePaths(manifest.changed_paths_json));
      observedBy.set(manifest.request_id, paths);
    }
    return rows.map((row): AdmissionCandidate => ({
      requestId: row.request_id,
      title: row.title,
      projectId: row.project_id,
      requesterId: row.requester_id,
      landing: landing.has(row.request_id),
      paths: [
        ...new Set([
          ...parsePaths(row.declared_paths_json),
          ...(observedBy.get(row.request_id) ?? []),
        ]),
      ],
    }));
  });

  const holdEvent = (
    input: GateStepInput,
    requestId: string,
    waitId: string,
    waitClass: ConcurrencyWaitEvent["waitClass"],
    nowMs: number,
  ) => ({
    requestId,
    runId: input.runId,
    stepId: input.stepId,
    waitId,
    waitClass,
    observedAt: nowMs,
  });

  const checkOverlap = Effect.fn("ConcurrencyGate.checkOverlap")(function* (
    input: GateStepInput,
    self: RequestRow,
    nowMs: number,
  ) {
    if (self.state === "admitted") return Option.none<AdmissionHold>();
    const open = yield* sql<RequestRow>`
      SELECT * FROM factory_concurrency_requests
      WHERE project_id = ${self.project_id} AND state != 'released'
      ORDER BY queue_order
    `;
    const candidates = yield* candidatesOf(open);
    const running = candidates.filter((_, index) => open[index]!.state === "admitted");
    const waiting = candidates.filter((_, index) => open[index]!.state === "waiting");
    const hold = holdOverlapping(running, waiting).get(self.request_id);
    const waitId = self.wait_id ?? `concurrency:${self.request_id}:${self.queue_order}`;
    if (hold === undefined) {
      yield* sql`
        UPDATE factory_concurrency_requests
        SET state = 'admitted', admitted_at_ms = ${nowMs}, updated_at_ms = ${nowMs},
            wait_id = NULL, waiting_reason = NULL, wait_run_id = NULL, wait_step_id = NULL,
            wait_unblocker = NULL, wait_opened_at_ms = NULL
        WHERE request_id = ${self.request_id}
      `;
      if (self.wait_id !== null) {
        yield* emit({
          kind: "wait_closed",
          ...holdEvent(input, self.request_id, self.wait_id, "path_overlap", nowMs),
          unblocker: null,
        });
      }
      return Option.none<AdmissionHold>();
    }
    const waitingForJson = yield* encodeWaitingFor(hold.waitingFor);
    // The same blocker, reworded, keeps the owner's wait and its clock; a new one opens it again.
    const blocker = hold.waitingFor.kind === "overlap" ? hold.waitingFor.requestId : undefined;
    const reopen = self.wait_id === null || blockerOf(self.waiting_for_json) !== blocker;
    yield* sql`
      UPDATE factory_concurrency_requests
      SET wait_id = ${waitId}, waiting_reason = ${hold.reason},
          waiting_for_json = ${waitingForJson}, updated_at_ms = ${nowMs},
          wait_run_id = ${input.runId}, wait_step_id = ${input.stepId},
          wait_unblocker = ${reopen ? hold.unblocker : self.wait_unblocker},
          wait_opened_at_ms = ${reopen ? nowMs : (self.wait_opened_at_ms ?? nowMs)}
      WHERE request_id = ${self.request_id}
    `;
    if (reopen) {
      yield* emit({
        kind: "wait_opened",
        ...holdEvent(input, self.request_id, waitId, "path_overlap", nowMs),
        unblocker: hold.unblocker,
      });
    }
    return Option.some(hold);
  });

  const checkSlot = Effect.fn("ConcurrencyGate.checkSlot")(function* (
    input: GateStepInput,
    self: RequestRow,
    nowMs: number,
  ) {
    const [worker] = yield* sql<{
      readonly interactive_slots_total: number;
      readonly headless_slots_total: number;
    }>`
      SELECT interactive_slots_total, headless_slots_total FROM factory_fleet_workers
      WHERE worker_id = ${LOCAL_COORDINATOR_WORKER_ID}
    `;
    const capacity =
      worker === undefined
        ? DEFAULT_SLOTS[input.poolKind]
        : input.poolKind === "headless"
          ? worker.headless_slots_total
          : worker.interactive_slots_total;
    const busy = yield* sql<{
      readonly request_id: string;
      readonly step_id: string;
      readonly project_id: string;
      readonly requester_id: string | null;
    }>`
      SELECT l.request_id, l.step_id, l.project_id, c.pm_actor_id AS requester_id
      FROM factory_fleet_leases l
      LEFT JOIN factory_execution_correlations c ON c.request_id = l.request_id
      WHERE l.worker_id = ${LOCAL_COORDINATOR_WORKER_ID} AND l.active = 1
        AND l.expires_at_ms > ${nowMs} AND l.pool_kind = ${input.poolKind}
    `;
    // A waiter whose step now holds a lease has started; one that stopped asking has given up.
    const leased = sql`EXISTS (
      SELECT 1 FROM factory_fleet_leases l
      WHERE l.request_id = w.request_id AND l.step_id = w.step_id
        AND l.active = 1 AND l.expires_at_ms > ${nowMs}
    )`;
    const leaving = yield* sql<{
      readonly request_id: string;
      readonly step_id: string;
      readonly wait_id: string | null;
      readonly wait_run_id: string | null;
      readonly started: number;
    }>`
      SELECT request_id, step_id, wait_id, wait_run_id, ${leased} AS started
      FROM factory_concurrency_slot_waiters w
      WHERE w.pool_kind = ${input.poolKind}
        AND (w.last_polled_at_ms <= ${nowMs - SLOT_WAITER_STALE_MS} OR ${leased}
          OR ${stopped("w", yield* collabPresent)})
    `;
    for (const waiter of leaving) {
      yield* sql`
        DELETE FROM factory_concurrency_slot_waiters
        WHERE request_id = ${waiter.request_id} AND step_id = ${waiter.step_id}
      `;
      if (waiter.wait_id === null || waiter.wait_run_id === null) continue;
      yield* emit({
        kind: "wait_closed",
        requestId: waiter.request_id,
        runId: FactoryRunId.make(waiter.wait_run_id),
        stepId: waiter.step_id,
        waitId: waiter.wait_id,
        waitClass: "scheduler_slot",
        unblocker: null,
        outcome: waiter.started ? "completed" : "cancelled",
        observedAt: nowMs,
      });
    }
    if (
      busy.some((lease) => lease.request_id === self.request_id && lease.step_id === input.stepId)
    ) {
      return Option.none<AdmissionHold>();
    }
    // A claimant that was given a slot and never leased it hands it back and queues again.
    const expired = yield* sql<{ readonly request_id: string; readonly step_id: string }>`
      SELECT request_id, step_id FROM factory_concurrency_slot_waiters
      WHERE pool_kind = ${input.poolKind} AND admitted_at_ms IS NOT NULL
        AND admitted_at_ms <= ${nowMs - SLOT_ADMISSION_TTL_MS}
      ORDER BY queue_order
    `;
    for (const claimant of expired) {
      yield* sql`
        UPDATE factory_concurrency_slot_waiters
        SET admitted_at_ms = NULL,
            queue_order = (SELECT COALESCE(MAX(queue_order), 0) + 1 FROM factory_concurrency_slot_waiters)
        WHERE request_id = ${claimant.request_id} AND step_id = ${claimant.step_id}
      `;
    }
    yield* sql`
      INSERT INTO factory_concurrency_slot_waiters (
        request_id, step_id, project_id, requester_id, pool_kind, queue_order,
        enqueued_at_ms, last_polled_at_ms
      ) VALUES (
        ${self.request_id}, ${input.stepId}, ${self.project_id}, ${self.requester_id},
        ${input.poolKind},
        (SELECT COALESCE(MAX(queue_order), 0) + 1 FROM factory_concurrency_slot_waiters),
        ${nowMs}, ${nowMs}
      )
      ON CONFLICT (request_id, step_id) DO UPDATE SET last_polled_at_ms = excluded.last_polled_at_ms
    `;
    const waiters = yield* sql<{
      readonly request_id: string;
      readonly step_id: string;
      readonly project_id: string;
      readonly requester_id: string;
      readonly wait_id: string | null;
      readonly wait_unblocker: string | null;
      readonly queue_order: number;
      readonly admitted_at_ms: number | null;
    }>`
      SELECT request_id, step_id, project_id, requester_id, wait_id, wait_unblocker, queue_order,
        admitted_at_ms
      FROM factory_concurrency_slot_waiters
      WHERE pool_kind = ${input.poolKind}
      ORDER BY queue_order
    `;
    const me = waiters.find(
      (waiter) => waiter.request_id === self.request_id && waiter.step_id === input.stepId,
    )!;
    if (me.admitted_at_ms !== null) return Option.none<AdmissionHold>();
    const key = (requestId: string, stepId: string) => `${requestId}\u0000${stepId}`;
    // Claimants given a slot hold it like a lease, so a newcomer can never overbook it.
    const holding = [
      ...busy.map((lease) => ({
        projectId: lease.project_id,
        requesterId: lease.requester_id ?? "unknown",
      })),
      ...waiters
        .filter((waiter) => waiter.admitted_at_ms !== null)
        .map((waiter) => ({ projectId: waiter.project_id, requesterId: waiter.requester_id })),
    ];
    const allocation = allocateSlots({
      capacity,
      busy: holding,
      waiting: waiters
        .filter((waiter) => waiter.admitted_at_ms === null)
        .map((waiter) => ({
          id: key(waiter.request_id, waiter.step_id),
          projectId: waiter.project_id,
          requesterId: waiter.requester_id,
        })),
    });
    const hold = allocation.holds.get(key(self.request_id, input.stepId));
    if (hold === undefined) {
      yield* sql`
        UPDATE factory_concurrency_slot_waiters
        SET admitted_at_ms = ${nowMs}, wait_id = NULL, waiting_reason = NULL,
            wait_run_id = NULL, wait_unblocker = NULL
        WHERE request_id = ${self.request_id} AND step_id = ${input.stepId}
      `;
      if (me.wait_id !== null) {
        yield* emit({
          kind: "wait_closed",
          ...holdEvent(input, self.request_id, me.wait_id, "scheduler_slot", nowMs),
          unblocker: null,
        });
      }
      return Option.none<AdmissionHold>();
    }
    const waitId =
      me.wait_id ?? `concurrency-slot:${self.request_id}:${input.stepId}:${me.queue_order}`;
    yield* sql`
      UPDATE factory_concurrency_slot_waiters
      SET wait_id = ${waitId}, waiting_reason = ${hold.reason}, wait_run_id = ${input.runId},
          wait_unblocker = ${me.wait_id === null ? hold.unblocker : me.wait_unblocker}
      WHERE request_id = ${self.request_id} AND step_id = ${input.stepId}
    `;
    // Every slot wait waits on the same thing, so a recount never reopens it.
    if (me.wait_id === null) {
      yield* emit({
        kind: "wait_opened",
        ...holdEvent(input, self.request_id, waitId, "scheduler_slot", nowMs),
        unblocker: hold.unblocker,
      });
    }
    return Option.some(hold);
  });

  const gateStep = Effect.fn("ConcurrencyGate.gateStep")(function* (input: GateStepInput) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const decide = Effect.gen(function* () {
      const correlation = yield* readCorrelation(input);
      // Without a factory request there is nothing to order against; the step's own lease check
      // still decides whether it may run.
      if (Option.isNone(correlation)) return { _tag: "Proceed" } as const;
      yield* releaseFinished(nowMs);
      // A stopped or settled request's remaining steps hold nothing others could collide with.
      if (
        isFinished(correlation.value.status) ||
        (yield* isRequestSettled(sql, correlation.value.request_id))
      ) {
        return { _tag: "Proceed" } as const;
      }
      const self = yield* ensureRequestRow(correlation.value, nowMs);
      const overlap = yield* checkOverlap(input, self, nowMs);
      if (Option.isSome(overlap)) {
        return { _tag: "Hold", waitClass: "path_overlap", ...overlap.value } as const;
      }
      const slot = yield* checkSlot(input, self, nowMs);
      if (Option.isSome(slot)) {
        return { _tag: "Hold", waitClass: "scheduler_slot", ...slot.value } as const;
      }
      return { _tag: "Proceed" } as const;
    });
    return yield* sql
      .withTransaction(decide)
      .pipe(
        Effect.mapError((cause) =>
          isGateError(cause) ? cause : storeError("The concurrency gate could not be read.")(cause),
        ),
      );
  });

  const declarePaths = Effect.fn("ConcurrencyGate.declarePaths")(function* (input: {
    readonly requestId: string;
    readonly paths: ReadonlyArray<string>;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const correlation = yield* readCorrelation({ runId: "", requestId: input.requestId });
          if (Option.isNone(correlation)) {
            return yield* new ConcurrencyGateError({
              message: `Request ${input.requestId} is not a factory request.`,
            });
          }
          yield* ensureRequestRow(correlation.value, nowMs);
          const declared = yield* encodePaths([...input.paths]);
          yield* sql`
            UPDATE factory_concurrency_requests
            SET declared_paths_json = ${declared}, updated_at_ms = ${nowMs}
            WHERE request_id = ${input.requestId}
          `;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isGateError(cause) ? cause : storeError("The declared paths could not be saved.")(cause),
        ),
      );
  });

  const wrapStepHandler =
    (inner: StepHandler): StepHandler =>
    (context) =>
      gateStep({
        runId: context.runId,
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
        stepId: context.node.nodeId,
        poolKind: context.node.requiredPool ?? "headless",
      }).pipe(
        Effect.mapError(
          (error) => new FactoryAuthoringError({ reason: "store", message: error.message }),
        ),
        Effect.flatMap((outcome) =>
          outcome._tag === "Proceed"
            ? inner(context)
            : Effect.fail(
                new FactoryAuthoringError({
                  reason: "store",
                  message: `Step "${context.node.nodeId}" is held: ${outcome.reason}`,
                }),
              ),
        ),
      );

  return ConcurrencyGate.of({ gateStep, declarePaths, wrapStepHandler });
});

export const layer = Layer.effect(ConcurrencyGate, make);

const MAX_EVENT_LABEL = 160;
const boundedLabel = (text: string): string =>
  text.length <= MAX_EVENT_LABEL ? text : `${text.slice(0, MAX_EVENT_LABEL - 1)}…`;

/** Wait events in the request's coordinator log, so every client's activity view shows them. */
export const layerCoordinatorWaitEvents = Layer.effect(
  ConcurrencyWaitEvents,
  Effect.gen(function* () {
    const coordinator = yield* FactoryCoordinator;
    const emit = Effect.fn("ConcurrencyWaitEvents.emit")(
      function* (event: ConcurrencyWaitEvent) {
        const emitterId = FactoryEmitterId.make(
          `${FACTORY_COORDINATOR_EMITTER_PREFIX}concurrency:${event.requestId}`,
        );
        const emitterEpoch = FactoryEmitterEpoch.make(1);
        const sourceSeq = yield* coordinator.allocateSourceSeq(emitterId, emitterEpoch);
        const waitId = FactoryWaitId.make(event.waitId);
        yield* coordinator.appendEvent({
          eventId: FactoryEventId.make(`concurrency:${event.requestId}:${sourceSeq}`),
          requestId: FactoryRequestId.make(event.requestId),
          runId: event.runId,
          stepId: FactoryStepId.make(event.stepId),
          attemptId: null,
          turnEpoch: null,
          leaseFence: null,
          emitterId,
          emitterEpoch,
          sourceSeq,
          observedAt: event.observedAt,
          replayed: false,
          kind: event.kind,
          label: boundedLabel(
            event.unblocker ?? (event.outcome === "cancelled" ? "Stopped waiting" : "Started"),
          ),
          payload:
            event.kind === "wait_opened"
              ? {
                  type: "wait_opened",
                  waitId,
                  waitClass: event.waitClass,
                  unblocker: boundedLabel(event.unblocker ?? ""),
                  warnMs: FACTORY_WAIT_THRESHOLDS[event.waitClass].warnMs,
                  deadlineMs: FACTORY_WAIT_THRESHOLDS[event.waitClass].deadlineMs,
                }
              : { type: "wait_closed", waitId, outcome: event.outcome ?? "completed" },
        });
      },
      Effect.mapError(storeError("The wait could not be recorded.")),
    );
    return ConcurrencyWaitEvents.of({ emit });
  }),
);

/** Execution's step-runner hunk turns this on in the same change that has it ask the gate. */
const OVERLAP_ADMISSION_WIRED = false;

/**
 * Off unless the server owner sets T3CODE_FACTORY_OVERLAP_ADMISSION=1. When off, or set in a build
 * whose step runner does not ask the gate, it provides nothing, so no wait or hold looks in force;
 * callers look the gate up with `Effect.serviceOption`.
 */
export const layerFromEnvWhen = (wired: boolean) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const setting = yield* Config.option(Config.String("T3CODE_FACTORY_OVERLAP_ADMISSION")).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (setting !== "1") return Layer.empty;
      if (!wired) {
        yield* Effect.logWarning(
          `Factory overlap admission is set (${APP_ENV_PREFIX}FACTORY_OVERLAP_ADMISSION=1) but not active in this build: steps that change the same files are not held back, and no request waits for another.`,
        );
        return Layer.empty;
      }
      return layer.pipe(Layer.provide(layerCoordinatorWaitEvents));
    }),
  );

export const layerFromEnv = layerFromEnvWhen(OVERLAP_ADMISSION_WIRED);
