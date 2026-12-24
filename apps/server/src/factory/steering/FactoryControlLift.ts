import type { FactoryRequestId } from "@t3tools/contracts/factory";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as OutboundDispatcher from "./OutboundDispatcher.ts";
import * as SteeringClassification from "./SteeringClassification.ts";
import * as SteeringRouting from "./SteeringRouting.ts";

export interface LiftReport {
  readonly sends: number;
  readonly continuations: number;
  readonly pendingVerdicts: number;
  readonly effectsDispatched: number;
}

/** What a lift still has held: Sends not yet routed, continuations not yet started. */
export interface LiftLeft {
  readonly sends: number;
  readonly continuations: number;
}

/**
 * Fable, 2026-12-07 06:08 UTC: a lift that failed is the effect's error; the rest are told apart.
 * Incomplete: a continuation did not start, or the factory was frozen again part way; it stays owed.
 */
export type LiftOutcome =
  | { readonly _tag: "NotOwed" }
  | { readonly _tag: "Completed"; readonly report: LiftReport }
  | { readonly _tag: "Incomplete"; readonly report: LiftReport; readonly left: LiftLeft };

type LiftError =
  | FactoryDrainControl.FactoryDrainControlError
  | SteeringRouting.RoutingError
  | SteeringClassification.ClassifyError
  | OutboundDispatcher.DispatchError
  | SqlError.SqlError;

/**
 * B1-18 (Fable Q5): after a lift, what freeze held goes again, each with a fresh check: Sends,
 * continuations, publication verdicts, then effects claimed again and dispatched. Marked done
 * only when nothing is left and the factory is not frozen again; an owed lift is retried.
 */
export class FactoryControlLift extends Context.Service<
  FactoryControlLift,
  {
    /** One lift at a time; NotOwed when none is owed, or while frozen. */
    readonly liftPending: Effect.Effect<LiftOutcome, LiftError>;
    /**
     * At startup: an owed lift, then continuation recovery unless the lift failed, then the
     * lift checked again so finished work is marked done.
     */
    readonly recoverAtStartup: Effect.Effect<LiftOutcome, LiftError>;
    /**
     * The worker: startup recovery, then an owed lift tried again every `LIFT_SWEEP`, the first
     * only once recovery is over (Sol confirm N1), and pending verdicts every `VERDICT_RETRY`.
     * Failures are logged; it never ends.
     */
    readonly recoverThenSweep: Effect.Effect<never>;
  }
>()("t3/factory/steering/FactoryControlLift") {}

/** How soon an owed lift from freeze is tried again (Fable 06:08 UTC, condition 2). */
const LIFT_SWEEP = "10 seconds";
/** A verdict a failure left pending, its publication held meanwhile; each try may call the model. */
const VERDICT_RETRY = "1 minute";

/** What the freeze still holds, factory-wide or for one request. */
export const liftLeft = Effect.fn("FactoryControlLift.liftLeft")(function* (
  sql: SqlClient.SqlClient,
  requestId: FactoryRequestId | null,
) {
  const [sends] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM factory_steering_commands
      WHERE delivery_state = 'received' AND target_attempt_id IS NOT NULL
        AND (${requestId} IS NULL OR request_id = ${requestId})
    `;
  const [continuations] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM factory_steering_turn_ends t
      -- One still waiting for its attempt's run to end is not the lift's to start (B1-14).
      WHERE (t.continuation = 'starting'
          OR (t.continuation = 'pending' AND t.attempt_ended_at IS NOT NULL))
        AND (${requestId} IS NULL OR EXISTS (
          SELECT 1 FROM factory_steering_commands c
          WHERE c.target_attempt_id = t.attempt_id AND c.request_id = ${requestId}
        ))
    `;
  return {
    sends: sends?.count ?? 0,
    continuations: continuations?.count ?? 0,
  } satisfies LiftLeft;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const control = yield* FactoryDrainControl.FactoryDrainControl;
  const routing = yield* SteeringRouting.SteeringRouting;
  const classification = yield* SteeringClassification.SteeringClassification;
  // Publication is not wired in B1 runtime: without a dispatcher no effect was ever kept.
  const dispatcher = yield* Effect.serviceOption(OutboundDispatcher.OutboundDispatcher);
  // The RPC, the sweep and startup may each start one; they run one after another.
  const lock = yield* Semaphore.make(1);

  const liftOnce = Effect.gen(function* () {
    const throughSeq = yield* control.pendingLift;
    if (throughSeq === null) return { _tag: "NotOwed" } as const;
    const report = { sends: 0, continuations: 0, pendingVerdicts: 0, effectsDispatched: 0 };
    const incomplete = Effect.map(liftLeft(sql, null), (left) => ({
      _tag: "Incomplete" as const,
      report,
      left,
    }));
    // A freeze and second lift between stages needs its own verdict pass before more work starts.
    const superseded = Effect.map(control.pendingLift, (pending) => pending !== throughSeq);
    // Fable 23:01 UTC (Sol R2-2): verdicts stored under freeze apply first, so the confirmation
    // rule runs before any continuation chooses the Sends it carries.
    report.pendingVerdicts = yield* classification.classifyPending;
    if (yield* superseded) return yield* incomplete;
    report.sends = yield* routing.releaseFrozen();
    if ((yield* superseded) || (yield* liftLeft(sql, null)).sends > 0) return yield* incomplete;
    report.continuations = yield* routing.resumeContinuations(throughSeq);
    if (yield* superseded) return yield* incomplete;
    if (Option.isSome(dispatcher)) {
      for (const released of yield* dispatcher.value.releaseFrozen()) {
        if (released.outcome._tag !== "Claimed") continue;
        yield* dispatcher.value.dispatch(released.effectKey);
        report.effectsDispatched += 1;
      }
    }
    // A continuation a failed start left behind keeps the lift owed. Checked with the mark, in one
    // transaction (Sol L2): a run that ends first left its continuation to this lift, still owed.
    const marked = yield* sql.withTransaction(
      Effect.gen(function* () {
        const left = yield* liftLeft(sql, null);
        if (left.sends > 0 || left.continuations > 0 || (yield* superseded)) return false;
        return yield* control.markLifted(throughSeq);
      }),
    );
    if (!marked) return yield* incomplete;
    return { _tag: "Completed", report } as const;
  });

  const liftPending: FactoryControlLift["Service"]["liftPending"] = lock
    .withPermits(1)(liftOnce)
    .pipe(Effect.withSpan("FactoryControlLift.liftPending"));

  const recoverAtStartup: FactoryControlLift["Service"]["recoverAtStartup"] = Effect.gen(
    function* () {
      // A failed lift fails here: no continuation starts ahead of the Sends it still holds.
      const initialLift = yield* control.pendingLift;
      const outcome = yield* liftPending;
      // Frozen (again): recovery starts nothing new, and an owed lift stays owed.
      if (!(yield* control.admitsNewWork)) return outcome;
      // A crash can separate receipt commit from routing or classification even
      // when the factory has never been frozen.
      if (outcome._tag === "NotOwed") {
        yield* classification.classifyPending;
        if (!(yield* control.admitsNewWork)) return outcome;
        if ((yield* control.pendingLift) !== null) return yield* liftPending;
        yield* routing.releaseFrozen();
      }
      const pending = yield* control.pendingLift;
      if (
        pending !== null &&
        (pending !== initialLift || (outcome._tag === "Incomplete" && outcome.left.sends > 0))
      ) {
        return yield* liftPending;
      }
      yield* routing.resumeContinuations();
      return outcome._tag === "Incomplete" ? yield* liftPending : outcome;
    },
  ).pipe(Effect.withSpan("FactoryControlLift.recoverAtStartup"));

  const logFailure = (task: string) =>
    Effect.catchCause((cause: unknown) =>
      Effect.logWarning("factory.steering.worker-failed", { task, cause }),
    );
  const recoverThenSweep: FactoryControlLift["Service"]["recoverThenSweep"] = recoverAtStartup.pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("factory.steering.worker-failed", { task: "recoverAtStartup", cause }),
    ),
    // oxlint-disable-next-line t3code/no-unbounded-retry -- background worker of type never: startup recovery must eventually land before the sweeps start; the steering runtime's fiber interruption ends it
    Effect.retry(Schedule.spaced(LIFT_SWEEP)),
    logFailure("recoverAtStartup"),
    Effect.andThen(
      Effect.all(
        [
          liftPending.pipe(logFailure("liftPending"), Effect.delay(LIFT_SWEEP), Effect.forever),
          lock
            .withPermits(1)(classification.classifyPending)
            .pipe(logFailure("classifyPending"), Effect.delay(VERDICT_RETRY), Effect.forever),
        ],
        { concurrency: "unbounded", discard: true },
      ),
    ),
    Effect.andThen(Effect.never),
  );

  return FactoryControlLift.of({ liftPending, recoverAtStartup, recoverThenSweep });
});

export const layer = Layer.effect(FactoryControlLift, make);
