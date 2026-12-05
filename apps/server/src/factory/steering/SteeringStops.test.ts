import { assert, it } from "@effect/vitest";
import {
  CommandId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringAuthorId,
  type SteeringStop,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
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
) =>
  Layer.mergeAll(SteeringStops.layer, SteeringReceipts.layer).pipe(
    Layer.provideMerge(
      Layer.succeed(
        SteeringTurnControl.SteeringTurnControl,
        SteeringTurnControl.SteeringTurnControl.of({ interrupt }),
      ),
    ),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FakeSteeringCoordinator.layer({ step, pm, owner })),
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
    assert.deepStrictEqual(interrupted, ["attempt:1"]);
    assert.deepStrictEqual(yield* stops.stop(stopCommand()), {
      state: "delivered",
      duplicate: true,
    });
    assert.deepStrictEqual(interrupted, ["attempt:1"]);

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
      testLayer(({ attemptId }) => Effect.sync(() => void interrupted.push(attemptId))),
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
