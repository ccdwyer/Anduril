// @effect-diagnostics-next-line nodeBuiltinImport:off -- a synchronous HMAC inside the ingest transaction; Effect's Mac is a service the ingestor does not take.
import * as NodeCrypto from "node:crypto";

import {
  ProjectId,
  type FactoryAttemptId,
  type FactoryEmitterEpoch,
  type FactoryEmitterId,
  type FactoryEventId,
  type FactoryEventInput,
  type FactoryRequestId,
  type FactoryRunId,
  type FactoryStepId,
  type FactoryTurnEpoch,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import {
  FACTORY_COORDINATOR_EMITTER_PREFIX,
  FACTORY_TURN_ENDED,
  FACTORY_TURN_STARTED,
} from "@t3tools/shared/factoryActivity";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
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
import { FactoryVerificationPipeline } from "./b2/B2Runtime.ts";
import { ProjectRolePort } from "./c1/ports/ProjectRolePort.ts";
import { BudgetEnforcementPort } from "./e/ports/BudgetEnforcementPort.ts";
import * as FactoryAdmission from "./FactoryAdmission.ts";
import * as FactoryCoordinator from "./FactoryCoordinator.ts";
import * as FactoryTurnHooks from "./FactoryTurnHooks.ts";
import { type FactoryMapOp, mapUpstreamEvent } from "./FactoryEventMapping.ts";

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

export const ingestStoredEvent = Effect.fn("FactoryIngestor.ingestStoredEvent")(function* (
  stored: OrchestrationV2StoredEvent,
  options: { readonly replayed: boolean },
) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
  const turnHooks = yield* FactoryTurnHooks.FactoryTurnHooks;
  const admission = yield* FactoryAdmission.FactoryAdmission;
  const projectRolesOpt = yield* Effect.serviceOption(ProjectRolePort);
  const budgetEnforcementOpt = yield* Effect.serviceOption(BudgetEnforcementPort);
  const verificationPipelineOpt = yield* Effect.serviceOption(FactoryVerificationPipeline);
  const completedTurnsForVerification: Array<{
    readonly projectId: ProjectId;
    readonly requestId: FactoryRequestId;
    readonly runId: FactoryRunId;
    readonly stepId: FactoryStepId;
    readonly attemptId: FactoryAttemptId;
  }> = [];
  let index = 0;
  // Status transitions are judged once per upstream event; one transition may map to several events.
  const itemDecisions = new Map<string, boolean>();
  const nextEventId = () => `ingest:${stored.sequence}:${index++}` as FactoryEventId;

  const hasSqliteTable = (tableName: string) =>
    sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName}
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );

  const resolveProjectIdForRequest = Effect.fn("FactoryIngestor.resolveProjectIdForRequest")(
    function* (requestId: FactoryRequestId, threadId?: string, explicitProjectId?: string) {
      const trimmedExplicit = explicitProjectId?.trim();
      if (trimmedExplicit !== undefined && trimmedExplicit.length > 0) {
        return ProjectId.make(trimmedExplicit);
      }

      if (Option.isSome(projectRolesOpt)) {
        const boundOpt = yield* projectRolesOpt.value
          .getProjectForRequest(requestId)
          .pipe(Effect.orElseSucceed(() => Option.none<ProjectId>()));
        if (Option.isSome(boundOpt)) return boundOpt.value;
      }

      if (yield* hasSqliteTable("orchestration_v2_projection_threads")) {
        if (threadId !== undefined) {
          const [direct] = yield* sql<{ readonly project_id: string }>`
            SELECT project_id FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
            LIMIT 1
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly project_id: string }>));
          if (direct !== undefined && direct.project_id.trim().length > 0) {
            return ProjectId.make(direct.project_id.trim());
          }
        }
        const [byRequest] = yield* sql<{ readonly project_id: string }>`
          SELECT project_id FROM orchestration_v2_projection_threads
          WHERE thread_id = ${requestId}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly project_id: string }>));
        if (byRequest !== undefined && byRequest.project_id.trim().length > 0) {
          return ProjectId.make(byRequest.project_id.trim());
        }
        const [viaFactoryThreads] = yield* sql<{ readonly project_id: string }>`
          SELECT p.project_id
          FROM factory_threads ft
          JOIN orchestration_v2_projection_threads p ON p.thread_id = ft.thread_id
          WHERE ft.request_id = ${requestId}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly project_id: string }>));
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
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly project_id: string }>));
        if (directLegacy !== undefined && directLegacy.project_id.trim().length > 0) {
          return ProjectId.make(directLegacy.project_id.trim());
        }
      }

      if (yield* hasSqliteTable("factory_work_items")) {
        const [fromWorkItem] = yield* sql<{ readonly project_id: string }>`
          SELECT project_id FROM factory_work_items
          WHERE request_id = ${requestId}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly project_id: string }>));
        if (fromWorkItem !== undefined && fromWorkItem.project_id.trim().length > 0) {
          return ProjectId.make(fromWorkItem.project_id.trim());
        }
      }

      return null;
    },
  );

  // R1 / R2-S1-14: Automatically bind requestId -> projectId idempotently before coordinator attempt
  // registration, logging failures instead of silently swallowing them.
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
        Effect.orElseSucceed(() => Option.none<ProjectId>()),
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
        Effect.orElseSucceed(() => undefined),
      );
    },
  );

  // S3-06: Record completed/interrupted turn usage so per-request & per-project caps actually trip.
  const recordTurnUsage = Effect.fn("FactoryIngestor.recordTurnUsage")(function* (
    requestId: FactoryRequestId,
    threadId?: string,
  ) {
    if (Option.isNone(budgetEnforcementOpt)) return;
    const projectId = yield* resolveProjectIdForRequest(requestId, threadId);
    if (projectId === null) return;
    yield* budgetEnforcementOpt.value
      .recordUsage({
        projectId,
        requestId,
        turnsDelta: 1,
      })
      .pipe(
        Effect.catch((cause) =>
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
  ) {
    const [open] = yield* sql<{
      readonly request_id: FactoryRequestId;
      readonly turn_epoch: FactoryTurnEpoch;
    }>`
      SELECT request_id, turn_epoch FROM factory_attempts
      WHERE attempt_id = ${attemptId} AND active = 1 AND turn_open = 1 AND turn_epoch IS NOT NULL
    `;
    if (open === undefined) return;
    const ended = { attemptId, turnEpoch: open.turn_epoch, reason: "interrupted" } as const;
    yield* coordinator.endTurn(ended);
    yield* turnHooks.turnEnded(ended);
    yield* recordTurnUsage(open.request_id);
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
  /**
   * Fable 15:55: repeated failures count per command, keyed by an HMAC of its trimmed text under a
   * random secret made for the request. The secret stays in its table; only the key is stored.
   */
  const commandKey = Effect.fn("FactoryIngestor.commandKey")(function* (
    requestId: FactoryRequestId,
    command: string,
  ) {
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
        const [committed] = yield* sql<{ readonly request_key: string }>`
          SELECT request_key FROM factory_thread_roles WHERE thread_id = ${op.threadId}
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
        if (committed === undefined && root === undefined) {
          if (!(yield* admitsRequest(op.threadId, requestId))) return;
        }
        yield* sql`
          INSERT INTO factory_threads (thread_id, request_id, step_id, parent_step_id, label)
          VALUES (
            ${op.threadId}, ${requestId}, ${stepFor(op.threadId)},
            ${op.parentThreadId === null ? null : stepFor(op.parentThreadId)}, ${op.label}
          )
          ON CONFLICT (thread_id) DO UPDATE SET label = excluded.label
        `;
        yield* ensureRequestProjectBound(requestId as FactoryRequestId, op.threadId, op.projectId);
        return;
      }
      case "attempt": {
        const attemptId = op.attemptId as FactoryAttemptId;
        // Neither needs a placement, so neither may ask admission (an unknown attempt ends as a no-op).
        if (op.phase === "ended") {
          // Recovery can cancel the attempt before its turn.
          yield* endOpenTurn(attemptId);
          yield* coordinator.endAttempt(attemptId);
          yield* turnHooks.attemptEnded({ attemptId });
          return;
        }
        if (op.phase === "queued") return;
        const place = yield* placement(op.threadId);
        if (place === null) return;
        const current = yield* activeTarget(place);
        if (current?.attemptId === attemptId) return;
        // A new attempt supersedes the current one, whose turn's own end is ignored later. A
        // replayed, already registered attempt supersedes nothing.
        const registered = yield* sql`
          SELECT attempt_id FROM factory_attempts WHERE attempt_id = ${attemptId}
        `;
        const supersedes = current !== undefined && registered.length === 0;
        if (supersedes) yield* endOpenTurn(current.attemptId);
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
                    "FactoryIngestor attempt registration refused by guard; recording outcome and advancing cursor",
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
                  }).pipe(
                    Effect.catchCause((appendCause) =>
                      Effect.logWarning("FactoryIngestor failed to record guard refusal event", {
                        requestId: place.requestId,
                        attemptId,
                        operation: error.operation,
                        cause: appendCause,
                      }),
                    ),
                  );
                  return false;
                });
              },
            }),
          );
        if (!attemptRegistered) {
          return;
        }
        if (supersedes) yield* turnHooks.attemptEnded({ attemptId: current.attemptId });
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
            yield* recordTurnUsage(place.requestId, op.threadId);
          }
          const turnEpoch = yield* coordinator.beginTurn(attemptId, op.nativeTurnRef);
          yield* marker(FACTORY_TURN_STARTED, op.label, turnEpoch);
          yield* turnHooks.turnStarted({ attemptId, turnEpoch, observedAtMs: observedAt });
          return;
        }
        if (epoch === null || !target.turnOpen || target.turnEpoch !== epoch) return;
        yield* marker(FACTORY_TURN_ENDED, op.label, epoch);
        const ended = { attemptId, turnEpoch: epoch, reason: "completed" } as const;
        yield* coordinator.endTurn(ended);
        yield* turnHooks.turnEnded(ended);
        yield* recordTurnUsage(place.requestId, op.threadId);
        if (!options.replayed && Option.isSome(verificationPipelineOpt)) {
          const projectId = yield* resolveProjectIdForRequest(place.requestId, op.threadId);
          if (projectId !== null) {
            completedTurnsForVerification.push({
              projectId,
              requestId: place.requestId,
              runId: target.runId,
              stepId: place.stepId,
              attemptId,
            });
          }
        }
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

  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const op of mapUpstreamEvent(stored)) yield* apply(op);
      yield* sql`
        INSERT INTO factory_ingest_cursor (name, upstream_sequence)
        VALUES (${CURSOR}, ${stored.sequence})
        ON CONFLICT (name) DO UPDATE SET upstream_sequence = excluded.upstream_sequence
      `;
    }),
  );

  // R2-S1-06: After committing the ingest transaction, trigger B2 verification for completed turns
  // when the project has enabled verifier plugin bindings (safe no-op when none are bound).
  if (Option.isSome(verificationPipelineOpt) && completedTurnsForVerification.length > 0) {
    for (const completed of completedTurnsForVerification) {
      yield* verificationPipelineOpt.value.runVerificationForAttempt(completed).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("FactoryIngestor post-turn verification pipeline failed", {
            projectId: completed.projectId,
            requestId: completed.requestId,
            runId: completed.runId,
            attemptId: completed.attemptId,
            cause,
          }),
        ),
      );
    }
  }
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
 * backoff (never permanently stopping the ingestor fiber), while still stopping after repeated
 * unexpected failures so poison events are not silently skipped.
 */
export const runIngestFollowLoop = Effect.fn("FactoryIngestor.runIngestFollowLoop")(function* <
  E,
  R,
>(
  follow: Effect.Effect<void, E, R>,
  options?: {
    readonly maxNonRecoveryRetries?: number;
    readonly baseRetryDelayMs?: number;
    readonly maxRecoveryDelayMs?: number;
  },
) {
  const maxNonRecoveryRetries = options?.maxNonRecoveryRetries ?? 5;
  const baseRetryDelayMs = options?.baseRetryDelayMs ?? 1_000;
  const maxRecoveryDelayMs = options?.maxRecoveryDelayMs ?? 30_000;
  let nonRecoveryFailures = 0;
  let recoveryRetries = 0;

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
    nonRecoveryFailures += 1;
    if (nonRecoveryFailures > maxNonRecoveryRetries) {
      yield* Effect.logError("Factory ingestor stopped after repeated failures", {
        cause: exit.cause,
      });
      return;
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
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    if (!enabled) return;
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
    yield* forkParked(runIngestFollowLoop(follow));
  }),
);
