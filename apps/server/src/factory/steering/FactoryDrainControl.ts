import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * B1-18, the rollback control (plan 5, Rollback). `drain`: no new factory request starts, and
 * active runs go on. `freeze`: drain, and no new work starts inside active runs either. Receipts,
 * holds, classification, acknowledgments of hand-offs already made, effect reconciliation, hold
 * escalation and Stop keep working in every mode.
 */
export const FactoryControlMode = Schema.Literals(["open", "drain", "freeze"]);
export type FactoryControlMode = typeof FactoryControlMode.Type;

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
     * current mode is a no-op. The caller has already resolved `role` for `setBy`.
     */
    readonly set: (input: {
      readonly mode: FactoryControlMode;
      readonly setBy: string;
      readonly role: FactoryControlRole;
      readonly reason: string;
    }) => Effect.Effect<
      { readonly changed: boolean },
      FactoryDrainControlRefused | FactoryDrainControlError
    >;
    /** Only `open` lets a new factory request start. */
    readonly admitsNewRequest: Effect.Effect<boolean, FactoryDrainControlError>;
    /** `freeze` stops new turns and new effect claims inside active runs. */
    readonly admitsNewWork: Effect.Effect<boolean, FactoryDrainControlError>;
  }
>()("t3/factory/steering/FactoryDrainControl") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const storeError = (cause: unknown) => new FactoryDrainControlError({ cause });

  const mode: FactoryDrainControl["Service"]["mode"] = sql<{ readonly mode: FactoryControlMode }>`
    SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1
  `.pipe(
    Effect.map(([row]) => row?.mode ?? "open"),
    Effect.mapError(storeError),
    Effect.withSpan("FactoryDrainControl.mode"),
  );

  const set: FactoryDrainControl["Service"]["set"] = Effect.fn("FactoryDrainControl.set")(
    function* (input) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const previous = yield* mode;
          if (previous === input.mode) return { changed: false };
          if (strictness[input.mode] < strictness[previous] && input.role !== "owner") {
            return yield* new FactoryDrainControlRefused({
              mode: input.mode,
              reason: "loosen_needs_owner",
            });
          }
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO factory_steering_control_changes (
              mode, previous_mode, set_by, role, set_at, reason
            ) VALUES (
              ${input.mode}, ${previous}, ${input.setBy}, ${input.role}, ${now}, ${input.reason}
            )
          `;
          return { changed: true };
        }),
      );
    },
    Effect.catchTags({ SqlError: (cause) => Effect.fail(storeError(cause)) }),
  );

  return FactoryDrainControl.of({
    mode,
    set,
    admitsNewRequest: Effect.map(mode, (current) => current === "open"),
    admitsNewWork: Effect.map(mode, (current) => current !== "freeze"),
  });
});

export const layer = Layer.effect(FactoryDrainControl, make);
