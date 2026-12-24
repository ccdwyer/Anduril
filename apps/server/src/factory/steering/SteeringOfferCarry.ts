import { CommandId } from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import type { SteeringBlockedReason } from "@t3tools/contracts/factorySteering";

import * as DateTime from "effect/DateTime";

import * as Deferred from "effect/Deferred";

import * as Duration from "effect/Duration";

import * as Effect from "effect/Effect";

import * as FiberSet from "effect/FiberSet";

import { deliveredSteerText, followUpRevisionOf } from "./SteeringDeliveredText.ts";

import { heldByOf } from "./SteeringStopHolds.ts";

import type { RoutingBag } from "./SteeringRoutingDeps.ts";

import {
  LATE_FROM,
  OFFER_HOLD_POLL_MS,
  SteeringRouting,
  decodeSendJson,
  type CommandRow,
  type HeldOfferDecision,
  type HeldOfferInput,
  type RoutingError,
  type SteeringDeliveryPath,
} from "./SteeringRoutingModel.ts";

export function bindOffers(deps: RoutingBag) {
  const {
    sql,
    coordinator,
    adapter,
    appendEvent,
    headerBindingOf,
    offerHoldFibers,
    heldOffers,
    store,
    classificationStatus,
    readCommand,
    eventFor,
    blockEvent,
    block,
    markDuplicate,
    recordDelivered,
    settleFollowUp,
    triggerFollowUp,
  } = deps;
  const isHeldOfferStopped = Effect.fn("SteeringRouting.isHeldOfferStopped")(function* (
    row: CommandRow,
  ) {
    if ((yield* heldByOf(sql, row.request_id, row.step_id)) !== null) return true;
    const inFlight = yield* sql`
      SELECT 1 FROM factory_steering_stop_in_flight WHERE command_id = ${row.command_id} LIMIT 1
    `;
    return inFlight.length > 0;
  });

  // Inside the caller's transaction: an offer held on the server never went upstream, so a Stop
  // cancels it cleanly instead of letting a stray steer reach Claude after Stop.
  const blockStoppedHeldOfferTx = Effect.fn("SteeringRouting.blockStoppedHeldOfferTx")(function* (
    row: CommandRow,
    deliveryId: string,
    atMs: number,
  ) {
    yield* deps.unmarkUnsent([{ commandId: row.command_id, deliveryId }]);
    const changed = yield* sql`
      UPDATE factory_steering_commands
      SET delivery_state = 'blocked', blocked_reason = 'step_stopped'
      WHERE command_id = ${row.command_id} AND delivery_id = ${deliveryId}
        AND delivery_state = 'waiting_on_tool' AND delivery_path IS NULL
        AND delivered_at IS NULL AND withdrawn_at IS NULL
      RETURNING command_id
    `;
    if (changed.length === 0) return false;
    yield* blockEvent(row, "step_stopped", atMs);
    return true;
  });

  const cancelStoppedHeldOffer = Effect.fn("SteeringRouting.cancelStoppedHeldOffer")(function* (
    row: CommandRow,
    deliveryId: string,
  ) {
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          yield* blockStoppedHeldOfferTx(row, deliveryId, nowMs);
        }),
      ),
    );
  });

  const evaluateHeldOffer = Effect.fn("SteeringRouting.evaluateHeldOffer")(function* (
    input: HeldOfferInput,
  ): Effect.fn.Return<HeldOfferDecision, RoutingError> {
    const { row, target, turnEpoch, deliveryId } = input;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const [live] = yield* store(sql<{
      readonly delivery_state: string;
      readonly delivery_id: string | null;
      readonly delivery_path: string | null;
      readonly delivered_at: string | null;
      readonly withdrawn_at: string | null;
      readonly wait_deadline_ms: number | null;
    }>`
      SELECT delivery_state, delivery_id, delivery_path, delivered_at, withdrawn_at,
             wait_deadline_ms
      FROM factory_steering_commands WHERE command_id = ${row.command_id}
    `);
    if (
      live === undefined ||
      live.delivery_id !== deliveryId ||
      live.delivery_state !== "waiting_on_tool" ||
      live.delivery_path !== null ||
      live.delivered_at !== null ||
      live.withdrawn_at !== null ||
      (live.wait_deadline_ms !== null && live.wait_deadline_ms <= nowMs)
    ) {
      return { _tag: "Cancel" } as const;
    }
    if (yield* store(isHeldOfferStopped(row))) {
      return { _tag: "Stopped" } as const;
    }
    const step = yield* coordinator.stepTarget({
      requestId: target.requestId,
      stepId: target.stepId,
    });
    if (step._tag !== "Active" || step.currentAttemptId !== target.attemptId) {
      return { _tag: "Cancel" } as const;
    }
    const openEpoch = yield* coordinator.openTurnEpoch(target.attemptId);
    const [turnEndedRow] = yield* store(sql<{ readonly turn_epoch: number }>`
      SELECT turn_epoch FROM factory_steering_turn_ends
      WHERE attempt_id = ${target.attemptId} AND turn_epoch = ${turnEpoch}
    `);
    if (openEpoch !== turnEpoch || turnEndedRow !== undefined) {
      return { _tag: "Cancel" } as const;
    }
    const status = yield* store(classificationStatus(row.command_id));
    if (status.settled) {
      return {
        _tag: "Release",
        path:
          status.revision !== null ? "single_message_with_revision" : "single_message_no_revision",
      } as const;
    }
    const openWait = yield* coordinator.openToolWait(target.attemptId, input.waitId);
    if (openWait === null) {
      return { _tag: "Release", path: "fallback_tool_returned" } as const;
    }
    if (nowMs >= input.holdDeadlineMs) {
      return { _tag: "Release", path: "fallback_bound_expired" } as const;
    }
    return {
      _tag: "Wait",
      remainingMs: Math.max(1, Math.min(OFFER_HOLD_POLL_MS, input.holdDeadlineMs - nowMs)),
    } as const;
  });

  /**
   * Atomically claims and dispatches a held Claude tool-wait offer once. Returns true when a
   * fallback offer returned Pending and followUpRevisions should be checked after heldOffers
   * cleanup in case a material revision committed while deliver() was in flight.
   */
  const releaseHeldOffer = Effect.fn("SteeringRouting.releaseHeldOffer")(function* (
    input: HeldOfferInput,
    requestedPath: Exclude<SteeringDeliveryPath, "direct">,
  ) {
    const { row, target, turnEpoch, deliveryId } = input;
    const claimed = yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const [live] = yield* sql<{
            readonly delivery_state: string;
            readonly delivery_id: string | null;
            readonly delivery_path: string | null;
            readonly delivered_at: string | null;
            readonly withdrawn_at: string | null;
            readonly wait_deadline_ms: number | null;
          }>`
            SELECT delivery_state, delivery_id, delivery_path, delivered_at, withdrawn_at,
                   wait_deadline_ms
            FROM factory_steering_commands WHERE command_id = ${row.command_id}
          `;
          if (
            live === undefined ||
            live.delivery_id !== deliveryId ||
            live.delivery_state !== "waiting_on_tool" ||
            live.delivery_path !== null ||
            live.delivered_at !== null ||
            live.withdrawn_at !== null ||
            (live.wait_deadline_ms !== null && live.wait_deadline_ms <= nowMs)
          ) {
            return null;
          }
          if (yield* isHeldOfferStopped(row)) {
            yield* blockStoppedHeldOfferTx(row, deliveryId, nowMs);
            return null;
          }
          const step = yield* coordinator.stepTarget({
            requestId: target.requestId,
            stepId: target.stepId,
          });
          if (step._tag !== "Active" || step.currentAttemptId !== target.attemptId) {
            return null;
          }
          const openEpoch = yield* coordinator.openTurnEpoch(target.attemptId);
          const [turnEndedRow] = yield* sql<{ readonly turn_epoch: number }>`
            SELECT turn_epoch FROM factory_steering_turn_ends
            WHERE attempt_id = ${target.attemptId} AND turn_epoch = ${turnEpoch}
          `;
          if (openEpoch !== turnEpoch || turnEndedRow !== undefined) {
            return null;
          }
          const binding = yield* headerBindingOf(row.command_id);
          const finalPath: Exclude<SteeringDeliveryPath, "direct"> =
            binding.kind === "material"
              ? "single_message_with_revision"
              : requestedPath === "single_message_with_revision"
                ? "single_message_no_revision"
                : requestedPath;
          const updated = yield* sql`
            UPDATE factory_steering_commands
            SET delivery_path = ${finalPath}
            WHERE command_id = ${row.command_id} AND delivery_id = ${deliveryId}
              AND delivery_state = 'waiting_on_tool' AND delivery_path IS NULL
              AND delivered_at IS NULL AND withdrawn_at IS NULL
            RETURNING command_id
          `;
          if (updated.length === 0) return null;
          if (binding.kind === "material") {
            yield* sql`
              INSERT INTO factory_steering_delivery_revisions (
                delivery_id, command_id, intent_revision
              ) VALUES (${deliveryId}, ${row.command_id}, ${binding.revision})
              ON CONFLICT DO NOTHING
            `;
          }
          return {
            content: deliveredSteerText(
              row.command_id,
              binding,
              decodeSendJson(row.payload_json).content,
            ),
            finalPath,
          };
        }),
      ),
    );
    if (claimed === null) return false;
    const ack = yield* adapter
      .deliver({
        ...target,
        turnEpoch,
        commandId: CommandId.make(row.command_id),
        deliveryId,
        content: claimed.content,
      })
      .pipe(
        Effect.catchTags({
          SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
        }),
      );
    switch (ack._tag) {
      case "Acknowledged":
        yield* recordDelivered(row.command_id, deliveryId, ack.level);
        return false;
      case "Error":
        yield* block(row, "waiting_on_tool", deliveryId, "adapter_error");
        return false;
      case "Refused":
        if (ack.allowNextTurn === false || input.capabilities.nextTurn !== true) {
          yield* block(row, "waiting_on_tool", deliveryId, "adapter_refused");
        }
        return false;
      case "Pending":
        return claimed.finalPath !== "single_message_with_revision";
    }
  });

  const startOfferHold = Effect.fn("SteeringRouting.startOfferHold")(function* (
    input: HeldOfferInput,
  ) {
    const runHold = Effect.gen(function* () {
      let checkFollowUpAfterRelease = false;
      yield* Effect.gen(function* () {
        for (;;) {
          const wake = Deferred.makeUnsafe<void>();
          input.entry.wake = wake;
          const decision = yield* evaluateHeldOffer(input);
          if (decision._tag === "Cancel") return;
          if (decision._tag === "Stopped") {
            yield* cancelStoppedHeldOffer(input.row, input.deliveryId);
            return;
          }
          if (decision._tag === "Release") {
            checkFollowUpAfterRelease = yield* releaseHeldOffer(input, decision.path);
            return;
          }
          yield* Effect.raceFirst(
            Effect.sleep(Duration.millis(decision.remainingMs)),
            Deferred.await(wake),
          );
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (heldOffers.get(input.deliveryId) === input.entry) {
              heldOffers.delete(input.deliveryId);
            }
          }),
        ),
      );
      if (checkFollowUpAfterRelease) {
        const [followUpDue] = yield* store(sql<{ readonly command_id: string }>`
          SELECT r.command_id FROM factory_steering_revisions r
          JOIN factory_steering_commands c ON c.command_id = r.command_id
          WHERE r.command_id = ${input.row.command_id}
            AND (c.revision_delivered IS NULL OR c.revision_delivered <> r.intent_revision)
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_delivery_revisions d
              WHERE d.delivery_id = c.delivery_id
                AND d.command_id = c.command_id
                AND d.intent_revision = r.intent_revision
            )
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_revision_followups f
              WHERE f.command_id = r.command_id
            )
          LIMIT 1
        `);
        if (followUpDue !== undefined) {
          yield* triggerFollowUp("Steering could not follow up a released fallback offer");
        }
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.steering.offer-hold-failed", {
          commandId: input.row.command_id,
          deliveryId: input.deliveryId,
          cause,
        }),
      ),
    );
    yield* FiberSet.run(offerHoldFibers, runHold);
  });

  const nextTurnFor = Effect.fn("SteeringRouting.nextTurnFor")(function* (commandId: CommandId) {
    const row = yield* store(readCommand(commandId));
    if (row?.target_attempt_id == null) return false;
    const capabilities = yield* adapter
      .capabilities({
        requestId: FactoryRequestId.make(row.request_id),
        stepId: FactoryStepId.make(row.step_id),
        attemptId: FactoryAttemptId.make(row.target_attempt_id),
      })
      .pipe(Effect.orElseSucceed(() => "error" as const));
    return capabilities === "error" ? capabilities : capabilities?.nextTurn === true;
  });

  // A new hand-off that joins the continuation of the attempt's latest turn (Change A), or null.
  // Never one a Stop caught in flight (Fable 02:47 UTC) or one its author has sent again.
  const carryOne = Effect.fn("SteeringRouting.carryOne")(function* (
    commandId: string,
    deliveryId: string,
    from: ReadonlyArray<SteeringBlockedReason>,
    now: DateTime.Utc,
  ) {
    const row = yield* readCommand(commandId);
    const [bound] = yield* sql<{ readonly delivery_turn_epoch: number | null }>`
      SELECT delivery_turn_epoch FROM factory_steering_commands
      WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
    `;
    if (row?.target_attempt_id == null || bound?.delivery_turn_epoch == null) return null;
    const [claimed] = yield* sql<{ readonly delivery_id: string }>`
      UPDATE factory_steering_commands
      SET delivery_state = 'routed', routed_at = ${DateTime.formatIso(now)},
          delivery_seq = delivery_seq + 1,
          delivery_id = command_id || '#' || (delivery_seq + 1),
          delivery_turn_epoch = NULL, continued_from_epoch = NULL,
          delivered_at = NULL, delivery_level = NULL, wait_id = NULL,
          wait_deadline_ms = NULL, wait_class = NULL, wait_label = NULL, wait_started_ms = NULL,
          blocked_reason = NULL, reroute_owed = NULL
      WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
        AND delivered_at IS NULL
        AND (delivery_state IN ('routed', 'waiting_on_tool') OR (
          delivery_state = 'blocked' AND blocked_reason IN ${sql.in(from)}
        ))
        AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
        AND NOT EXISTS (
          SELECT 1 FROM factory_steering_commands r WHERE r.resend_of = ${commandId}
        )
        -- Its tie as it stands now: a report read late never carries on one Claude has since
        -- run or still holds (Sol R2-1). A hand-off with no tie never reached Claude's queue.
        AND NOT EXISTS (
          SELECT 1 FROM factory_steering_claude_ties k
          WHERE k.command_id = ${commandId} AND k.delivery_id = ${deliveryId}
            AND k.state NOT IN ('dropped', 'ended')
        )
      RETURNING delivery_id
    `;
    if (claimed === undefined) return null;
    // Sol R1 B1: original unread hand-off was carried into a continuation, so any pending
    // revision follow-up bound to that replaced delivery must fail.
    yield* sql`
      UPDATE factory_steering_revision_followups
      SET state = 'failed', failed_at = ${DateTime.formatIso(now)}, failure = 'original_carried'
      WHERE command_id = ${commandId}
        AND (source_delivery_id IS NULL OR source_delivery_id = ${deliveryId})
        AND state = 'sent'
    `;
    const attemptId = FactoryAttemptId.make(row.target_attempt_id);
    yield* appendEvent({
      ...eventFor(row),
      payload: {
        type: "steer.continued",
        commandId: CommandId.make(commandId),
        deliveryState: "routed",
        attemptId,
        fromDeliveryId: deliveryId,
        deliveryId: claimed.delivery_id,
        fromTurnEpoch: bound.delivery_turn_epoch,
      },
    });
    return yield* deps.joinContinuation(row, attemptId, claimed.delivery_id);
  });

  // In observeLate's transaction. With it go the attempt's other hand-offs Claude has given up
  // (a session's end reports each in turn), so one continuation carries them all (Sol S4).
  // Null leaves the reported hand-off to be blocked as before.
  const carryOn = Effect.fn("SteeringRouting.carryOn")(function* (
    row: CommandRow,
    deliveryId: string,
    from: ReadonlyArray<SteeringBlockedReason>,
    now: DateTime.Utc,
  ) {
    const attemptId = FactoryAttemptId.make(row.target_attempt_id ?? "");
    const reported = yield* carryOne(row.command_id, deliveryId, from, now);
    if (reported === null) return null;
    const givenUp = yield* sql<{ readonly command_id: string; readonly delivery_id: string }>`
      SELECT c.command_id, c.delivery_id FROM factory_steering_commands c
      JOIN factory_steering_claude_ties k
        ON k.command_id = c.command_id AND k.delivery_id = c.delivery_id
      WHERE c.target_attempt_id = ${attemptId} AND k.state IN ('dropped', 'ended')
      ORDER BY c.receipt_order
    `;
    const joined: Array<unknown> = [reported];
    for (const other of givenUp) {
      joined.push(yield* carryOne(other.command_id, other.delivery_id, from, now));
    }
    for (const epoch of new Set(joined)) {
      if (typeof epoch === "number")
        yield* sql.afterCommit(deps.startContinuation(attemptId, epoch));
    }
    return true;
  });

  const observeLate: SteeringRouting["Service"]["observeLate"] = Effect.fn(
    "SteeringRouting.observeLate",
  )(function* ({ commandId, deliveryId, reason }) {
    if (followUpRevisionOf(commandId, deliveryId) !== null) {
      return { recorded: yield* settleFollowUp(commandId, deliveryId, { failure: reason }) };
    }
    const from = LATE_FROM[reason];
    // B1-14 section 3: a hand-off Claude dropped, or never ran before its session ended, is back
    // with the factory, which carries it on as a turn end would.
    const carries =
      reason === "adapter_refused" || reason === "session_ended_unrun"
        ? yield* nextTurnFor(commandId)
        : false;
    // Unknown for now: a tied hand-off is left as it is, so the deps.carryReleased sweep asks again
    // (Sol R3-1). One with no tie has nothing to recover it by: Blocked, for its author (R4-1).
    if (carries === "error") {
      const tied = yield* store(sql`
        SELECT 1 FROM factory_steering_claude_ties
        WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
      `);
      if (tied.length > 0) return { recorded: false };
    }
    const recorded = yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* readCommand(commandId);
          if (row === undefined) return false;
          const now = yield* DateTime.now;
          if (carries === true && row.target_attempt_id !== null) {
            const carried = yield* carryOn(row, deliveryId, from, now);
            if (carried !== null) return carried;
          }
          // The old steer ran, whatever state a later verdict has put it in since (Sol S1).
          if (reason === "ran_after_turn") yield* markDuplicate(commandId, now);
          const changed = yield* sql`
            UPDATE factory_steering_commands
            SET delivery_state = 'blocked', blocked_reason = ${reason}
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
              AND delivered_at IS NULL
              AND (delivery_state IN ('routed', 'waiting_on_tool') OR (
                delivery_state = 'blocked' AND blocked_reason IN ${sql.in(from)}
              ))
            RETURNING command_id
          `;
          if (changed.length === 0) return false;
          // Sol R1 B1: original unread hand-off was reported late/dropped, so fail any pending
          // revision follow-up bound to it.
          yield* sql`
            UPDATE factory_steering_revision_followups
            SET state = 'failed', failed_at = ${DateTime.formatIso(now)}, failure = ${reason}
            WHERE command_id = ${commandId}
              AND (source_delivery_id IS NULL OR source_delivery_id = ${deliveryId})
              AND state = 'sent'
          `;
          yield* blockEvent(row, reason, DateTime.toEpochMillis(now));
          return true;
        }),
      ),
    );
    return { recorded };
  });

  const expireToolWaits: SteeringRouting["Service"]["expireToolWaits"] = Effect.fn(
    "SteeringRouting.expireToolWaits",
  )(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const due = yield* store(sql<CommandRow>`
      SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
             delivery_state, delivered_at, delivery_level, delivery_id, wait_deadline_ms,
             wait_class, wait_started_ms
      FROM factory_steering_commands
      WHERE delivery_state = 'waiting_on_tool' AND wait_deadline_ms <= ${nowMs}
      ORDER BY receipt_order
    `);
    let count = 0;
    for (const row of due) {
      if (yield* block(row, "waiting_on_tool", row.delivery_id, "tool_wait_deadline")) count += 1;
    }
    return count;
  });

  return { startOfferHold, observeLate, expireToolWaits };
}
