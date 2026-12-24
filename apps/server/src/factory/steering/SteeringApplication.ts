import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type {
  SteeringBlindSource as BlindSource,
  SteeringNotAppliedCause,
} from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { isReadOnlyAction, type SteeringActionKind } from "./readOnlyActions.ts";
import * as SteeringConstraintChecker from "./SteeringConstraintChecker.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";

export class SteeringApplicationStoreError extends Schema.TaggedError<SteeringApplicationStoreError>()(
  "SteeringApplicationStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Steering application store failed.";
  }
}

type ApplicationError =
  | SteeringApplicationStoreError
  | SteeringCoordinatorPort.SteeringCoordinatorError;

/** One action of a routed attempt, with what it cited and touched. */
export interface SteeringObservedAction extends SteeringActionKind {
  readonly attemptId: FactoryAttemptId;
  readonly actionId: string;
  /** When the action started, on the coordinator clock; it orders the action against delivery. */
  readonly startedAtMs: number;
  /** The agent's own messages that named a command, each with the revisions it named. */
  readonly citations: ReadonlyArray<{
    readonly commandId: CommandId;
    readonly revisions: ReadonlyArray<number>;
    /** When the citing message started; a citation counts only after its delivery. */
    readonly citedAtMs: number;
  }>;
  readonly touchedPaths: ReadonlyArray<string>;
}

export type SteeringActionEffect =
  | { readonly _tag: "ReadOnlySkipped" }
  /** The command is not bound yet, or its bound revision has not reached the agent. */
  | { readonly _tag: "Speculative" }
  | { readonly _tag: "Applied" }
  | { readonly _tag: "NotApplied"; readonly cause: SteeringNotAppliedCause };

/**
 * B1-17, plan 3.4 with Fable's Q4 ruling: Applied is decided once per hand-off, by the first
 * action after delivery that is not read-only. No later action upgrades a verdict. Verified is a
 * separate, later fact that Applied never implies.
 */
/** Why the scan was blind: before its first run, a pruned event log, or a deleted thread. */
export type SteeringBlindSource = Exclude<BlindSource, "unclassified">;

export class SteeringApplication extends Context.Service<
  SteeringApplication,
  {
    /**
     * Only actions the coordinator accepted as current (plan 3.1 N2). One stored late, such as
     * old-turn output after a B1-14 continuation, is never passed in, so it changes nothing.
     */
    readonly observeAction: (
      action: SteeringObservedAction,
      /** The queued turn close deciding it, whose recorded bindings it uses. */
      closingTurnEpoch?: number,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly commandId: CommandId; readonly effect: SteeringActionEffect }>,
      ApplicationError
    >;
    /**
     * The turn or attempt ended: every hand-off delivered to it by then with no deciding action is
     * ignored, or "not determined" when it was never bound (Fable, 22:50 UTC). A hand-off
     * delivered later belongs to a later turn and stays open.
     */
    readonly closeWindow: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly closedAtMs: number;
      /** The queued turn close, whose recorded bindings it uses. */
      readonly turnEpoch?: number;
    }) => Effect.Effect<number, ApplicationError>;
    /**
     * Fable Q4, 20:45 UTC: the action scan was blind for a period, so open hand-offs it could have
     * decided get "not determined", never Ignored. Null request: every request was blind.
     */
    readonly markUndetermined: (input: {
      readonly requestId: FactoryRequestId | null;
      readonly throughMs: number;
      /** Recorded on each verdict it decides, so each source is counted apart (Fable, 21:21). */
      readonly source: SteeringBlindSource;
    }) => Effect.Effect<number, ApplicationError>;
    /** The bound revision of a material command reached the agent; from now on it can decide. */
    /**
     * The turn ended: records which hand-offs delivered to it by then are unbound now, so a binding
     * that arrives before the scan decides the turn changes nothing (Fable, 22:50 UTC condition 4).
     * Runs in the transaction that ends the turn.
     */
    readonly recordUnboundAtClose: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
      readonly closedAtMs: number;
    }) => Effect.Effect<void, ApplicationError>;
    readonly recordRevisionDelivered: (input: {
      readonly commandId: CommandId;
      readonly intentRevision: FactoryIntentRevision;
    }) => Effect.Effect<{ readonly recorded: boolean }, ApplicationError>;
    readonly recordVerification: (input: {
      readonly commandId: CommandId;
      readonly deliveryId: string;
      readonly checkRef: string;
      readonly passed: boolean;
    }) => Effect.Effect<{ readonly recorded: boolean }, ApplicationError>;
  }
>()("t3/factory/steering/SteeringApplication") {}

/** The bound revision reached the agent at `atMs`; a repeat keeps the first arrival time. */
export const markRevisionDelivered = (
  sql: SqlClient.SqlClient,
  commandId: string,
  intentRevision: number,
  atMs: number,
): Effect.Effect<boolean, SqlError.SqlError> =>
  sql`
    UPDATE factory_steering_commands
    SET revision_delivered = ${intentRevision}, revision_delivered_ms = ${atMs}
    WHERE command_id = ${commandId}
      AND (revision_delivered IS NULL OR revision_delivered <> ${intentRevision})
      AND EXISTS (
        SELECT 1 FROM factory_steering_revisions
        WHERE command_id = ${commandId} AND intent_revision = ${intentRevision}
      )
    RETURNING command_id
  `.pipe(Effect.map((rows) => rows.length > 0));

interface CandidateRow {
  readonly command_id: string;
  readonly request_id: string;
  readonly step_id: string;
  readonly target_attempt_id: string;
  readonly delivery_id: string;
  readonly delivered_at: string;
  readonly revision_delivered: number | null;
  readonly revision_delivered_ms: number | null;
}

type Binding =
  | { readonly kind: "material"; readonly revision: number; readonly constraints: string[] }
  | { readonly kind: "immaterial"; readonly constraints: string[] };

const decodeStringsJson = Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const checker = yield* SteeringConstraintChecker.SteeringConstraintChecker;
  const appendEvent = yield* makeAppendSteeringEvent;

  const store = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, Exclude<E, SqlError.SqlError> | SteeringApplicationStoreError, R> =>
    effect.pipe(
      Effect.mapError((error) =>
        SqlError.isSqlError(error)
          ? new SteeringApplicationStoreError({ cause: error })
          : (error as Exclude<E, SqlError.SqlError>),
      ),
    );

  // Hand-offs to the attempt that reached the agent and still await their verdict.
  const candidates = (attemptId: string) => sql<CandidateRow>`
    SELECT c.command_id, c.request_id, c.step_id, c.target_attempt_id, c.delivery_id,
           c.delivered_at, c.revision_delivered, c.revision_delivered_ms
    FROM factory_steering_commands c
    LEFT JOIN factory_steering_applications a
      ON a.command_id = c.command_id AND a.delivery_id = c.delivery_id
    WHERE c.target_attempt_id = ${attemptId} AND c.delivery_state = 'delivered'
      AND c.delivered_at IS NOT NULL AND c.delivery_id IS NOT NULL
      AND (a.state IS NULL OR a.state = 'open')
    ORDER BY c.receipt_order
  `;

  // A material command binds through its revision; an immaterial one through its latest verdict,
  // unless a hold reopened for re-classification since (Fable Q1).
  const bindingOf = Effect.fn("SteeringApplication.bindingOf")(function* (commandId: string) {
    const [revision] = yield* sql<{
      readonly intent_revision: number;
      readonly constraints_json: string;
    }>`
      SELECT intent_revision, constraints_json FROM factory_steering_revisions
      WHERE command_id = ${commandId}
    `;
    if (revision !== undefined) {
      return {
        kind: "material",
        revision: revision.intent_revision,
        constraints: [...decodeStringsJson(revision.constraints_json)],
      } satisfies Binding;
    }
    const [latest] = yield* sql<{
      readonly classification: string;
      readonly constraints_json: string;
    }>`
      SELECT classification, constraints_json FROM factory_steering_classifications
      WHERE command_id = ${commandId} ORDER BY attempt DESC LIMIT 1
    `;
    if (latest?.classification !== "immaterial") return null;
    const reopened = yield* sql`
      SELECT 1 AS held FROM factory_steering_holds
      WHERE command_id = ${commandId} AND state = 'held' LIMIT 1
    `;
    if (reopened.length > 0) return null;
    return {
      kind: "immaterial",
      constraints: [...decodeStringsJson(latest.constraints_json)],
    } satisfies Binding;
  });

  // As it stood when the hand-off's turn ended: unbound then stays unbound for its verdict.
  const bindingAtClose = Effect.fn("SteeringApplication.bindingAtClose")(function* (
    row: CandidateRow,
    turnEpoch: number | undefined,
  ) {
    const unbound =
      turnEpoch === undefined
        ? []
        : yield* sql`
            SELECT 1 AS unbound FROM factory_steering_unbound_at_close
            WHERE attempt_id = ${row.target_attempt_id} AND turn_epoch = ${turnEpoch}
              AND command_id = ${row.command_id} AND delivery_id = ${row.delivery_id}
          `;
    return unbound.length > 0 ? null : yield* bindingOf(row.command_id);
  });

  // The queued close that will decide the hand-off (the first in commit order whose turn ended
  // after it was delivered) found it unbound: that close decides it as unclassified.
  const awaitsUnboundClose = (row: CandidateRow) =>
    sql<{ readonly unbound: number }>`
      SELECT EXISTS (
        SELECT 1 FROM factory_steering_unbound_at_close u
        WHERE u.attempt_id = w.attempt_id AND u.turn_epoch = w.turn_epoch
          AND u.command_id = ${row.command_id} AND u.delivery_id = ${row.delivery_id}
      ) AS unbound
      FROM factory_steering_window_closes w
      WHERE w.attempt_id = ${row.target_attempt_id} AND w.done = 0
        AND w.closed_at_ms >= ${Date.parse(row.delivered_at)}
      ORDER BY w.after_sequence
      LIMIT 1
    `.pipe(Effect.map(([deciding]) => deciding?.unbound === 1));

  const eventFor = (row: CandidateRow) => ({
    requestId: FactoryRequestId.make(row.request_id),
    stepId: FactoryStepId.make(row.step_id),
    attemptId: FactoryAttemptId.make(row.target_attempt_id),
  });

  const openRow = Effect.fn("SteeringApplication.openRow")(function* (row: CandidateRow) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO factory_steering_applications (
        command_id, delivery_id, attempt_id, state, opened_at
      ) VALUES (${row.command_id}, ${row.delivery_id}, ${row.target_attempt_id}, 'open', ${now})
      ON CONFLICT (command_id, delivery_id) DO NOTHING
    `;
  });

  // Decides the hand-off once; false when it was already decided.
  const decide = Effect.fn("SteeringApplication.decide")(function* (
    row: CandidateRow,
    verdict:
      | {
          readonly applied: true;
          readonly intentRevision: number | null;
          readonly actionId: string;
        }
      | {
          readonly applied: false;
          readonly cause: SteeringNotAppliedCause;
          readonly blindSource?: BlindSource;
        },
    actionId: string | null,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const blindSource = verdict.applied ? undefined : verdict.blindSource;
    const [decided] = yield* sql<{ readonly read_only_skipped: number }>`
      UPDATE factory_steering_applications
      SET state = 'decided', verdict = ${verdict.applied ? "applied" : "not_applied"},
          cause = ${verdict.applied ? null : verdict.cause}, blind_source = ${blindSource ?? null},
          deciding_action_id = ${actionId},
          intent_revision = ${verdict.applied ? verdict.intentRevision : null}, decided_at = ${now}
      WHERE command_id = ${row.command_id} AND delivery_id = ${row.delivery_id}
        AND state = 'open'
      RETURNING read_only_skipped
    `;
    if (decided === undefined) return false;
    const commandId = CommandId.make(row.command_id);
    if (!verdict.applied) {
      yield* appendEvent({
        ...eventFor(row),
        payload: {
          type: "steer.not_applied",
          commandId,
          deliveryId: row.delivery_id,
          cause: verdict.cause,
          ...(blindSource === undefined ? {} : { blindSource }),
          actionId,
          readOnlySkipped: decided.read_only_skipped,
        },
      });
      return true;
    }
    yield* sql`
      UPDATE factory_steering_commands SET delivery_state = 'applied'
      WHERE command_id = ${row.command_id} AND delivery_id = ${row.delivery_id}
        AND delivery_state = 'delivered'
    `;
    yield* appendEvent({
      ...eventFor(row),
      payload: {
        type: "steer.applied",
        commandId,
        deliveryState: "applied",
        deliveryId: row.delivery_id,
        actionId: verdict.actionId,
        intentRevision:
          verdict.intentRevision === null
            ? null
            : FactoryIntentRevision.make(verdict.intentRevision),
        readOnlySkipped: decided.read_only_skipped,
      },
    });
    return true;
  });

  const verdictFor = (row: CandidateRow, binding: Binding, action: SteeringObservedAction) => {
    const contradicted = binding.constraints.some(
      (constraint) =>
        checker.check({ constraint, touchedPaths: action.touchedPaths }) === "violated",
    );
    if (contradicted) return { applied: false, cause: "contradicted" } as const;
    // Named by the agent after the correction reached it, and before this action began.
    const cited = action.citations.filter(
      (citation) =>
        citation.commandId === row.command_id &&
        citation.citedAtMs >= Date.parse(row.delivered_at) &&
        citation.citedAtMs <= action.startedAtMs,
    );
    if (cited.length === 0) return { applied: false, cause: "ignored" } as const;
    if (
      binding.kind === "material" &&
      !cited.some(
        (citation) =>
          citation.revisions.includes(binding.revision) &&
          citation.citedAtMs >= (row.revision_delivered_ms ?? Number.POSITIVE_INFINITY),
      )
    ) {
      return { applied: false, cause: "speculative" } as const;
    }
    return {
      applied: true,
      intentRevision: binding.kind === "material" ? binding.revision : null,
      actionId: action.actionId,
    } as const;
  };

  // Bound, and for a material command the action began after its revision reached the agent.
  const decidable = (
    row: CandidateRow,
    binding: Binding | null,
    startedAtMs: number,
  ): binding is Binding =>
    binding !== null &&
    (binding.kind === "immaterial" ||
      (row.revision_delivered === binding.revision &&
        row.revision_delivered_ms !== null &&
        startedAtMs >= row.revision_delivered_ms));

  const observeAction: SteeringApplication["Service"]["observeAction"] = Effect.fn(
    "SteeringApplication.observeAction",
  )(function* (action, closingTurnEpoch) {
    return yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const results: Array<{ commandId: CommandId; effect: SteeringActionEffect }> = [];
          for (const row of yield* candidates(action.attemptId)) {
            // An action that began before the correction reached the agent is not a response.
            if (action.startedAtMs < Date.parse(row.delivered_at)) continue;
            const counted = yield* sql`
              INSERT INTO factory_steering_application_actions (command_id, delivery_id, action_id)
              VALUES (${row.command_id}, ${row.delivery_id}, ${action.actionId})
              ON CONFLICT DO NOTHING
              RETURNING action_id
            `;
            if (counted.length === 0) continue;
            yield* openRow(row);
            const commandId = CommandId.make(row.command_id);
            if (isReadOnlyAction(action)) {
              yield* sql`
                UPDATE factory_steering_applications
                SET read_only_skipped = read_only_skipped + 1
                WHERE command_id = ${row.command_id} AND delivery_id = ${row.delivery_id}
              `;
              results.push({ commandId, effect: { _tag: "ReadOnlySkipped" } });
              continue;
            }
            const binding = yield* bindingAtClose(row, closingTurnEpoch);
            if (!decidable(row, binding, action.startedAtMs)) {
              yield* sql`
                UPDATE factory_steering_applications
                SET speculative_actions = speculative_actions + 1
                WHERE command_id = ${row.command_id} AND delivery_id = ${row.delivery_id}
              `;
              results.push({ commandId, effect: { _tag: "Speculative" } });
              continue;
            }
            const verdict = verdictFor(row, binding, action);
            if (!(yield* decide(row, verdict, action.actionId))) continue;
            results.push({
              commandId,
              effect: verdict.applied
                ? { _tag: "Applied" }
                : { _tag: "NotApplied", cause: verdict.cause },
            });
          }
          return results;
        }),
      ),
    );
  });

  const closeWindow: SteeringApplication["Service"]["closeWindow"] = Effect.fn(
    "SteeringApplication.closeWindow",
  )(function* ({ attemptId, closedAtMs, turnEpoch }) {
    return yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          let count = 0;
          for (const row of yield* candidates(attemptId)) {
            if (Date.parse(row.delivered_at) > closedAtMs) continue;
            yield* openRow(row);
            // Kept on the row whatever the verdict (Fable, 22:50 UTC condition 2).
            yield* sql`
              UPDATE factory_steering_applications
              SET citation_seen = EXISTS (
                SELECT 1 FROM factory_steering_citations
                WHERE command_id = ${row.command_id} AND attempt_id = ${row.target_attempt_id}
                  AND cited_at_ms BETWEEN ${Date.parse(row.delivered_at)} AND ${closedAtMs}
              )
              WHERE command_id = ${row.command_id} AND delivery_id = ${row.delivery_id}
                AND state = 'open'
            `;
            // Never bound, so nothing it did can be judged against it: not "ignored", even when
            // it acted or named the correction (Fable, 22:50 UTC). Bound to a revision that never
            // reached the agent: not "ignored" either (Fable, 05:14 UTC).
            const binding = yield* bindingAtClose(row, turnEpoch);
            const verdict =
              binding === null
                ? ({
                    applied: false,
                    cause: "not_determined",
                    blindSource: "unclassified",
                  } as const)
                : binding.kind === "material" &&
                    !(
                      row.revision_delivered === binding.revision &&
                      row.revision_delivered_ms !== null &&
                      row.revision_delivered_ms <= closedAtMs
                    )
                  ? ({ applied: false, cause: "revision_not_delivered" } as const)
                  : ({ applied: false, cause: "ignored" } as const);
            if (yield* decide(row, verdict, null)) count += 1;
          }
          return count;
        }),
      ),
    );
  });

  const markUndetermined: SteeringApplication["Service"]["markUndetermined"] = Effect.fn(
    "SteeringApplication.markUndetermined",
  )(function* ({ requestId, throughMs, source }) {
    return yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const attempts = yield* sql<{ readonly target_attempt_id: string }>`
            SELECT DISTINCT target_attempt_id FROM factory_steering_commands
            WHERE delivery_state = 'delivered' AND target_attempt_id IS NOT NULL
              AND (${requestId} IS NULL OR request_id = ${requestId})
          `;
          let count = 0;
          for (const attempt of attempts) {
            for (const row of yield* candidates(attempt.target_attempt_id)) {
              // Delivered after the blind period: the scan sees all of its window.
              if (Date.parse(row.delivered_at) > throughMs) continue;
              // Never bound when its turn ended: its queued close says so, whatever the scan saw.
              if (yield* awaitsUnboundClose(row)) continue;
              // Not bound yet, or a material revision that had not reached the agent by then: no
              // action in the period could decide it, so its close says what it was (Sol K3).
              const binding = yield* bindingOf(row.command_id);
              if (
                binding === null ||
                (binding.kind === "material" &&
                  !(
                    row.revision_delivered === binding.revision &&
                    row.revision_delivered_ms !== null &&
                    row.revision_delivered_ms <= throughMs
                  ))
              ) {
                continue;
              }
              yield* openRow(row);
              const verdict = {
                applied: false,
                cause: "not_determined",
                blindSource: source,
              } as const;
              if (yield* decide(row, verdict, null)) count += 1;
            }
          }
          return count;
        }),
      ),
    );
  });

  const recordRevisionDelivered: SteeringApplication["Service"]["recordRevisionDelivered"] =
    Effect.fn("SteeringApplication.recordRevisionDelivered")(function* (input) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      return {
        recorded: yield* store(
          markRevisionDelivered(sql, input.commandId, input.intentRevision, nowMs),
        ),
      };
    });

  const recordVerification: SteeringApplication["Service"]["recordVerification"] = Effect.fn(
    "SteeringApplication.recordVerification",
  )(function* (input) {
    return yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          // The attempt the checked hand-off went to, from its verdict row or the live command.
          const [handOff] = yield* sql<{
            readonly request_id: string;
            readonly step_id: string;
            readonly attempt_id: string;
          }>`
            SELECT c.request_id, c.step_id, COALESCE(a.attempt_id, c.target_attempt_id) AS attempt_id
            FROM factory_steering_commands c
            LEFT JOIN factory_steering_applications a
              ON a.command_id = c.command_id AND a.delivery_id = ${input.deliveryId}
            WHERE c.command_id = ${input.commandId}
              AND (a.command_id IS NOT NULL
                OR (c.delivery_id = ${input.deliveryId} AND c.delivered_at IS NOT NULL))
              AND COALESCE(a.attempt_id, c.target_attempt_id) IS NOT NULL
          `;
          if (handOff === undefined) return { recorded: false };
          const now = DateTime.formatIso(yield* DateTime.now);
          const inserted = yield* sql`
            INSERT INTO factory_steering_verifications (
              command_id, delivery_id, check_ref, passed, recorded_at
            ) VALUES (
              ${input.commandId}, ${input.deliveryId}, ${input.checkRef}, ${input.passed ? 1 : 0},
              ${now}
            )
            ON CONFLICT (command_id, delivery_id, check_ref) DO NOTHING
            RETURNING check_ref
          `;
          if (inserted.length === 0) return { recorded: false };
          // Verified only follows Applied on the same hand-off; a passing check never implies it.
          if (input.passed) {
            yield* sql`
              UPDATE factory_steering_commands SET delivery_state = 'verified'
              WHERE command_id = ${input.commandId} AND delivery_id = ${input.deliveryId}
                AND delivery_state = 'applied'
            `;
          }
          yield* appendEvent({
            requestId: FactoryRequestId.make(handOff.request_id),
            stepId: FactoryStepId.make(handOff.step_id),
            attemptId: FactoryAttemptId.make(handOff.attempt_id),
            payload: {
              type: "steer.verified",
              commandId: input.commandId,
              deliveryId: input.deliveryId,
              checkRef: input.checkRef,
              passed: input.passed,
            },
          });
          return { recorded: true };
        }),
      ),
    );
  });

  const recordUnboundAtClose: SteeringApplication["Service"]["recordUnboundAtClose"] = Effect.fn(
    "SteeringApplication.recordUnboundAtClose",
  )(function* ({ attemptId, turnEpoch, closedAtMs }) {
    return yield* store(
      Effect.gen(function* () {
        for (const row of yield* candidates(attemptId)) {
          if (Date.parse(row.delivered_at) > closedAtMs) continue;
          if ((yield* bindingOf(row.command_id)) !== null) continue;
          yield* sql`
            INSERT INTO factory_steering_unbound_at_close (
              attempt_id, turn_epoch, command_id, delivery_id
            ) VALUES (${attemptId}, ${turnEpoch}, ${row.command_id}, ${row.delivery_id})
            ON CONFLICT DO NOTHING
          `;
        }
      }),
    );
  });

  return SteeringApplication.of({
    observeAction,
    closeWindow,
    markUndetermined,
    recordUnboundAtClose,
    recordRevisionDelivered,
    recordVerification,
  });
});

export const layer = Layer.effect(SteeringApplication, make);
