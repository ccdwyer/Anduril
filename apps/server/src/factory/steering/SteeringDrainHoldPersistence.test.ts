/**
 * Fable 22:52 UTC (drain part 2): unit evidence that a held Send stays held across drain, freeze
 * and lift. The real routing service processes the received Send before the lift can finish.
 * Only the delivery adapter and outbound dispatcher are stubbed at the point of dispatch.
 * The B1 drain report cites this file in place of a live part 2 result.
 */
import { assert, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  type FactoryControlMode,
  SteeringAuthorId,
  type SteeringClassifierVerdict,
} from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as FactoryControlLift from "./FactoryControlLift.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as OutboundDispatcher from "./OutboundDispatcher.ts";
import * as SteeringClassification from "./SteeringClassification.ts";
import * as SteeringClassifierModel from "./SteeringClassifierModel.ts";
import { SteeringDeliveryAdapter } from "./SteeringDeliveryAdapter.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as SteeringRouting from "./SteeringRouting.ts";
import * as FakeSteeringClassifierModel from "./testing/FakeSteeringClassifierModel.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const commandId = CommandId.make("command:held");
const attempt1 = FactoryAttemptId.make("attempt:1");

const verdict = (
  classification: SteeringClassifierVerdict["classification"],
  confidence: number,
): SteeringClassifierVerdict => ({
  classification,
  confidence,
  affectedStepIds: [],
  constraints: [],
});

const layerFor = (
  classify: SteeringClassifierModel.SteeringClassifierModel["Service"]["classify"],
) =>
  FactoryControlLift.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(SteeringClassification.layer, SteeringReceipts.layer)),
    Layer.provide(
      Layer.mergeAll(
        SteeringRouting.layerWith({
          toolWaitBoundMs: SteeringRouting.DEFAULT_TOOL_WAIT_BOUND_MS,
          classificationWaitMs: 0,
          offerHoldBoundMs: 0,
        }).pipe(
          Layer.provide(
            Layer.mock(SteeringDeliveryAdapter)({
              capabilities: () =>
                Effect.succeed({ sameTurn: true, nextTurn: true, waitsForTools: false }),
              deliver: () => Effect.succeed({ _tag: "Pending" } as const),
            }),
          ),
        ),
        Layer.mock(OutboundDispatcher.OutboundDispatcher)({
          releaseFrozen: () => Effect.succeed([]),
          dispatch: () => Effect.die("no effect is dispatched in this test"),
        }),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(
        SteeringClassifierModel.SteeringClassifierModel,
        FakeSteeringClassifierModel.make(classify),
      ),
    ),
    Layer.provideMerge(FactoryDrainControl.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(
      FakeSteeringCoordinator.layer({
        turnEpoch: 1,
        step: { _tag: "Active", currentAttemptId: attempt1 },
      }),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

const setControl = (mode: FactoryControlMode) =>
  Effect.flatMap(FactoryDrainControl.FactoryDrainControl, (control) =>
    control.set({ mode, setBy: SteeringAuthorId.make("owner:test"), role: "owner", reason: "t" }),
  );

const holds = Effect.gen(function* () {
  const receipts = yield* SteeringReceipts.SteeringReceipts;
  const receipt = yield* receipts.get(commandId);
  return Option.getOrThrow(receipt).holds.map((hold) => [hold.state, hold.classification]);
});

/** The verdicts that keep a hold, each as the drain drill could meet it live. */
const keptHolds: ReadonlyArray<{
  readonly name: string;
  readonly classify: SteeringClassifierModel.SteeringClassifierModel["Service"]["classify"];
}> = [
  { name: "an ambiguous verdict", classify: () => Effect.succeed(verdict("ambiguous", 0.9)) },
  { name: "a low-confidence verdict", classify: () => Effect.succeed(verdict("immaterial", 0.5)) },
  {
    name: "a classifier failure",
    classify: () => Effect.fail(new SteeringClassifierModel.SteeringClassifierModelError({})),
  },
];

it.effect.each(keptHolds)(
  "a Send held after $name stays held through drain, freeze and lift",
  ({ classify }) =>
    Effect.gen(function* () {
      const receipts = yield* SteeringReceipts.SteeringReceipts;
      const classification = yield* SteeringClassification.SteeringClassification;
      const lift = yield* FactoryControlLift.FactoryControlLift;
      yield* receipts.receive({
        commandId,
        author: SteeringAuthorId.make("pm:alice"),
        requestId: FactoryRequestId.make("request:1"),
        target: { stepId: FactoryStepId.make("step:build"), seenAttemptId: attempt1 },
        expectedIntentRevision: FactoryIntentRevision.make(0),
        kind: "steer",
        content: "Use the blue button.",
      });
      yield* classification.classify(commandId);
      const held = [["held", "ambiguous"]];
      assert.deepStrictEqual(yield* holds, held);
      // Each phase, with the classifier asked again as the sweep would ask it.
      for (const mode of ["drain", "freeze"] as const) {
        yield* setControl(mode);
        yield* classification.classifyPending;
        assert.deepStrictEqual(yield* holds, held, `under ${mode}`);
      }
      yield* setControl("open");
      const outcome = yield* lift.liftPending;
      assert.strictEqual(outcome._tag, "Completed");
      if (outcome._tag === "Completed") assert.strictEqual(outcome.report.sends, 1);
      yield* classification.classifyPending;
      assert.deepStrictEqual(yield* holds, held, "after the lift");
      const types = (yield* FakeSteeringCoordinator.events).map((event) => event.type);
      assert.notInclude(types, "hold.released");
      assert.notInclude(types, "hold.withdrawn");
    }).pipe(Effect.provide(layerFor(classify))),
);
