import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId, type SteeringSend } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import type { StepTargetView } from "./conflictRules.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const requestId = FactoryRequestId.make("request:1");
const stepId = FactoryStepId.make("step:build");
const attempt1 = FactoryAttemptId.make("attempt:1");
const attempt2 = FactoryAttemptId.make("attempt:2");

const makeSend = (overrides: Partial<SteeringSend> = {}): SteeringSend => ({
  commandId: CommandId.make("command:a"),
  author: SteeringAuthorId.make("pm:alice"),
  requestId,
  target: { stepId, seenAttemptId: attempt1 },
  expectedIntentRevision: FactoryIntentRevision.make(0),
  kind: "steer",
  content: "No Android files.",
  ...overrides,
});

interface CoordinatorState {
  revision: number;
  step: StepTargetView;
}

const steeringLayer = (filename: string, state: CoordinatorState) =>
  SteeringReceipts.layer.pipe(
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FakeSteeringCoordinator.layer(state, state.revision)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename })),
  );

const active = (currentAttemptId = attempt1): CoordinatorState => ({
  revision: 0,
  step: { _tag: "Active", currentAttemptId },
});

const eventTypes = Effect.map(FakeSteeringCoordinator.events, (events) =>
  events.map((event) => event.type),
);

const countRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [commands] = yield* sql<{ readonly n: number }>`
    SELECT COUNT(*) AS n FROM factory_steering_commands
  `;
  const [holds] = yield* sql<{ readonly n: number }>`
    SELECT COUNT(*) AS n FROM factory_steering_holds
  `;
  return { commands: commands?.n ?? -1, holds: holds?.n ?? -1 };
});

it.effect("commits the receipt with a pending hold, and a resend is a no-op", () =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const first = yield* receipts.receive(makeSend());
    assert.isFalse(first.duplicate);
    assert.strictEqual(first.receipt.deliveryState, "received");
    assert.strictEqual(first.receipt.targetAttemptId, attempt1);
    assert.deepStrictEqual(
      first.receipt.holds.map((hold) => [hold.state, hold.classification]),
      [["held", "pending"]],
    );

    assert.deepStrictEqual(yield* eventTypes, ["steer.received"]);

    const again = yield* receipts.receive(makeSend());
    assert.isTrue(again.duplicate);
    assert.deepStrictEqual(again.receipt, first.receipt);
    assert.deepStrictEqual(yield* countRows, { commands: 1, holds: 1 });
    assert.deepStrictEqual(yield* eventTypes, ["steer.received"]);

    const reused = yield* Effect.flip(receipts.receive(makeSend({ content: "Something else." })));
    assert.strictEqual(reused._tag, "SteeringCommandIdReused");
    assert.deepStrictEqual(yield* countRows, { commands: 1, holds: 1 });
  }).pipe(Effect.provide(steeringLayer(":memory:", active()))),
);

it.effect("keeps hold ids distinct when command and step ids contain separators", () =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    yield* receipts.receive(
      makeSend({
        commandId: CommandId.make("x:y"),
        target: { stepId: FactoryStepId.make("z"), seenAttemptId: attempt1 },
      }),
    );
    yield* receipts.receive(
      makeSend({
        commandId: CommandId.make("x"),
        target: { stepId: FactoryStepId.make("y:z"), seenAttemptId: attempt1 },
      }),
    );
    assert.deepStrictEqual(yield* countRows, { commands: 2, holds: 2 });
  }).pipe(Effect.provide(steeringLayer(":memory:", active()))),
);

it.effect("holds a stale expectation for confirmation instead of delivering it", () =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const { receipt } = yield* receipts.receive(makeSend());
    assert.strictEqual(receipt.deliveryState, "needs_confirmation");
    assert.strictEqual(receipt.currentIntentRevision, 2);
    assert.strictEqual(receipt.holds.length, 1);
    assert.deepStrictEqual(yield* eventTypes, ["steer.needs_confirmation"]);
  }).pipe(Effect.provide(steeringLayer(":memory:", { ...active(), revision: 2 }))),
);

it.effect("re-targets a replaced attempt of the same active step and says so", () =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const { receipt } = yield* receipts.receive(makeSend());
    assert.strictEqual(receipt.deliveryState, "received");
    assert.strictEqual(receipt.targetAttemptId, attempt2);
    assert.strictEqual(receipt.retargetedFromAttemptId, attempt1);
    assert.deepStrictEqual(yield* eventTypes, ["steer.retargeted", "steer.received"]);
  }).pipe(Effect.provide(steeringLayer(":memory:", active(attempt2)))),
);

it.effect("never sends to another child when the step has ended", () =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const { receipt } = yield* receipts.receive(makeSend());
    assert.strictEqual(receipt.deliveryState, "undeliverable");
    assert.strictEqual(receipt.undeliverableReason, "step_ended");
    assert.isNull(receipt.targetAttemptId);
    assert.deepStrictEqual(receipt.holds, []);
    assert.deepStrictEqual(yield* eventTypes, ["steer.undeliverable"]);
  }).pipe(Effect.provide(steeringLayer(":memory:", { revision: 0, step: { _tag: "Ended" } }))),
);

it.effect("treats a step the coordinator does not know as undeliverable", () =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const { receipt } = yield* receipts.receive(makeSend());
    assert.strictEqual(receipt.undeliverableReason, "unknown_step");
    assert.isNull(receipt.targetAttemptId);
    assert.deepStrictEqual(receipt.holds, []);
  }).pipe(Effect.provide(steeringLayer(":memory:", { revision: 0, step: { _tag: "Unknown" } }))),
);

it.effect("refuses an expectation newer than the current revision and stores nothing", () =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const error = yield* Effect.flip(
      receipts.receive(makeSend({ expectedIntentRevision: FactoryIntentRevision.make(3) })),
    );
    assert.strictEqual(error._tag, "SteeringFutureRevision");
    assert.deepStrictEqual(yield* countRows, { commands: 0, holds: 0 });
  }).pipe(Effect.provide(steeringLayer(":memory:", active()))),
);

it.effect("rolls the receipt back when its hold cannot be written", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TRIGGER fail_hold BEFORE INSERT ON factory_steering_holds
      BEGIN SELECT RAISE(ABORT, 'injected'); END
    `;
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const error = yield* Effect.flip(receipts.receive(makeSend()));
    assert.strictEqual(error._tag, "SteeringReceiptStoreError");
    assert.deepStrictEqual(yield* countRows, { commands: 0, holds: 0 });
    assert.deepStrictEqual(yield* eventTypes, []);
    assert.isTrue(Option.isNone(yield* receipts.get(CommandId.make("command:a"))));
  }).pipe(Effect.provide(steeringLayer(":memory:", active()))),
);

it.layer(NodeServices.layer)((it) => {
  it.effect("survives a coordinator restart after receipt: no duplicate, hold kept", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-steering-receipt-" });
      const filename = path.join(dir, "factory.sqlite");
      const state = active();

      const before = yield* Effect.gen(function* () {
        const receipts = yield* SteeringReceipts.SteeringReceipts;
        return (yield* receipts.receive(makeSend())).receipt;
      }).pipe(Effect.provide(steeringLayer(filename, state)));

      // A new process: the coordinator now runs a newer attempt, and the client resends.
      state.step = { _tag: "Active", currentAttemptId: attempt2 };
      yield* Effect.gen(function* () {
        const receipts = yield* SteeringReceipts.SteeringReceipts;
        const restored = yield* receipts.get(CommandId.make("command:a"));
        assert.deepStrictEqual(restored, Option.some(before));
        const resend = yield* receipts.receive(makeSend());
        assert.isTrue(resend.duplicate);
        assert.deepStrictEqual(resend.receipt, before);
        assert.deepStrictEqual(
          resend.receipt.holds.map((hold) => hold.state),
          ["held"],
        );
        assert.deepStrictEqual(yield* countRows, { commands: 1, holds: 1 });
      }).pipe(Effect.provide(steeringLayer(filename, state)));
    }),
  );
});
