import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryRequestId,
  type FactoryIntentRevision,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SteeringHoldId, SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { isRequestSettled } from "../collaboration/RequestSettled.ts";
import * as SteeringClassification from "./SteeringClassification.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { recordTransition } from "./SteeringAttribution.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";

/** The author as stored; one that does not read as a principal has nobody to receive it. */
const decodeAuthor = Schema.decodeUnknownOption(SteeringAuthorId);

/** Register D8: from receipt, 10 min to the author, then 30 min to the project owner. */
export interface EscalationDeadlines {
  readonly author: Duration.Duration;
  readonly owner: Duration.Duration;
}

export const DEFAULT_ESCALATION_DEADLINES: EscalationDeadlines = {
  author: Duration.minutes(10),
  owner: Duration.minutes(30),
};

export class SteeringEscalationDeadlinesInvalid extends Schema.TaggedError<SteeringEscalationDeadlinesInvalid>()(
  "SteeringEscalationDeadlinesInvalid",
  { authorMs: Schema.Number, ownerMs: Schema.Number },
) {
  override get message(): string {
    return `Escalation deadlines must be positive with the owner's later than the author's (author ${this.authorMs} ms, owner ${this.ownerMs} ms).`;
  }
}

/**
 * The deadlines from the environment, for the abandoned-hold drill (Fable 03:16 UTC): shortened
 * values are written in the run record before the run. Unset, they are register D8's.
 */
export const readEscalationDeadlines = Effect.gen(function* () {
  const authorMs = yield* Config.Int("T3CODE_FACTORY_STEERING_ESCALATION_AUTHOR_MS").pipe(
    Config.withDefault(Duration.toMillis(DEFAULT_ESCALATION_DEADLINES.author)),
  );
  const ownerMs = yield* Config.Int("T3CODE_FACTORY_STEERING_ESCALATION_OWNER_MS").pipe(
    Config.withDefault(Duration.toMillis(DEFAULT_ESCALATION_DEADLINES.owner)),
  );
  if (authorMs <= 0 || ownerMs <= authorMs) {
    return yield* new SteeringEscalationDeadlinesInvalid({ authorMs, ownerMs });
  }
  return { authorMs, ownerMs };
});

export const escalationDeadlinesConfig = Effect.gen(function* () {
  const { authorMs, ownerMs } = yield* readEscalationDeadlines;
  // An empty variable reads as unset, as for every server setting: the drill checks these.
  yield* Effect.logInfo("factory.steering.escalation-deadlines", { authorMs, ownerMs });
  return { author: Duration.millis(authorMs), owner: Duration.millis(ownerMs) };
});

export class SteeringResolutionRefused extends Schema.TaggedError<SteeringResolutionRefused>()(
  "SteeringResolutionRefused",
  {
    commandId: CommandId,
    /** `revision_moved`: the intent changed after the actor saw it; they must look again. */
    reason: Schema.Literals(["not_found", "not_permitted", "wrong_state", "revision_moved"]),
  },
) {
  override get message(): string {
    if (this.reason === "revision_moved") {
      return "The request changed. Review the latest scope. Confirm the command if prompted, or withdraw it if it no longer applies.";
    }
    return `Steering command ${this.commandId} cannot be resolved (${this.reason}).`;
  }
}

export class SteeringResolutionStoreError extends Schema.TaggedError<SteeringResolutionStoreError>()(
  "SteeringResolutionStoreError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Steering resolution store failed (${this.operation}).`;
  }
}

type ResolveError =
  | SteeringResolutionRefused
  | SteeringResolutionStoreError
  | SteeringCoordinatorPort.SteeringCoordinatorError;

interface Resolution {
  readonly commandId: CommandId;
  /** The actor is the command's author or the request's project owner. */
  readonly actor: SteeringAuthorId;
}

export interface ResolveResult {
  /** The same resolution was already recorded; nothing changed. */
  readonly alreadyDone: boolean;
}

/**
 * B1-11: how a held Send is resolved. A hold is never released by time; it escalates. The author
 * or the project owner confirms, withdraws or clarifies, and classification then runs again.
 */
export class SteeringResolution extends Context.Service<
  SteeringResolution,
  {
    /** Confirms a `needs_confirmation` Send against the revision the actor was shown. */
    readonly confirm: (
      input: Resolution & { readonly seenIntentRevision: FactoryIntentRevision },
    ) => Effect.Effect<ResolveResult, ResolveError>;
    readonly withdraw: (input: Resolution) => Effect.Effect<ResolveResult, ResolveError>;
    /** Settles an ambiguous hold with the actor's own classification. */
    readonly clarify: (
      input: Resolution & { readonly classification: "immaterial" | "material" },
    ) => Effect.Effect<ResolveResult, ResolveError>;
    /** Escalates every held hold past a deadline; returns how many changed level. */
    readonly escalateDue: Effect.Effect<number, ResolveError>;
  }
>()("t3/factory/steering/SteeringResolution") {}

const encodeStepIdsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(FactoryStepId)));

interface CommandRow {
  readonly command_id: string;
  readonly request_id: string;
  readonly author: string;
  readonly step_id: string;
  readonly target_attempt_id: string | null;
  readonly delivery_state: string;
  readonly expected_intent_revision: number;
  readonly confirmed_at: string | null;
  readonly delivered_at: string | null;
  readonly withdrawn_at: string | null;
}

interface HoldRow {
  readonly hold_id: string;
  readonly step_id: string;
}

const makeWith = Effect.fn("SteeringResolution.make")(function* (deadlines: EscalationDeadlines) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const classification = yield* SteeringClassification.SteeringClassification;
  const appendEvent = yield* makeAppendSteeringEvent;

  const storeError = (operation: string) => (cause: SqlError.SqlError) =>
    new SteeringResolutionStoreError({ operation, cause });

  const refuse = (commandId: CommandId, reason: SteeringResolutionRefused["reason"]) =>
    new SteeringResolutionRefused({ commandId, reason });

  // Reads the command and checks the actor, inside the caller's transaction.
  const permitted = Effect.fn("SteeringResolution.permitted")(function* (input: Resolution) {
    const [command] = yield* sql<CommandRow>`
        SELECT command_id, request_id, author, step_id, target_attempt_id, delivery_state,
               expected_intent_revision, confirmed_at, delivered_at, withdrawn_at
        FROM factory_steering_commands WHERE command_id = ${input.commandId}
      `;
    if (command === undefined) return yield* refuse(input.commandId, "not_found");
    if (command.author !== input.actor) {
      if (
        !(yield* coordinator.isProjectOwner(FactoryRequestId.make(command.request_id), input.actor))
      )
        return yield* refuse(input.commandId, "not_permitted");
    }
    return command;
  });

  const eventBase = (command: CommandRow, stepId: string) => ({
    requestId: FactoryRequestId.make(command.request_id),
    stepId: FactoryStepId.make(stepId),
    attemptId:
      command.target_attempt_id === null ? null : FactoryAttemptId.make(command.target_attempt_id),
  });

  // Classification runs after the commit, in the background, as for a new receipt.
  const thenClassify = (commandId: CommandId) => (result: ResolveResult) =>
    result.alreadyDone
      ? Effect.succeed(result)
      : classification.start(commandId).pipe(Effect.as(result));

  const confirm: SteeringResolution["Service"]["confirm"] = Effect.fn("SteeringResolution.confirm")(
    function* (input) {
      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const command = yield* permitted(input);
            // Sol R5-1 (Fable 00:44 UTC): a withdrawn Send is never confirmed, so never sent again.
            if (command.withdrawn_at !== null) return yield* refuse(input.commandId, "wrong_state");
            if (command.delivery_state !== "needs_confirmation") {
              if (command.confirmed_at !== null) return { alreadyDone: true };
              return yield* refuse(input.commandId, "wrong_state");
            }
            const current = yield* coordinator.currentIntentRevision(
              FactoryRequestId.make(command.request_id),
            );
            // A confirmation covers only the change the actor was shown; it stays pending otherwise.
            if (current !== input.seenIntentRevision) {
              return yield* refuse(input.commandId, "revision_moved");
            }
            const now = DateTime.formatIso(yield* DateTime.now);
            // The author has now seen the revision: the Send is judged afresh against it, and a
            // material verdict advances from it as a new change.
            yield* sql`
              UPDATE factory_steering_commands
              SET delivery_state = 'received', expected_intent_revision = ${current},
                  current_intent_revision = NULL, confirmed_by = ${input.actor},
                  confirmed_at = ${now}
              WHERE command_id = ${input.commandId}
            `;
            yield* recordTransition(sql, input.commandId, "confirm", input.actor);
            const released = yield* sql<HoldRow>`
              SELECT hold_id, step_id FROM factory_steering_holds
              WHERE command_id = ${input.commandId} AND state = 'released'
                AND classification = 'immaterial'
              ORDER BY hold_id
            `;
            yield* sql`
              UPDATE factory_steering_holds
              SET state = 'held', classification = 'pending', classified_at = NULL
              WHERE command_id = ${input.commandId}
                AND ((state = 'held' AND classification = 'material')
                  OR (state = 'released' AND classification = 'immaterial'))
            `;
            yield* appendEvent({
              ...eventBase(command, command.step_id),
              payload: {
                type: "steer.confirmed",
                commandId: input.commandId,
                intentRevision: current,
              },
            });
            yield* Effect.forEach(released, (hold) =>
              appendEvent({
                ...eventBase(command, hold.step_id),
                payload: {
                  type: "hold.reopened",
                  holdId: SteeringHoldId.make(hold.hold_id),
                  commandId: input.commandId,
                  intentRevision: current,
                },
              }),
            );
            return { alreadyDone: false };
          }),
        )
        .pipe(Effect.catchTags({ SqlError: storeError("confirm") }));
      return yield* thenClassify(input.commandId)(result);
    },
  );

  const withdraw: SteeringResolution["Service"]["withdraw"] = Effect.fn(
    "SteeringResolution.withdraw",
  )(function* (input) {
    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const command = yield* permitted(input);
          if (command.delivery_state === "withdrawn" || command.withdrawn_at !== null) {
            return { alreadyDone: true, later: [] };
          }
          // Already delivered, it reads delivered (R3-4), any pending confirmation or re-route
          // cancelled (R5-1); a failed adapter_error hand-off stays Blocked (item 4). Its holds are
          // withdrawn either way, so nothing is published, and the withdrawal is recorded.
          if (["applied", "verified", "undeliverable"].includes(command.delivery_state)) {
            return yield* refuse(input.commandId, "wrong_state");
          }
          const now = DateTime.formatIso(yield* DateTime.now);
          const held = yield* sql<HoldRow>`
              SELECT hold_id, step_id FROM factory_steering_holds
              WHERE command_id = ${input.commandId} AND state = 'held' ORDER BY hold_id
            `;
          yield* sql`
              UPDATE factory_steering_holds SET state = 'withdrawn'
              WHERE command_id = ${input.commandId} AND state = 'held'
            `;
          const [after] = yield* sql<{ readonly delivery_state: string }>`
              UPDATE factory_steering_commands
              SET delivery_state = CASE
                    WHEN delivered_at IS NULL AND delivery_state = 'blocked'
                      AND blocked_reason = 'adapter_error' AND delivery_id IS NOT NULL
                      THEN delivery_state
                    WHEN delivered_at IS NULL THEN 'withdrawn'
                    WHEN delivery_state IN ('needs_confirmation', 'received', 'routed', 'blocked')
                      THEN 'delivered'
                    ELSE delivery_state END,
                  blocked_reason = CASE
                    WHEN delivered_at IS NOT NULL AND delivery_state = 'blocked' THEN NULL
                    ELSE blocked_reason END,
                  reroute_owed = CASE WHEN delivered_at IS NULL THEN reroute_owed ELSE NULL END,
                  withdrawn_by = ${input.actor}, withdrawn_at = ${now}
              WHERE command_id = ${input.commandId}
              RETURNING delivery_state
            `;
          // As SteeringRpc reads it: withdrawn, yet not in the withdrawn state.
          const tooLate = after !== undefined && after.delivery_state !== "withdrawn";
          // Sol R1 B1: if the original steer was withdrawn unread, fail any pending revision
          // follow-up bound to it so it cannot be accepted after withdrawal.
          if (after?.delivery_state === "withdrawn") {
            yield* sql`
              UPDATE factory_steering_revision_followups
              SET state = 'failed', failed_at = ${now}, failure = 'withdrawn'
              WHERE command_id = ${input.commandId} AND state = 'sent'
            `;
          }
          yield* recordTransition(sql, input.commandId, "withdraw", input.actor);
          yield* Effect.forEach(held, (hold) =>
            appendEvent({
              ...eventBase(command, hold.step_id),
              payload: {
                type: "hold.withdrawn",
                holdId: SteeringHoldId.make(hold.hold_id),
                commandId: input.commandId,
              },
            }),
          );
          yield* appendEvent({
            ...eventBase(command, command.step_id),
            payload: {
              type: "steer.withdrawn",
              commandId: input.commandId,
              ...(tooLate ? { tooLate: true } : {}),
            },
            // Only item 4's failed hand-off stays Blocked once withdrawn.
            ...(after?.delivery_state === "blocked" ? { handOffUnknown: true } : {}),
          });
          // A withdrawn earlier receipt no longer orders later material verdicts: let them apply.
          const later = yield* sql<{ readonly command_id: string }>`
            SELECT c.command_id FROM factory_steering_commands c
            WHERE c.request_id = ${command.request_id}
              AND c.receipt_order > (
                SELECT receipt_order FROM factory_steering_commands
                WHERE command_id = ${input.commandId}
              )
              AND EXISTS (
                SELECT 1 FROM factory_steering_holds h
                WHERE h.command_id = c.command_id AND h.state = 'held'
                  AND h.classification = 'pending'
              )
            ORDER BY c.receipt_order
          `;
          return { alreadyDone: false, later: later.map((row) => row.command_id) };
        }),
      )
      .pipe(Effect.catchTags({ SqlError: storeError("withdraw") }));
    yield* Effect.forEach(result.later, (id) => classification.start(CommandId.make(id)), {
      discard: true,
    });
    return { alreadyDone: result.alreadyDone };
  });

  const clarify: SteeringResolution["Service"]["clarify"] = Effect.fn("SteeringResolution.clarify")(
    function* (input) {
      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const command = yield* permitted(input);
            const ambiguous = yield* sql<HoldRow>`
              SELECT hold_id, step_id FROM factory_steering_holds
              WHERE command_id = ${input.commandId} AND state = 'held'
                AND classification = 'ambiguous'
            `;
            if (ambiguous.length === 0) {
              const [latest] = yield* sql<{
                readonly classification: string;
                readonly cause: string;
              }>`
                SELECT classification, cause FROM factory_steering_classifications
                WHERE command_id = ${input.commandId} ORDER BY attempt DESC LIMIT 1
              `;
              if (latest?.cause === "author" && latest.classification === input.classification) {
                return { alreadyDone: true };
              }
              return yield* refuse(input.commandId, "wrong_state");
            }
            const current = yield* coordinator.currentIntentRevision(
              FactoryRequestId.make(command.request_id),
            );
            // A material clarification still goes through the revision compare-and-set.
            if (
              input.classification === "immaterial" &&
              command.expected_intent_revision !== current
            ) {
              return yield* refuse(input.commandId, "revision_moved");
            }
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* sql`
              INSERT INTO factory_steering_classifications (
                command_id, attempt, evaluated_revision, classification, cause, confidence,
                affected_step_ids_json, constraints_json, model, prompt_template, classified_at
              )
              SELECT
                ${input.commandId},
                (SELECT COALESCE(MAX(attempt), 0) + 1 FROM factory_steering_classifications
                 WHERE command_id = ${input.commandId}),
                ${current}, ${input.classification}, 'author', 1,
                ${encodeStepIdsJson([FactoryStepId.make(command.step_id)])}, '[]', NULL, NULL,
                ${now}
            `;
            yield* sql`
              UPDATE factory_steering_holds
              SET classification = 'pending', classified_at = NULL
              WHERE command_id = ${input.commandId} AND state = 'held'
                AND classification = 'ambiguous'
            `;
            yield* recordTransition(sql, input.commandId, "clarify", input.actor);
            return { alreadyDone: false };
          }),
        )
        .pipe(Effect.catchTags({ SqlError: storeError("clarify") }));
      return yield* thenClassify(input.commandId)(result);
    },
  );

  const escalateDue: SteeringResolution["Service"]["escalateDue"] = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const authorCutoff = DateTime.formatIso(DateTime.subtractDuration(now, deadlines.author));
    const ownerCutoff = DateTime.formatIso(DateTime.subtractDuration(now, deadlines.owner));
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const due = yield* sql<{
          readonly hold_id: string;
          readonly command_id: string;
          readonly request_id: string;
          readonly step_id: string;
          readonly target_attempt_id: string | null;
          readonly escalation_level: string | null;
          readonly level: "author" | "owner";
          readonly author: string;
        }>`
            SELECT h.hold_id, h.command_id, h.request_id, h.step_id, c.target_attempt_id,
                   h.escalation_level, c.author,
                   CASE WHEN h.created_at <= ${ownerCutoff} THEN 'owner' ELSE 'author' END AS level
            FROM factory_steering_holds h
            JOIN factory_steering_commands c ON c.command_id = h.command_id
            WHERE h.state = 'held' AND (
              (h.created_at <= ${ownerCutoff} AND COALESCE(h.escalation_level, '') <> 'owner')
              OR (h.created_at <= ${authorCutoff} AND h.escalation_level IS NULL)
            )
            ORDER BY h.created_at, h.hold_id
          `;
        // A settled request's holds wait, still held, and escalate again once it is reopened.
        const live = yield* Effect.filter(due, (hold) =>
          Effect.map(isRequestSettled(sql, hold.request_id), (settled) => !settled),
        );
        yield* Effect.forEach(live, (hold) =>
          Effect.gen(function* () {
            // A late sweep still tells the author before the owner.
            const levels: ReadonlyArray<"author" | "owner"> =
              hold.escalation_level === null && hold.level === "owner"
                ? ["author", "owner"]
                : [hold.level];
            const requestId = FactoryRequestId.make(hold.request_id);
            yield* Effect.forEach(levels, (level) =>
              Effect.gen(function* () {
                // Fable 19:53 UTC: the principal it is addressed to now, written with the event.
                // Fable 19:59 UTC: nobody to receive it still fires, with null and the reason.
                const recipient =
                  level === "author"
                    ? Option.getOrNull(decodeAuthor(hold.author))
                    : yield* coordinator.projectOwner(requestId);
                const missing =
                  recipient !== null ? null : level === "author" ? "no_author" : "no_project_owner";
                yield* sql`
                  UPDATE factory_steering_holds
                  SET escalation_level = ${level}, escalation_recipient = ${recipient},
                      escalation_recipient_missing = ${missing}
                  WHERE hold_id = ${hold.hold_id}
                `;
                yield* appendEvent({
                  requestId,
                  stepId: FactoryStepId.make(hold.step_id),
                  attemptId:
                    hold.target_attempt_id === null
                      ? null
                      : FactoryAttemptId.make(hold.target_attempt_id),
                  payload: {
                    type: "hold.escalated",
                    holdId: SteeringHoldId.make(hold.hold_id),
                    commandId: CommandId.make(hold.command_id),
                    level,
                    recipient,
                    ...(missing === null ? {} : { recipientMissingReason: missing }),
                  },
                });
              }),
            );
          }),
        );
        return live.length;
      }),
    );
  }).pipe(
    Effect.catchTags({ SqlError: storeError("escalateDue") }),
    Effect.withSpan("SteeringResolution.escalateDue"),
  );

  return SteeringResolution.of({ confirm, withdraw, clarify, escalateDue });
});

export const layerWith = (deadlines: EscalationDeadlines) =>
  Layer.effect(SteeringResolution, makeWith(deadlines));

/** Deadlines from the environment; the server does not start with an invalid pair. */
export const layer = Layer.effect(
  SteeringResolution,
  Effect.flatMap(escalationDeadlinesConfig, makeWith),
);
