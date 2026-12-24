import { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";

import * as Cause from "effect/Cause";

import * as Deferred from "effect/Deferred";

import * as Effect from "effect/Effect";

import * as FiberSet from "effect/FiberSet";

import * as Layer from "effect/Layer";

import * as SqlClient from "effect/sql/SqlClient";

import * as SqlError from "effect/sql/SqlError";

import * as FactoryDrainControl from "./FactoryDrainControl.ts";

import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";

import * as SteeringDeliveryAdapter from "./SteeringDeliveryAdapter.ts";

import { deliveredSteerText, makeHeaderBindingOf } from "./SteeringDeliveredText.ts";

import { makeAppendSteeringEvent } from "./steeringEvents.ts";

import { makeDeliverStop } from "./SteeringStopHolds.ts";

import type { LooseFn, RoutingBag } from "./SteeringRoutingDeps.ts";

import { bindContinuations } from "./SteeringContinuations.ts";

import { bindOffers } from "./SteeringOfferCarry.ts";

import { bindRouting } from "./SteeringRouteCore.ts";

export {
  CONTINUATION_CHECK_RETRY,
  CONTINUATION_CLASSIFICATION_WAIT_MS,
  DEFAULT_TOOL_WAIT_BOUND_MS,
  MAX_AUTO_REROUTES,
  MAX_ROUTE_FAILURES,
  OFFER_HOLD_BOUND_MS,
  SteeringRouting,
  SteeringRoutingStoreError,
  type RoutingError,
  type SteeringDeliveryPath,
  type SteeringLateReason,
  type SteeringRouteOutcome,
} from "./SteeringRoutingModel.ts";
import {
  CURRENT_ATTEMPT_TRIES,
  MAX_AUTO_REROUTES,
  MAX_ROUTE_FAILURES,
  SteeringRouting,
  SteeringRoutingStoreError,
  decodeSendJson,
  type CommandRow,
  type ContinuationOwner,
  type HeldOffer,
  type RoutingError,
  type SteeringDeliveryPath,
  type SteeringRouteOutcome,
  type WaitInterval,
} from "./SteeringRoutingModel.ts";

const makeWith = Effect.fn("SteeringRouting.make")(function* (options: {
  readonly toolWaitBoundMs: number;
  /** 0, the default: no classifier is configured, so a continuation starts at once. */
  readonly classificationWaitMs?: number;
  /** 0, the default: no classifier is configured, so Claude offers immediately during tool waits. */
  readonly offerHoldBoundMs?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const adapter = yield* SteeringDeliveryAdapter.SteeringDeliveryAdapter;
  const control = yield* FactoryDrainControl.FactoryDrainControl;
  const appendEvent = yield* makeAppendSteeringEvent;
  const deliverStop = yield* makeDeliverStop;
  const headerBindingOf = yield* makeHeaderBindingOf;
  const classificationWaitMs = options.classificationWaitMs ?? 0;
  const offerHoldBoundMs = options.offerHoldBoundMs ?? 0;
  const waits = yield* FiberSet.make<boolean>();
  const followUpFibers = yield* FiberSet.make<void>();
  const offerHoldFibers = yield* FiberSet.make<void>();

  const heldOffers = new Map<string, HeldOffer>();
  const wakeHeldOffers = (predicate?: (entry: HeldOffer) => boolean) =>
    Effect.forEach(
      [...heldOffers.values()].filter((entry) => predicate === undefined || predicate(entry)),
      (entry) => Deferred.succeed(entry.wake, undefined).pipe(Effect.asVoid),
      { discard: true },
    );
  const owners = new Map<string, ContinuationOwner>();
  // Sol R2-5: a wait spent on a continuation still pending (frozen, say), kept for its outcome.
  // Overlapping waits (its own and a lift's) count once.
  const waitedBefore = new Map<string, ReadonlyArray<WaitInterval>>();
  // Starts a continuation again once upstream could not answer; set to startContinuation below.

  const store = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, Exclude<E, SqlError.SqlError> | SteeringRoutingStoreError, R> =>
    effect.pipe(
      Effect.mapError((error) =>
        SqlError.isSqlError(error)
          ? new SteeringRoutingStoreError({ cause: error })
          : (error as Exclude<E, SqlError.SqlError>),
      ),
    );

  /**
   * What the agent reads: the factory header (Fable, 17:50 UTC), then the person's text. A header
   * naming a revision is recorded by hand-off, so its receipt also delivers that revision (Q4 4b).
   */
  const deliveredContent = (
    row: CommandRow,
    deliveryId: string,
    recordPath?: SteeringDeliveryPath,
  ) =>
    store(
      Effect.gen(function* () {
        const binding = yield* headerBindingOf(row.command_id);
        if (recordPath !== undefined) {
          const finalPath: SteeringDeliveryPath =
            recordPath === "direct"
              ? "direct"
              : binding.kind === "material"
                ? "single_message_with_revision"
                : "single_message_no_revision";
          yield* sql`
            UPDATE factory_steering_commands
            SET delivery_path = ${finalPath}
            WHERE command_id = ${row.command_id} AND delivery_id = ${deliveryId}
          `;
        }
        if (binding.kind === "material") {
          yield* sql`
            INSERT INTO factory_steering_delivery_revisions (
              delivery_id, command_id, intent_revision
            ) VALUES (${deliveryId}, ${row.command_id}, ${binding.revision})
            ON CONFLICT DO NOTHING
          `;
        }
        return deliveredSteerText(
          row.command_id,
          binding,
          decodeSendJson(row.payload_json).content,
        );
      }),
    );

  // Whether classification has settled for `commandId` (either a revision committed, or no
  // unfrozen pending hold remains). Used only during Claude's open tool-wait offer hold.
  const classificationStatus = (commandId: string) =>
    sql<{
      readonly intent_revision: number | null;
      readonly pending_holds: number;
    }>`
      SELECT
        (SELECT intent_revision FROM factory_steering_revisions
         WHERE command_id = ${commandId} LIMIT 1) AS intent_revision,
        (SELECT COUNT(*) FROM factory_steering_holds
         WHERE command_id = ${commandId} AND state = 'held'
           AND classification = 'pending' AND frozen_at IS NULL) AS pending_holds
    `.pipe(
      Effect.map(([status]) => {
        const revision = status?.intent_revision ?? null;
        return {
          settled: revision !== null || (status?.pending_holds ?? 0) === 0,
          revision,
        };
      }),
    );

  const readCommand = (commandId: string) =>
    sql<CommandRow>`
      SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
             delivery_state, delivered_at, delivery_level, delivery_id, wait_deadline_ms,
             wait_class, wait_started_ms
      FROM factory_steering_commands WHERE command_id = ${commandId}
    `.pipe(Effect.map(([row]) => row));

  const eventFor = (row: CommandRow) => ({
    requestId: FactoryRequestId.make(row.request_id),
    stepId: FactoryStepId.make(row.step_id),
    attemptId: row.target_attempt_id === null ? null : FactoryAttemptId.make(row.target_attempt_id),
  });

  // `atMs` is when the block happened, so the wait age ends there.
  const deps = {
    sql,
    coordinator,
    adapter,
    control,
    appendEvent,
    deliverStop,
    headerBindingOf,
    classificationWaitMs,
    offerHoldBoundMs,
    waits,
    followUpFibers,
    offerHoldFibers,
    heldOffers,
    wakeHeldOffers,
    owners,
    waitedBefore,
    store,
    deliveredContent,
    classificationStatus,
    readCommand,
    eventFor,
    options,
    startOfferHold: undefined as unknown as LooseFn,
    startContinuation: undefined as unknown as LooseFn,
    joinContinuation: undefined as unknown as LooseFn,
    routeToCurrent: undefined as unknown as LooseFn,
    unmarkUnsent: undefined as unknown as LooseFn,
    carryReleased: undefined as unknown as LooseFn,
  };
  const routing = bindRouting(deps as unknown as RoutingBag);
  const withRouting = Object.assign(deps, routing);
  const offers = bindOffers(withRouting as unknown as RoutingBag);
  const withOffers = Object.assign(withRouting, offers);
  const continuations = bindContinuations(withOffers as unknown as RoutingBag);
  const full = Object.assign(withOffers, continuations);
  const {
    block,
    blocked,
    routeOnce,
    route,
    acknowledge,
    followUpRevisions,
    observeLate,
    expireToolWaits,
    turnEnded,
    resumeContinuations,
    turnStarted,
    attemptEnded,
    endDeadSessionTies,
    carryReleased,
    settleEndedContinuations,
    attemptRegistered,
  } = full;
  const retargetHeld = Effect.fn("SteeringRouting.retargetHeld")(function* (commandId: string) {
    return yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* readCommand(commandId);
          if (row?.delivery_state !== "received" || row.target_attempt_id === null) return false;
          const event = eventFor(row);
          const step = yield* coordinator.stepTarget({
            requestId: event.requestId,
            stepId: event.stepId,
          });
          // Change A: received while the step ran, so its latest attempt may still carry it on.
          if (step._tag === "Ended" && step.lastAttemptId === row.target_attempt_id) return true;
          // Fable 17:51 UTC: so may an attempt that continued it, through linked continuations.
          // The Send goes to that attempt, whose latest turn's continuation carries it.
          const continuedBy =
            step._tag === "Ended" && step.lastAttemptId !== undefined
              ? yield* sql`
                  WITH RECURSIVE chain(attempt_id) AS (
                    SELECT ${row.target_attempt_id}
                    UNION
                    SELECT k.linked_attempt_id FROM factory_steering_continuations k
                    JOIN chain ON k.attempt_id = chain.attempt_id
                    WHERE k.linked_attempt_id IS NOT NULL
                  )
                  SELECT 1 FROM chain WHERE attempt_id = ${step.lastAttemptId} LIMIT 1
                `
              : [];
          const current =
            step._tag === "Active"
              ? step.currentAttemptId
              : continuedBy.length > 0 && step._tag === "Ended"
                ? step.lastAttemptId
                : undefined;
          // Sol L1: a running continuation's attempt has no turn to join before its first turn,
          // whose start routes the Send (routeLinkedWaiting). It waits Blocked, uncharged.
          if (step._tag === "Active" && current !== row.target_attempt_id) {
            const awaitingFirstTurn = yield* sql`
              WITH RECURSIVE chain(attempt_id) AS (
                SELECT ${row.target_attempt_id}
                UNION
                SELECT k.linked_attempt_id FROM factory_steering_continuations k
                JOIN chain ON k.attempt_id = chain.attempt_id
                WHERE k.linked_attempt_id IS NOT NULL
              )
              SELECT 1 FROM chain WHERE attempt_id = ${current}
                AND attempt_id NOT IN (SELECT attempt_id FROM factory_steering_attempt_first_turns)
              LIMIT 1
            `;
            if (awaitingFirstTurn.length > 0) {
              yield* block(row, "received", null, "target_kept_changing");
              return false;
            }
          }
          if (current === undefined) {
            const reason = step._tag === "Ended" ? "step_ended" : "unknown_step";
            yield* sql`
              UPDATE factory_steering_commands
              SET delivery_state = 'undeliverable', undeliverable_reason = ${reason}
              WHERE command_id = ${commandId} AND delivery_state = 'received'
            `;
            yield* appendEvent({
              ...event,
              attemptId: null,
              payload: {
                type: "steer.undeliverable",
                commandId: CommandId.make(commandId),
                deliveryState: "undeliverable",
                reason,
              },
            });
            return false;
          }
          if (current !== row.target_attempt_id) {
            yield* sql`
              UPDATE factory_steering_commands
              SET target_attempt_id = ${current},
                  retargeted_from_attempt_id = ${row.target_attempt_id}
              WHERE command_id = ${commandId} AND delivery_state = 'received'
            `;
            yield* appendEvent({
              ...event,
              attemptId: current,
              payload: {
                type: "steer.retargeted",
                commandId: CommandId.make(commandId),
                fromAttemptId: FactoryAttemptId.make(row.target_attempt_id),
                toAttemptId: current,
              },
            });
          }
          return true;
        }),
      ),
    );
  });

  const releaseFrozen: SteeringRouting["Service"]["releaseFrozen"] = Effect.fn(
    "SteeringRouting.releaseFrozen",
  )(function* () {
    if (!(yield* control.admitsNewWork)) return 0;
    const held = yield* store(sql<{ readonly command_id: string }>`
      SELECT command_id FROM factory_steering_commands
      WHERE delivery_state = 'received' AND target_attempt_id IS NOT NULL
      ORDER BY receipt_order
    `);
    let released = 0;
    const gathered = new Map<
      string,
      { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }
    >();
    for (const row of held) {
      const outcome = yield* routeIsolated(CommandId.make(row.command_id), gathered);
      if (outcome !== null && outcome._tag !== "NotRoutable" && outcome._tag !== "Frozen") {
        released += 1;
      }
    }
    // Sol R2-4, R3-5: the continuations these joined are left pending. The lift starts every one
    // owed in its single pass, after one shared wait, once each held Send has joined.
    return released;
  });

  // One Send that cannot be routed must not hold back the rest. Its failure is counted and the
  // sweep retries it alone (reroute_owed); the claim resets the count. The last allowed failure
  // shows it Blocked routing_failed in the same transaction: it never reached the agent.
  const recordRouteFailure = (commandId: CommandId) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const [counted] = yield* sql<{ readonly route_failures: number }>`
            UPDATE factory_steering_commands
            SET route_failures = route_failures + 1, reroute_owed = COALESCE(reroute_owed, 'route')
            WHERE command_id = ${commandId} AND delivery_state = 'received'
            RETURNING route_failures
          `;
          if (counted === undefined || counted.route_failures < MAX_ROUTE_FAILURES) return;
          const row = yield* readCommand(commandId);
          if (row === undefined || !(yield* block(row, "received", null, "routing_failed"))) return;
          yield* sql`
            UPDATE factory_steering_commands SET reroute_owed = NULL WHERE command_id = ${commandId}
          `;
        }),
      ),
    );

  const routeIsolated = (
    commandId: CommandId,
    gather?: Map<string, { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }>,
  ) =>
    routeToCurrent(commandId, gather).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("factory.steering.routing-failed", { commandId, cause }).pipe(
            Effect.andThen(recordRouteFailure(commandId)),
            Effect.as(null),
          ),
      ),
    );

  const routeToCurrent = Effect.fn("SteeringRouting.routeToCurrent")(function* (
    commandId: CommandId,
    gather?: Map<string, { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }>,
  ): Effect.fn.Return<SteeringRouteOutcome, RoutingError> {
    // The step can change attempt again between the re-resolve and the claim: resolve again.
    for (let tries = 0; tries < CURRENT_ATTEMPT_TRIES; tries += 1) {
      // Not held for routing now (say, still awaiting confirmation): a later re-resolve routes it.
      if (!(yield* retargetHeld(commandId))) {
        const now = yield* store(readCommand(commandId));
        return { _tag: "NotRoutable", deliveryState: now?.delivery_state ?? null } as const;
      }
      const outcome = yield* routeOnce(commandId, true, gather);
      if (outcome._tag !== "Stale") return outcome;
    }
    // The step changed attempt before every claim (Fable, 2026-12-06): hand it to no attempt,
    // show Blocked on the step so the author can re-send.
    const row = yield* store(readCommand(commandId));
    if (
      row !== undefined &&
      (yield* block(
        { ...row, target_attempt_id: null },
        "received",
        null,
        "target_kept_changing",
        // In every control mode: it starts no work, and a frozen Send has no lift path yet.
        false,
      ))
    ) {
      return blocked("target_kept_changing");
    }
    return { _tag: "NotRoutable", deliveryState: row?.delivery_state ?? null } as const;
  });

  // The continuation a Send Blocked target_kept_changing waits on, while its run is not yet an
  // attempt with a first turn.
  const linkingOf = (targetAttemptId: string) =>
    store(sql<{ readonly run_id: string; readonly linked_attempt_id: string | null }>`
      SELECT k.run_id, k.linked_attempt_id FROM factory_steering_continuations k
      WHERE k.attempt_id = ${targetAttemptId}
        AND k.outcome = 'dispatched' AND k.run_id IS NOT NULL
        AND (k.linked_attempt_id IS NULL OR k.linked_attempt_id NOT IN (
          SELECT attempt_id FROM factory_steering_attempt_first_turns
        ))
      ORDER BY k.turn_epoch DESC LIMIT 1
    `).pipe(Effect.map(([row]) => row));

  // Whether that run ended with no first turn, so nothing will route the Send but a retry. Once it
  // is an attempt, only the factory's own record says so (Sol L1): it takes in a first turn before
  // the attempt's end. Upstream's word holds only while the run stays unregistered, which the retry's
  // own statement checks ("unregistered").
  const linkingEnded = Effect.fn("SteeringRouting.linkingEnded")(
    function* (commandId: string, targetAttemptId: string) {
      const linking = yield* linkingOf(targetAttemptId);
      if (linking === undefined) return "settled" as const;
      if (linking.linked_attempt_id !== null) {
        return (yield* linkedAttemptEnded(commandId, linking.linked_attempt_id))
          ? ("settled" as const)
          : false;
      }
      const ended = yield* adapter
        .continuationEnded({
          attemptId: FactoryAttemptId.make(targetAttemptId),
          runId: RunId.make(linking.run_id),
        })
        .pipe(Effect.catchTags({ SteeringDeliveryError: () => Effect.succeed(false) }));
      return ended ? ("unregistered" as const) : false;
    },
    Effect.orElseSucceed(() => false as const),
  );

  // Whether the factory has seen this linked attempt's run end (no longer the step's active one).
  const linkedAttemptEnded = Effect.fn("SteeringRouting.linkedAttemptEnded")(
    function* (commandId: string, attemptId: string) {
      const row = yield* store(readCommand(commandId));
      if (row === undefined) return false;
      const step = yield* coordinator.stepTarget({
        requestId: FactoryRequestId.make(row.request_id),
        stepId: FactoryStepId.make(row.step_id),
      });
      return !(step._tag === "Active" && step.currentAttemptId === attemptId);
    },
    Effect.orElseSucceed(() => false),
  );

  // Fable 06:57 UTC: the sweep slice routes it again on its own, skipping a Send sent again so
  // the correction is not delivered twice. The reopen checks that in one statement: a Send again
  // committed first keeps it Blocked, and one committed after finds it no longer Blocked.
  const rerouteKeptChanging: SteeringRouting["Service"]["rerouteKeptChanging"] = Effect.fn(
    "SteeringRouting.rerouteKeptChanging",
  )(function* () {
    // Under freeze it would only be held again; the first sweep after the lift takes it.
    if (!(yield* control.admitsNewWork)) return 0;
    const due = yield* store(sql<{
      readonly command_id: string;
      readonly delivery_state: string;
      readonly target_attempt_id: string | null;
      readonly starting: number;
    }>`
      SELECT command_id, delivery_state, target_attempt_id,
        -- Fable 17:51 UTC: the continuation it found started, while still being dispatched, or
        -- its run not yet an attempt with a first turn. That routes the Send, so no retry is spent.
        EXISTS (
          SELECT 1 FROM factory_steering_turn_ends t
          WHERE t.attempt_id = factory_steering_commands.target_attempt_id
            AND t.continuation = 'starting'
        ) AS starting
      FROM factory_steering_commands
      WHERE (delivery_state = 'blocked' AND blocked_reason = 'target_kept_changing'
          AND auto_reroutes < ${MAX_AUTO_REROUTES})
        -- Reopened by an earlier sweep whose routing failed before its claim: routed again,
        -- with no further retry charged.
        OR (delivery_state = 'received' AND auto_reroutes > 0)
        -- A continuation sent it back to routing and the process stopped before routing it.
        OR (delivery_state = 'received' AND reroute_owed IS NOT NULL)
      ORDER BY receipt_order
    `);
    let count = 0;
    for (const row of due) {
      if (row.delivery_state === "received") {
        if ((yield* routeIsolated(CommandId.make(row.command_id))) !== null) count += 1;
        continue;
      }
      if (row.starting !== 0) continue;
      const ended =
        row.target_attempt_id === null
          ? "settled"
          : yield* linkingEnded(row.command_id, row.target_attempt_id);
      if (ended === false) continue;
      const reopened = yield* store(sql`
        UPDATE factory_steering_commands
        SET delivery_state = 'received', blocked_reason = NULL, auto_reroutes = auto_reroutes + 1
        WHERE command_id = ${row.command_id} AND delivery_state = 'blocked'
          AND blocked_reason = 'target_kept_changing' AND auto_reroutes < ${MAX_AUTO_REROUTES}
          AND NOT EXISTS (
            SELECT 1 FROM factory_steering_commands r WHERE r.resend_of = ${row.command_id}
          )
          -- Caught in flight by a Stop, it may be sent again in any state.
          AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
          -- A freeze committed since the check above: it waits for the lift, no retry spent.
          AND COALESCE(
            (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1), 'open'
          ) <> 'freeze'
          -- Sol L1: judged on upstream's word, so the run must still be unregistered; one that
          -- registered since waits for its first turn, which routes it.
          AND NOT (${ended === "unregistered" ? 1 : 0} = 1 AND EXISTS (
            SELECT 1 FROM factory_steering_continuations k
            WHERE k.attempt_id = factory_steering_commands.target_attempt_id
              AND k.outcome = 'dispatched' AND k.linked_attempt_id IS NOT NULL
              AND k.linked_attempt_id NOT IN (
                SELECT attempt_id FROM factory_steering_attempt_first_turns
              )
          ))
        RETURNING command_id
      `);
      if (reopened.length === 0) continue;
      if ((yield* routeIsolated(CommandId.make(row.command_id))) !== null) count += 1;
    }
    return count;
  });

  full.routeToCurrent = routeToCurrent;
  return SteeringRouting.of({
    route,
    routeToCurrent,
    rerouteKeptChanging,
    acknowledge,
    expireToolWaits,
    turnEnded,
    observeLate,
    resumeContinuations,
    turnStarted,
    attemptEnded,
    attemptRegistered,
    settleEndedContinuations,
    carryReleased,
    endDeadSessionTies,
    releaseFrozen,
    followUpRevisions,
  });
});

export const layerWith = (options: {
  readonly toolWaitBoundMs: number;
  readonly classificationWaitMs?: number;
  readonly offerHoldBoundMs?: number;
}) => Layer.effect(SteeringRouting, makeWith(options));
