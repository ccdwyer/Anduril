import { assert, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId, type SteeringStop } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { StepTargetView } from "./conflictRules.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as SteeringStops from "./SteeringStops.ts";
import * as SteeringTurnControl from "./SteeringTurnControl.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const requestId = FactoryRequestId.make("request:1");
const stepId = FactoryStepId.make("step:build");
const attempt1 = FactoryAttemptId.make("attempt:1");
const pm = SteeringAuthorId.make("pm:alice");
const owner = SteeringAuthorId.make("owner:olga");

const stopCommand = (overrides: Partial<SteeringStop> = {}): SteeringStop => ({
  commandId: CommandId.make("command:stop"),
  requestId,
  stepId,
  actor: pm,
  ...overrides,
});

const testLayer = (
  interrupt: SteeringTurnControl.SteeringTurnControl["Service"]["interrupt"],
  step: StepTargetView = { _tag: "Active", currentAttemptId: attempt1 },
  turnEpoch: number | null = 7,
  state: FakeSteeringCoordinator.FakeCoordinatorState = { step, pm, owner, turnEpoch },
) =>
  Layer.mergeAll(SteeringStops.layer, SteeringReceipts.layer).pipe(
    Layer.provideMerge(
      Layer.succeed(
        SteeringTurnControl.SteeringTurnControl,
        SteeringTurnControl.SteeringTurnControl.of({ interrupt }),
      ),
    ),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FakeSteeringCoordinator.layer(state)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

const eventTypes = Effect.map(FakeSteeringCoordinator.events, (events) =>
  events.map((event) => event.type),
);

const reasonOf = (error: { readonly _tag: string }) =>
  error._tag === "SteeringStopRefused"
    ? (error as SteeringStops.SteeringStopRefused).reason
    : error._tag;

it.effect("Stop interrupts the step's current attempt and leaves existing holds alone", () => {
  const interrupted: Array<string> = [];
  return Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const stops = yield* SteeringStops.SteeringStops;
    yield* receipts.receive({
      commandId: CommandId.make("command:send"),
      author: pm,
      requestId,
      target: { stepId, seenAttemptId: attempt1 },
      expectedIntentRevision: FactoryIntentRevision.make(0),
      kind: "steer",
      content: "Use the blue button.",
    });

    const result = yield* stops.stop(stopCommand());
    assert.deepStrictEqual(result, { state: "delivered", duplicate: false });
    assert.deepStrictEqual(interrupted, ["attempt:1@7"]);
    assert.deepStrictEqual(yield* stops.stop(stopCommand()), {
      state: "delivered",
      duplicate: true,
    });
    assert.deepStrictEqual(interrupted, ["attempt:1@7"]);

    const send = Option.getOrThrow(yield* receipts.get(CommandId.make("command:send")));
    assert.deepStrictEqual(
      send.holds.map((hold) => [hold.state, hold.classification]),
      [["held", "pending"]],
    );
    assert.deepStrictEqual(yield* eventTypes, [
      "steer.received",
      "stop.received",
      "stop.delivered",
    ]);
  }).pipe(
    Effect.provide(
      testLayer(({ attemptId, turnEpoch }) =>
        Effect.sync(() => void interrupted.push(`${attemptId}@${turnEpoch}`)),
      ),
    ),
  );
});

it.effect("the project owner may Stop; anyone else is refused", () =>
  Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    const refused = yield* Effect.flip(
      stops.stop(stopCommand({ actor: SteeringAuthorId.make("pm:mallory") })),
    );
    assert.strictEqual(reasonOf(refused), "not_permitted");
    assert.strictEqual((yield* stops.stop(stopCommand({ actor: owner }))).state, "delivered");
  }).pipe(Effect.provide(testLayer(() => Effect.void))),
);

it.effect("Stop on a step that is not active is refused and stores nothing", () =>
  Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    assert.strictEqual(reasonOf(yield* Effect.flip(stops.stop(stopCommand()))), "step_not_active");
    assert.deepStrictEqual(yield* eventTypes, []);
  }).pipe(Effect.provide(testLayer(() => Effect.void, { _tag: "Ended" }))),
);

it.effect("a failed interrupt is recorded and a resend retries it", () => {
  let attempts = 0;
  return Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    assert.strictEqual((yield* stops.stop(stopCommand())).state, "failed");
    assert.deepStrictEqual(yield* stops.stop(stopCommand()), {
      state: "delivered",
      duplicate: false,
    });
    assert.deepStrictEqual(yield* eventTypes, ["stop.received", "stop.failed", "stop.delivered"]);
  }).pipe(
    Effect.provide(
      testLayer(() =>
        Effect.suspend(() =>
          ++attempts === 1
            ? Effect.fail(new SteeringTurnControl.SteeringTurnControlError({}))
            : Effect.void,
        ),
      ),
    ),
  );
});

it.effect("reusing a Stop command id for a different step is refused", () =>
  Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    yield* stops.stop(stopCommand());
    const reused = yield* Effect.flip(
      stops.stop(stopCommand({ stepId: FactoryStepId.make("step:docs") })),
    );
    assert.strictEqual(reasonOf(reused), "command_id_reused");
  }).pipe(Effect.provide(testLayer(() => Effect.void))),
);

it.effect("a retry interrupts only the turn that was open at receipt", () => {
  const epochs: Array<number> = [];
  let attempts = 0;
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    pm,
    owner,
    turnEpoch: 7,
  };
  return Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    yield* stops.stop(stopCommand());
    // Turn 7 ended and turn 8 began before the resend.
    state.turnEpoch = 8;
    yield* stops.stop(stopCommand());
    assert.deepStrictEqual(epochs, [7, 7]);
  }).pipe(
    Effect.provide(
      testLayer(
        ({ turnEpoch }) =>
          Effect.suspend(() => {
            epochs.push(turnEpoch);
            return ++attempts === 1
              ? Effect.fail(new SteeringTurnControl.SteeringTurnControlError({}))
              : Effect.void;
          }),
        undefined,
        undefined,
        state,
      ),
    ),
  );
});

it.effect("Stop with no open turn is delivered without an interrupt", () =>
  Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    assert.deepStrictEqual(yield* stops.stop(stopCommand()), {
      state: "delivered",
      duplicate: false,
    });
  }).pipe(Effect.provide(testLayer(() => Effect.die("no turn to interrupt"), undefined, null))),
);

it.effect("retries and a reused id arriving together reach upstream once (Sol E1)", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let calls = 0;
    yield* Effect.gen(function* () {
      const stops = yield* SteeringStops.SteeringStops;
      // The first try fails; the person sends the same Stop twice more, and another payload
      // reuses its id, all at once.
      assert.deepStrictEqual(yield* stops.stop(stopCommand()), {
        state: "failed",
        duplicate: false,
      });
      const first = yield* Effect.forkChild(stops.stop(stopCommand()));
      yield* Deferred.await(entered);
      const reused = yield* Effect.forkChild(
        Effect.flip(stops.stop(stopCommand({ actor: owner }))),
      );
      const second = yield* Effect.forkChild(stops.stop(stopCommand()));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      const delivered = { state: "delivered", duplicate: false };
      assert.deepStrictEqual(yield* Fiber.join(first), delivered);
      assert.deepStrictEqual(yield* Fiber.join(second), delivered);
      assert.equal(reasonOf(yield* Fiber.join(reused)), "command_id_reused");
      // One failed try, then one that reached upstream for all three.
      assert.equal(calls, 2);
    }).pipe(
      Effect.provide(
        testLayer(() =>
          Effect.suspend(() => {
            calls += 1;
            if (calls === 1)
              return Effect.fail(new SteeringTurnControl.SteeringTurnControlError({}));
            return Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.asVoid,
            );
          }),
        ),
      ),
    );
  }),
);

it.effect("a resend while the Stop's try is in progress shares its outcome (Sol D2)", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let calls = 0;
    yield* Effect.gen(function* () {
      const stops = yield* SteeringStops.SteeringStops;
      const slow = yield* Effect.forkChild(stops.stop(stopCommand()));
      yield* Deferred.await(entered);
      const resend = yield* Effect.forkChild(stops.stop(stopCommand()));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      const failed = { state: "failed", duplicate: false };
      assert.deepStrictEqual(yield* Fiber.join(slow), failed);
      assert.deepStrictEqual(yield* Fiber.join(resend), failed);
      // One try: the resend sent no interrupt of its own.
      assert.equal(calls, 1);
      assert.deepStrictEqual(yield* eventTypes, ["stop.received", "stop.failed"]);
    }).pipe(
      Effect.provide(
        testLayer(() =>
          Effect.suspend(() =>
            ++calls === 1
              ? Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(Effect.fail(new SteeringTurnControl.SteeringTurnControlError({}))),
                )
              : Effect.void,
          ),
        ),
      ),
    );
  }),
);

it.effect("a failed Stop cannot be retried after the PM loses authority", () => {
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    pm,
    owner,
  };
  let attempts = 0;
  return Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    assert.equal((yield* stops.stop(stopCommand())).state, "failed");
    state.pm = null;
    assert.equal(reasonOf(yield* Effect.flip(stops.stop(stopCommand()))), "not_permitted");
    assert.equal(attempts, 1);
  }).pipe(
    Effect.provide(
      testLayer(
        () =>
          Effect.suspend(() => {
            attempts++;
            return Effect.fail(new SteeringTurnControl.SteeringTurnControlError({}));
          }),
        state.step,
        7,
        state,
      ),
    ),
  );
});

it.effect("replaying a successful release reports the newer hold and leaves it in place", () =>
  Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    const first = stopCommand();
    const second = stopCommand({ commandId: CommandId.make("stop:new") });
    yield* stops.stop(first);
    const release = stops.release({ stopCommandId: first.commandId, actor: pm });
    assert.equal((yield* release).outcome, "released");
    yield* stops.stop(second);
    assert.deepEqual(yield* release, { outcome: "stale", heldBy: second.commandId });
    assert.deepEqual(yield* release, { outcome: "stale", heldBy: second.commandId });
    assert.equal((yield* eventTypes).filter((type) => type === "stop.released").length, 1);
  }).pipe(Effect.provide(testLayer(() => Effect.void))),
);
