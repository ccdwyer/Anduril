// oxlint-disable-next-line effecttsgo/node-builtin-import -- a synchronous HMAC inside the ingest transaction; Effect's Mac is a service the ingestor does not take.
import * as NodeCrypto from "node:crypto";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryActivityProjection,
  type FactoryAttemptId,
  type FactoryEmitterEpoch,
  type FactoryEmitterId,
  type FactoryEventId,
  type FactoryEventInput,
  type FactoryRequestId,
  type FactoryRunId,
  type FactoryStepId,
  type FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import {
  applyFactoryEvent,
  emptyFactoryActivityProjection,
  FACTORY_COORDINATOR_EMITTER_PREFIX,
  FACTORY_TURN_ENDED,
  FACTORY_TURN_STARTED,
} from "@t3tools/shared/factoryActivity";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { forkParked } from "../serverActivation.ts";
import { ProjectRolePort } from "./roles/ProjectRolePort.ts";
import { BudgetEnforcementPort } from "./org/budgets/BudgetEnforcementPort.ts";
import { ReadOnlyRecoveryGuardPort } from "./ops/backup/ReadOnlyRecoveryGuardPort.ts";
import * as FactoryAdmission from "./FactoryAdmission.ts";
import * as FactoryCoordinator from "./FactoryCoordinator.ts";
import * as FactoryTurnHooks from "./FactoryTurnHooks.ts";
import { isMeteredRun } from "./execution/DispatchIdentity.ts";
import {
  type FactoryMapOp,
  decodeIngestBacklog,
  encodeIngestBacklog,
  mapUpstreamEvent,
} from "./FactoryEventMapping.ts";
import { readControlMode } from "./steering/FactoryDrainControl.ts";

/**
 * B1-2: follows upstream's stored orchestration events and turns them into factory events on the
 * actual chat path. Each upstream event and the cursor commit in one transaction, so a restart
 * resumes exactly where it stopped, with no duplicate and no gap.
 */

const CURSOR = "orchestration-v2";

interface Placement {
  readonly requestId: FactoryRequestId;
  readonly stepId: FactoryStepId;
  readonly parentStepId: FactoryStepId | null;
  readonly label: string;
  readonly emitterId: FactoryEmitterId | null;
}

const isFactoryCoordinatorError = Schema.is(FactoryCoordinator.FactoryCoordinatorError);

const isExpectedRegisterAttemptGuardRefusal = (
  error: FactoryCoordinator.FactoryCoordinatorError,
): boolean =>
  error.operation === "registerAttempt:budget_cap_reached" ||
  error.operation === "registerAttempt:credential_revoked";

const isReadOnlyRecoveryError = (error: unknown): boolean =>
  isFactoryCoordinatorError(error) && error.operation.endsWith(":read_only_recovery");

const stepFor = (threadId: string) => `step:${threadId}` as FactoryStepId;
/** One emitter per thread: a provider session can serve several threads at once. */
const sessionEmitter = (sessionId: string, threadId: string) =>
  `session:${sessionId}:${threadId}` as FactoryEmitterId;

/**
 * Fable 15:55: repeated failures count per command, keyed by an HMAC of its trimmed text under a
 * random secret made for the request. The secret stays in its table; only the key is stored.
 */
const commandKey = Effect.fn("FactoryIngestor.commandKey")(function* (
  requestId: FactoryRequestId,
  command: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO factory_request_secrets (request_id, secret)
    VALUES (${requestId}, ${NodeCrypto.randomBytes(32).toString("hex")})
    ON CONFLICT (request_id) DO NOTHING
  `;
  const rows = yield* sql<{ readonly secret: string }>`
    SELECT secret FROM factory_request_secrets WHERE request_id = ${requestId}
  `;
  const secret = rows[0]?.secret;
  if (secret === undefined) return undefined;
  return NodeCrypto.createHmac("sha256", secret).update(command).digest("hex");
});

const applyMappedEvent = Effect.fn("FactoryIngestor.applyMappedEvent")(function* (
  sequence: number,
  ops: readonly FactoryMapOp[],
  options: { readonly replayed: boolean; readonly releasing?: FactoryRequestId },
) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
  const turnHooks = yield* FactoryTurnHooks.FactoryTurnHooks;
  const admission = yield* FactoryAdmission.FactoryAdmission;
  const projectRolesOpt = yield* Effect.serviceOption(ProjectRolePort);
  const budgetEnforcementOpt = yield* Effect.serviceOption(BudgetEnforcementPort);
  let index = 0;
  // Status transitions are judged once per upstream event; one transition may map to several events.
  const itemDecisions = new Map<string, boolean>();
  const nextEventId = () => `ingest:${sequence}:${index++}` as FactoryEventId;

  const hasSqliteTable = (tableName: string) =>
    sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName}
    `.pipe(Effect.map((rows) => rows.length > 0));

  const resolveProjectIdForRequest = Effect.fn("FactoryIngestor.resolveProjectIdForRequest")(
    function* (requestId: FactoryRequestId, threadId?: string, explicitProjectId?: string) {
      const trimmedExplicit = explicitProjectId?.trim();
      if (trimmedExplicit !== undefined && trimmedExplicit.length > 0) {
        return ProjectId.make(trimmedExplicit);
      }

      if (yield* hasSqliteTable("orchestration_v2_projection_threads")) {
        if (threadId !== undefined) {
          const [direct] = yield* sql<{ readonly project_id: string }>`
            SELECT project_id FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
            LIMIT 1
          `;
          if (direct !== undefined && direct.project_id.trim().length > 0) {
            return ProjectId.make(direct.project_id.trim());
          }
        }
        const [byRequest] = yield* sql<{ readonly project_id: string }>`
          SELECT project_id FROM orchestration_v2_projection_threads
          WHERE thread_id = ${requestId}
          LIMIT 1
        `;
        if (byRequest !== undefined && byRequest.project_id.trim().length > 0) {
          return ProjectId.make(byRequest.project_id.trim());
        }
        const [viaFactoryThreads] = yield* sql<{ readonly project_id: string }>`
          SELECT p.project_id
          FROM factory_threads ft
          JOIN orchestration_v2_projection_threads p ON p.thread_id = ft.thread_id
          WHERE ft.request_id = ${requestId}
          LIMIT 1
        `;
        if (viaFactoryThreads !== undefined && viaFactoryThreads.project_id.trim().length > 0) {
          return ProjectId.make(viaFactoryThreads.project_id.trim());
        }
      }

      if (yield* hasSqliteTable("projection_threads")) {
        const candidateThreadId = threadId ?? requestId;
        const [directLegacy] = yield* sql<{ readonly project_id: string }>`
          SELECT project_id FROM projection_threads
          WHERE thread_id = ${candidateThreadId}
          LIMIT 1
        `;
        if (directLegacy !== undefined && directLegacy.project_id.trim().length > 0) {
          return ProjectId.make(directLegacy.project_id.trim());
        }
      }

      if (yield* hasSqliteTable("factory_work_items")) {
        const [fromWorkItem] = yield* sql<{ readonly project_id: string }>`
          SELECT project_id FROM factory_work_items
          WHERE request_id = ${requestId}
          LIMIT 1
        `;
        if (fromWorkItem !== undefined && fromWorkItem.project_id.trim().length > 0) {
          return ProjectId.make(fromWorkItem.project_id.trim());
        }
      }

      return null;
    },
  );

  // A store outage must roll back the event, not look like an unbound request.
  const ensureRequestProjectBound = Effect.fn("FactoryIngestor.ensureRequestProjectBound")(
    function* (requestId: FactoryRequestId, threadId?: string, explicitProjectId?: string) {
      if (Option.isNone(projectRolesOpt)) return;
      const existing = yield* projectRolesOpt.value.getProjectForRequest(requestId).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("FactoryIngestor failed to look up request-project binding", {
            requestId,
            threadId,
            cause,
          }),
        ),
      );
      if (Option.isSome(existing)) return;
      const projectId = yield* resolveProjectIdForRequest(requestId, threadId, explicitProjectId);
      if (projectId === null) return;
      yield* projectRolesOpt.value.bindRequestProject(requestId, projectId).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("FactoryIngestor failed to bind request to project", {
            requestId,
            projectId,
            threadId,
            cause,
          }),
        ),
      );
    },
  );

  // S3-06: Record completed/interrupted turn usage so per-request & per-project caps actually trip.
  const recordTurnUsage = Effect.fn("FactoryIngestor.recordTurnUsage")(function* (
    requestId: FactoryRequestId,
    threadId: string,
    runId: string,
  ) {
    if (Option.isNone(budgetEnforcementOpt)) return;
    const bound = Option.isSome(projectRolesOpt)
      ? yield* projectRolesOpt.value.getProjectForRequest(requestId)
      : Option.none<ProjectId>();
    const projectId = Option.isSome(bound)
      ? bound.value
      : yield* resolveProjectIdForRequest(requestId, threadId);
    if (projectId === null) return;
    if (
      (yield* hasSqliteTable("factory_dispatch_outbox")) &&
      (yield* isMeteredRun(sql, projectId, threadId, runId))
    )
      return;
    yield* budgetEnforcementOpt.value
      .recordUsage({
        projectId,
        requestId,
        turnsDelta: 1,
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("FactoryIngestor failed to record turn budget usage", {
            requestId,
            projectId,
            cause,
          }),
        ),
      );
  });

  /**
   * B1-18 drain: a thread that would start a request nobody has yet asks admission once; a refusal
   * is kept, so none of the thread's later events reach the factory.
   */
  const admitsRequest = Effect.fn("FactoryIngestor.admitsRequest")(function* (
    threadId: string,
    requestId: string,
  ) {
    // An attempt admitted through the fallback leaves only its attempt row, so that counts too.
    const existing = yield* sql`
      SELECT 1 FROM factory_requests WHERE request_id = ${requestId}
      UNION ALL SELECT 1 FROM factory_threads WHERE request_id = ${requestId}
      UNION ALL SELECT 1 FROM factory_attempts WHERE request_id = ${requestId}
      LIMIT 1
    `;
    if (existing.length > 0 || (yield* admission.admitsNewRequest)) return true;
    yield* sql`
      INSERT INTO factory_stock_threads (thread_id, refused_at)
      VALUES (${threadId}, ${yield* coordinator.now})
      ON CONFLICT (thread_id) DO NOTHING
    `;
    return false;
  });

  const isStock = (threadId: string) =>
    sql`SELECT 1 FROM factory_stock_threads WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows.length > 0),
    );

  /** Where a thread's events go; null for a stock thread. */
  const placement = Effect.fn("FactoryIngestor.placement")(function* (threadId: string) {
    if (yield* isStock(threadId)) return null;
    const rows = yield* sql<{
      readonly request_id: string;
      readonly step_id: string;
      readonly parent_step_id: string | null;
      readonly label: string;
      readonly emitter_id: string | null;
    }>`
      SELECT request_id, step_id, parent_step_id, label, emitter_id
      FROM factory_threads WHERE thread_id = ${threadId}
    `;
    const row = rows[0];
    // A thread first seen through a later event is its own request, if one may start.
    if (row === undefined && !(yield* admitsRequest(threadId, threadId))) return null;
    return row === undefined
      ? ({
          requestId: threadId as FactoryRequestId,
          stepId: stepFor(threadId),
          parentStepId: null,
          label: "Thread",
          emitterId: null,
        } satisfies Placement)
      : ({
          requestId: row.request_id as FactoryRequestId,
          stepId: row.step_id as FactoryStepId,
          parentStepId: row.parent_step_id as FactoryStepId | null,
          label: row.label,
          emitterId: row.emitter_id as FactoryEmitterId | null,
        } satisfies Placement);
  });

  const activeTarget = Effect.fn("FactoryIngestor.activeTarget")(function* (place: Placement) {
    const targets = yield* coordinator.currentTargets(place.requestId);
    return targets.find((target) => target.stepId === place.stepId);
  });

  /** A turn still open when its attempt ends or is superseded ends here, steering's hook included. */
  const endOpenTurn = Effect.fn("FactoryIngestor.endOpenTurn")(function* (
    attemptId: FactoryAttemptId,
    threadId: string,
  ) {
    const [open] = yield* sql<{
      readonly request_id: FactoryRequestId;
      readonly run_id: string;
      readonly turn_epoch: FactoryTurnEpoch;
    }>`
      SELECT request_id, run_id, turn_epoch FROM factory_attempts
      WHERE attempt_id = ${attemptId} AND active = 1 AND turn_open = 1 AND turn_epoch IS NOT NULL
    `;
    if (open === undefined) return;
    const ended = { attemptId, turnEpoch: open.turn_epoch, reason: "interrupted" } as const;
    yield* coordinator.endTurn(ended);
    yield* turnHooks.turnEnded(ended);
    yield* recordTurnUsage(open.request_id, threadId, open.run_id);
  });

  /** The runner's opening handshake for the attempt it now serves (a re-lease is a new epoch). */
  const handshake = Effect.fn("FactoryIngestor.handshake")(function* (
    place: Placement,
    emitterId: FactoryEmitterId,
    attemptId: FactoryAttemptId,
  ) {
    yield* coordinator.bindEmitter({ attemptId, emitterId });
    const target = yield* activeTarget(place);
    if (target === undefined || target.attemptId !== attemptId) return;
    const observedAt = yield* coordinator.now;
    yield* coordinator.openEmitterEpoch(emitterId, (emitterEpoch) => ({
      eventId: nextEventId(),
      requestId: place.requestId,
      runId: target.runId,
      stepId: place.stepId,
      attemptId,
      turnEpoch: null,
      leaseFence: target.leaseFence,
      emitterId,
      emitterEpoch,
      sourceSeq: 0 as FactoryEventInput["sourceSeq"],
      observedAt,
      replayed: false,
      kind: "liveness",
      label: "Runner connected",
      // Same host and process clock as the coordinator.
      payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
    }));
  });

  /**
   * Appends a runner event. An event that names no turn takes the step's current tuple. One that
   * names a turn takes the tuple that turn ran under, or none when the turn is unknown, so the
   * coordinator stores a superseded or unknown turn's event as late.
   */
  const appendRunner = Effect.fn("FactoryIngestor.appendRunner")(function* (
    place: Placement,
    event: Pick<FactoryEventInput, "kind" | "label" | "payload" | "observedAt">,
    turn: FactoryCoordinator.FactoryTurnOwner | null | undefined,
  ) {
    const target = yield* activeTarget(place);
    const tuple =
      turn === undefined
        ? {
            attemptId: target?.attemptId ?? null,
            runId: target?.runId ?? null,
            leaseFence: target?.leaseFence ?? null,
            turnEpoch: target?.turnEpoch ?? null,
          }
        : turn === null
          ? {
              attemptId: target?.attemptId ?? null,
              runId: target?.runId ?? null,
              leaseFence: target?.leaseFence ?? null,
              turnEpoch: null,
            }
          : turn;
    const emitterId =
      target?.emitterId ?? place.emitterId ?? (`session:none:${place.stepId}` as FactoryEmitterId);
    const emitterEpoch = (target?.emitterEpoch ?? 1) as FactoryEmitterEpoch;
    const sourceSeq =
      target?.emitterId !== null && target?.emitterId !== undefined && target.emitterEpoch !== null
        ? yield* coordinator.allocateSourceSeq(emitterId, emitterEpoch)
        : 0;
    yield* coordinator.appendEvent({
      ...event,
      ...tuple,
      eventId: nextEventId(),
      requestId: place.requestId,
      stepId: place.stepId,
      emitterId,
      emitterEpoch,
      sourceSeq: sourceSeq as FactoryEventInput["sourceSeq"],
      replayed: options.replayed,
    });
  });

  /** Unmapped upstream events: attribution only, so the coordinator authors them. */
  const appendUnknown = Effect.fn("FactoryIngestor.appendUnknown")(function* (
    place: Placement,
    event: Pick<FactoryEventInput, "kind" | "label" | "payload" | "observedAt">,
  ) {
    const emitterId =
      `${FACTORY_COORDINATOR_EMITTER_PREFIX}ingest:${place.requestId}` as FactoryEmitterId;
    const emitterEpoch = 1 as FactoryEmitterEpoch;
    const sourceSeq = yield* coordinator.allocateSourceSeq(emitterId, emitterEpoch);
    yield* coordinator.appendEvent({
      ...event,
      eventId: nextEventId(),
      requestId: place.requestId,
      runId: null,
      stepId: place.stepId,
      attemptId: null,
      turnEpoch: null,
      leaseFence: null,
      emitterId,
      emitterEpoch,
      sourceSeq: sourceSeq as FactoryEventInput["sourceSeq"],
      replayed: options.replayed,
    });
  });

  const apply = Effect.fn("FactoryIngestor.apply")(function* (op: FactoryMapOp) {
    switch (op.op) {
      case "place_thread": {
        if (yield* isStock(op.threadId)) return;
        // Q7: a thread whose role committed with its creation was admitted then, to that request.
        // Metered server threads are upstream roots, but their Factory parent is the PM chat.
        const [committed] = yield* sql<{
          readonly request_key: string;
          readonly pm_thread_id: string | null;
        }>`
          SELECT r.request_key, pm.thread_id AS pm_thread_id FROM factory_thread_roles r
          LEFT JOIN factory_thread_roles pm ON r.creation_path='server/root'
            AND r.thread_id<>r.request_key AND pm.thread_id=r.request_key AND pm.request_key=r.request_key
          WHERE r.thread_id = ${op.threadId}
        `;
        // A subagent joins whatever request its root belongs to, including a workflow run; a
        // stock root keeps its subagents stock.
        const root =
          committed === undefined && op.workflowRunId === null
            ? yield* placement(op.requestThreadId)
            : undefined;
        if (root === null) {
          if (op.requestThreadId !== op.threadId) {
            yield* sql`
              INSERT INTO factory_stock_threads (thread_id, refused_at)
              VALUES (${op.threadId}, ${yield* coordinator.now})
              ON CONFLICT (thread_id) DO NOTHING
            `;
          }
          return;
        }
        const requestId =
          committed?.request_key ?? root?.requestId ?? `workflow:${op.workflowRunId}`;
        if (options.releasing !== undefined && requestId !== options.releasing)
          return yield* invalidReplay();
        if (committed === undefined && root === undefined) {
          if (!(yield* admitsRequest(op.threadId, requestId))) return;
        }
        const parentThreadId = op.parentThreadId ?? committed?.pm_thread_id;
        yield* sql`
          INSERT INTO factory_threads (thread_id, request_id, step_id, parent_step_id, label)
          VALUES (
            ${op.threadId}, ${requestId}, ${stepFor(op.threadId)},
            ${parentThreadId == null ? null : stepFor(parentThreadId)}, ${op.label}
          )
          ON CONFLICT (thread_id) DO UPDATE SET label = excluded.label
        `;
        yield* ensureRequestProjectBound(requestId as FactoryRequestId, op.threadId, op.projectId);
        return;
      }
      case "attempt": {
        if (op.phase === "queued") return;
        const attemptId = op.attemptId as FactoryAttemptId;
        const [registered] = yield* sql<{ active: number; step_id: string; run_id: string }>`
          SELECT active, step_id, run_id FROM factory_attempts WHERE attempt_id = ${attemptId}
        `;
        if (op.phase === "ended") {
          if (
            !registered?.active ||
            registered.step_id !== stepFor(op.threadId) ||
            registered.run_id !== op.runId
          )
            return;
          // Recovery can cancel the attempt before its turn.
          yield* endOpenTurn(attemptId, op.threadId);
          yield* coordinator.endAttempt(attemptId);
          yield* turnHooks.attemptEnded({ attemptId });
          return;
        }
        // A late registration cannot rebind a superseded attempt or replay its steering hook.
        if (registered) return;
        const place = yield* placement(op.threadId);
        if (place === null) return;
        const current = yield* activeTarget(place);
        if (current) yield* endOpenTurn(current.attemptId, op.threadId);
        yield* ensureRequestProjectBound(place.requestId, op.threadId);
        // R2-S1-07: Expected guard refusals (budget_cap_reached, credential_revoked) are recorded
        // as refusal outcomes so the cursor advances instead of rolling back and crashing ingestion.
        const attemptRegistered = yield* coordinator
          .registerAttempt({
            requestId: place.requestId,
            runId: op.runId as FactoryRunId,
            stepId: place.stepId,
            parentStepId: place.parentStepId,
            attemptId,
            label: place.label,
          })
          .pipe(
            Effect.as(true),
            Effect.catchTags({
              FactoryCoordinatorError: (error) => {
                if (!isExpectedRegisterAttemptGuardRefusal(error)) {
                  return Effect.fail(error);
                }
                return Effect.gen(function* () {
                  yield* Effect.logWarning(
                    "FactoryIngestor attempt registration refused by guard",
                    {
                      requestId: place.requestId,
                      stepId: place.stepId,
                      attemptId,
                      operation: error.operation,
                      reason: error.cause ?? error.message,
                    },
                  );
                  yield* appendUnknown(place, {
                    kind: "unknown",
                    label:
                      error.operation === "registerAttempt:budget_cap_reached"
                        ? "Attempt refused (budget cap reached)"
                        : "Attempt refused (credential revoked)",
                    payload: {
                      type: "unknown",
                      upstreamType: error.operation,
                      droppedBytes: 0,
                    },
                    observedAt: yield* coordinator.now,
                  });
                  return false;
                });
              },
            }),
          );
        if (current) {
          // Upstream already replaced this attempt. A refused registration didn't retire it.
          if (!attemptRegistered) yield* coordinator.endAttempt(current.attemptId);
          yield* turnHooks.attemptEnded({ attemptId: current.attemptId });
        }
        if (!attemptRegistered) return;
        yield* turnHooks.attemptRegistered({ attemptId, runId: op.runId });
        if (place.emitterId !== null) yield* handshake(place, place.emitterId, attemptId);
        return;
      }
      case "session_attached": {
        const place = yield* placement(op.threadId);
        if (place === null) return;
        const emitterId = sessionEmitter(op.sessionId, op.threadId);
        yield* sql`
          INSERT INTO factory_threads (
            thread_id, request_id, step_id, parent_step_id, label, emitter_id, provider_session_id
          ) VALUES (
            ${op.threadId}, ${place.requestId}, ${place.stepId}, ${place.parentStepId},
            ${place.label}, ${emitterId}, ${op.sessionId}
          )
          ON CONFLICT (thread_id) DO UPDATE SET
            emitter_id = excluded.emitter_id, provider_session_id = excluded.provider_session_id
        `;
        const target = yield* activeTarget(place);
        if (target !== undefined) yield* handshake(place, emitterId, target.attemptId);
        return;
      }
      case "turn": {
        const place = yield* placement(op.threadId);
        if (place === null) return;
        const attemptId = op.attemptId as FactoryAttemptId;
        const target = yield* activeTarget(place);
        if (target === undefined || target.attemptId !== attemptId) return;
        const epoch = yield* coordinator.turnEpochFor({
          attemptId,
          nativeTurnRef: op.nativeTurnRef,
        });
        const observedAt = op.observedAt;
        const marker = (
          itemKind: string,
          label: string,
          turnEpoch: FactoryCoordinator.FactoryTurnOwner["turnEpoch"],
        ) =>
          appendRunner(
            place,
            { kind: "action", label, payload: { type: "action", itemKind }, observedAt },
            {
              attemptId,
              runId: target.runId,
              leaseFence: target.leaseFence,
              turnEpoch,
            },
          );
        if (op.phase === "started") {
          if (epoch !== null) return;
          // A new turn starts only after the old one is confirmed ended (plan 3.1).
          if (target.turnOpen && target.turnEpoch !== null) {
            yield* marker(FACTORY_TURN_ENDED, "Turn interrupted", target.turnEpoch);
            const ended = {
              attemptId,
              turnEpoch: target.turnEpoch,
              reason: "interrupted",
            } as const;
            yield* coordinator.endTurn(ended);
            yield* turnHooks.turnEnded(ended);
            yield* recordTurnUsage(place.requestId, op.threadId, target.runId);
          }
          const turnEpoch = yield* coordinator.beginTurn(attemptId, op.nativeTurnRef);
          yield* marker(FACTORY_TURN_STARTED, op.label, turnEpoch);
          yield* turnHooks.turnStarted({ attemptId, turnEpoch, observedAtMs: observedAt });
          return;
        }
        if (epoch === null || !target.turnOpen || target.turnEpoch !== epoch) return;
        yield* marker(FACTORY_TURN_ENDED, op.label, epoch);
        const ended = { attemptId, turnEpoch: epoch, reason: op.reason } as const;
        yield* coordinator.endTurn(ended);
        yield* turnHooks.turnEnded(ended);
        yield* recordTurnUsage(place.requestId, op.threadId, target.runId);
        return;
      }
      case "event": {
        const place = yield* placement(op.threadId);
        if (place === null) return;
        if (op.itemKey !== null) {
          const { itemId, status } = op.itemKey;
          let changed = itemDecisions.get(itemId);
          if (changed === undefined) {
            const previous = yield* sql<{ readonly status: string }>`
              SELECT status FROM factory_item_state WHERE item_key = ${itemId}
            `;
            changed = previous[0]?.status !== status;
            itemDecisions.set(itemId, changed);
            if (changed) {
              yield* sql`
                INSERT INTO factory_item_state (item_key, status) VALUES (${itemId}, ${status})
                ON CONFLICT (item_key) DO UPDATE SET status = excluded.status
              `;
            }
          }
          if (!changed) return;
        }
        const key =
          op.command === undefined ? undefined : yield* commandKey(place.requestId, op.command);
        const event = {
          kind: op.kind,
          label: op.label,
          payload: key === undefined ? op.payload : { ...op.payload, commandKey: key },
          observedAt: op.observedAt,
        };
        if (op.kind === "unknown") return yield* appendUnknown(place, event);
        const turn =
          op.nativeTurnRef === null
            ? undefined
            : yield* coordinator.turnOwner({
                requestId: place.requestId,
                stepId: place.stepId,
                nativeTurnRef: op.nativeTurnRef,
              });
        return yield* appendRunner(place, event, turn);
      }
    }
  });

  for (const op of ops) yield* apply(op);
});

const pendingRequest = Effect.fn("FactoryIngestor.pendingRequest")(function* (op: FactoryMapOp) {
  const sql = yield* SqlClient.SqlClient;
  const [anyHeld] =
    yield* sql`SELECT 1 FROM factory_ingest_quarantine WHERE released_at_ms IS NULL LIMIT 1`;
  if (!anyHeld) return;
  // A child's placement may itself be waiting behind its root's failed command.
  const root = op.op === "place_thread" ? op.requestThreadId : op.threadId;
  const workflow =
    op.op === "place_thread" && op.workflowRunId !== null ? "workflow:" + op.workflowRunId : null;
  const [held] = yield* sql<{ request_id: FactoryRequestId }>`
    SELECT request_id FROM factory_ingest_quarantine WHERE released_at_ms IS NULL
      AND request_id=COALESCE(
        (SELECT request_id FROM factory_threads WHERE thread_id=${op.threadId}),
        (SELECT request_id FROM factory_ingest_backlog WHERE thread_id=${op.threadId} LIMIT 1),
        (SELECT request_key FROM factory_thread_roles WHERE thread_id=${op.threadId}),
        ${workflow},
        (SELECT request_id FROM factory_threads WHERE thread_id=${root}),
        (SELECT request_id FROM factory_ingest_backlog WHERE thread_id=${root} LIMIT 1),
        ${root}
      )`;
  return held?.request_id;
});

const enqueue = Effect.fn("FactoryIngestor.enqueue")(function* (
  requestId: FactoryRequestId,
  sequence: number,
  ops: readonly [FactoryMapOp, ...FactoryMapOp[]],
) {
  const sql = yield* SqlClient.SqlClient;
  const recovery = yield* Effect.serviceOption(ReadOnlyRecoveryGuardPort);
  if (Option.isSome(recovery) && !(yield* recovery.value.assertWriteAllowed(requestId)).allowed) {
    return yield* new FactoryCoordinator.FactoryCoordinatorError({
      operation: "enqueue:read_only_recovery",
    });
  }
  const safe = yield* Effect.forEach(ops, (op) =>
    Effect.gen(function* () {
      if (op.op !== "event" || op.command === undefined) return op;
      const { command, ...rest } = op;
      const key = yield* commandKey(requestId, command);
      return key === undefined ? rest : { ...rest, payload: { ...op.payload, commandKey: key } };
    }),
  );
  const encoded = yield* encodeIngestBacklog(safe);
  yield* sql`INSERT INTO factory_ingest_backlog (upstream_sequence,request_id,thread_id,ops)
    VALUES (${sequence},${requestId},${ops[0].threadId},${encoded})`;
});

export const ingestStoredEvent = Effect.fn("FactoryIngestor.ingestStoredEvent")(function* (
  stored: OrchestrationV2StoredEvent,
  options: { readonly replayed: boolean },
) {
  yield* commitStoredEvent(stored, options).pipe(
    Effect.catchTags({
      FactoryCoordinatorError: (failure) =>
        failure.operation === "appendEvent" && Schema.isSchemaError(failure.cause)
          ? commitStoredEvent(stored, options, { reason: "unreadable_history", failure })
          : Effect.fail(failure),
    }),
  );
});

type QuarantineReason = "unreadable_history" | "repeated_failure" | "unbound_request";

// Rolls the cursor back with the transaction: an event that cannot be held is never skipped.
const CANNOT_HOLD = "hold:no_bound_request";

/**
 * A request its placement never bound to a project: bind it as placement would have, from the
 * thread's current projection only, so its owner can see and release the hold.
 */
const bindForHold = Effect.fn("FactoryIngestor.bindForHold")(function* (op: FactoryMapOp) {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* Effect.serviceOption(ProjectRolePort);
  if (Option.isNone(roles)) return undefined;
  const root = op.op === "place_thread" ? op.requestThreadId : op.threadId;
  const [key] = yield* sql<{ request_id: FactoryRequestId }>`SELECT COALESCE(
      (SELECT request_id FROM factory_threads WHERE thread_id=${op.threadId}),
      (SELECT request_key FROM factory_thread_roles WHERE thread_id=${op.threadId}),
      (SELECT request_id FROM factory_threads WHERE thread_id=${root}),
      ${root}) AS request_id`;
  if (!key) return undefined;
  const [project] = yield* sql<{ project_id: string }>`
    SELECT trim(project_id) AS project_id FROM orchestration_v2_projection_threads
    WHERE thread_id IN (${op.threadId}, ${key.request_id}) AND trim(project_id)<>''
    ORDER BY thread_id=${op.threadId} DESC LIMIT 1`;
  if (!project) return undefined;
  yield* roles.value
    .bindRequestProject(key.request_id, ProjectId.make(project.project_id))
    .pipe(
      Effect.mapError(
        (cause) =>
          new FactoryCoordinator.FactoryCoordinatorError({ operation: "hold:bind_project", cause }),
      ),
    );
  return { request_id: key.request_id, project_id: project.project_id };
});

/** Returns false only when a hold was asked for and the event has no request it can hold. */
const commitStoredEvent = Effect.fn("FactoryIngestor.commitStoredEvent")(function* (
  stored: OrchestrationV2StoredEvent,
  options: { readonly replayed: boolean },
  hold?: {
    readonly reason: QuarantineReason;
    readonly failure?: FactoryCoordinator.FactoryCoordinatorError;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const committed = sql.withTransaction(
    Effect.gen(function* () {
      const advanced = yield* sql`
        INSERT INTO factory_ingest_cursor (name, upstream_sequence)
        VALUES (${CURSOR}, ${stored.sequence})
        ON CONFLICT (name) DO UPDATE SET upstream_sequence = excluded.upstream_sequence
        WHERE factory_ingest_cursor.upstream_sequence < excluded.upstream_sequence
        RETURNING upstream_sequence
      `;
      if (advanced.length === 0) return true;
      const [first, ...rest] = mapUpstreamEvent(stored);
      if (!first) return true;
      const held = yield* pendingRequest(first);
      if (held) {
        yield* enqueue(held, stored.sequence, [first, ...rest]);
        return true;
      }
      if (!hold) {
        yield* applyMappedEvent(stored.sequence, [first, ...rest], options);
        return true;
      }
      const cannotHold = Effect.fail(
        hold.failure ?? new FactoryCoordinator.FactoryCoordinatorError({ operation: CANNOT_HOLD }),
      );
      // Only a failure confirmed to belong to one request can advance past a failed write.
      const [mapped] = yield* sql<{ request_id: FactoryRequestId; project_id: string }>`
        SELECT t.request_id, m.project_id FROM factory_threads t
        JOIN factory_request_project_map m ON t.request_id=m.request_id WHERE t.thread_id=${first.threadId}`;
      const bound =
        mapped ?? (hold.reason === "repeated_failure" ? yield* bindForHold(first) : undefined);
      if (!bound) return yield* cannotHold;
      const reason = mapped ? hold.reason : "unbound_request";
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      if (hold.reason === "unreadable_history") {
        const projection = yield* Effect.result(coordinator.readProjection(bound.request_id));
        if (projection._tag !== "Failure" || !Schema.isSchemaError(projection.failure.cause))
          return yield* cannotHold;
      }
      yield* sql`INSERT INTO factory_ingest_quarantine
        (failed_sequence,project_id,request_id,since_ms,reason)
        VALUES (${stored.sequence},${bound.project_id},${bound.request_id},${yield* coordinator.now},
          ${reason})`;
      yield* enqueue(bound.request_id, stored.sequence, [first, ...rest]);
      yield* coordinator.notifyStatusChange(bound.request_id);
      return true;
    }),
  );
  return yield* committed.pipe(
    Effect.catchIf(
      (failure) => failure._tag === "FactoryCoordinatorError" && failure.operation === CANNOT_HOLD,
      () => Effect.succeed(false),
    ),
  );
});

/**
 * Holds the request of an event that kept failing, so the rest of ingestion moves on. The hold
 * commits with the cursor, so a store that cannot write it is still stuck, never skipped.
 */
export const holdStuckEvent = (stored: OrchestrationV2StoredEvent) =>
  commitStoredEvent(stored, { replayed: false }, { reason: "repeated_failure" });

const invalidReplay = () =>
  new FactoryCoordinator.FactoryCoordinatorError({
    operation: "release:invalid_history",
  });
const encodeProjection = Schema.encodeEffect(Schema.fromJsonString(FactoryActivityProjection));

interface ReleaseInput {
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly actorId: SteeringAuthorId;
  readonly failedSequence: number;
}

// The caller checks current ownership in this same transaction. A stale click cannot
// release a subsequent hold, even if it belongs to the same request.
const release = Effect.fn("FactoryIngestor.release")(function* ({
  projectId,
  requestId,
  actorId,
  failedSequence,
}: ReleaseInput) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [held] = yield* sql<{
        last_seq: number | null;
        latest: number;
        queued_count: number;
        available: number;
        last_queued: number | null;
      }>`
      SELECT r.last_seq, q.queued_count,
        COALESCE((SELECT MAX(seq) FROM factory_events WHERE request_id=q.request_id), 0) AS latest,
        (SELECT MAX(upstream_sequence) FROM factory_ingest_backlog WHERE request_id=q.request_id) AS last_queued,
        (SELECT COUNT(*) FROM factory_ingest_backlog b WHERE b.request_id=q.request_id) AS available
      FROM factory_ingest_quarantine q
      JOIN factory_request_project_map m USING (project_id,request_id)
      LEFT JOIN factory_requests r USING (request_id)
      WHERE q.failed_sequence=${failedSequence} AND q.project_id=${projectId}
        AND q.request_id=${requestId} AND q.released_at_ms IS NULL`;
      if (!held) return false;
      if (
        !held.queued_count ||
        held.available !== held.queued_count ||
        // No request row yet is an empty history, valid only when no event was written either.
        (held.last_seq ?? 0) !== held.latest ||
        held.last_queued === null ||
        held.last_queued > (yield* readIngestCursor())
      )
        return yield* invalidReplay();
      const recovery = yield* Effect.serviceOption(ReadOnlyRecoveryGuardPort);
      if (
        (yield* readControlMode(sql)) === "freeze" ||
        (Option.isSome(recovery) && !(yield* recovery.value.assertWriteAllowed(requestId)).allowed)
      )
        return yield* new FactoryCoordinator.FactoryCoordinatorError({
          operation: "release:paused",
        });

      // The projection is derived. Rebuild only if the authoritative history is complete.
      let projection = emptyFactoryActivityProjection;
      let afterSeq = 0;
      const lastSeq = held.last_seq ?? 0;
      while (afterSeq < lastSeq) {
        const events = yield* coordinator.readEvents({ requestId, afterSeq, limit: 128 });
        if (!events.length) return yield* invalidReplay();
        for (const event of events) {
          if (event.requestId !== requestId || event.seq !== ++afterSeq || afterSeq > lastSeq)
            return yield* invalidReplay();
          projection = applyFactoryEvent(projection, event);
        }
      }
      yield* sql`INSERT INTO factory_projections (request_id, projection_json)
      VALUES (${requestId},${yield* encodeProjection(projection)})
      ON CONFLICT(request_id) DO UPDATE SET projection_json=excluded.projection_json`;
      let first = true;
      while (true) {
        const batch = yield* sql<{ upstream_sequence: number; thread_id: string; ops: string }>`
        SELECT upstream_sequence,thread_id,ops FROM factory_ingest_backlog
        WHERE request_id=${requestId} ORDER BY upstream_sequence LIMIT 128`;
        if (!batch.length) break;
        for (const row of batch) {
          if (first && row.upstream_sequence !== failedSequence) return yield* invalidReplay();
          first = false;
          const ops = yield* decodeIngestBacklog(row.ops);
          if (ops.some((op) => op.threadId !== row.thread_id)) return yield* invalidReplay();
          const [placed] = yield* sql<{ request_id: string }>`
            SELECT request_id FROM factory_threads WHERE thread_id=${row.thread_id}`;
          if (placed ? placed.request_id !== requestId : ops[0].op !== "place_thread")
            return yield* invalidReplay();
          yield* applyMappedEvent(row.upstream_sequence, ops, {
            replayed: true,
            releasing: requestId,
          });
          yield* sql`DELETE FROM factory_ingest_backlog WHERE upstream_sequence=${row.upstream_sequence}`;
        }
      }
      yield* sql`UPDATE factory_ingest_quarantine SET released_at_ms=${yield* coordinator.now},
      released_by=${actorId} WHERE failed_sequence=${failedSequence}`;
      yield* coordinator.notifyStatusChange(requestId);
      return true;
    }),
  );
});

export class IngestRelease extends Context.Service<
  IngestRelease,
  {
    readonly release: (
      input: ReleaseInput,
    ) => Effect.Effect<boolean, FactoryCoordinator.FactoryCoordinatorError>;
  }
>()("t3/factory/FactoryIngestor/IngestRelease") {}

export const makeIngestRelease = Effect.gen(function* () {
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof release>>>();
  return IngestRelease.of({
    release: Effect.fn("IngestRelease.release")((input) =>
      release(input).pipe(
        Effect.provideContext(services),
        Effect.mapError((cause) => {
          if (isFactoryCoordinatorError(cause)) {
            if (Schema.isSchemaError(cause.cause)) return invalidReplay();
            return cause;
          }
          if (Schema.isSchemaError(cause)) return invalidReplay();
          return new FactoryCoordinator.FactoryCoordinatorError({ operation: "release", cause });
        }),
      ),
    ),
  });
});

export const readIngestCursor = Effect.fn("FactoryIngestor.readIngestCursor")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly upstream_sequence: number }>`
    SELECT upstream_sequence FROM factory_ingest_cursor WHERE name = ${CURSOR}
  `;
  return rows[0]?.upstream_sequence ?? 0;
});

/**
 * R2-S1-07: Follows the ingest loop while handling read-only recovery mode with indefinite capped
 * backoff (never permanently stopping the ingestor fiber). After repeated unexpected failures at
 * one event, `holdStuckEvent` holds that event's request so other requests keep ingesting; if it
 * cannot, the loop keeps retrying with capped backoff. Without it, the loop stops.
 */
export const runIngestFollowLoop = Effect.fn("FactoryIngestor.runIngestFollowLoop")(function* <
  E,
  R,
  E2 = never,
  R2 = never,
>(
  follow: Effect.Effect<void, E, R>,
  options?: {
    readonly maxNonRecoveryRetries?: number;
    readonly baseRetryDelayMs?: number;
    readonly maxRecoveryDelayMs?: number;
    readonly holdStuckEvent?: (cursor: number) => Effect.Effect<boolean, E2, R2>;
  },
) {
  const maxNonRecoveryRetries = options?.maxNonRecoveryRetries ?? 5;
  const baseRetryDelayMs = options?.baseRetryDelayMs ?? 1_000;
  const maxRecoveryDelayMs = options?.maxRecoveryDelayMs ?? 30_000;
  let nonRecoveryFailures = 0;
  let recoveryRetries = 0;
  let failedAt: number | undefined;

  while (true) {
    const exit = yield* Effect.exit(follow);
    if (Exit.isSuccess(exit)) {
      return;
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      return;
    }
    const errorOpt = Cause.findErrorOption(exit.cause);
    if (Option.isSome(errorOpt) && isReadOnlyRecoveryError(errorOpt.value)) {
      nonRecoveryFailures = 0;
      const delayMs = Math.min(
        maxRecoveryDelayMs,
        baseRetryDelayMs * 2 ** Math.min(recoveryRetries, 5),
      );
      recoveryRetries += 1;
      yield* Effect.logWarning(
        "Factory ingestor paused during read-only recovery mode; backing off and retrying",
        {
          operation: (errorOpt.value as FactoryCoordinator.FactoryCoordinatorError).operation,
          attempt: recoveryRetries,
          delayMs,
        },
      );
      yield* Effect.sleep(Duration.millis(delayMs));
      continue;
    }

    recoveryRetries = 0;
    // A follow stream can commit many events before its next failure.
    const cursor = yield* readIngestCursor().pipe(Effect.option);
    if (Option.isSome(cursor)) {
      if (failedAt !== undefined && cursor.value > failedAt) nonRecoveryFailures = 0;
      failedAt = cursor.value;
    }
    nonRecoveryFailures += 1;
    if (nonRecoveryFailures > maxNonRecoveryRetries) {
      if (!options?.holdStuckEvent) {
        yield* Effect.logError("Factory ingestor stopped after repeated failures", {
          cause: exit.cause,
        });
        return;
      }
      const held =
        Option.isSome(cursor) &&
        (yield* options.holdStuckEvent(cursor.value).pipe(Effect.orElseSucceed(() => false)));
      if (held) {
        yield* Effect.logError("Factory ingest held one request after repeated failures", {
          cause: exit.cause,
          failedAfterSequence: Option.getOrUndefined(cursor),
        });
        nonRecoveryFailures = 0;
        continue;
      }
      const delayMs = Math.min(maxRecoveryDelayMs, baseRetryDelayMs * 2 ** maxNonRecoveryRetries);
      yield* Effect.logError("Factory ingest is stuck and could not hold the failing request", {
        cause: exit.cause,
        attempt: nonRecoveryFailures,
        delayMs,
      });
      yield* Effect.sleep(Duration.millis(delayMs));
      continue;
    }
    const delayMs = baseRetryDelayMs * 2 ** (nonRecoveryFailures - 1);
    yield* Effect.logWarning("Factory ingest failed; retrying from the last committed event", {
      cause: exit.cause,
      attempt: nonRecoveryFailures,
      delayMs,
    });
    yield* Effect.sleep(Duration.millis(delayMs));
  }
});

/** Off unless T3CODE_FACTORY=1, so the factory never changes an ordinary install. */
export const layer = Layer.effect(
  IngestRelease,
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    if (!enabled)
      return IngestRelease.of({
        release: Effect.fn("IngestRelease.release")(() => Effect.succeed(false)),
      });
    const eventSink = yield* EventSink.EventSinkV2;
    const follow = Effect.gen(function* () {
      const cursor = yield* readIngestCursor();
      const caughtUpAt = yield* eventSink.latestSequence();
      yield* Stream.runForEach(eventSink.stream({ afterSequence: cursor }), (stored) =>
        ingestStoredEvent(stored, { replayed: stored.sequence <= caughtUpAt }),
      );
    });
    // A failed event rolls back with its cursor, so each retry resumes from the last committed
    // event; read-only recovery backs off without permanently stopping the ingestor fiber.
    yield* forkParked(
      runIngestFollowLoop(follow, {
        holdStuckEvent: (cursor) =>
          eventSink
            .stream({ afterSequence: cursor })
            .pipe(
              Stream.runHead,
              Effect.flatMap(
                Option.match({ onNone: () => Effect.succeed(false), onSome: holdStuckEvent }),
              ),
            ),
      }),
    );
    return yield* makeIngestRelease;
  }),
);
