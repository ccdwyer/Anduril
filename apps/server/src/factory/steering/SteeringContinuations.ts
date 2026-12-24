import { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import type { SteeringBlockedReason } from "@t3tools/contracts/factorySteering";

import * as Cause from "effect/Cause";

import * as DateTime from "effect/DateTime";

import * as Deferred from "effect/Deferred";

import * as Duration from "effect/Duration";

import * as Effect from "effect/Effect";

import * as Exit from "effect/Exit";

import * as FiberSet from "effect/FiberSet";

import * as Option from "effect/Option";

import * as Schedule from "effect/Schedule";

import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";

import * as SteeringDeliveryAdapter from "./SteeringDeliveryAdapter.ts";

import { continuationText } from "./SteeringDeliveredText.ts";

import { heldByOf } from "./SteeringStopHolds.ts";

import type { RoutingBag } from "./SteeringRoutingDeps.ts";

import {
  CONTINUATION_CHECK_RETRY,
  CONTINUATION_CLASSIFICATION_POLL,
  SteeringRoutingStoreError,
  decodeDeliveriesJson,
  decodeStopJson,
  encodeDeliveriesJson,
  encodeRunIdsJson,
  encodeStarting,
  startingSet,
  stillTargets,
  waitedMsOf,
  type CommandRow,
  type ContinuationGate,
  type ContinuationOwner,
  type SteeringRouting,
} from "./SteeringRoutingModel.ts";

export function bindContinuations(deps: RoutingBag) {
  const {
    sql,
    coordinator,
    adapter,
    appendEvent,
    deliverStop,
    classificationWaitMs,
    waits,
    heldOffers,
    wakeHeldOffers,
    owners,
    waitedBefore,
    store,
    deliveredContent,
    readCommand,
    eventFor,
    block,
    recordDelivered,
    acknowledge,
    observeLate,
  } = deps;
  let askAgain: (attemptId: FactoryAttemptId, turnEpoch: number) => Effect.Effect<boolean> = () =>
    Effect.succeed(false);
  const selectMoved = (attemptId: FactoryAttemptId, turnEpoch: number) => sql<CommandRow>`
    SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
           delivery_state, delivered_at, delivery_level, delivery_id, wait_deadline_ms,
           wait_class, wait_started_ms
    FROM factory_steering_commands
    WHERE target_attempt_id = ${attemptId} AND continued_from_epoch = ${turnEpoch}
      AND delivery_state = 'routed' AND delivered_at IS NULL
      -- Caught in flight by a Stop: never carried on by the server (Fable 02:47 UTC).
      AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
    ORDER BY receipt_order
  `;

  // The hand-offs a `starting` continuation was authorized with, under the ids it sent them as.
  const authorizedSet = Effect.fn("SteeringRouting.authorizedSet")(function* (json: string) {
    const rows: Array<CommandRow> = [];
    for (const delivery of startingSet(json).deliveries) {
      const row = yield* readCommand(delivery.commandId);
      if (row !== undefined) rows.push({ ...row, delivery_id: delivery.deliveryId });
    }
    return rows;
  });

  // Records what starting the turn's continuation did, once, and marks it started. Returns
  // whether this call recorded it, so starting it again never repeats its event.
  const decideContinuation = Effect.fn("SteeringRouting.decideContinuation")(function* (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
    moved: ReadonlyArray<CommandRow>,
    outcome: "dispatched" | "refused" | "stopped" | "rerouted",
    dispatched?: { readonly runId: string; readonly queuedAheadRunIds: ReadonlyArray<string> },
    waitedMs: number | null = null,
  ) {
    yield* sql`
      UPDATE factory_steering_turn_ends SET continuation = 'started'
      WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
        AND continuation IN ('pending', 'starting')
    `;
    const first = moved[0];
    if (first === undefined) return false;
    const recorded = yield* sql`
      INSERT INTO factory_steering_continuations (
        attempt_id, turn_epoch, request_id, step_id, outcome, decided_at, deliveries_json,
        run_id, queued_ahead_json, classification_wait_ms
      ) VALUES (
        ${attemptId}, ${turnEpoch}, ${first.request_id}, ${first.step_id}, ${outcome},
        ${DateTime.formatIso(yield* DateTime.now)},
        ${encodeDeliveriesJson(
          moved.map((row) => ({ commandId: row.command_id, deliveryId: row.delivery_id ?? "" })),
        )},
        ${dispatched?.runId ?? null}, ${encodeRunIdsJson(dispatched?.queuedAheadRunIds ?? [])},
        ${waitedMs}
      )
      ON CONFLICT DO NOTHING
      RETURNING attempt_id
    `;
    return recorded.length > 0;
  });

  // Back to `received`, so routing takes it like any new Send: condition (i)4, or a step that
  // moved to another attempt before its continuation could start.
  const unclaimMoved = (row: CommandRow, owed: "route" | "open_turn") => sql`
    UPDATE factory_steering_commands
    SET delivery_state = 'received', continued_from_epoch = NULL, delivery_turn_epoch = NULL,
        reroute_owed = ${owed}
    WHERE command_id = ${row.command_id} AND delivery_id = ${row.delivery_id}
      AND delivery_state = 'routed' AND delivered_at IS NULL
  `;

  // A continuation's first turn took its hand-offs as its own input: each is delivered.
  const settleLinked = Effect.fn("SteeringRouting.settleLinked")(function* (
    attemptId: FactoryAttemptId,
  ) {
    const [firstTurn] = yield* sql<{
      readonly started_at_ms: number;
      readonly turn_epoch: number | null;
    }>`
      SELECT started_at_ms, turn_epoch FROM factory_steering_attempt_first_turns
      WHERE attempt_id = ${attemptId}
    `;
    // Not begun yet: its first turn's start settles them.
    if (firstTurn === undefined) return;
    const linked = yield* sql<{ readonly attempt_id: string; readonly deliveries_json: string }>`
      SELECT attempt_id, deliveries_json FROM factory_steering_continuations
      WHERE linked_attempt_id = ${attemptId}
    `;
    for (const row of linked) {
      for (const delivery of decodeDeliveriesJson(row.deliveries_json)) {
        // The first turn owns attribution and any revision follow-up. Its receipt
        // satisfies a waiting re-claim only if it carried the same bound revision.
        yield* sql`
          UPDATE factory_steering_commands
          SET target_attempt_id = ${attemptId}, delivery_id = ${delivery.deliveryId},
              delivery_state = CASE WHEN delivery_id = ${delivery.deliveryId} THEN delivery_state ELSE 'routed' END,
              blocked_reason = CASE WHEN delivery_id = ${delivery.deliveryId} THEN blocked_reason END,
              delivery_turn_epoch = COALESCE(${firstTurn.turn_epoch}, delivery_turn_epoch)
          WHERE command_id = ${delivery.commandId} AND delivered_at IS NULL
            AND (delivery_id = ${delivery.deliveryId} OR (
              target_attempt_id = ${row.attempt_id} AND delivery_state = 'blocked'
              AND blocked_reason = 'target_kept_changing'
              AND EXISTS (
                SELECT 1 FROM factory_steering_delivery_revisions d
                JOIN factory_steering_revisions r ON r.command_id = d.command_id
                  AND r.intent_revision = d.intent_revision
                WHERE d.delivery_id = ${delivery.deliveryId} AND d.command_id = ${delivery.commandId}
              )
            ))
        `;
        yield* recordDelivered(
          delivery.commandId,
          delivery.deliveryId,
          "turn_started",
          firstTurn.started_at_ms,
        );
      }
    }
  });

  // B1-14 (Fable 15:39 UTC): the step's next attempt is the continuation's run. Linked once,
  // from whichever side sees both first: the run's registration or the dispatch's record.
  const linkContinuation = Effect.fn("SteeringRouting.linkContinuation")(function* (
    attemptId: FactoryAttemptId,
    runId: string,
  ) {
    const [linked] = yield* sql<{
      readonly attempt_id: string;
      readonly turn_epoch: number;
      readonly request_id: string;
      readonly step_id: string;
    }>`
      UPDATE factory_steering_continuations
      SET linked_attempt_id = ${attemptId}, linked_at = ${DateTime.formatIso(yield* DateTime.now)}
      WHERE run_id = ${runId} AND outcome = 'dispatched' AND linked_attempt_id IS NULL
      RETURNING attempt_id, turn_epoch, request_id, step_id
    `;
    if (linked === undefined) return;
    yield* appendEvent({
      requestId: FactoryRequestId.make(linked.request_id),
      stepId: FactoryStepId.make(linked.step_id),
      attemptId,
      payload: {
        type: "steer.continuation_linked",
        attemptId,
        continuesAttemptId: FactoryAttemptId.make(linked.attempt_id),
        fromTurnEpoch: linked.turn_epoch,
        cause: "continuation",
      },
    });
    yield* settleLinked(attemptId);
    yield* routeLinkedWaiting(attemptId);
  });

  // Fable 17:51 UTC: a Send that found a continuation started goes to its run's attempt, with no
  // retry spent, once that attempt is linked and has begun its first turn (Sol L1: before it there
  // is no turn to join). Called from the link and the first turn's start; marked owed, so a crash
  // before routing leaves it to the sweep, still uncharged.
  const routeLinkedWaiting = Effect.fn("SteeringRouting.routeLinkedWaiting")(function* (
    attemptId: FactoryAttemptId,
  ) {
    const waiting = yield* sql<{ readonly command_id: string }>`
      WITH RECURSIVE continued(attempt_id) AS (
        SELECT attempt_id FROM factory_steering_continuations WHERE linked_attempt_id = ${attemptId}
        UNION
        SELECT k.attempt_id FROM factory_steering_continuations k
        JOIN continued ON k.linked_attempt_id = continued.attempt_id
      )
      UPDATE factory_steering_commands
      SET delivery_state = 'received', blocked_reason = NULL, reroute_owed = 'route'
      WHERE delivery_state = 'blocked' AND blocked_reason = 'target_kept_changing'
        AND target_attempt_id IN (SELECT attempt_id FROM continued)
        AND EXISTS (
          SELECT 1 FROM factory_steering_attempt_first_turns WHERE attempt_id = ${attemptId}
        )
        AND NOT EXISTS (
          SELECT 1 FROM factory_steering_commands r
          WHERE r.resend_of = factory_steering_commands.command_id
        )
        AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
      RETURNING command_id
    `;
    if (waiting.length > 0) {
      yield* sql.afterCommit(
        Effect.forEach(waiting, (row) => deps.routeToCurrent(CommandId.make(row.command_id)), {
          discard: true,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Steering could not route a Send to a linked continuation", cause),
          ),
        ),
      );
    }
  });

  /**
   * Fable 23:40 UTC (R3-1, R3-8): upstream could not say whether it holds a `starting`
   * continuation, or a send failed while it holds none. It stays `starting`, counted and shown
   * from the first failure, and is asked again later: never delivered, refused or idle.
   */
  const unconfirmed = Effect.fn("SteeringRouting.unconfirmed")(function* (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
  ) {
    // Sol R4-3: scheduled first, so a failure to record the failure still leaves it asked again.
    yield* FiberSet.run(
      waits,
      Effect.andThen(
        Effect.sleep(CONTINUATION_CHECK_RETRY),
        Effect.suspend(() => askAgain(attemptId, turnEpoch)),
      ),
    );
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const [counted] = yield* sql<{
            readonly continuation_check_failures: number;
            readonly starting_deliveries_json: string | null;
          }>`
            UPDATE factory_steering_turn_ends
            SET continuation_check_failures = continuation_check_failures + 1
            WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
              AND continuation = 'starting'
            RETURNING continuation_check_failures, starting_deliveries_json
          `;
          if (counted?.continuation_check_failures !== 1) return;
          const carried =
            counted.starting_deliveries_json === null
              ? yield* selectMoved(attemptId, turnEpoch)
              : yield* authorizedSet(counted.starting_deliveries_json);
          const first = carried[0];
          if (first === undefined) return;
          yield* appendEvent({
            requestId: FactoryRequestId.make(first.request_id),
            stepId: FactoryStepId.make(first.step_id),
            attemptId,
            payload: {
              type: "steer.continuation_unconfirmed",
              fromAttemptId: attemptId,
              fromTurnEpoch: turnEpoch,
              commandIds: carried.map((row) => CommandId.make(row.command_id)),
            },
          });
        }),
      ),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Steering could not record an unconfirmed continuation", cause),
      ),
    );
    return false;
  });

  // A Stop marked these hand-offs in flight, but they never reached the agent: unmarked, whatever
  // their Send's state now (Sol R3-3), and a Stop with none left in flight no longer waits on them.
  // Only these hand-offs' marks: a newer one of a re-claimed Send keeps its own (Sol R5-3). A mark
  // from before migration 35 names no hand-off; it goes only while the Send still has this one.
  const unmarkUnsent = Effect.fn("SteeringRouting.unmarkUnsent")(function* (
    deliveries: ReadonlyArray<{ readonly commandId: string; readonly deliveryId: string }>,
  ) {
    const unmarked: Array<{ readonly stop_command_id: string }> = [];
    for (const { commandId, deliveryId } of deliveries) {
      unmarked.push(
        ...(yield* sql<{ readonly stop_command_id: string }>`
          DELETE FROM factory_steering_stop_in_flight
          WHERE command_id = ${commandId}
            AND (delivery_id = ${deliveryId} OR (delivery_id IS NULL AND EXISTS (
              SELECT 1 FROM factory_steering_commands
              WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
                AND delivered_at IS NULL
            )))
          RETURNING stop_command_id
        `),
      );
    }
    for (const stop of new Set(unmarked.map((row) => row.stop_command_id))) {
      yield* sql`
        UPDATE factory_steering_stop_holds SET in_flight_until = NULL
        WHERE command_id = ${stop} AND NOT EXISTS (
          SELECT 1 FROM factory_steering_stop_in_flight WHERE stop_command_id = ${stop}
        )
      `;
    }
  });

  // Upstream refused it and holds none of it: its hand-offs block, no Stop counts them in flight
  // (Sol R4-7), and the turn end is settled, all at once.
  const refuseContinuation = Effect.fn("SteeringRouting.refuseContinuation")(function* (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
    moved: ReadonlyArray<CommandRow>,
    waitedMs: number | null,
  ) {
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* unmarkUnsent(
            moved.map((row) => ({ commandId: row.command_id, deliveryId: row.delivery_id ?? "" })),
          );
          for (const row of moved) {
            yield* block(row, "routed", row.delivery_id ?? "", "adapter_refused");
          }
          yield* decideContinuation(attemptId, turnEpoch, moved, "refused", undefined, waitedMs);
        }),
      ),
    );
    return false;
  });

  // Records the continuation upstream took, from its run, once.
  const settleContinuation = Effect.fn("SteeringRouting.settleContinuation")(function* (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
    moved: ReadonlyArray<CommandRow>,
    run: { readonly runId: RunId; readonly queuedAheadRunIds: ReadonlyArray<RunId> },
    waitedMs: number | null,
  ) {
    const first = moved[0];
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const recorded = yield* decideContinuation(
            attemptId,
            turnEpoch,
            moved,
            "dispatched",
            run,
            waitedMs,
          );
          if (!recorded || first === undefined) return;
          yield* appendEvent({
            requestId: FactoryRequestId.make(first.request_id),
            stepId: FactoryStepId.make(first.step_id),
            attemptId,
            payload: {
              type: "steer.continuation_dispatched",
              fromAttemptId: attemptId,
              fromTurnEpoch: turnEpoch,
              commandIds: moved.map((row) => CommandId.make(row.command_id)),
              runId: run.runId,
              queuedAheadRunIds: run.queuedAheadRunIds,
            },
          });
          // The ingestor may have registered the run already.
          const next = yield* coordinator.attemptOfRun(run.runId);
          if (next !== null) yield* linkContinuation(next, run.runId);
        }),
      ),
    );
    return true;
  });

  // Starts the continuation recorded for a turn end, once the attempt's run has ended. A crash
  // between authorizing and recording leaves it `starting`; upstream's receipt then says whether
  // it was sent (R2-3 option B), and one it holds is never sent again (R3-1).
  const dispatchContinuation = Effect.fn("SteeringRouting.dispatchContinuation")(
    function* (
      attemptId: FactoryAttemptId,
      turnEpoch: number,
      liftThrough: number | undefined,
      waitedMs: number | null,
    ) {
      // Fable 23:13 UTC (R2-3, option B): before a `starting` one goes on, upstream says
      // whether it holds it. Only this continuation's owner sends it, and it awaits each send, so
      // no send for its key is in flight while it asks: the answer is final.
      let gate: ContinuationGate = { _tag: "Recheck" };
      // Rechecked only if it became `starting` after upstream was asked.
      while (gate._tag === "Recheck") {
        const [peek] = yield* store(sql<{
          readonly continuation: string | null;
          readonly starting_deliveries_json: string | null;
        }>`
          SELECT continuation, starting_deliveries_json FROM factory_steering_turn_ends
          WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
        `);
        let upstream: SteeringDeliveryAdapter.SteeringContinuationHeld | undefined;
        if (peek?.continuation === "starting") {
          const saved = peek.starting_deliveries_json && startingSet(peek.starting_deliveries_json);
          const answer = yield* adapter
            .continuationSent({
              attemptId,
              fromTurnEpoch: turnEpoch,
              ...(saved && "textSha256" in saved ? { textSha256: saved.textSha256 } : {}),
            })
            .pipe(Effect.option);
          // Condition 5: it stays `starting`, counted and shown, and is asked again later.
          if (Option.isNone(answer)) return yield* unconfirmed(attemptId, turnEpoch);
          upstream = answer.value;
        }
        gate = yield* store(
          sql.withTransaction(
            Effect.gen(function* () {
              const [turnEnd] = yield* sql<{
                readonly continuation: string | null;
                readonly starting_deliveries_json: string | null;
              }>`
                SELECT continuation, starting_deliveries_json FROM factory_steering_turn_ends
                WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
              `;
              if (turnEnd?.continuation === "starting") {
                if (
                  upstream === undefined ||
                  peek?.starting_deliveries_json !== turnEnd.starting_deliveries_json
                )
                  return { _tag: "Recheck" } as const;
                if (upstream._tag !== "Absent") {
                  // What upstream holds or refused is exactly the hand-offs it was authorized with
                  // (R2-3, 3c), whatever a Stop, withdrawal or verdict did to them since. One
                  // authorized before migration 34 kept no list: as before.
                  const moved =
                    turnEnd.starting_deliveries_json === null
                      ? yield* selectMoved(attemptId, turnEpoch)
                      : yield* authorizedSet(turnEnd.starting_deliveries_json);
                  // R3-1: upstream's own receipt says rejected, so nothing reached the agent.
                  return upstream._tag === "Held"
                    ? ({ _tag: "Held", moved, run: upstream } as const)
                    : ({ _tag: "Refuse", moved } as const);
                }
                // Upstream never got it: nothing was sent, so it goes through the gate again with
                // what it carries now. The revisions its unsent message named are forgotten.
                if (turnEnd.starting_deliveries_json !== null) {
                  const unsent = startingSet(turnEnd.starting_deliveries_json).deliveries;
                  if (unsent.length > 0) {
                    const ids = unsent.map((delivery) => delivery.deliveryId);
                    yield* sql`
                      DELETE FROM factory_steering_delivery_revisions
                      WHERE delivery_id IN ${sql.in(ids)}
                    `;
                    // A Stop took them as in flight; they never left, so the gate Blocks them
                    // step_stopped, as for a continuation not yet started (holdStep).
                    yield* unmarkUnsent(unsent);
                  }
                }
                yield* sql`
                  UPDATE factory_steering_turn_ends
                  SET continuation = 'pending', starting_deliveries_json = NULL
                  WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
                `;
              } else if (turnEnd?.continuation !== "pending") return { _tag: "None" } as const;
              // Any hand-off it carries names the step; with none, there is nothing to start.
              const [first] = yield* selectMoved(attemptId, turnEpoch);
              if (first === undefined) {
                yield* decideContinuation(
                  attemptId,
                  turnEpoch,
                  [],
                  "rerouted",
                  undefined,
                  waitedMs,
                );
                return { _tag: "None" } as const;
              }
              const step = yield* coordinator.stepTarget({
                requestId: FactoryRequestId.make(first.request_id),
                stepId: FactoryStepId.make(first.step_id),
              });
              // Condition (i)4: never while the attempt's run is still going; its end starts it.
              if (step._tag === "Active" && step.currentAttemptId === attemptId) {
                return { _tag: "Waiting" } as const;
              }
              // Section 5: a stopped step starts nothing. Settled here, so `starting` always means
              // an authorized dispatch.
              if ((yield* heldByOf(sql, first.request_id, first.step_id)) !== null) {
                const moved = yield* selectMoved(attemptId, turnEpoch);
                for (const row of moved) {
                  yield* block(row, "routed", row.delivery_id ?? "", "step_stopped");
                }
                yield* decideContinuation(
                  attemptId,
                  turnEpoch,
                  moved,
                  "stopped",
                  undefined,
                  waitedMs,
                );
                return { _tag: "None" } as const;
              }
              // F1: a restart continuation will run on with its hand-offs as ordinary Sends, so the
              // step result reads them. Its first turn, or its end, asks again.
              if (
                stillTargets(step, attemptId) &&
                adapter.restartContinues !== undefined &&
                (yield* adapter
                  .restartContinues({ attemptId })
                  .pipe(Effect.orElseSucceed(() => false)))
              ) {
                return { _tag: "Waiting" } as const;
              }
              // The step went on in another attempt: its hand-offs go there as ordinary Sends.
              if (!stillTargets(step, attemptId)) {
                const moved = yield* selectMoved(attemptId, turnEpoch);
                for (const row of moved) yield* unclaimMoved(row, "route");
                yield* decideContinuation(
                  attemptId,
                  turnEpoch,
                  moved,
                  "rerouted",
                  undefined,
                  waitedMs,
                );
                return { _tag: "Moved", moved } as const;
              }
              // Known defect (Fable 00:44 UTC, R5-2): a Send joining after the wait's last look rides
              // with its verdict pending, not waited for here.
              // In one statement with the mode, so a freeze committed first keeps it pending for
              // the lift; one authorized first goes ahead, as a claimed effect does. Drain allows.
              const authorized = yield* sql`
                UPDATE factory_steering_turn_ends SET continuation = 'starting'
                WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
                  AND continuation = 'pending'
                  AND COALESCE(
                    (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1),
                    'open'
                  ) <> 'freeze'
                  -- Sol L2: while a lift from freeze is owed, only the lift starts one, after its
                  -- held Sends have joined; a run's or turn's end leaves it pending until then.
                  -- Sol L4: a lift starts one only while no newer lift is owed.
                  AND NOT EXISTS (
                    SELECT 1 FROM factory_steering_control_changes
                    WHERE previous_mode = 'freeze' AND mode <> 'freeze' AND lift_completed_at IS NULL
                      AND seq > ${liftThrough ?? -1}
                  )
                RETURNING attempt_id
              `;
              if (authorized.length === 0) return { _tag: "Waiting" } as const;
              // Read with the authorization, so every Send that joined before it goes along, and
              // kept with it: once `starting`, its set never changes (R2-3).
              const moved = yield* selectMoved(attemptId, turnEpoch);
              // A later verdict can change a header. Pin precisely what this attempt will send.
              const deliveries = yield* Effect.forEach(moved, (row) =>
                Effect.map(deliveredContent(row, row.delivery_id ?? ""), (content) => ({
                  commandId: CommandId.make(row.command_id),
                  deliveryId: row.delivery_id ?? "",
                  content,
                })),
              );
              const textSha256 = sha256Hex(continuationText(deliveries.map((d) => d.content)));
              yield* sql`
                UPDATE factory_steering_turn_ends
                SET starting_deliveries_json = ${encodeStarting({
                  deliveries: deliveries.map(({ commandId, deliveryId }) => ({
                    commandId,
                    deliveryId,
                  })),
                  textSha256,
                })}
                WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
              `;
              return { _tag: "Start", moved, deliveries, textSha256 } as const;
            }),
          ),
        );
      }
      switch (gate._tag) {
        case "None":
        case "Waiting":
          return false;
        case "Moved":
          for (const row of gate.moved) yield* deps.routeToCurrent(CommandId.make(row.command_id));
          return true;
        case "Held":
          return yield* settleContinuation(attemptId, turnEpoch, gate.moved, gate.run, waitedMs);
        case "Refuse":
          return yield* refuseContinuation(attemptId, turnEpoch, gate.moved, waitedMs);
        case "Start":
          break;
      }
      const first = gate.moved[0];
      if (first === undefined) {
        yield* store(decideContinuation(attemptId, turnEpoch, [], "rerouted", undefined, waitedMs));
        return false;
      }
      const ack = yield* adapter
        .continueTurn({
          requestId: FactoryRequestId.make(first.request_id),
          stepId: FactoryStepId.make(first.step_id),
          attemptId,
          fromTurnEpoch: turnEpoch,
          deliveries: gate.deliveries,
        })
        .pipe(
          Effect.catchTags({
            SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
          }),
        );
      if (ack._tag === "Dispatched") {
        return yield* settleContinuation(attemptId, turnEpoch, gate.moved, ack, waitedMs);
      }
      // Refused before anything was sent because builds are off: final, with no receipt to wait for.
      if (ack._tag === "Refused" && ack.reason === "builds_disabled") {
        yield* Effect.logInfo("Steering continuation refused: builds are off", { attemptId });
        return yield* refuseContinuation(attemptId, turnEpoch, gate.moved, waitedMs);
      }
      // Fable 23:40 UTC (R3-1): nothing is terminal until upstream says what it holds. Refused is
      // terminal only once it holds none of it, or its receipt says rejected.
      const after = yield* adapter
        .continuationSent({ attemptId, fromTurnEpoch: turnEpoch, textSha256: gate.textSha256 })
        .pipe(Effect.option);
      if (Option.isSome(after) && after.value._tag === "Held") {
        return yield* settleContinuation(attemptId, turnEpoch, gate.moved, after.value, waitedMs);
      }
      if (Option.isSome(after) && (after.value._tag === "Rejected" || ack._tag === "Refused")) {
        return yield* refuseContinuation(attemptId, turnEpoch, gate.moved, waitedMs);
      }
      return yield* unconfirmed(attemptId, turnEpoch);
    },
    (effect, attemptId, turnEpoch) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Steering continuation could not be started", cause).pipe(
            // Sol R4-3: a failure, say a record rolled back after upstream accepted it, is asked
            // again from upstream's receipt, counted and shown; a `starting` one never strands.
            Effect.andThen(Cause.hasFails(cause) ? unconfirmed(attemptId, turnEpoch) : Effect.void),
            Effect.as(false),
          ),
        ),
      ),
  );

  // A Send the continuation carries whose verdict is not in yet: its hold still waits for one.
  const classifying = (attemptId: FactoryAttemptId, turnEpoch: number) =>
    sql<{ readonly command_id: string }>`
      SELECT c.command_id FROM factory_steering_commands c
      JOIN factory_steering_holds h ON h.command_id = c.command_id
      WHERE c.target_attempt_id = ${attemptId} AND c.continued_from_epoch = ${turnEpoch}
        AND c.delivery_state = 'routed' AND c.delivered_at IS NULL
        AND c.command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
        AND h.state = 'held' AND h.classification = 'pending' AND h.frozen_at IS NULL
      LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  // Whether any of these continuations carries a Send still waiting for its verdict.
  const anyClassifying = (
    keys: ReadonlyArray<{ readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }>,
  ) =>
    Effect.forEach(keys, (key) => classifying(key.attemptId, key.turnEpoch)).pipe(
      Effect.map((pending) => pending.some(Boolean)),
      Effect.orElseSucceed(() => false),
    );

  /**
   * Fable 22:16 UTC (Option A): waits, at most `classificationWaitMs`, for the verdicts of the Sends
   * these continuations carry, all at once. Returns when it waited; null when nothing was due.
   */
  const awaitVerdicts = Effect.fn("SteeringRouting.awaitVerdicts")(function* (
    keys: ReadonlyArray<{ readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }>,
  ) {
    if (classificationWaitMs <= 0 || !(yield* anyClassifying(keys))) return null;
    const fromMs = DateTime.toEpochMillis(yield* DateTime.now);
    yield* anyClassifying(keys).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(CONTINUATION_CLASSIFICATION_POLL),
        until: (still) => !still,
      }),
      Effect.timeoutOption(Duration.millis(classificationWaitMs)),
    );
    return { fromMs, toMs: DateTime.toEpochMillis(yield* DateTime.now) };
  });

  /**
   * The owner's wait for the verdicts of the Sends its continuation carries, until none is pending
   * or its deadline passes. The deadline starts with its first wait and never moves later; a lift's
   * finished wait may bring it forward (Sol R4-4), seen at the next look.
   */
  const awaitOwnVerdicts = Effect.fn("SteeringRouting.awaitOwnVerdicts")(function* (
    owner: ContinuationOwner,
    attemptId: FactoryAttemptId,
    turnEpoch: number,
  ) {
    if (classificationWaitMs <= 0) return null;
    const pending = classifying(attemptId, turnEpoch).pipe(Effect.orElseSucceed(() => false));
    if (!(yield* pending)) return null;
    const fromMs = DateTime.toEpochMillis(yield* DateTime.now);
    owner.deadlineMs ??= fromMs + classificationWaitMs;
    const over = Effect.map(
      DateTime.now,
      (now) => DateTime.toEpochMillis(now) >= (owner.deadlineMs ?? 0),
    );
    yield* Effect.gen(function* () {
      return !(yield* pending) || (yield* over);
    }).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(CONTINUATION_CLASSIFICATION_POLL),
        until: (done) => done,
      }),
      Effect.timeoutOption(Duration.millis(Math.max(0, owner.deadlineMs - fromMs))),
    );
    return { fromMs, toMs: DateTime.toEpochMillis(yield* DateTime.now) };
  });

  /**
   * Fable 22:38 UTC (S3, S5): one owner per continuation in this process. A trigger while it runs
   * asks it to try again once done, so none starts it beside the owner; a lift waits for it (S4).
   * Stop, freeze and drain are read at authorization, after the wait. No wait due: it starts inline.
   */
  const startContinuation = Effect.fn("SteeringRouting.startContinuation")(function* (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
    liftThrough?: number,
    // A lift's own wait, shared by every continuation it starts.
    waited?: { readonly fromMs: number; readonly toMs: number } | null,
  ) {
    // The epoch is last and numeric, so the key is unambiguous.
    const key = `${attemptId}:${turnEpoch}`;
    // Asked before any owner is registered, so nothing can interrupt between the two (Sol R3-7).
    const waitFirst =
      liftThrough === undefined &&
      waited === undefined &&
      classificationWaitMs > 0 &&
      (yield* anyClassifying([{ attemptId, turnEpoch }]));
    const body = Effect.fn("SteeringRouting.continuationOwner")(function* (
      owner: ContinuationOwner,
    ) {
      // Only the owner started to wait does: an inline start never waits (Sol R5 fix F3).
      if (waitFirst) {
        const own = yield* awaitOwnVerdicts(owner, attemptId, turnEpoch);
        if (own !== null) owner.waits.push(own);
      }
      let started = false;
      for (;;) {
        owner.again = false;
        const spent = [...(waitedBefore.get(key) ?? []), ...owner.waits];
        if (
          yield* dispatchContinuation(attemptId, turnEpoch, owner.liftThrough, waitedMsOf(spent))
        ) {
          started = true;
        }
        const [left] = yield* sql<{ readonly continuation: string | null }>`
            SELECT continuation FROM factory_steering_turn_ends
            WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
          `.pipe(Effect.orElseSucceed(() => []));
        // Sol R4-5: kept until its outcome is recorded, also while it stays `starting`.
        const open = left?.continuation === "pending" || left?.continuation === "starting";
        if (open && spent.length > 0) waitedBefore.set(key, spent);
        else waitedBefore.delete(key);
        if (!owner.again) {
          owners.delete(key);
          return started;
        }
      }
    });
    // Claims the continuation and runs it, or hands the trigger to its owner. The claim and its
    // cleanup are installed with nothing interruptible between them (Sol R3-7).
    const claim = Effect.uninterruptibleMask((restore) =>
      Effect.suspend((): Effect.Effect<boolean> => {
        const running = owners.get(key);
        if (running !== undefined) {
          running.again = true;
          if (liftThrough === undefined) return Effect.succeed(false);
          running.liftThrough = Math.max(running.liftThrough ?? -1, liftThrough);
          if (waited != null) {
            running.waits.push(waited);
            // Sol R4-4: the lift's wait is over, so the owner waits no longer than it did.
            running.deadlineMs = Math.min(
              running.deadlineMs ?? Number.POSITIVE_INFINITY,
              waited.fromMs + classificationWaitMs,
            );
          }
          return restore(Deferred.await(running.done));
        }
        const owner: ContinuationOwner = {
          done: Deferred.makeUnsafe<boolean>(),
          again: false,
          liftThrough,
          waits: waited == null ? [] : [waited],
          deadlineMs: waited == null ? null : waited.fromMs + classificationWaitMs,
        };
        owners.set(key, owner);
        return Effect.onExit(restore(body(owner)), (exit) =>
          Effect.suspend(() => {
            if (owners.get(key) === owner) owners.delete(key);
            return Deferred.succeed(owner.done, Exit.isSuccess(exit) && exit.value);
          }),
        );
      }),
    );
    if (waitFirst) {
      yield* FiberSet.run(waits, claim);
      // Started, or not, once the wait ends.
      return false;
    }
    return yield* claim;
  });

  askAgain = (attemptId, turnEpoch) =>
    startContinuation(attemptId, turnEpoch).pipe(Effect.orElseSucceed(() => false));

  // A lift starts its continuations in receipt order, after one shared wait for their verdicts.
  const startForLift = Effect.fn("SteeringRouting.startForLift")(function* (
    keys: ReadonlyArray<{
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
      // Its attempt's run has ended, so it may start now; the rest are not waited for.
      readonly due: boolean;
    }>,
    liftThrough: number | undefined,
  ) {
    const waitedMs = yield* awaitVerdicts(keys.filter((key) => key.due));
    let started = 0;
    for (const { attemptId, turnEpoch } of keys) {
      if (yield* startContinuation(attemptId, turnEpoch, liftThrough ?? -1, waitedMs)) started += 1;
    }
    return started;
  });

  // Change A (Fable 15:39 UTC): a Send with no open turn to join goes with the continuation of
  // the attempt's latest turn, so a correction received before its step ended is not lost. One
  // whose continuation has already started goes to the step's next attempt once it registers.
  // Runs in the claim's transaction; returns the turn whose continuation it should start.
  const joinContinuation = Effect.fn("SteeringRouting.joinContinuation")(function* (
    row: CommandRow,
    attemptId: FactoryAttemptId,
    deliveryId: string,
  ) {
    const blockAs = (reason: SteeringBlockedReason) =>
      Effect.map(block(row, "routed", deliveryId, reason), (changed) =>
        changed ? { blocked: reason } : ("moved" as const),
      );
    const epoch = yield* coordinator.latestTurnEpoch(attemptId);
    // Before the attempt's first turn there is nothing to carry on: the old block.
    if (epoch === null)
      return yield* blockAs(row.kind === "queue" ? "no_next_turn" : "no_open_turn");
    const [turnEnd] = yield* store(sql<{ readonly continuation: string | null }>`
      SELECT continuation FROM factory_steering_turn_ends
      WHERE attempt_id = ${attemptId} AND turn_epoch = ${epoch}
    `);
    if (turnEnd?.continuation === "starting" || turnEnd?.continuation === "started") {
      // The sweep sends it to the step's current attempt, the continuation's, once it registers.
      return yield* blockAs("target_kept_changing");
    }
    const moved = yield* store(sql`
      UPDATE factory_steering_commands SET continued_from_epoch = ${epoch}
      WHERE command_id = ${row.command_id} AND delivery_id = ${deliveryId}
        AND delivery_state = 'routed' AND delivered_at IS NULL
      RETURNING command_id
    `);
    if (moved.length === 0) return "moved" as const;
    // A turn still open records it when it ends (turnEnded).
    if (turnEnd === undefined) return "open" as const;
    yield* store(sql`
      UPDATE factory_steering_turn_ends SET continuation = 'pending'
      WHERE attempt_id = ${attemptId} AND turn_epoch = ${epoch} AND continuation IS NULL
    `);
    return epoch;
  });

  // Runs in the caller's transaction when there is one: the coordinator's endTurn and this
  // record commit together, so no Send can be claimed for a turn that has closed unrecorded.
  const turnEnded: SteeringRouting["Service"]["turnEnded"] = Effect.fn("SteeringRouting.turnEnded")(
    function* ({ attemptId, turnEpoch }) {
      return yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            const nowUtc = yield* DateTime.now;
            const now = DateTime.formatIso(nowUtc);
            yield* sql`
              INSERT INTO factory_steering_turn_ends (attempt_id, turn_epoch, ended_at)
              VALUES (${attemptId}, ${turnEpoch}, ${now})
              ON CONFLICT DO NOTHING
            `;
            if (heldOffers.size > 0) {
              yield* sql.afterCommit(
                wakeHeldOffers(
                  (entry) => entry.attemptId === attemptId && entry.turnEpoch === turnEpoch,
                ),
              );
            }
            // Q4 4b (Sol K4): this turn's receipts are already in, so a follow-up still unanswered
            // never reached the agent in it.
            yield* sql`
              UPDATE factory_steering_revision_followups
              SET state = 'failed', failed_at = ${now}, failure = 'unanswered'
              WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch} AND state = 'sent'
            `;
            // A Stop still awaiting its interrupt of this turn got what it asked for: it is
            // delivered now, holding the step with its hand-offs, so none is carried on below
            // (Sol R2-3 and D1, Fable 03:30 UTC).
            const stopping = yield* sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM factory_steering_stops
              WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch} AND state = 'received'
              ORDER BY received_at, command_id
            `;
            for (const row of stopping) {
              yield* deliverStop(decodeStopJson(row.payload_json), attemptId, nowUtc, "turn_end");
            }
            // Fable 04:05 UTC: a Stop that only asked the run to stop has it stopped only now.
            // Its timing sample ends when upstream says the turn completed, not when the factory
            // saw it; with no time from upstream the end is unknown (Sol F1, Fable 04:19 UTC).
            // Only these are timing samples, so only they look upstream (Sol H7).
            const unended = yield* sql`
              SELECT 1 FROM factory_steering_stops
              WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
                AND state = 'delivered' AND run_end_recorded_at IS NULL
                AND settled_by = 'interrupt_requested'
            `;
            const [completed] =
              unended.length === 0
                ? []
                : yield* sql<{ readonly completed_at: string | null }>`
                    SELECT MAX(pt.completed_at) AS completed_at FROM factory_turns ft
                    JOIN orchestration_v2_projection_provider_turns pt
                      ON pt.provider_turn_id = ft.native_turn_ref
                    WHERE ft.attempt_id = ${attemptId} AND ft.turn_epoch = ${turnEpoch}
                  `;
            const ended = yield* sql<{
              readonly payload_json: string;
              readonly settled_by: string;
            }>`
              UPDATE factory_steering_stops
              SET run_end_recorded_at = ${now},
                  run_ended_at = ${completed?.completed_at ?? null}
              WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
                AND state = 'delivered' AND run_end_recorded_at IS NULL
              RETURNING payload_json, settled_by
            `;
            for (const row of ended) {
              if (row.settled_by !== "interrupt_requested") continue;
              const stopped = decodeStopJson(row.payload_json);
              yield* appendEvent({
                requestId: stopped.requestId,
                stepId: stopped.stepId,
                attemptId,
                payload: { type: "stop.run_ended", commandId: stopped.commandId, attemptId },
              });
            }
            // Unread: no proof of receipt arrived while the turn was open. A Blocked or
            // needs_confirmation hand-off is already in front of the author and stays there.
            const missed = yield* sql<CommandRow & { readonly tied: number }>`
              SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
                     delivery_state, delivered_at, delivery_level, delivery_id, wait_deadline_ms,
                     wait_class, wait_started_ms,
                     EXISTS (
                       SELECT 1 FROM factory_steering_claude_ties k
                       WHERE k.command_id = factory_steering_commands.command_id
                         AND k.delivery_id = factory_steering_commands.delivery_id
                     ) AS tied
              FROM factory_steering_commands
              WHERE target_attempt_id = ${attemptId} AND delivery_turn_epoch = ${turnEpoch}
                AND delivered_at IS NULL AND delivery_state IN ('routed', 'waiting_on_tool')
                AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
                -- B1-14 section 3: one owner. A hand-off in Claude's own queue is Claude's; the
                -- factory carries it on only once Claude reports it dropped or never run.
                AND NOT EXISTS (
                  SELECT 1 FROM factory_steering_claude_ties k
                  WHERE k.command_id = factory_steering_commands.command_id
                    AND k.delivery_id = factory_steering_commands.delivery_id
                    AND k.state IN ('offered', 'queued', 'received', 'ran')
                )
              ORDER BY receipt_order
            `;
            let continued = 0;
            for (const row of missed) {
              // RUN-04: a native receipt waits in memory until the acknowledger hands it over.
              // Upstream saved it with the message, so a receipt a crash lost is read there; a
              // steer the provider recorded is never sent again. Claude's ties own its hand-offs.
              const recorded =
                row.delivery_id !== null &&
                row.tied === 0 &&
                adapter.steerRecorded !== undefined &&
                (yield* adapter
                  .steerRecorded({ attemptId, turnEpoch, deliveryId: row.delivery_id })
                  .pipe(Effect.mapError((cause) => new SteeringRoutingStoreError({ cause }))));
              if (recorded && row.delivery_id !== null) {
                yield* acknowledge({
                  commandId: CommandId.make(row.command_id),
                  deliveryId: row.delivery_id,
                  level: "recorded",
                  closingTurn: { attemptId, turnEpoch },
                });
                continue;
              }
              const [claimed] = yield* sql<{ readonly delivery_id: string }>`
                UPDATE factory_steering_commands
                SET delivery_state = 'routed', routed_at = ${now},
                    delivery_seq = delivery_seq + 1,
                    delivery_id = command_id || '#' || (delivery_seq + 1),
                    delivery_turn_epoch = NULL, continued_from_epoch = ${turnEpoch},
                    delivered_at = NULL, delivery_level = NULL, wait_id = NULL,
                    wait_deadline_ms = NULL, wait_class = NULL, wait_label = NULL, wait_started_ms = NULL,
                    blocked_reason = NULL
                WHERE command_id = ${row.command_id} AND delivery_id = ${row.delivery_id}
                  AND delivered_at IS NULL
                RETURNING delivery_id
              `;
              if (claimed === undefined || row.delivery_id === null) continue;
              yield* appendEvent({
                ...eventFor(row),
                payload: {
                  type: "steer.continued",
                  commandId: CommandId.make(row.command_id),
                  deliveryState: "routed",
                  attemptId,
                  fromDeliveryId: row.delivery_id,
                  deliveryId: claimed.delivery_id,
                  fromTurnEpoch: turnEpoch,
                },
              });
              continued += 1;
            }
            // Change A: Sends that joined this turn's continuation while it was still open.
            const joined = yield* sql`
              SELECT 1 FROM factory_steering_commands
              WHERE target_attempt_id = ${attemptId} AND continued_from_epoch = ${turnEpoch}
                AND delivery_state = 'routed' AND delivered_at IS NULL
              LIMIT 1
            `;
            if (continued > 0 || joined.length > 0) {
              // Recorded with the move, so a crash after commit leaves it to resume. A replayed
              // turn end never reopens a continuation that is already starting.
              const pending = yield* sql`
                UPDATE factory_steering_turn_ends SET continuation = 'pending'
                WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
                  AND (continuation IS NULL OR continuation = 'pending')
                RETURNING attempt_id
              `;
              if (pending.length > 0) {
                yield* sql.afterCommit(startContinuation(attemptId, turnEpoch));
              }
            }
            return { continued };
          }),
        ),
      );
    },
  );

  const resumeContinuations: SteeringRouting["Service"]["resumeContinuations"] = Effect.fn(
    "SteeringRouting.resumeContinuations",
  )(function* (liftThrough?: number) {
    const pending = yield* store(sql<{
      readonly attempt_id: string;
      readonly turn_epoch: number;
      readonly due: number;
    }>`
      SELECT t.attempt_id, t.turn_epoch,
             (t.continuation = 'starting' OR t.attempt_ended_at IS NOT NULL) AS due
      FROM factory_steering_turn_ends t
      WHERE t.continuation IN ('pending', 'starting')
      -- In receipt order of the earliest Send each continuation carries.
      ORDER BY (
        SELECT MIN(c.receipt_order) FROM factory_steering_commands c
        WHERE c.target_attempt_id = t.attempt_id AND c.continued_from_epoch = t.turn_epoch
          AND c.delivery_state = 'routed' AND c.delivered_at IS NULL
      )
    `);
    const keys = pending.map((row) => ({
      attemptId: FactoryAttemptId.make(row.attempt_id),
      turnEpoch: row.turn_epoch,
      due: row.due === 1,
    }));
    if (liftThrough !== undefined) return yield* startForLift(keys, liftThrough);
    let started = 0;
    for (const { attemptId, turnEpoch } of keys) {
      if (yield* startContinuation(attemptId, turnEpoch)) started += 1;
    }
    return started;
  });

  const resumeWaiting = Effect.suspend(() => resumeContinuations()).pipe(
    Effect.catchCause((cause) =>
      Effect.logError("Steering could not resume a waiting continuation", cause),
    ),
  );

  const turnStarted: SteeringRouting["Service"]["turnStarted"] = Effect.fn(
    "SteeringRouting.turnStarted",
  )(function* ({ attemptId, turnEpoch, observedAtMs }) {
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const first = yield* sql`
            INSERT INTO factory_steering_attempt_first_turns (attempt_id, started_at_ms, turn_epoch)
            VALUES (${attemptId}, ${observedAtMs}, ${turnEpoch})
            ON CONFLICT DO NOTHING
            RETURNING attempt_id
          `;
          const pending = yield* sql<{ readonly turn_epoch: number }>`
            SELECT turn_epoch FROM factory_steering_turn_ends
            WHERE attempt_id = ${attemptId} AND continuation = 'pending'
            ORDER BY turn_epoch
          `;
          const rerouted: Array<string> = [];
          for (const end of pending) {
            const moved = yield* selectMoved(attemptId, end.turn_epoch);
            for (const row of moved) {
              yield* unclaimMoved(row, "open_turn");
              rerouted.push(row.command_id);
            }
            yield* decideContinuation(attemptId, end.turn_epoch, moved, "rerouted");
          }
          if (rerouted.length > 0) {
            yield* sql.afterCommit(
              Effect.forEach(
                rerouted,
                (commandId) => deps.routeToCurrent(CommandId.make(commandId)),
                {
                  discard: true,
                },
              ).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError("Steering could not route a waiting continuation", cause),
                ),
              ),
            );
          }
          yield* settleLinked(attemptId);
          if (first.length > 0) {
            yield* routeLinkedWaiting(attemptId);
            // F1: a restart continuation's first turn takes the hand-offs that waited for it.
            yield* sql.afterCommit(resumeWaiting);
          }
        }),
      ),
    );
  });

  const attemptEnded: SteeringRouting["Service"]["attemptEnded"] = Effect.fn(
    "SteeringRouting.attemptEnded",
  )(function* ({ attemptId }) {
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const pending = yield* sql<{
            readonly turn_epoch: number;
            readonly continuation: string | null;
          }>`
            UPDATE factory_steering_turn_ends
            SET attempt_ended_at = ${DateTime.formatIso(yield* DateTime.now)}
            WHERE attempt_id = ${attemptId} AND attempt_ended_at IS NULL
            RETURNING turn_epoch, continuation
          `;
          for (const end of pending) {
            if (end.continuation !== "pending") continue;
            yield* sql.afterCommit(startContinuation(attemptId, end.turn_epoch));
          }
          // A continuation's run that ended before any turn read its hand-offs.
          const linked = yield* sql<{ readonly deliveries_json: string }>`
            SELECT deliveries_json FROM factory_steering_continuations
            WHERE linked_attempt_id = ${attemptId}
          `;
          for (const row of linked) {
            for (const delivery of decodeDeliveriesJson(row.deliveries_json)) {
              const command = yield* readCommand(delivery.commandId);
              if (command === undefined) continue;
              yield* block(command, "routed", delivery.deliveryId, "no_open_turn");
            }
          }
        }),
      ),
    );
  });

  // The observer's reports go through memory: what a restart lost is read back from the ties.
  const endDeadSessionTies: SteeringRouting["Service"]["endDeadSessionTies"] = Effect.fn(
    "SteeringRouting.endDeadSessionTies",
  )(function* (startedAt) {
    const ended = yield* store(sql`
      UPDATE factory_steering_claude_ties SET state = 'ended'
      WHERE state IN ('offered', 'queued') AND tied_at < ${DateTime.formatIso(startedAt)}
      RETURNING prompt_uuid
    `);
    return ended.length;
  });

  const carryReleased: SteeringRouting["Service"]["carryReleased"] = Effect.fn(
    "SteeringRouting.carryReleased",
  )(function* () {
    const reasons = {
      dropped: "adapter_refused",
      ended: "session_ended_unrun",
      queued: "queued_after_turn",
      ran: "ran_after_turn",
    } as const;
    const observations = yield* store(sql<{
      readonly command_id: string;
      readonly delivery_id: string;
      readonly state: keyof typeof reasons | "received";
    }>`
      SELECT c.command_id, c.delivery_id, k.state FROM factory_steering_commands c
      JOIN factory_steering_claude_ties k
        ON k.command_id = c.command_id AND k.delivery_id = c.delivery_id
      WHERE k.state IN ('dropped', 'ended', 'queued', 'ran', 'received')
        AND c.step_id = 'step:' || k.thread_id AND c.delivered_at IS NULL
        AND (c.delivery_state IN ('routed', 'waiting_on_tool')
          OR (c.delivery_state = 'withdrawn' AND k.state = 'received') OR (
          c.delivery_state = 'blocked' AND (
            c.blocked_reason = 'tool_wait_deadline'
            OR (c.blocked_reason = 'queued_after_turn' AND k.state IN ('dropped', 'ended', 'ran'))
            OR (c.blocked_reason = 'session_ended_unrun' AND k.state = 'ran')
          )
        ))
      ORDER BY c.receipt_order
    `);
    let count = 0;
    for (const row of observations) {
      const delivery = { commandId: CommandId.make(row.command_id), deliveryId: row.delivery_id };
      const { recorded } =
        row.state === "received"
          ? yield* acknowledge({ ...delivery, level: "accepted" })
          : yield* observeLate({ ...delivery, reason: reasons[row.state] });
      if (recorded) count += 1;
    }
    return count;
  });

  const settleEndedContinuations: SteeringRouting["Service"]["settleEndedContinuations"] =
    Effect.fn("SteeringRouting.settleEndedContinuations")(function* () {
      const open = yield* store(sql<{
        readonly attempt_id: string;
        readonly run_id: string;
        readonly deliveries_json: string;
      }>`
        SELECT attempt_id, run_id, deliveries_json FROM factory_steering_continuations
        WHERE outcome = 'dispatched' AND run_id IS NOT NULL
          AND (linked_attempt_id IS NULL OR linked_attempt_id NOT IN (
            SELECT attempt_id FROM factory_steering_attempt_first_turns
          ))
      `);
      let count = 0;
      for (const row of open) {
        const waiting: Array<{ readonly command: CommandRow; readonly deliveryId: string }> = [];
        for (const delivery of decodeDeliveriesJson(row.deliveries_json)) {
          const command = yield* store(readCommand(delivery.commandId));
          if (
            command?.delivery_state === "routed" &&
            command.delivery_id === delivery.deliveryId &&
            command.delivered_at === null
          ) {
            waiting.push({ command, deliveryId: delivery.deliveryId });
          }
        }
        if (waiting.length === 0) continue;
        const ended = yield* adapter
          .continuationEnded({
            attemptId: FactoryAttemptId.make(row.attempt_id),
            runId: RunId.make(row.run_id),
          })
          .pipe(Effect.catchTags({ SteeringDeliveryError: () => Effect.succeed(false) }));
        if (!ended) continue;
        // A first turn the ingestor has not reached yet still delivers them after this.
        for (const { command, deliveryId } of waiting) {
          if (yield* block(command, "routed", deliveryId, "no_open_turn")) count += 1;
        }
      }
      return count;
    });

  const attemptRegistered: SteeringRouting["Service"]["attemptRegistered"] = Effect.fn(
    "SteeringRouting.attemptRegistered",
  )(function* ({ attemptId, runId }) {
    // One transaction, so the Sends it reopens are routed only once the link has committed.
    yield* store(sql.withTransaction(linkContinuation(attemptId, runId)));
  });

  return {
    routeLinkedWaiting,
    unmarkUnsent,
    startContinuation,
    joinContinuation,
    turnEnded,
    resumeContinuations,
    turnStarted,
    attemptEnded,
    endDeadSessionTies,
    carryReleased,
    settleEndedContinuations,
    attemptRegistered,
  };
}
