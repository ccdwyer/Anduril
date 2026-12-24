import { CommandId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryAttemptId } from "@t3tools/contracts/factory";
import { FactoryControlMode, type SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";

import { recordTransition } from "./SteeringAttribution.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";

/**
 * B1-18, the rollback control (plan 5, Rollback). `drain`: no new factory request starts, and
 * active runs go on. `freeze`: drain, and no new work starts inside active runs either. Receipts,
 * holds, classification, acknowledgments of hand-offs already made, effect reconciliation, hold
 * escalation and Stop keep working in every mode.
 */

/** Fable Q5 (b): tightening may come from the owner or the pilot lead; loosening only the owner. */
export type FactoryControlRole = "owner" | "lead";

const strictness: Record<FactoryControlMode, number> = { open: 0, drain: 1, freeze: 2 };

export class FactoryDrainControlRefused extends Schema.TaggedError<FactoryDrainControlRefused>()(
  "FactoryDrainControlRefused",
  { mode: FactoryControlMode, reason: Schema.Literal("loosen_needs_owner") },
) {
  override get message(): string {
    return `Only the project owner may loosen the factory control to ${this.mode}.`;
  }
}

export class FactoryDrainControlError extends Schema.TaggedError<FactoryDrainControlError>()(
  "FactoryDrainControlError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The factory drain control store failed.";
  }
}

export class FactoryDrainControl extends Context.Service<
  FactoryDrainControl,
  {
    readonly mode: Effect.Effect<FactoryControlMode, FactoryDrainControlError>;
    /**
     * Every change is kept with who made it, when, why and the mode before it. Setting the
     * current mode is a no-op. The caller has already resolved `role` for `setBy`. In the same
     * transaction, `control.changed` goes to every active request and every request told another
     * mode since the last lift.
     */
    readonly set: (input: {
      readonly mode: FactoryControlMode;
      readonly setBy: SteeringAuthorId;
      readonly role: FactoryControlRole;
      readonly reason: string;
    }) => Effect.Effect<
      { readonly changed: boolean; readonly previousMode: FactoryControlMode },
      FactoryDrainControlRefused | FactoryDrainControlError
    >;
    /**
     * The latest change out of freeze whose lift has not completed, when the mode now admits new
     * work; else null. A lift marks it done with `markLifted`.
     */
    readonly pendingLift: Effect.Effect<number | null, FactoryDrainControlError>;
    /**
     * Every change out of freeze up to `throughSeq` has had its lift completed. False, marking
     * nothing, when the factory is frozen again: the lift stays owed.
     */
    readonly markLifted: (throughSeq: number) => Effect.Effect<boolean, FactoryDrainControlError>;
    /** Only `open` lets a new factory request start. */
    readonly admitsNewRequest: Effect.Effect<boolean, FactoryDrainControlError>;
    /** `freeze` stops new turns and new effect claims inside active runs. */
    readonly admitsNewWork: Effect.Effect<boolean, FactoryDrainControlError>;
  }
>()("t3/factory/steering/FactoryDrainControl") {}

export const FACTORY_FROZEN =
  "The factory is frozen. A new turn can start once a global operator lifts the freeze, or the environment owner where project roles are off.";

export const FACTORY_DRAINING =
  "Factory draining. Existing requests can continue. New requests cannot start.";

/** Shown as is where the mode or another pause could not be read, so nothing starts. */
export const CONTROLS_UNREADABLE = "Could not verify Factory controls. Try again.";

/** The control mode in force; `open` until one is set. */
export const readControlMode = (sql: SqlClient.SqlClient) =>
  sql<{ readonly mode: string }>`
    SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1
  `.pipe(
    Effect.map(([row]): FactoryControlMode =>
      row === undefined
        ? "open"
        : row.mode === "open" || row.mode === "drain"
          ? row.mode
          : "freeze",
    ),
  );

/**
 * For work the server starts by itself: a workflow step, or a schedule. `reason` says why none may
 * start now. `teamReason` says it for a Team task, which a drain stops as well. Without Factory
 * both are always null and read nothing.
 */
export const makeStartHold = Effect.gen(function* () {
  const factoryOn = yield* Config.Boolean("T3CODE_FACTORY").pipe(
    Config.withDefault(false),
    Effect.orDie,
  );
  const sql = yield* SqlClient.SqlClient;
  const holdIn = (...held: readonly FactoryControlMode[]): Effect.Effect<string | null> =>
    factoryOn
      ? readControlMode(sql).pipe(
          Effect.map((mode) =>
            !held.includes(mode) ? null : mode === "freeze" ? FACTORY_FROZEN : FACTORY_DRAINING,
          ),
          Effect.catch((cause) =>
            Effect.as(
              Effect.logWarning("Started nothing: the factory freeze could not be read", { cause }),
              CONTROLS_UNREADABLE,
            ),
          ),
        )
      : Effect.succeed(null);
  return { factoryOn, reason: holdIn("freeze"), teamReason: holdIn("freeze", "drain") };
});

// Standalone execution stores can run without steering. Once installed, a missing
// or unreadable control table must fail closed.
export const readInstalledControlMode = Effect.fn("FactoryDrainControl.readInstalledControlMode")(
  function* (sql: SqlClient.SqlClient) {
    const [steering] = yield* sql`
      SELECT 1 FROM sqlite_master WHERE type='table'
        AND name IN ('factory_steering_sql_migrations','factory_steering_control_changes') LIMIT 1
    `;
    return steering ? yield* readControlMode(sql) : ("open" as const);
  },
);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const appendEvent = yield* makeAppendSteeringEvent;
  const constructedAudit = yield* Effect.serviceOption(AuditLogPort);
  const storeError = (cause: unknown) => new FactoryDrainControlError({ cause });

  const mode: FactoryDrainControl["Service"]["mode"] = readControlMode(sql).pipe(
    Effect.mapError(storeError),
    Effect.withSpan("FactoryDrainControl.mode"),
  );

  const set: FactoryDrainControl["Service"]["set"] = Effect.fn("FactoryDrainControl.set")(
    function* (input) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const previous = yield* mode;
          if (previous === input.mode) return { changed: false, previousMode: previous };
          if (strictness[input.mode] < strictness[previous] && input.role !== "owner") {
            return yield* new FactoryDrainControlRefused({
              mode: input.mode,
              reason: "loosen_needs_owner",
            });
          }
          const now = DateTime.formatIso(yield* DateTime.now);
          const [change] = yield* sql<{ readonly seq: number }>`
            INSERT INTO factory_steering_control_changes (
              mode, previous_mode, set_by, role, set_at, reason
            ) VALUES (
              ${input.mode}, ${previous}, ${input.setBy}, ${input.role}, ${now}, ${input.reason}
            )
            RETURNING seq
          `;
          // No seq would attribute the change to no row: fail, so the change rolls back too.
          if (change === undefined) {
            return yield* storeError(new Error("The control change returned no seq."));
          }
          // Q9: its principal and session, in the change's own transaction.
          yield* recordTransition(
            sql,
            CommandId.make(`control:${change.seq}`),
            "set_control",
            input.setBy,
          );
          // The audit row shares the transaction: a change it cannot record does not happen.
          const audit = Option.orElse(
            yield* Effect.serviceOption(AuditLogPort),
            () => constructedAudit,
          );
          if (Option.isSome(audit)) {
            const payload = [change.seq, previous, input.mode, input.role, now, input.reason];
            yield* audit.value
              .append({
                actorId: input.setBy,
                projectId: null,
                category: "command",
                entityId: "factory-control",
                summary: `Factory control ${previous} → ${input.mode}`,
                payloadSha256: sha256Hex(payload.join("\n")),
              })
              .pipe(Effect.mapError(storeError));
          }
          const told = new Map<string, FactoryAttemptId | null>();
          for (const active of yield* coordinator.activeRequests()) {
            told.set(active.requestId, active.attemptId);
          }
          const stale = yield* sql<{ readonly request_id: string }>`
            SELECT request_id FROM factory_steering_control_seen WHERE mode <> ${input.mode}
          `;
          for (const row of stale) if (!told.has(row.request_id)) told.set(row.request_id, null);
          for (const [requestId, attemptId] of told) {
            yield* appendEvent({
              requestId: FactoryRequestId.make(requestId),
              stepId: null,
              attemptId,
              payload: {
                type: "control.changed",
                mode: input.mode,
                previousMode: previous,
                setBy: input.setBy,
                reason: input.reason,
              },
            });
            yield* sql`
              INSERT INTO factory_steering_control_seen (request_id, mode)
              VALUES (${requestId}, ${input.mode})
              ON CONFLICT (request_id) DO UPDATE SET mode = excluded.mode
            `;
          }
          // Open is what a request shows when told nothing, so a lift leaves nothing to correct.
          if (input.mode === "open") yield* sql`DELETE FROM factory_steering_control_seen`;
          return { changed: true, previousMode: previous };
        }),
      );
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(storeError(cause)),
      SteeringCoordinatorError: (cause) => Effect.fail(storeError(cause)),
    }),
  );

  const pendingLift: FactoryDrainControl["Service"]["pendingLift"] = sql<{
    readonly seq: number | null;
  }>`
    SELECT MAX(seq) AS seq FROM factory_steering_control_changes
    WHERE previous_mode = 'freeze' AND mode <> 'freeze' AND lift_completed_at IS NULL
      AND COALESCE(
        (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1), 'open'
      ) IN ('open', 'drain')
  `.pipe(
    Effect.map(([row]) => row?.seq ?? null),
    Effect.mapError(storeError),
    Effect.withSpan("FactoryDrainControl.pendingLift"),
  );

  const markLifted: FactoryDrainControl["Service"]["markLifted"] = Effect.fn(
    "FactoryDrainControl.markLifted",
  )(function* (throughSeq) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const marked = yield* sql`
      UPDATE factory_steering_control_changes SET lift_completed_at = ${now}
      WHERE seq <= ${throughSeq} AND previous_mode = 'freeze' AND lift_completed_at IS NULL
        AND COALESCE(
          (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1), 'open'
        ) IN ('open', 'drain')
      RETURNING seq
    `.pipe(Effect.mapError(storeError));
    return marked.length > 0;
  });

  return FactoryDrainControl.of({
    mode,
    set,
    pendingLift,
    markLifted,
    admitsNewRequest: Effect.map(mode, (current) => current === "open"),
    admitsNewWork: Effect.map(mode, (current) => current !== "freeze"),
  });
});

export const layer = Layer.effect(FactoryDrainControl, make);
