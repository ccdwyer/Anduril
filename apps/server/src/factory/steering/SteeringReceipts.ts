import { CommandId } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, type FactoryStepId } from "@t3tools/contracts/factory";
import {
  SteeringHold,
  SteeringHoldId,
  SteeringReceipt,
  SteeringSend,
  SteeringStopRelease,
} from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { decideReceiptRouting } from "./conflictRules.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { recordTransition } from "./SteeringAttribution.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";
import { heldByOf, makeLiftStopHold } from "./SteeringStopHolds.ts";

export class SteeringCommandIdReused extends Schema.TaggedError<SteeringCommandIdReused>()(
  "SteeringCommandIdReused",
  { commandId: CommandId },
) {
  override get message(): string {
    return `Command id ${this.commandId} was already used for a different Send.`;
  }
}

export class SteeringFutureRevision extends Schema.TaggedError<SteeringFutureRevision>()(
  "SteeringFutureRevision",
  { commandId: CommandId, currentIntentRevision: FactoryIntentRevision },
) {
  override get message(): string {
    return `Send ${this.commandId} expects an intent revision newer than the current one.`;
  }
}

/** Send again (Fable Q8, 18:08 UTC) is refused; no receipt is written. */
export class SteeringResendRefused extends Schema.TaggedError<SteeringResendRefused>()(
  "SteeringResendRefused",
  {
    commandId: CommandId,
    reason: Schema.Literals([
      "not_permitted",
      "resend_not_blocked",
      "resend_not_allowed",
      "resend_exists",
    ]),
    resentAs: Schema.optional(CommandId),
  },
) {
  override get message(): string {
    return `Send ${this.commandId} cannot be sent again for another command (${this.reason}).`;
  }
}

// Fable 18:08 UTC: a Claude steer queued behind its turn, or seen running after it, offers only
// Stop and escalate; it may still run, so a second copy is not sent. A hand-off a Stop caught in
// flight may be sent again, through the release rule (Fable 02:47 UTC).
const NO_RESEND_REASONS = new Set(["queued_after_turn", "ran_after_turn"]);

export class SteeringReceiptStoreError extends Schema.TaggedError<SteeringReceiptStoreError>()(
  "SteeringReceiptStoreError",
  {
    operation: Schema.String,
    commandId: CommandId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Steering receipt store failed (${this.operation}) for ${this.commandId}.`;
  }
}

export interface ReceiveResult {
  readonly receipt: SteeringReceipt;
  /** True when this command id already had a receipt: the resend changed nothing. */
  readonly duplicate: boolean;
}

/**
 * B1-9: the durable receipt and its publication holds commit in one transaction, keyed by the
 * client's command id, so a resend after a crash or reconnect is a no-op.
 */
export class SteeringReceipts extends Context.Service<
  SteeringReceipts,
  {
    readonly receive: (
      send: SteeringSend,
    ) => Effect.Effect<
      ReceiveResult,
      | SteeringCommandIdReused
      | SteeringFutureRevision
      | SteeringResendRefused
      | SteeringReceiptStoreError
      | SteeringCoordinatorPort.SteeringCoordinatorError
    >;
    readonly get: (
      commandId: CommandId,
    ) => Effect.Effect<Option.Option<SteeringReceipt>, SteeringReceiptStoreError>;
  }
>()("t3/factory/steering/SteeringReceipts") {}

const encodeSendJson = Schema.encodeSync(Schema.fromJsonString(SteeringSend));
// Rows are written only by this module; a row that fails to decode is a defect.
const decodeHold = Schema.decodeUnknownSync(SteeringHold);
const decodeReceipt = Schema.decodeUnknownSync(SteeringReceipt);
const encodeStopRelease = Schema.encodeSync(Schema.fromJsonString(SteeringStopRelease));
const decodeStopRelease = Schema.decodeUnknownSync(Schema.fromJsonString(SteeringStopRelease));

/** The command a reused id is compared on: `releasesStop` is not part of it (Fable, 02:44 UTC). */
const storedSendJson = ({ releasesStop: _releasesStop, ...send }: SteeringSend) =>
  encodeSendJson(send);

// JSON keeps the pair unambiguous: both ids may contain the separator characters.
const holdIdFor = (commandId: CommandId, stepId: FactoryStepId) =>
  SteeringHoldId.make(`hold:${JSON.stringify([commandId, stepId])}`);

interface CommandRow {
  readonly receipt_order: number;
  readonly command_id: string;
  readonly payload_json: string;
  readonly request_id: string;
  readonly kind: string;
  readonly delivery_state: string;
  readonly target_attempt_id: string | null;
  readonly retargeted_from_attempt_id: string | null;
  readonly current_intent_revision: number | null;
  readonly undeliverable_reason: string | null;
  readonly stop_release_json: string | null;
}

interface HoldRow {
  readonly hold_id: string;
  readonly command_id: string;
  readonly step_id: string;
  readonly state: string;
  readonly classification: string;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const appendEvent = yield* makeAppendSteeringEvent;
  const liftStopHold = yield* makeLiftStopHold;

  const storeError = (operation: string, commandId: CommandId) => (cause: SqlError.SqlError) =>
    new SteeringReceiptStoreError({ operation, commandId, cause });

  const readReceipt = Effect.fn("SteeringReceipts.readReceipt")(function* (
    commandId: CommandId,
  ): Effect.fn.Return<
    Option.Option<{ readonly row: CommandRow; readonly receipt: SteeringReceipt }>,
    SqlError.SqlError
  > {
    const rows = yield* sql<CommandRow>`
        SELECT receipt_order, command_id, payload_json, request_id, kind, delivery_state,
               target_attempt_id, retargeted_from_attempt_id, current_intent_revision,
               undeliverable_reason, stop_release_json
        FROM factory_steering_commands
        WHERE command_id = ${commandId}
      `;
    const row = rows[0];
    if (row === undefined) return Option.none();
    const holds = yield* sql<HoldRow>`
        SELECT hold_id, command_id, step_id, state, classification
        FROM factory_steering_holds
        WHERE command_id = ${commandId}
        ORDER BY step_id
      `;
    return Option.some({
      row,
      receipt: decodeReceipt({
        commandId: row.command_id,
        requestId: row.request_id,
        kind: row.kind,
        receiptOrder: row.receipt_order,
        deliveryState: row.delivery_state,
        targetAttemptId: row.target_attempt_id,
        retargetedFromAttemptId: row.retargeted_from_attempt_id,
        currentIntentRevision: row.current_intent_revision,
        undeliverableReason: row.undeliverable_reason,
        stopRelease:
          row.stop_release_json === null ? null : decodeStopRelease(row.stop_release_json),
        holds: holds.map((hold) =>
          decodeHold({
            holdId: hold.hold_id,
            commandId: hold.command_id,
            stepId: hold.step_id,
            state: hold.state,
            classification: hold.classification,
          }),
        ),
      }),
    });
  });

  // Inside receive's transaction, so the old command's state and the one-resend rule are read
  // with the insert; the unique index on resend_of backs the rule.
  const checkResend = Effect.fn("SteeringReceipts.checkResend")(function* (
    send: SteeringSend,
    oldCommandId: CommandId,
  ) {
    const refuse = (reason: SteeringResendRefused["reason"], resentAs?: CommandId) =>
      new SteeringResendRefused({
        commandId: send.commandId,
        reason,
        ...(resentAs === undefined ? {} : { resentAs }),
      });
    const [old] = yield* sql<{
      readonly request_id: string;
      readonly author: string;
      readonly delivery_state: string;
      readonly blocked_reason: string | null;
      readonly withdrawn_at: string | null;
    }>`
      SELECT request_id, author, delivery_state, blocked_reason, withdrawn_at
      FROM factory_steering_commands
      WHERE command_id = ${oldCommandId}
    `;
    if (old === undefined || old.request_id !== send.requestId) {
      return yield* refuse("resend_not_blocked");
    }
    // Fable Q8: the author may Send again.
    if (old.author !== send.author) return yield* refuse("not_permitted");
    // Before the state checks, so a second Send again still names the first after the old one
    // has moved on (Sol S2).
    const [resent] = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM factory_steering_commands WHERE resend_of = ${oldCommandId}
    `;
    if (resent !== undefined) {
      return yield* refuse("resend_exists", CommandId.make(resent.command_id));
    }
    // Sol R5 fix F1 (Fable 01:00 UTC, option a): a withdrawn Send is never sent again, not even
    // one a Stop caught in flight.
    if (old.withdrawn_at !== null) return yield* refuse("resend_not_allowed");
    const caughtInFlight = yield* sql`
      SELECT 1 FROM factory_steering_stop_in_flight WHERE command_id = ${oldCommandId}
    `;
    if (caughtInFlight.length > 0) return;
    if (old.delivery_state !== "blocked") return yield* refuse("resend_not_blocked");
    if (old.blocked_reason !== null && NO_RESEND_REASONS.has(old.blocked_reason)) {
      return yield* refuse("resend_not_allowed");
    }
  });

  const receive: SteeringReceipts["Service"]["receive"] = Effect.fn("SteeringReceipts.receive")(
    function* (send) {
      yield* Effect.annotateCurrentSpan({ commandId: send.commandId, kind: send.kind });
      const payloadJson = storedSendJson(send);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* readReceipt(send.commandId);
            if (Option.isSome(existing)) {
              if (existing.value.row.payload_json !== payloadJson) {
                return yield* new SteeringCommandIdReused({ commandId: send.commandId });
              }
              const receipt = existing.value.receipt;
              if (send.releasesStop === undefined) return { receipt, duplicate: true };
              // A resend lifts nothing. It repeats the first answer only while that still holds:
              // the same Stop named and the same Stop holding the step (Sol R2-6).
              const heldBy = yield* heldByOf(sql, send.requestId, send.target.stepId);
              if (
                receipt.stopRelease?.named === send.releasesStop &&
                receipt.stopRelease.heldBy === heldBy
              ) {
                return { receipt, duplicate: true };
              }
              return {
                receipt: {
                  ...receipt,
                  stopRelease: { outcome: "duplicate" as const, named: send.releasesStop, heldBy },
                },
                duplicate: true,
              };
            }
            if (send.resendOf !== undefined) yield* checkResend(send, send.resendOf);

            const currentIntentRevision = yield* coordinator.currentIntentRevision(send.requestId);
            const step = yield* coordinator.stepTarget({
              requestId: send.requestId,
              stepId: send.target.stepId,
            });
            const routing = decideReceiptRouting({ send, currentIntentRevision, step });
            if (routing._tag === "FutureRevision") {
              return yield* new SteeringFutureRevision({
                commandId: send.commandId,
                currentIntentRevision: routing.currentIntentRevision,
              });
            }

            const receivedAt = DateTime.formatIso(yield* DateTime.now);
            const columns =
              routing._tag === "Undeliverable"
                ? {
                    deliveryState: "undeliverable",
                    targetAttemptId: null,
                    retargetedFrom: null,
                    currentIntentRevision: null,
                    undeliverableReason: routing.reason,
                  }
                : {
                    deliveryState: routing._tag === "Route" ? "received" : "needs_confirmation",
                    targetAttemptId: routing.attemptId,
                    retargetedFrom: routing.retargetedFromAttemptId,
                    currentIntentRevision:
                      routing._tag === "NeedsConfirmation" ? routing.currentIntentRevision : null,
                    undeliverableReason: null,
                  };

            yield* sql`
              INSERT INTO factory_steering_commands (
                command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
                expected_intent_revision, received_at, delivery_state, target_attempt_id,
                retargeted_from_attempt_id, current_intent_revision, undeliverable_reason,
                resend_of
              ) VALUES (
                ${send.commandId}, ${payloadJson}, ${send.requestId}, ${send.author},
                ${send.kind}, ${send.target.stepId}, ${send.target.seenAttemptId},
                ${send.expectedIntentRevision}, ${receivedAt}, ${columns.deliveryState},
                ${columns.targetAttemptId}, ${columns.retargetedFrom},
                ${columns.currentIntentRevision}, ${columns.undeliverableReason},
                ${send.resendOf ?? null}
              )
            `;
            yield* recordTransition(sql, send.commandId, "send", send.author);
            // Fable 02:44 UTC: only a Send naming the Stop holding its step lifts it, at receipt.
            const named = send.releasesStop ?? null;
            // Sol S1 (Fable 04:21 UTC): a Send lifts only for someone who may Stop, as releaseStop.
            const mayLift =
              named !== null &&
              (send.author === (yield* coordinator.requestPm(send.requestId)) ||
                (yield* coordinator.isProjectOwner(send.requestId, send.author)));
            const lifted =
              named === null || !mayLift
                ? null
                : yield* liftStopHold({
                    stopCommandId: named,
                    requestId: send.requestId,
                    stepId: send.target.stepId,
                    byCommandId: send.commandId,
                    actor: send.author,
                    at: receivedAt,
                  });
            const heldBy = yield* heldByOf(sql, send.requestId, send.target.stepId);
            const outcome =
              named !== null && !mayLift
                ? ("not_permitted" as const)
                : lifted === null
                  ? heldBy === null
                    ? null
                    : ("missing" as const)
                  : lifted.outcome === "already_released"
                    ? ("stale" as const)
                    : lifted.outcome;
            if (outcome !== null) {
              yield* sql`
                UPDATE factory_steering_commands
                SET stop_release_json = ${encodeStopRelease({ outcome, named, heldBy })}
                WHERE command_id = ${send.commandId}
              `;
            }
            // An undeliverable Send reaches no agent, so there is nothing to hold; the author
            // picks a new target with a new command.
            if (routing._tag !== "Undeliverable") {
              yield* sql`
                INSERT INTO factory_steering_holds (
                  hold_id, command_id, request_id, step_id, state, classification, created_at
                ) VALUES (
                  ${holdIdFor(send.commandId, send.target.stepId)}, ${send.commandId},
                  ${send.requestId}, ${send.target.stepId}, 'held', 'pending', ${receivedAt}
                )
              `;
            }

            const event = { requestId: send.requestId, stepId: send.target.stepId };
            if (routing._tag === "Undeliverable") {
              yield* appendEvent({
                ...event,
                attemptId: null,
                payload: {
                  type: "steer.undeliverable",
                  commandId: send.commandId,
                  deliveryState: "undeliverable",
                  reason: routing.reason,
                },
              });
            } else {
              const attempt = { ...event, attemptId: routing.attemptId };
              if (routing.retargetedFromAttemptId !== null) {
                yield* appendEvent({
                  ...attempt,
                  payload: {
                    type: "steer.retargeted",
                    commandId: send.commandId,
                    fromAttemptId: routing.retargetedFromAttemptId,
                    toAttemptId: routing.attemptId,
                  },
                });
              }
              yield* appendEvent({
                ...attempt,
                payload:
                  routing._tag === "Route"
                    ? {
                        type: "steer.received",
                        commandId: send.commandId,
                        kind: send.kind,
                        deliveryState: "received",
                        targetAttemptId: routing.attemptId,
                      }
                    : {
                        type: "steer.needs_confirmation",
                        commandId: send.commandId,
                        deliveryState: "needs_confirmation",
                        currentIntentRevision: routing.currentIntentRevision,
                      },
              });
            }

            const written = yield* readReceipt(send.commandId);
            if (Option.isNone(written)) {
              return yield* Effect.die("Steering receipt vanished inside its own transaction.");
            }
            return { receipt: written.value.receipt, duplicate: false };
          }),
        )
        .pipe(Effect.catchTags({ SqlError: storeError("receive", send.commandId) }));
    },
  );

  const get: SteeringReceipts["Service"]["get"] = Effect.fn("SteeringReceipts.get")(
    function* (commandId) {
      const found = yield* readReceipt(commandId).pipe(
        Effect.catchTags({ SqlError: storeError("get", commandId) }),
      );
      return Option.map(found, (value) => value.receipt);
    },
  );

  return SteeringReceipts.of({ receive, get });
});

export const layer = Layer.effect(SteeringReceipts, make);
