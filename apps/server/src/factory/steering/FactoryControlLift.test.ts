import { assert, it } from "@effect/vitest";
import {
  type FactoryControlMode,
  SteeringAuthorId,
  SteeringEffectKey,
} from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as FactoryControlLift from "./FactoryControlLift.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as OutboundDispatcher from "./OutboundDispatcher.ts";
import * as SteeringClassification from "./SteeringClassification.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringRouting from "./SteeringRouting.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

/** Each step's own checks are tested where it lives; here, only the sequence and its marker. */
const recording = (options: { readonly onStep?: (step: string) => Effect.Effect<void> } = {}) => {
  const calls: Array<string> = [];
  const step = (name: string) =>
    Effect.suspend(() => {
      calls.push(name);
      return options.onStep?.(name) ?? Effect.void;
    });
  const routing = Layer.mock(SteeringRouting.SteeringRouting)({
    releaseFrozen: () => step("sends").pipe(Effect.as(2)),
    resumeContinuations: () => step("continuations").pipe(Effect.as(1)),
  });
  const classification = Layer.mock(SteeringClassification.SteeringClassification)({
    classifyPending: step("verdicts").pipe(Effect.as(3)),
  });
  const effect = (key: string) => SteeringEffectKey.make(key);
  const dispatcher = Layer.mock(OutboundDispatcher.OutboundDispatcher)({
    releaseFrozen: () =>
      step("effects").pipe(
        Effect.as([
          { effectKey: effect("effect:a"), outcome: { _tag: "Claimed" } as const },
          {
            effectKey: effect("effect:b"),
            outcome: { _tag: "Refused", reason: "hold_active" } as const,
          },
        ]),
      ),
    // A dispatch's own outcome is the dispatcher's; the lift only starts it.
    dispatch: (key) => step(`dispatch ${key}`).pipe(Effect.as({ _tag: "Sent" } as never)),
  });
  return { calls, routing, classification, dispatcher };
};

const layerWith = (mocks: ReturnType<typeof recording>, withDispatcher = true) =>
  FactoryControlLift.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        mocks.routing,
        mocks.classification,
        withDispatcher ? mocks.dispatcher : Layer.empty,
      ),
    ),
    Layer.provideMerge(FactoryDrainControl.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FakeSteeringCoordinator.layer({ step: { _tag: "Unknown" } })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

const setControl = (mode: FactoryControlMode) =>
  Effect.flatMap(FactoryDrainControl.FactoryDrainControl, (control) =>
    control.set({ mode, setBy: SteeringAuthorId.make("owner:test"), role: "owner", reason: "t" }),
  );

const liftPending = Effect.flatMap(
  FactoryControlLift.FactoryControlLift,
  (lift) => lift.liftPending,
);
const recoverAtStartup = Effect.flatMap(
  FactoryControlLift.FactoryControlLift,
  (lift) => lift.recoverAtStartup,
);
const notOwed = { _tag: "NotOwed" } as const;
const tagOf = (outcome: FactoryControlLift.LiftOutcome) => outcome._tag;

/** A step that runs `effect` once, the first time it is reached; set by the test once built. */
const once = () => {
  const holder: { run: Effect.Effect<void> } = { run: Effect.void };
  return {
    /** Bound to this test's control, so it can run inside a mocked step. */
    set: (effect: Effect.Effect<void, never, FactoryDrainControl.FactoryDrainControl>) =>
      Effect.map(FactoryDrainControl.FactoryDrainControl, (control) => {
        holder.run = Effect.provideService(
          effect,
          FactoryDrainControl.FactoryDrainControl,
          control,
        );
      }),
    take: Effect.suspend(() => {
      const run = holder.run;
      holder.run = Effect.void;
      return run;
    }),
  };
};

const freezeNow = Effect.flatMap(FactoryDrainControl.FactoryDrainControl, (control) =>
  control
    .set({ mode: "freeze", setBy: SteeringAuthorId.make("owner:test"), role: "owner", reason: "t" })
    .pipe(Effect.orDie, Effect.asVoid),
);

const insertTurnEnd = (continuation: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO factory_steering_turn_ends (
        attempt_id, turn_epoch, ended_at, continuation, attempt_ended_at
      ) VALUES (
        'attempt:1', 1, '2026-12-07T00:00:00.000Z', ${continuation}, '2026-12-07T00:00:00.000Z'
      )
    `,
  );

it.effect("lifts in order: verdicts, Sends, continuations, then effects claimed again", () => {
  const mocks = recording();
  return Effect.gen(function* () {
    // Nothing to lift: never frozen, or a change that was no lift.
    assert.deepStrictEqual(yield* liftPending, notOwed);
    yield* setControl("drain");
    assert.deepStrictEqual(yield* liftPending, notOwed);
    yield* setControl("freeze");
    assert.deepStrictEqual(yield* liftPending, notOwed);
    assert.deepStrictEqual(mocks.calls, []);
    yield* setControl("open");
    assert.deepStrictEqual(yield* liftPending, {
      _tag: "Completed",
      report: { sends: 2, continuations: 1, pendingVerdicts: 3, effectsDispatched: 1 },
    });
    // Fable 23:01 UTC (Sol R2-2): stored verdicts first, so confirmation runs before any start.
    assert.deepStrictEqual(mocks.calls, [
      "verdicts",
      "sends",
      "continuations",
      "effects",
      "dispatch effect:a",
    ]);
    // Done once: a second call, say from the sweep, does nothing.
    assert.deepStrictEqual(yield* liftPending, notOwed);
    assert.strictEqual(mocks.calls.length, 5);
  }).pipe(Effect.provide(layerWith(mocks)));
});

it.effect("a lift cut short stays owed, so the next try runs it again", () => {
  let failOnce = true;
  const mocks = recording({
    onStep: (step) =>
      step === "verdicts" && failOnce
        ? Effect.suspend(() => {
            failOnce = false;
            return Effect.die("crash");
          })
        : Effect.void,
  });
  return Effect.gen(function* () {
    yield* setControl("freeze");
    yield* setControl("drain");
    assert.isTrue((yield* Effect.exit(liftPending))._tag === "Failure");
    // Drain still admits new work: the lift is still owed after a later change, too.
    yield* setControl("open");
    assert.strictEqual(tagOf(yield* liftPending), "Completed");
    assert.deepStrictEqual(mocks.calls, ["verdicts", "verdicts", "sends", "continuations"]);
    assert.deepStrictEqual(yield* liftPending, notOwed);
  }).pipe(Effect.provide(layerWith(mocks, false)));
});

it.effect("frozen again part way: nothing further starts, and the lift stays owed", () => {
  const freeze = once();
  const mocks = recording({
    onStep: (step) => (step === "continuations" ? freeze.take : Effect.void),
  });
  return Effect.gen(function* () {
    yield* freeze.set(freezeNow);
    yield* setControl("freeze");
    yield* setControl("open");
    assert.deepStrictEqual(yield* liftPending, {
      _tag: "Incomplete",
      report: { sends: 2, continuations: 1, pendingVerdicts: 3, effectsDispatched: 0 },
      left: { sends: 0, continuations: 0 },
    });
    assert.deepStrictEqual(mocks.calls, ["verdicts", "sends", "continuations"]);
    // Frozen now: nothing runs until it lifts again, and then the first lift is owed too.
    assert.deepStrictEqual(yield* liftPending, notOwed);
    yield* setControl("open");
    assert.strictEqual(tagOf(yield* liftPending), "Completed");
    assert.strictEqual(mocks.calls.length, 6);
    assert.deepStrictEqual(yield* liftPending, notOwed);
  }).pipe(Effect.provide(layerWith(mocks, false)));
});

it.effect("frozen again before effects: no effect is claimed again", () => {
  const freeze = once();
  const mocks = recording({
    onStep: (step) => (step === "continuations" ? freeze.take : Effect.void),
  });
  return Effect.gen(function* () {
    yield* freeze.set(freezeNow);
    yield* setControl("freeze");
    yield* setControl("open");
    assert.strictEqual(tagOf(yield* liftPending), "Incomplete");
    assert.deepStrictEqual(mocks.calls, ["verdicts", "sends", "continuations"]);
  }).pipe(Effect.provide(layerWith(mocks)));
});

it.effect("frozen again after the verdicts: they stay applied, nothing starts, still owed", () => {
  // Fable 23:01 UTC (R2-2 condition 3): between classifyPending and releaseFrozen.
  const freeze = once();
  const mocks = recording({
    onStep: (step) => (step === "verdicts" ? freeze.take : Effect.void),
  });
  return Effect.gen(function* () {
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    yield* freeze.set(freezeNow);
    yield* setControl("freeze");
    yield* setControl("open");
    assert.deepStrictEqual(yield* liftPending, {
      _tag: "Incomplete",
      report: { sends: 0, continuations: 0, pendingVerdicts: 3, effectsDispatched: 0 },
      left: { sends: 0, continuations: 0 },
    });
    assert.deepStrictEqual(mocks.calls, ["verdicts"]);
    // Owed again once it lifts.
    yield* setControl("open");
    assert.isNotNull(yield* control.pendingLift);
  }).pipe(Effect.provide(layerWith(mocks)));
});

it.effect("lifts started together run one after another, so the work goes once", () => {
  const mocks = recording({ onStep: () => Effect.yieldNow });
  return Effect.gen(function* () {
    yield* setControl("freeze");
    yield* setControl("open");
    const outcomes = yield* Effect.all([liftPending, liftPending], { concurrency: 2 });
    assert.deepStrictEqual(outcomes.map(tagOf).toSorted(), ["Completed", "NotOwed"]);
    assert.deepStrictEqual(mocks.calls, ["verdicts", "sends", "continuations"]);
  }).pipe(Effect.provide(layerWith(mocks, false)));
});

it.effect(
  "a second freeze and lift requires fresh verdicts before any sends or continuations",
  () => {
    const again = once();
    const mocks = recording({
      onStep: (step) => (step === "verdicts" ? again.take : Effect.void),
    });
    return Effect.gen(function* () {
      // Frozen and lifted again while the first lift runs: that second lift is still owed.
      yield* again.set(
        Effect.andThen(freezeNow, setControl("open").pipe(Effect.orDie, Effect.asVoid)),
      );
      yield* setControl("freeze");
      yield* setControl("open");
      assert.strictEqual(tagOf(yield* liftPending), "Incomplete");
      assert.deepEqual(mocks.calls, ["verdicts"]);
      assert.strictEqual(tagOf(yield* liftPending), "Completed");
      assert.deepStrictEqual(yield* liftPending, notOwed);
    }).pipe(Effect.provide(layerWith(mocks, false)));
  },
);

it.effect("a continuation a failed start left behind keeps the lift owed, and says so", () => {
  const mocks = recording();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* setControl("freeze");
    yield* setControl("open");
    yield* insertTurnEnd("starting");
    assert.deepStrictEqual(yield* liftPending, {
      _tag: "Incomplete",
      report: { sends: 2, continuations: 1, pendingVerdicts: 3, effectsDispatched: 0 },
      left: { sends: 0, continuations: 1 },
    });
    yield* sql`UPDATE factory_steering_turn_ends SET continuation = 'started'`;
    assert.strictEqual(tagOf(yield* liftPending), "Completed");
    assert.deepStrictEqual(yield* liftPending, notOwed);
  }).pipe(Effect.provide(layerWith(mocks, false)));
});

it.effect("startup: an incomplete lift still recovers its continuations, after held Sends", () => {
  // Fable 06:08 UTC: the continuation the lift could not start goes at recovery, then the lift
  // is checked again and marked done.
  const recovered = once();
  let continuationsSeen = 0;
  const mocks = recording({
    onStep: (step) => {
      if (step !== "continuations") return Effect.void;
      continuationsSeen += 1;
      return continuationsSeen === 2 ? recovered.take : Effect.void;
    },
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    yield* recovered.set(
      sql`UPDATE factory_steering_turn_ends SET continuation = 'started'`.pipe(
        Effect.orDie,
        Effect.asVoid,
      ),
    );
    yield* setControl("freeze");
    yield* setControl("open");
    yield* insertTurnEnd("pending");
    assert.strictEqual(tagOf(yield* recoverAtStartup), "Completed");
    assert.deepStrictEqual(mocks.calls, [
      // The lift: stored verdicts, then held Sends; its continuation did not start.
      "verdicts",
      "sends",
      "continuations",
      // Recovery starts it.
      "continuations",
      // Checked again: nothing left, so the lift is done.
      "verdicts",
      "sends",
      "continuations",
    ]);
    assert.isNull(yield* control.pendingLift);
  }).pipe(Effect.provide(layerWith(mocks, false)));
});

it.effect("startup: a failed lift starts no continuation", () => {
  const mocks = recording({
    onStep: (step) => (step === "sends" ? Effect.die("store down") : Effect.void),
  });
  return Effect.gen(function* () {
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    yield* setControl("freeze");
    yield* setControl("open");
    assert.isTrue((yield* Effect.exit(recoverAtStartup))._tag === "Failure");
    assert.deepStrictEqual(mocks.calls, ["verdicts", "sends"]);
    assert.isNotNull(yield* control.pendingLift);
  }).pipe(Effect.provide(layerWith(mocks, false)));
});

it.effect("worker: a failed startup lift starts no continuation before the first sweep", () => {
  // Fable 06:37 UTC (Sol confirm N1): recovery fails releasing held Sends; nothing starts until
  // the first sweep, which still routes held Sends before any continuation.
  let failOnce = true;
  const mocks = recording({
    onStep: (step) =>
      step === "sends" && failOnce
        ? Effect.suspend(() => {
            failOnce = false;
            return Effect.die("store down");
          })
        : Effect.void,
  });
  return Effect.gen(function* () {
    const lift = yield* FactoryControlLift.FactoryControlLift;
    yield* setControl("freeze");
    yield* setControl("open");
    yield* insertTurnEnd("pending");
    const worker = yield* Effect.forkChild(lift.recoverThenSweep);
    yield* TestClock.adjust("9 seconds");
    assert.deepStrictEqual(mocks.calls, ["verdicts", "sends"]);
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(mocks.calls, [
      "verdicts",
      "sends",
      "verdicts",
      "sends",
      "continuations",
    ]);
    yield* Fiber.interrupt(worker);
  }).pipe(Effect.provide(layerWith(mocks, false)));
});

it.effect("startup: frozen again mid-lift, nothing new starts and the lift stays owed", () => {
  const freeze = once();
  const mocks = recording({
    onStep: (step) => (step === "sends" ? freeze.take : Effect.void),
  });
  return Effect.gen(function* () {
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    yield* freeze.set(freezeNow);
    yield* setControl("freeze");
    yield* setControl("open");
    assert.strictEqual(tagOf(yield* recoverAtStartup), "Incomplete");
    assert.deepStrictEqual(mocks.calls, ["verdicts", "sends"]);
    yield* setControl("open");
    assert.isNotNull(yield* control.pendingLift);
  }).pipe(Effect.provide(layerWith(mocks, false)));
});

it.effect("marking a lift done while frozen marks nothing", () =>
  Effect.gen(function* () {
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    yield* setControl("freeze");
    yield* setControl("open");
    const owed = yield* control.pendingLift;
    assert.isNotNull(owed);
    yield* setControl("freeze");
    assert.isFalse(yield* control.markLifted(owed ?? 0));
    yield* setControl("open");
    assert.isTrue(yield* control.markLifted((yield* control.pendingLift) ?? 0));
    assert.isNull(yield* control.pendingLift);
  }).pipe(Effect.provide(layerWith(recording(), false))),
);

it.effect("startup cannot resume continuations or publish ahead of an unrouted correction", () => {
  const mocks = recording();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* setControl("freeze");
    yield* sql`INSERT INTO factory_steering_commands (
      command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
      expected_intent_revision, received_at, delivery_state, target_attempt_id
    ) VALUES ('correction', '{}', 'request', 'pm', 'steer', 'build', 'attempt', 0, '0', 'received', 'attempt')`;
    yield* setControl("drain");
    const outcome = yield* recoverAtStartup;
    assert.equal(outcome._tag, "Incomplete");
    assert.deepEqual(mocks.calls, ["verdicts", "sends", "verdicts", "sends"]);
    yield* sql`UPDATE factory_steering_commands SET delivery_state = 'routed'`;
    assert.equal((yield* liftPending)._tag, "Completed");
    assert.deepEqual(mocks.calls.slice(-3), ["continuations", "effects", "dispatch effect:a"]);
  }).pipe(Effect.provide(layerWith(mocks)));
});
