import { CommandId } from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import type {
  SteeringBlockedReason,
  SteeringDeliveryLevel,
  SteeringDeliveryState,
} from "@t3tools/contracts/factorySteering";

import * as DateTime from "effect/DateTime";

import * as Deferred from "effect/Deferred";

import * as Effect from "effect/Effect";

import * as Exit from "effect/Exit";

import * as FiberSet from "effect/FiberSet";

import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";

import {
  followUpRevisionOf,
  revisionFollowUpId,
  revisionFollowUpText,
} from "./SteeringDeliveredText.ts";

import { markRevisionDelivered } from "./SteeringApplication.ts";

import { heldByOf } from "./SteeringStopHolds.ts";

import type { RoutingBag } from "./SteeringRoutingDeps.ts";

import {
  AFTER_TURN,
  SteeringRouting,
  cannotDeliverReason,
  stillTargets,
  type CommandRow,
  type HeldOffer,
  type SteeringDeliveryPath,
} from "./SteeringRoutingModel.ts";

export function bindRouting(deps: RoutingBag) {
  const {
    sql,
    coordinator,
    adapter,
    control,
    appendEvent,
    offerHoldBoundMs,
    followUpFibers,
    heldOffers,
    wakeHeldOffers,
    store,
    deliveredContent,
    classificationStatus,
    readCommand,
    eventFor,
    options,
  } = deps;
  const blockEvent = Effect.fn("SteeringRouting.blockEvent")(function* (
    row: CommandRow,
    reason: SteeringBlockedReason,
    atMs: number,
  ) {
    const toolWait =
      reason === "tool_wait_deadline" && row.wait_class !== null && row.wait_started_ms !== null
        ? {
            waitClass: row.wait_class,
            waitAgeMs: Math.max(0, atMs - row.wait_started_ms),
          }
        : undefined;
    yield* appendEvent({
      ...eventFor(row),
      payload: {
        type: "steer.blocked",
        commandId: CommandId.make(row.command_id),
        deliveryState: "blocked",
        reason,
        ...(toolWait === undefined ? {} : { toolWait }),
      },
    });
  });

  // `deliveryId` null blocks a Send before any hand-off; otherwise only the hand-off it names,
  // so a stale result changes nothing once a newer claim has replaced it.
  // `unlessFrozen`: a Send that would need a new turn stays received under freeze instead.
  const block = (
    row: CommandRow,
    from: string,
    deliveryId: string | null,
    reason: SteeringBlockedReason,
    unlessFrozen = false,
    stillCurrent?: Effect.Effect<boolean, SteeringCoordinatorPort.SteeringCoordinatorError>,
  ) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          // deps.routeToCurrent: never block a Send on an attempt its step has since replaced.
          if (stillCurrent !== undefined && !(yield* stillCurrent)) return false;
          const atMs = DateTime.toEpochMillis(yield* DateTime.now);
          const changed = yield* sql`
            UPDATE factory_steering_commands
            SET delivery_state = 'blocked', blocked_reason = ${reason}
            WHERE command_id = ${row.command_id} AND delivery_state = ${from}
              AND (${deliveryId} IS NULL OR delivery_id = ${deliveryId})
              AND NOT (${unlessFrozen ? 1 : 0} = 1 AND COALESCE(
                (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1),
                'open'
              ) = 'freeze')
            RETURNING command_id
          `;
          if (changed.length === 0) return false;
          // Sol R1 B1: if an unread hand-off is blocked (e.g. tool_wait_deadline), fail any
          // pending revision follow-up bound to it so it cannot be accepted after invalidation.
          if (deliveryId !== null) {
            yield* sql`
              UPDATE factory_steering_revision_followups
              SET state = 'failed', failed_at = ${DateTime.formatIso(DateTime.makeUnsafe(atMs))},
                  failure = ${reason}
              WHERE command_id = ${row.command_id}
                AND (source_delivery_id IS NULL OR source_delivery_id = ${deliveryId})
                AND state = 'sent'
                AND EXISTS (
                  SELECT 1 FROM factory_steering_commands c
                  WHERE c.command_id = ${row.command_id} AND c.delivered_at IS NULL
                )
            `;
          }
          yield* blockEvent(row, reason, atMs);
          return true;
        }),
      ),
    );

  // Delivery is recorded once per hand-off, whatever state a verdict has set. A tool wait that
  // overran its deadline still shows Blocked before the late delivery.
  // Fable Q8 (18:08 UTC): a command that still reaches the agent after it was sent again is a
  // duplicate application, recorded once on the old command.
  const markDuplicate = (commandId: string, at: DateTime.Utc) => sql`
    UPDATE factory_steering_commands SET duplicate_at = ${DateTime.formatIso(at)}
    WHERE command_id = ${commandId} AND duplicate_at IS NULL
      AND (
        EXISTS (
          SELECT 1 FROM factory_steering_commands resent WHERE resent.resend_of = ${commandId}
        )
        -- B1-14 (Sol S5): an older Claude hand-off ran after the factory carried the command on,
        -- and the carried one reached the agent too, in either order.
        OR (delivered_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM factory_steering_claude_ties k
          WHERE k.command_id = ${commandId} AND k.state = 'ran'
            AND k.delivery_id <> factory_steering_commands.delivery_id
        ))
        -- Fable 23:13 UTC (condition 4): a replaced hand-off reached the agent, a replayed
        -- continuation's say, and so did the current one, in either order.
        OR (delivered_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM factory_steering_late_receipts l WHERE l.command_id = ${commandId}
        ))
      )
  `;

  const recordDelivered = (
    commandId: string,
    deliveryId: string,
    level: SteeringDeliveryLevel,
    // When an asynchronous receipt was seen; a synchronous one is now.
    observedAtMs?: number,
  ) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* readCommand(commandId);
          if (row === undefined) return false;
          const now = yield* DateTime.now;
          if (row.delivery_id !== deliveryId) {
            // A receipt for a hand-off that was replaced: kept as late, and it changes nothing.
            const seq = deliveryId.startsWith(`${commandId}#`)
              ? deliveryId.slice(commandId.length + 1)
              : "";
            if (/^[1-9][0-9]*$/.test(seq)) {
              yield* sql`
                INSERT INTO factory_steering_late_receipts (
                  command_id, delivery_id, level, received_at
                )
                SELECT command_id, ${deliveryId}, ${level}, ${DateTime.formatIso(now)}
                FROM factory_steering_commands
                WHERE command_id = ${commandId} AND delivery_seq > ${Number(seq)}
                ON CONFLICT DO NOTHING
              `;
              yield* markDuplicate(commandId, now);
            }
            return false;
          }
          if (row.delivered_at !== null) return false;
          if (
            row.delivery_state === "waiting_on_tool" &&
            row.wait_deadline_ms !== null &&
            row.wait_deadline_ms <= DateTime.toEpochMillis(now)
          ) {
            yield* sql`
              UPDATE factory_steering_commands
              SET delivery_state = 'blocked', blocked_reason = 'tool_wait_deadline'
              WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
            `;
            yield* blockEvent(row, "tool_wait_deadline", DateTime.toEpochMillis(now));
          }
          const [updated] = yield* sql<{
            readonly delivery_state: SteeringDeliveryState;
            readonly withdrawn_at: string | null;
          }>`
            UPDATE factory_steering_commands
            SET delivered_at = ${DateTime.formatIso(
              observedAtMs === undefined ? now : DateTime.makeUnsafe(observedAtMs),
            )}, delivery_level = ${level},
                delivery_state = CASE
                  WHEN delivery_state IN ('routed', 'waiting_on_tool', 'blocked') THEN 'delivered'
                  -- Fable 23:13 UTC (condition 3): withdrawn too late, it reached the agent.
                  WHEN delivery_state = 'withdrawn' THEN 'delivered'
                  ELSE delivery_state
                END
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
              AND delivered_at IS NULL
              -- Seen after its Claude turn: shown, never counted delivered (Fable, 18:08 UTC).
              AND NOT (delivery_state = 'blocked' AND blocked_reason IN ${sql.in(AFTER_TURN)})
            RETURNING delivery_state, withdrawn_at
          `;
          if (updated === undefined || row.target_attempt_id === null) return false;
          yield* markDuplicate(commandId, now);
          const [header] = yield* sql<{ readonly intent_revision: number }>`
            SELECT intent_revision FROM factory_steering_delivery_revisions
            WHERE delivery_id = ${deliveryId}
          `;
          if (header !== undefined) {
            yield* markRevisionDelivered(
              sql,
              commandId,
              header.intent_revision,
              observedAtMs ?? DateTime.toEpochMillis(now),
            );
          }
          yield* appendEvent({
            ...eventFor(row),
            payload: {
              type: "steer.delivered",
              commandId: CommandId.make(commandId),
              deliveryState: updated.delivery_state,
              attemptId: FactoryAttemptId.make(row.target_attempt_id),
              deliveryId,
              level,
              // Also a failed hand-off withdrawn while Blocked (Fable 01:00 UTC, item 4).
              ...(updated.withdrawn_at !== null ? { withdrawnTooLate: true } : {}),
            },
          });
          // Fable 14:27 UTC § 2: if a material revision already committed before delivery,
          // dispatch its follow-up immediately rather than waiting for the 1 s sweep.
          const [followUpDue] = yield* sql<{ readonly command_id: string }>`
            SELECT r.command_id FROM factory_steering_revisions r
            JOIN factory_steering_commands c ON c.command_id = r.command_id
            WHERE r.command_id = ${commandId}
              AND (c.revision_delivered IS NULL OR c.revision_delivered <> r.intent_revision)
              AND NOT EXISTS (
                SELECT 1 FROM factory_steering_revision_followups f
                WHERE f.command_id = r.command_id
              )
            LIMIT 1
          `;
          if (followUpDue !== undefined) {
            yield* sql.afterCommit(
              triggerFollowUp("Steering could not follow up a delivered revision"),
            );
          }
          return true;
        }),
      ),
    );

  const settled = Effect.fn("SteeringRouting.settled")(function* (
    commandId: string,
    deliveryId: string,
  ) {
    const row = yield* store(readCommand(commandId));
    if (
      row?.delivery_id === deliveryId &&
      row.delivered_at !== null &&
      row.delivery_level !== null
    ) {
      return { _tag: "Delivered", level: row.delivery_level } as const;
    }
    return { _tag: "Moved", deliveryState: row?.delivery_state ?? "unknown" } as const;
  });

  const blocked = (reason: SteeringBlockedReason) => ({ _tag: "Blocked", reason }) as const;

  const routeOnce = Effect.fn("SteeringRouting.route")(function* (
    commandId: CommandId,
    guardCurrent: boolean,
    // Fable 17:51 UTC: at a lift, the continuations the held Sends join start only after all of
    // them have joined; each joined turn is collected here instead of started.
    gather?: Map<string, { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }>,
  ) {
    const row = yield* store(readCommand(commandId));
    if (row === undefined || row.delivery_state !== "received" || row.target_attempt_id === null) {
      return { _tag: "NotRoutable", deliveryState: row?.delivery_state ?? null } as const;
    }
    // Sent back by a turn the attempt opened itself: every path that routes it keeps that.
    const [owed] = yield* store(sql<{ readonly reroute_owed: string | null }>`
      SELECT reroute_owed FROM factory_steering_commands WHERE command_id = ${commandId}
    `);
    const intoTurn = owed?.reroute_owed === "open_turn";
    const target = {
      requestId: FactoryRequestId.make(row.request_id),
      stepId: FactoryStepId.make(row.step_id),
      attemptId: FactoryAttemptId.make(row.target_attempt_id),
    };
    const notRoutable = Effect.gen(function* () {
      const now = yield* store(readCommand(commandId));
      return { _tag: "NotRoutable", deliveryState: now?.delivery_state ?? null } as const;
    });
    // Checked inside each transaction that claims or blocks the Send (deps.routeToCurrent only).
    const isCurrent = coordinator
      .stepTarget({ requestId: target.requestId, stepId: target.stepId })
      .pipe(Effect.map((step) => stillTargets(step, target.attemptId)));
    const guard = guardCurrent ? isCurrent : undefined;
    const stale = Effect.gen(function* () {
      return guardCurrent && !(yield* isCurrent);
    });
    // Fable 02:44 UTC (preferred variant): a Send to a step a person stopped never reaches the
    // agent unless it lifted the Stop; the claim below checks the same, so a Stop that lands
    // between here and the claim still blocks it.
    const blockIfStopped = Effect.gen(function* () {
      if ((yield* store(heldByOf(sql, row.request_id, row.step_id))) === null) return null;
      return (yield* block(row, "received", null, "step_stopped"))
        ? blocked("step_stopped")
        : yield* notRoutable;
    });
    const stopped = yield* blockIfStopped;
    if (stopped !== null) return stopped;

    const capabilities = yield* adapter
      .capabilities(target)
      .pipe(Effect.catchTags({ SteeringDeliveryError: () => Effect.succeed("error" as const) }));
    if (capabilities === "error") {
      if (yield* block(row, "received", null, "adapter_error", false, guard)) {
        return blocked("adapter_error");
      }
      return (yield* stale) ? ({ _tag: "Stale" } as const) : yield* notRoutable;
    }
    // A queued Send always waits for the next turn; a steer uses the open turn when it can.
    const openTurnEpoch =
      (row.kind !== "queue" || intoTurn) && capabilities?.sameTurn === true
        ? yield* coordinator.openTurnEpoch(target.attemptId)
        : null;
    if (openTurnEpoch === null && capabilities?.nextTurn !== true) {
      const reason = cannotDeliverReason(row.kind, capabilities);
      if (yield* block(row, "received", null, reason, true, guard)) {
        return blocked(reason);
      }
      if (yield* stale) return { _tag: "Stale" } as const;
      const now = yield* store(readCommand(commandId));
      if (now?.delivery_state === "received" && !(yield* control.admitsNewWork)) {
        return { _tag: "Frozen" } as const;
      }
      return yield* notRoutable;
    }

    // Each claim is a new numbered hand-off: a Send confirmed after a speculative delivery goes
    // again, as executable. The earlier delivery stays in the event log.
    // B1-14: a turn already recorded as ended is never bound, checked in the claim itself, so
    // a Send racing the turn end goes to the next turn instead of a turn nobody will read.
    const claim = yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          if (guard !== undefined && !(yield* guard)) return "stale" as const;
          const now = DateTime.formatIso(yield* DateTime.now);
          const [claimed] = yield* sql<{
            readonly delivery_id: string;
            readonly delivery_turn_epoch: number | null;
          }>`
              UPDATE factory_steering_commands
              SET delivery_state = 'routed', routed_at = ${now},
                  delivery_seq = delivery_seq + 1,
                  delivery_id = command_id || '#' || (delivery_seq + 1),
                  continued_from_epoch = NULL,
                  delivery_turn_epoch = CASE
                    WHEN EXISTS (
                      SELECT 1 FROM factory_steering_turn_ends
                      WHERE attempt_id = ${target.attemptId} AND turn_epoch = ${openTurnEpoch}
                    ) THEN NULL
                    ELSE ${openTurnEpoch}
                  END,
                  delivered_at = NULL, delivery_level = NULL, wait_id = NULL,
                  wait_deadline_ms = NULL, blocked_reason = NULL, reroute_owed = NULL,
                  route_failures = 0,
                  delivery_path = CASE
                    WHEN ${capabilities?.waitsForTools === true ? 0 : 1} = 1
                      AND ${openTurnEpoch} IS NOT NULL
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_turn_ends
                        WHERE attempt_id = ${target.attemptId} AND turn_epoch = ${openTurnEpoch}
                      )
                    THEN 'direct'
                    ELSE NULL
                  END
              WHERE command_id = ${commandId} AND delivery_state = 'received'
                AND NOT EXISTS (
                  SELECT 1 FROM factory_steering_stop_holds h
                  WHERE h.request_id = ${row.request_id} AND h.step_id = ${row.step_id}
                    AND h.state <> 'released'
                )
                -- Fable Q5: under freeze a steer still goes into the open turn; a new turn does not.
                AND NOT (COALESCE(
                  (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1),
                  'open'
                ) = 'freeze' AND (
                  ${openTurnEpoch} IS NULL OR EXISTS (
                    SELECT 1 FROM factory_steering_turn_ends
                    WHERE attempt_id = ${target.attemptId} AND turn_epoch = ${openTurnEpoch}
                  )
                ))
              RETURNING delivery_id, delivery_turn_epoch
            `;
          if (claimed === undefined) return null;
          yield* appendEvent({
            ...eventFor(row),
            payload: {
              type: "steer.routed",
              commandId,
              deliveryState: "routed",
              attemptId: target.attemptId,
              deliveryId: claimed.delivery_id,
              nextTurn: claimed.delivery_turn_epoch === null,
            },
          });
          // Joined in the claim's transaction, so a crash never leaves it routed to no turn.
          const joined =
            claimed.delivery_turn_epoch === null && capabilities?.nextTurn === true
              ? yield* deps.joinContinuation(row, target.attemptId, claimed.delivery_id)
              : null;
          return { ...claimed, joined };
        }),
      ),
    );
    if (claim === "stale") return { _tag: "Stale" } as const;
    if (claim === null) {
      const stoppedNow = yield* blockIfStopped;
      if (stoppedNow !== null) return stoppedNow;
      const now = yield* store(readCommand(commandId));
      if (now?.delivery_state === "received" && !(yield* control.admitsNewWork)) {
        return { _tag: "Frozen" } as const;
      }
      return yield* notRoutable;
    }
    const deliveryId = claim.delivery_id;
    const turnEpoch = claim.delivery_turn_epoch;
    const sameTurn = turnEpoch !== null;
    if (!sameTurn && capabilities?.nextTurn !== true) {
      const reason = cannotDeliverReason(row.kind, capabilities);
      return (yield* block(row, "routed", deliveryId, reason))
        ? blocked(reason)
        : yield* settled(commandId, deliveryId);
    }
    if (claim.joined !== null) {
      const joined = claim.joined;
      if (typeof joined === "number") {
        if (gather === undefined) yield* deps.startContinuation(target.attemptId, joined);
        else
          gather.set(`${target.attemptId}\u0000${joined}`, {
            attemptId: target.attemptId,
            turnEpoch: joined,
          });
      } else if (joined !== "open" && joined !== "moved") return blocked(joined.blocked);
      const now = yield* store(readCommand(commandId));
      return now?.delivery_state === "routed" && now.delivery_id === deliveryId
        ? ({ _tag: "Offered", nextTurn: true } as const)
        : yield* settled(commandId, deliveryId);
    }

    const enterToolWait = (
      wait: {
        readonly waitId: string;
        readonly waitClass: string;
        readonly label: string;
        readonly deadlineAtMs: number | null;
      },
      nowMs: number,
      deadlineAtMs: number,
      checkFollowUp: boolean,
    ) => {
      // Only a frozen deadline can already be past: the steer is Blocked at once.
      const breached = deadlineAtMs <= nowMs;
      return store(
        sql.withTransaction(
          Effect.gen(function* () {
            const changed = yield* sql`
                UPDATE factory_steering_commands
                SET delivery_state = ${breached ? "blocked" : "waiting_on_tool"},
                    blocked_reason = ${breached ? "tool_wait_deadline" : null},
                    wait_id = ${wait.waitId}, wait_class = ${wait.waitClass},
                    wait_label = ${wait.label},
                    wait_started_ms = ${nowMs}, wait_deadline_ms = ${deadlineAtMs}
                WHERE command_id = ${commandId} AND delivery_state = 'routed'
                  AND delivery_id = ${deliveryId}
                RETURNING command_id
              `;
            if (changed.length === 0) return "moved" as const;
            if (breached) {
              yield* blockEvent(
                { ...row, wait_class: wait.waitClass, wait_started_ms: nowMs },
                "tool_wait_deadline",
                nowMs,
              );
              return "blocked" as const;
            }
            yield* appendEvent({
              ...eventFor(row),
              payload: {
                type: "steer.waiting_on_tool",
                commandId,
                deliveryState: "waiting_on_tool",
                attemptId: target.attemptId,
                deliveryId,
                waitId: wait.waitId,
                waitClass: wait.waitClass,
                label: wait.label,
                deadlineAtMs,
              },
            });
            if (checkFollowUp) {
              // If classification committed a material revision between deliveredContent() and
              // entering waiting_on_tool, follow up immediately rather than waiting for the sweep.
              const [followUpDue] = yield* sql<{ readonly command_id: string }>`
                SELECT r.command_id FROM factory_steering_revisions r
                JOIN factory_steering_commands c ON c.command_id = r.command_id
                WHERE r.command_id = ${commandId}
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
              `;
              if (followUpDue !== undefined) {
                yield* sql.afterCommit(
                  triggerFollowUp("Steering could not follow up a waiting revision"),
                );
              }
            }
            return "waiting" as const;
          }),
        ),
      );
    };

    // Fable 2026-12-08 22:32 UTC § 2: Claude-only single-message offer hold during an open tool
    // wait (conditions 1–3, 6). Codex (`waitsForTools === false`) never enters this branch.
    let claudeDeliveryPath: SteeringDeliveryPath | undefined =
      sameTurn && capabilities?.waitsForTools === true ? "direct" : undefined;
    if (sameTurn && capabilities?.waitsForTools === true && offerHoldBoundMs > 0) {
      const openWait = yield* coordinator.openToolWait(target.attemptId);
      if (openWait !== null) {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const deadlineAtMs = openWait.deadlineAtMs ?? nowMs + options.toolWaitBoundMs;
        if (deadlineAtMs > nowMs) {
          const status = yield* store(classificationStatus(commandId));
          if (status.settled) {
            // Case 1: classification already settled before #1 was offered.
            claudeDeliveryPath =
              status.revision !== null
                ? "single_message_with_revision"
                : "single_message_no_revision";
          } else {
            // Case 2: enter waiting_on_tool now (preserving R9 <= 0.01 s) and hold the provider
            // offer asynchronously until classification settles, the tool returns, or the hold
            // bound expires. Register in heldOffers before committing waiting_on_tool so
            // followUpRevisions() can never race #r1 ahead of the held #1.
            const entry: HeldOffer = {
              commandId,
              attemptId: target.attemptId,
              turnEpoch,
              wake: Deferred.makeUnsafe<void>(),
            };
            heldOffers.set(deliveryId, entry);
            const entered = yield* enterToolWait(openWait, nowMs, deadlineAtMs, false).pipe(
              Effect.onExit((exit) =>
                Exit.isSuccess(exit) && exit.value === "waiting"
                  ? Effect.void
                  : Effect.sync(() => {
                      if (heldOffers.get(deliveryId) === entry) heldOffers.delete(deliveryId);
                    }),
              ),
            );
            if (entered === "waiting") {
              yield* deps.startOfferHold({
                entry,
                row,
                target,
                turnEpoch,
                deliveryId,
                capabilities,
                waitId: openWait.waitId,
                holdDeadlineMs: Math.min(nowMs + offerHoldBoundMs, deadlineAtMs),
              });
              return { _tag: "WaitingOnTool", waitId: openWait.waitId, deadlineAtMs } as const;
            }
            if (entered === "blocked") return blocked("tool_wait_deadline");
            return yield* settled(commandId, deliveryId);
          }
        }
      }
    }

    const ack = yield* adapter
      .deliver({
        ...target,
        turnEpoch,
        commandId,
        deliveryId,
        content: yield* deliveredContent(row, deliveryId, claudeDeliveryPath),
      })
      .pipe(
        Effect.catchTags({
          SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
        }),
      );

    switch (ack._tag) {
      case "Acknowledged":
        yield* recordDelivered(commandId, deliveryId, ack.level);
        return yield* settled(commandId, deliveryId);
      case "Error":
      case "Refused": {
        // Upstream may have closed the turn before the factory saw it end: left routed, the
        // turn's end carries it to the continuation like any hand-off the turn never read.
        if (
          ack._tag === "Refused" &&
          ack.allowNextTurn !== false &&
          capabilities?.nextTurn === true
        ) {
          const now = yield* store(readCommand(commandId));
          return now?.delivery_state === "routed" && now.delivery_id === deliveryId
            ? ({ _tag: "Offered", nextTurn: true } as const)
            : yield* settled(commandId, deliveryId);
        }
        const reason = ack._tag === "Error" ? "adapter_error" : "adapter_refused";
        return (yield* block(row, "routed", deliveryId, reason))
          ? blocked(reason)
          : yield* settled(commandId, deliveryId);
      }
      case "Pending":
        break;
    }

    const wait =
      sameTurn && capabilities?.waitsForTools === true
        ? yield* coordinator.openToolWait(target.attemptId)
        : null;
    if (wait !== null) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const deadlineAtMs = wait.deadlineAtMs ?? nowMs + options.toolWaitBoundMs;
      const waiting = yield* enterToolWait(wait, nowMs, deadlineAtMs, true);
      if (waiting === "blocked") return blocked("tool_wait_deadline");
      if (waiting === "waiting") {
        return { _tag: "WaitingOnTool", waitId: wait.waitId, deadlineAtMs } as const;
      }
      return yield* settled(commandId, deliveryId);
    }
    const now = yield* store(readCommand(commandId));
    if (now?.delivery_state === "routed" && now.delivery_id === deliveryId) {
      return { _tag: "Offered", nextTurn: !sameTurn } as const;
    }
    return yield* settled(commandId, deliveryId);
  });

  // Unguarded, routing never reports Stale.
  const route: SteeringRouting["Service"]["route"] = (commandId) =>
    routeOnce(commandId, false).pipe(
      Effect.map((outcome) =>
        outcome._tag === "Stale"
          ? ({ _tag: "NotRoutable", deliveryState: "received" } as const)
          : outcome,
      ),
    );

  // Q4 4b & Sol R2 B2: a revision follow-up's receipt delivers its revision only while its bound
  // source delivery, active attempt, and open turn remain live at settlement; otherwise the
  // follow-up fails and the revision is never marked delivered.
  const settleFollowUp = (
    commandId: string,
    deliveryId: string,
    outcome: { readonly deliveredAtMs: number } | { readonly failure: string },
    closingTurn?: { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number },
  ) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const nowUtc = yield* DateTime.now;
          const now = DateTime.formatIso(nowUtc);
          const nowMs = DateTime.toEpochMillis(nowUtc);
          const delivered = "deliveredAtMs" in outcome;
          if (!delivered) {
            const [failed] = yield* sql<{ readonly intent_revision: number }>`
              UPDATE factory_steering_revision_followups
              SET state = 'failed',
                  delivered_at = NULL,
                  failed_at = ${now},
                  failure = ${outcome.failure}
              WHERE command_id = ${commandId} AND delivery_id = ${deliveryId} AND state = 'sent'
              RETURNING intent_revision
            `;
            return failed !== undefined;
          }
          const [followUp] = yield* sql<{
            readonly intent_revision: number;
            readonly attempt_id: string;
            readonly turn_epoch: number | null;
            readonly source_delivery_id: string | null;
          }>`
            SELECT intent_revision, attempt_id, turn_epoch, source_delivery_id
            FROM factory_steering_revision_followups
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId} AND state = 'sent'
          `;
          if (followUp === undefined) return false;
          const [live] = yield* sql<{
            readonly request_id: string;
            readonly step_id: string;
            readonly target_attempt_id: string | null;
            readonly delivery_id: string | null;
            readonly delivery_state: string;
            readonly delivered_at: string | null;
            readonly delivery_turn_epoch: number | null;
            readonly continued_from_epoch: number | null;
            readonly withdrawn_at: string | null;
            readonly wait_deadline_ms: number | null;
          }>`
            SELECT request_id, step_id, target_attempt_id, delivery_id, delivery_state,
                   delivered_at, delivery_turn_epoch, continued_from_epoch, withdrawn_at,
                   wait_deadline_ms
            FROM factory_steering_commands
            WHERE command_id = ${commandId}
          `;
          const failStale = (reason: string) =>
            sql`
              UPDATE factory_steering_revision_followups
              SET state = 'failed',
                  delivered_at = NULL,
                  failed_at = ${now},
                  failure = ${reason}
              WHERE command_id = ${commandId} AND delivery_id = ${deliveryId} AND state = 'sent'
            `.pipe(Effect.as(false));
          if (live === undefined || followUp.turn_epoch === null) {
            return yield* failStale("source_invalidated");
          }
          const attemptId = FactoryAttemptId.make(followUp.attempt_id);
          const step = yield* coordinator.stepTarget({
            requestId: FactoryRequestId.make(live.request_id),
            stepId: FactoryStepId.make(live.step_id),
          });
          if (step._tag !== "Active" || step.currentAttemptId !== attemptId) {
            return yield* failStale("attempt_superseded");
          }
          const openEpoch = yield* coordinator.openTurnEpoch(attemptId);
          const [turnEndedRow] = yield* sql<{ readonly turn_epoch: number }>`
            SELECT turn_epoch FROM factory_steering_turn_ends
            WHERE attempt_id = ${attemptId} AND turn_epoch = ${followUp.turn_epoch}
          `;
          const latestEpoch =
            openEpoch === null &&
            closingTurn !== undefined &&
            closingTurn.attemptId === attemptId &&
            closingTurn.turnEpoch === followUp.turn_epoch
              ? yield* coordinator.latestTurnEpoch(attemptId)
              : null;
          const drainingClosingTurn = latestEpoch === followUp.turn_epoch;
          if (
            turnEndedRow !== undefined ||
            (!drainingClosingTurn && (openEpoch === null || openEpoch !== followUp.turn_epoch))
          ) {
            return yield* failStale("turn_ended");
          }
          if (
            live.target_attempt_id !== followUp.attempt_id ||
            live.delivery_turn_epoch !== followUp.turn_epoch ||
            (followUp.source_delivery_id !== null &&
              live.delivery_id !== followUp.source_delivery_id)
          ) {
            return yield* failStale("source_invalidated");
          }
          if (live.delivered_at === null) {
            if (live.withdrawn_at !== null) {
              return yield* failStale("withdrawn");
            }
            if (
              live.delivery_state !== "waiting_on_tool" ||
              live.delivery_id === null ||
              live.continued_from_epoch !== null ||
              (live.wait_deadline_ms !== null && live.wait_deadline_ms <= nowMs)
            ) {
              return yield* failStale("source_invalidated");
            }
            const sourceDeliveryId = followUp.source_delivery_id ?? live.delivery_id;
            const [invalidated] = yield* sql<{ readonly invalid: number }>`
              SELECT 1 AS invalid
              WHERE ${commandId} IN (SELECT command_id FROM factory_steering_stop_in_flight)
                 OR EXISTS (
                   SELECT 1 FROM factory_steering_stop_holds h
                   WHERE h.request_id = ${live.request_id} AND h.step_id = ${live.step_id}
                     AND h.state <> 'released'
                 )
                 OR EXISTS (
                   SELECT 1 FROM factory_steering_commands rs WHERE rs.resend_of = ${commandId}
                 )
                 OR EXISTS (
                   SELECT 1 FROM factory_steering_claude_ties k
                   WHERE k.command_id = ${commandId} AND k.delivery_id = ${sourceDeliveryId}
                     AND k.state IN ('queued', 'dropped', 'ended', 'ran')
                 )
            `;
            if (invalidated !== undefined) {
              return yield* failStale("source_invalidated");
            }
          }
          const [updated] = yield* sql<{ readonly intent_revision: number }>`
            UPDATE factory_steering_revision_followups
            SET state = 'delivered',
                delivered_at = ${DateTime.formatIso(DateTime.makeUnsafe(outcome.deliveredAtMs))},
                failed_at = NULL,
                failure = NULL
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId} AND state = 'sent'
            RETURNING intent_revision
          `;
          if (updated === undefined) return false;
          yield* markRevisionDelivered(
            sql,
            commandId,
            updated.intent_revision,
            outcome.deliveredAtMs,
          );
          return true;
        }),
      ),
    );

  const acknowledge: SteeringRouting["Service"]["acknowledge"] = Effect.fn(
    "SteeringRouting.acknowledge",
  )(function* ({ commandId, deliveryId, level, observedAtMs, closingTurn }) {
    if (followUpRevisionOf(commandId, deliveryId) !== null) {
      const deliveredAtMs = observedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      return {
        recorded: yield* settleFollowUp(commandId, deliveryId, { deliveredAtMs }, closingTurn),
      };
    }
    return { recorded: yield* recordDelivered(commandId, deliveryId, level, observedAtMs) };
  });

  const triggerFollowUp = (message: string) =>
    FiberSet.run(
      followUpFibers,
      Effect.suspend(() => followUpRevisions()).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => Effect.logError(message, cause)),
      ),
    ).pipe(Effect.asVoid);

  /**
   * Q4 4b & Fable 14:27 UTC § 2: sends one revision follow-up into the exact active attempt and
   * open turn of a delivered or waiting_on_tool hand-off whose header omitted the revision.
   * Never sent into a turn the steer never reached; ignores drain and freeze.
   */
  const followUpRevisions: SteeringRouting["Service"]["followUpRevisions"] = Effect.fn(
    "SteeringRouting.followUpRevisions",
  )(function* () {
    // Fable 2026-12-08 22:32 UTC § 2: wake any held Claude tool-wait offers immediately when a
    // revision commits so #1 releases with the revision rather than dispatching a separate #r1.
    if (heldOffers.size > 0) {
      yield* wakeHeldOffers();
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const due = yield* store(sql<{
      readonly command_id: string;
      readonly request_id: string;
      readonly step_id: string;
      readonly target_attempt_id: string;
      readonly delivery_id: string | null;
      readonly delivery_state: string;
      readonly delivered_at: string | null;
      readonly delivery_turn_epoch: number | null;
      readonly intent_revision: number;
    }>`
      SELECT c.command_id, c.request_id, c.step_id, c.target_attempt_id, c.delivery_id,
             c.delivery_state, c.delivered_at, c.delivery_turn_epoch, r.intent_revision
      FROM factory_steering_commands c
      JOIN factory_steering_revisions r ON r.command_id = c.command_id
      WHERE c.target_attempt_id IS NOT NULL
        AND (c.revision_delivered IS NULL OR c.revision_delivered <> r.intent_revision)
        AND (
          c.delivered_at IS NOT NULL
          OR (
            c.delivery_state = 'waiting_on_tool'
            AND c.delivery_id IS NOT NULL
            AND c.delivery_turn_epoch IS NOT NULL
            AND c.continued_from_epoch IS NULL
            AND c.withdrawn_at IS NULL
            AND (c.wait_deadline_ms IS NULL OR c.wait_deadline_ms > ${nowMs})
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_delivery_revisions d
              WHERE d.delivery_id = c.delivery_id
                AND d.command_id = c.command_id
                AND d.intent_revision = r.intent_revision
            )
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_turn_ends te
              WHERE te.attempt_id = c.target_attempt_id
                AND te.turn_epoch = c.delivery_turn_epoch
            )
            AND c.command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_stop_holds h
              WHERE h.request_id = c.request_id AND h.step_id = c.step_id
                AND h.state <> 'released'
            )
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_commands rs WHERE rs.resend_of = c.command_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_claude_ties k
              WHERE k.command_id = c.command_id AND k.delivery_id = c.delivery_id
                AND k.state IN ('queued', 'dropped', 'ended', 'ran')
            )
          )
        )
        -- Whatever its verdict, the agent is told while the turn it reached is open (Sol K2).
        AND NOT EXISTS (
          SELECT 1 FROM factory_steering_revision_followups f WHERE f.command_id = c.command_id
        )
      ORDER BY c.receipt_order
    `);
    let sent = 0;
    for (const row of due) {
      if (row.delivery_id !== null && heldOffers.has(row.delivery_id)) continue;
      const attemptId = FactoryAttemptId.make(row.target_attempt_id);
      const deliveryId = revisionFollowUpId(row.command_id, row.intent_revision);
      // Sol R1 B1, B2, N1: verify the live attempt, open turn, and open tool wait atomically
      // inside the claim transaction (BEGIN IMMEDIATE), bind the follow-up to the original
      // delivery_id, and clean up `sent` if dispatch is interrupted before the adapter responds.
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const claim = yield* store(
            sql.withTransaction(
              Effect.gen(function* () {
                const [live] = yield* sql<{
                  readonly command_id: string;
                  readonly request_id: string;
                  readonly step_id: string;
                  readonly target_attempt_id: string | null;
                  readonly delivery_id: string | null;
                  readonly delivery_state: string;
                  readonly delivered_at: string | null;
                  readonly delivery_turn_epoch: number | null;
                  readonly continued_from_epoch: number | null;
                  readonly withdrawn_at: string | null;
                  readonly wait_id: string | null;
                  readonly wait_deadline_ms: number | null;
                  readonly revision_delivered: number | null;
                }>`
                  SELECT command_id, request_id, step_id, target_attempt_id, delivery_id,
                         delivery_state, delivered_at, delivery_turn_epoch, continued_from_epoch,
                         withdrawn_at, wait_id, wait_deadline_ms, revision_delivered
                  FROM factory_steering_commands
                  WHERE command_id = ${row.command_id}
                `;
                if (live === undefined || live.target_attempt_id !== row.target_attempt_id) {
                  return null;
                }
                if (live.revision_delivered === row.intent_revision) return null;
                const step = yield* coordinator.stepTarget({
                  requestId: FactoryRequestId.make(live.request_id),
                  stepId: FactoryStepId.make(live.step_id),
                });
                const attemptActive = step._tag === "Active" && step.currentAttemptId === attemptId;
                const open = attemptActive ? yield* coordinator.openTurnEpoch(attemptId) : null;
                const [turnEndedRow] =
                  live.delivery_turn_epoch === null
                    ? []
                    : yield* sql<{ readonly turn_epoch: number }>`
                        SELECT turn_epoch FROM factory_steering_turn_ends
                        WHERE attempt_id = ${attemptId} AND turn_epoch = ${live.delivery_turn_epoch}
                      `;
                const turnEpoch =
                  open !== null && open === live.delivery_turn_epoch && turnEndedRow === undefined
                    ? open
                    : null;
                const liveDelivered = live.delivered_at !== null;
                const claimAt = yield* DateTime.now;
                const claimAtMs = DateTime.toEpochMillis(claimAt);
                const claimIso = DateTime.formatIso(claimAt);
                if (!liveDelivered) {
                  // While waiting_on_tool (not yet delivered), never dispatch or consume the
                  // follow-up slot once the attempt, turn, or recorded tool wait is no longer open;
                  // a continuation carries the revision cleanly.
                  if (
                    turnEpoch === null ||
                    live.delivery_state !== "waiting_on_tool" ||
                    live.delivery_id === null ||
                    live.delivery_id !== row.delivery_id ||
                    live.continued_from_epoch !== null ||
                    live.withdrawn_at !== null ||
                    (live.wait_deadline_ms !== null && live.wait_deadline_ms <= claimAtMs)
                  ) {
                    return null;
                  }
                  const openWait = yield* coordinator.openToolWait(
                    attemptId,
                    live.wait_id ?? undefined,
                  );
                  if (openWait === null) return null;
                  const claimed = yield* sql`
                    INSERT INTO factory_steering_revision_followups (
                      command_id, delivery_id, source_delivery_id, intent_revision, attempt_id,
                      turn_epoch, state, sent_at
                    )
                    SELECT c.command_id, ${deliveryId}, c.delivery_id, ${row.intent_revision},
                           ${attemptId}, ${turnEpoch}, 'sent', ${claimIso}
                    FROM factory_steering_commands c
                    WHERE c.command_id = ${row.command_id}
                      AND c.delivery_id = ${live.delivery_id}
                      AND c.target_attempt_id = ${attemptId}
                      AND c.delivery_turn_epoch = ${turnEpoch}
                      AND c.delivered_at IS NULL
                      AND c.delivery_state = 'waiting_on_tool'
                      AND c.continued_from_epoch IS NULL
                      AND c.withdrawn_at IS NULL
                      AND (c.wait_deadline_ms IS NULL OR c.wait_deadline_ms > ${claimAtMs})
                      AND (c.revision_delivered IS NULL OR c.revision_delivered <> ${row.intent_revision})
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_delivery_revisions d
                        WHERE d.delivery_id = c.delivery_id
                          AND d.command_id = c.command_id
                          AND d.intent_revision = ${row.intent_revision}
                      )
                      AND c.command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_stop_holds h
                        WHERE h.request_id = c.request_id AND h.step_id = c.step_id
                          AND h.state <> 'released'
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_commands rs WHERE rs.resend_of = c.command_id
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_claude_ties k
                        WHERE k.command_id = c.command_id AND k.delivery_id = c.delivery_id
                          AND k.state IN ('queued', 'dropped', 'ended', 'ran')
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_turn_ends te
                        WHERE te.attempt_id = ${attemptId} AND te.turn_epoch = ${turnEpoch}
                      )
                    ON CONFLICT DO NOTHING
                    RETURNING command_id
                  `;
                  return claimed.length === 0 ? null : { turnEpoch };
                }
                if (turnEpoch === null) {
                  const claimed = yield* sql`
                    INSERT INTO factory_steering_revision_followups (
                      command_id, delivery_id, source_delivery_id, intent_revision, attempt_id,
                      turn_epoch, state, sent_at, failed_at, failure
                    )
                    VALUES (
                      ${row.command_id}, ${deliveryId}, ${live.delivery_id}, ${row.intent_revision},
                      ${attemptId}, ${live.delivery_turn_epoch}, 'failed', ${claimIso}, ${claimIso},
                      'turn_ended'
                    )
                    ON CONFLICT DO NOTHING
                    RETURNING command_id
                  `;
                  return claimed.length === 0 ? null : { turnEpoch: null };
                }
                const claimed = yield* sql`
                  INSERT INTO factory_steering_revision_followups (
                    command_id, delivery_id, source_delivery_id, intent_revision, attempt_id,
                    turn_epoch, state, sent_at
                  )
                  SELECT c.command_id, ${deliveryId}, c.delivery_id, ${row.intent_revision},
                         ${attemptId}, ${turnEpoch}, 'sent', ${claimIso}
                  FROM factory_steering_commands c
                  WHERE c.command_id = ${row.command_id}
                    AND c.delivered_at IS NOT NULL
                    AND c.target_attempt_id = ${attemptId}
                    AND c.delivery_turn_epoch = ${turnEpoch}
                    AND (c.revision_delivered IS NULL OR c.revision_delivered <> ${row.intent_revision})
                    AND NOT EXISTS (
                      SELECT 1 FROM factory_steering_turn_ends te
                      WHERE te.attempt_id = ${attemptId} AND te.turn_epoch = ${turnEpoch}
                    )
                  ON CONFLICT DO NOTHING
                  RETURNING command_id
                `;
                return claimed.length === 0 ? null : { turnEpoch };
              }),
            ),
          );
          if (claim === null) return;
          sent += 1;
          if (claim.turnEpoch === null) return;
          let settled = false;
          yield* restore(
            adapter
              .deliver({
                requestId: FactoryRequestId.make(row.request_id),
                stepId: FactoryStepId.make(row.step_id),
                attemptId,
                turnEpoch: claim.turnEpoch,
                commandId: CommandId.make(row.command_id),
                deliveryId,
                content: revisionFollowUpText(row.command_id, row.intent_revision),
              })
              .pipe(
                Effect.catchTags({
                  SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
                }),
              ),
          ).pipe(
            Effect.flatMap((ack) => {
              settled = true;
              if (ack._tag === "Acknowledged") {
                return Effect.flatMap(DateTime.now, (now) =>
                  settleFollowUp(row.command_id, deliveryId, {
                    deliveredAtMs: DateTime.toEpochMillis(now),
                  }),
                );
              }
              if (ack._tag !== "Pending") {
                return settleFollowUp(row.command_id, deliveryId, {
                  failure: ack._tag === "Error" ? "adapter_error" : "adapter_refused",
                });
              }
              return Effect.void;
            }),
            Effect.onExit((exit) =>
              !settled && !Exit.isSuccess(exit)
                ? settleFollowUp(row.command_id, deliveryId, {
                    failure: Exit.hasInterrupts(exit) ? "interrupted" : "adapter_error",
                  }).pipe(
                    Effect.orElseSucceed(() => false),
                    Effect.asVoid,
                  )
                : Effect.void,
            ),
          );
        }),
      );
    }
    return sent;
  });
  return {
    blockEvent,
    block,
    markDuplicate,
    recordDelivered,
    settled,
    blocked,
    routeOnce,
    route,
    settleFollowUp,
    acknowledge,
    triggerFollowUp,
    followUpRevisions,
  };
}
