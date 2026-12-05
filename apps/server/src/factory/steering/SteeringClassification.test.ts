import { assert, it } from "@effect/vitest";
import {
  CommandId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringAuthorId,
  type SteeringClassifierVerdict,
  type SteeringSend,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SteeringClassification from "./SteeringClassification.ts";
import * as SteeringClassifierModel from "./SteeringClassifierModel.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const requestId = FactoryRequestId.make("request:1");
const stepId = FactoryStepId.make("step:build");
const attempt1 = FactoryAttemptId.make("attempt:1");

const makeSend = (overrides: Partial<SteeringSend> = {}): SteeringSend => ({
  commandId: CommandId.make("command:a"),
  author: SteeringAuthorId.make("pm:alice"),
  requestId,
  target: { stepId, seenAttemptId: attempt1 },
  expectedIntentRevision: FactoryIntentRevision.make(0),
  kind: "steer",
  content: "Use the blue button.",
  ...overrides,
});

const verdict = (
  classification: SteeringClassifierVerdict["classification"],
  confidence = 0.95,
): SteeringClassifierVerdict => ({
  classification,
  confidence,
  affectedStepIds: [],
  constraints: [],
});

const testLayer = (
  classify: SteeringClassifierModel.SteeringClassifierModel["Service"]["classify"],
) =>
  Layer.mergeAll(SteeringClassification.layer, SteeringReceipts.layer).pipe(
    Layer.provideMerge(
      Layer.succeed(
        SteeringClassifierModel.SteeringClassifierModel,
        SteeringClassifierModel.SteeringClassifierModel.of({ classify }),
      ),
    ),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(
      FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: attempt1 } }),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

const returning = (result: SteeringClassifierVerdict) => testLayer(() => Effect.succeed(result));

const holds = Effect.gen(function* () {
  const receipts = yield* SteeringReceipts.SteeringReceipts;
  const receipt = yield* receipts.get(CommandId.make("command:a"));
  return Option.getOrThrow(receipt).holds.map((hold) => [hold.state, hold.classification]);
});

const eventTypes = Effect.map(FakeSteeringCoordinator.events, (events) =>
  events.map((event) => event.type),
);

const revisionRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly intent_revision: number; readonly command_id: string }>`
    SELECT intent_revision, command_id FROM factory_steering_revisions ORDER BY intent_revision
  `;
});

const receiveAndClassify = (send = makeSend()) =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const classification = yield* SteeringClassification.SteeringClassification;
    yield* receipts.receive(send);
    return yield* classification.classify(send.commandId);
  });

it.effect("releases an immaterial message's hold and leaves the revision alone", () =>
  Effect.gen(function* () {
    const outcome = yield* receiveAndClassify();
    assert.strictEqual(outcome.classification, "immaterial");
    assert.deepStrictEqual(yield* holds, [["released", "immaterial"]]);
    assert.deepStrictEqual(yield* revisionRows, []);
    assert.deepStrictEqual(yield* eventTypes, ["steer.received", "hold.released"]);
  }).pipe(Effect.provide(returning(verdict("immaterial")))),
);

it.effect("treats scope_change as material without a model call and advances the revision", () =>
  Effect.gen(function* () {
    const outcome = yield* receiveAndClassify(makeSend({ kind: "scope_change" }));
    assert.strictEqual(outcome.classification, "material");
    assert.strictEqual(outcome.intentRevision, 1);
    assert.deepStrictEqual(yield* holds, [["released", "material"]]);
    assert.deepStrictEqual(yield* revisionRows, [{ intent_revision: 1, command_id: "command:a" }]);
  }).pipe(Effect.provide(testLayer(() => Effect.die("the model must not be called")))),
);

it.effect("keeps an ambiguous message held and visible", () =>
  Effect.gen(function* () {
    const outcome = yield* receiveAndClassify();
    assert.strictEqual(outcome.classification, "ambiguous");
    assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
    assert.deepStrictEqual(yield* eventTypes, ["steer.received", "hold.ambiguous"]);
  }).pipe(Effect.provide(returning(verdict("ambiguous")))),
);

it.effect("holds on a classifier failure, never releases", () =>
  Effect.gen(function* () {
    const outcome = yield* receiveAndClassify();
    assert.strictEqual(outcome.classification, "ambiguous");
    assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
  }).pipe(
    Effect.provide(
      testLayer(() => Effect.fail(new SteeringClassifierModel.SteeringClassifierModelError({}))),
    ),
  ),
);

it.effect("holds on low confidence", () =>
  Effect.gen(function* () {
    const outcome = yield* receiveAndClassify();
    assert.strictEqual(outcome.classification, "ambiguous");
  }).pipe(Effect.provide(returning(verdict("immaterial", 0.5)))),
);

it.effect("holds when the classifier times out", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(receiveAndClassify());
    yield* TestClock.adjust("8 seconds");
    const outcome = yield* Fiber.join(fiber);
    assert.strictEqual(outcome.classification, "ambiguous");
    assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
  }).pipe(Effect.provide(testLayer(() => Effect.never))),
);

it.effect("routes without waiting for classification", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<SteeringClassifierVerdict>();
    yield* Effect.gen(function* () {
      const receipts = yield* SteeringReceipts.SteeringReceipts;
      const classification = yield* SteeringClassification.SteeringClassification;
      const { receipt } = yield* receipts.receive(makeSend());
      yield* classification.start(receipt.commandId);
      assert.strictEqual(receipt.deliveryState, "received");
      assert.deepStrictEqual(yield* holds, [["held", "pending"]]);

      yield* Deferred.succeed(gate, verdict("immaterial"));
      const outcome = yield* classification.classify(receipt.commandId);
      assert.strictEqual(outcome.classification, "immaterial");
      assert.deepStrictEqual(yield* holds, [["released", "immaterial"]]);
    }).pipe(Effect.provide(testLayer(() => Deferred.await(gate))));
  }),
);

it.effect("orders two material commands: the second waits for confirmation", () =>
  Effect.gen(function* () {
    const first = yield* receiveAndClassify(makeSend({ kind: "scope_change" }));
    const second = yield* receiveAndClassify(
      makeSend({
        commandId: CommandId.make("command:b"),
        author: SteeringAuthorId.make("pm:bob"),
        kind: "scope_change",
      }),
    );
    assert.strictEqual(first.intentRevision, 1);
    assert.isTrue(second.staleRevision);
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const b = Option.getOrThrow(yield* receipts.get(CommandId.make("command:b")));
    assert.strictEqual(b.deliveryState, "needs_confirmation");
    assert.strictEqual(b.currentIntentRevision, 1);
    assert.deepStrictEqual(
      b.holds.map((hold) => [hold.state, hold.classification]),
      [["held", "material"]],
    );
    assert.deepStrictEqual(yield* revisionRows, [{ intent_revision: 1, command_id: "command:a" }]);
  }).pipe(Effect.provide(returning(verdict("immaterial")))),
);

it.effect("classifies each pending hold once", () =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const classification = yield* SteeringClassification.SteeringClassification;
    yield* receipts.receive(makeSend());
    assert.strictEqual(yield* classification.classifyPending, 1);
    assert.strictEqual(yield* classification.classifyPending, 0);
    const again = yield* classification.classify(CommandId.make("command:a"));
    assert.isTrue(again.alreadyClassified);
    assert.deepStrictEqual(yield* eventTypes, ["steer.received", "hold.released"]);
  }).pipe(Effect.provide(returning(verdict("immaterial")))),
);

it.effect("applies material verdicts in receipt order even when a later one finishes first", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<SteeringClassifierVerdict>();
    yield* Effect.gen(function* () {
      const receipts = yield* SteeringReceipts.SteeringReceipts;
      const classification = yield* SteeringClassification.SteeringClassification;
      const second = makeSend({ commandId: CommandId.make("command:b"), content: "second" });
      yield* receipts.receive(makeSend({ content: "first" }));
      yield* receipts.receive(second);
      const first = yield* Effect.forkChild(classification.classify(CommandId.make("command:a")));

      const early = yield* classification.classify(second.commandId);
      assert.isTrue(early.queuedBehindEarlier);
      assert.deepStrictEqual(yield* revisionRows, []);

      yield* Deferred.succeed(gate, verdict("material"));
      assert.strictEqual((yield* Fiber.join(first)).intentRevision, 1);
      assert.deepStrictEqual(yield* revisionRows, [
        { intent_revision: 1, command_id: "command:a" },
      ]);
      const b = Option.getOrThrow(yield* receipts.get(second.commandId));
      assert.strictEqual(b.deliveryState, "needs_confirmation");
    }).pipe(
      Effect.provide(
        testLayer((input) =>
          input.content === "first" ? Deferred.await(gate) : Effect.succeed(verdict("material")),
        ),
      ),
    );
  }),
);

it.effect("holds when the classifier port throws synchronously", () =>
  Effect.gen(function* () {
    const outcome = yield* receiveAndClassify();
    assert.strictEqual(outcome.classification, "ambiguous");
    assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
  }).pipe(
    Effect.provide(
      testLayer(() => {
        throw new Error("port threw");
      }),
    ),
  ),
);

it.effect("does not call the model again for a classified command", () => {
  let calls = 0;
  return Effect.gen(function* () {
    yield* receiveAndClassify();
    const classification = yield* SteeringClassification.SteeringClassification;
    assert.isTrue((yield* classification.classify(CommandId.make("command:a"))).alreadyClassified);
    assert.strictEqual(calls, 1);
  }).pipe(
    Effect.provide(
      testLayer(() =>
        Effect.sync(() => {
          calls += 1;
          return verdict("immaterial");
        }),
      ),
    ),
  );
});

it.effect("always counts the target step as affected by a material change", () =>
  Effect.gen(function* () {
    yield* receiveAndClassify();
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly affected_step_ids_json: string }>`
      SELECT affected_step_ids_json FROM factory_steering_revisions
    `;
    assert.deepStrictEqual(
      rows.map((row) => JSON.parse(row.affected_step_ids_json)),
      [["step:build", "step:other"]],
    );
  }).pipe(
    Effect.provide(
      returning({ ...verdict("material"), affectedStepIds: [FactoryStepId.make("step:other")] }),
    ),
  ),
);

it.effect("holds when the classifier returns an invalid verdict", () =>
  Effect.gen(function* () {
    const outcome = yield* receiveAndClassify();
    assert.strictEqual(outcome.classification, "ambiguous");
    assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
  }).pipe(Effect.provide(returning(verdict("immaterial", 1.1)))),
);

it.effect("keeps an earlier commit when a later command in the same drain fails", () =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const classification = yield* SteeringClassification.SteeringClassification;
    const second = makeSend({ commandId: CommandId.make("command:b"), content: "second" });
    yield* receipts.receive(makeSend({ content: "first" }));
    yield* receipts.receive(second);
    assert.isTrue((yield* classification.classify(second.commandId)).queuedBehindEarlier);

    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TRIGGER fail_needs_confirmation BEFORE INSERT ON fake_events
      WHEN NEW.payload_json LIKE '%steer.needs_confirmation%'
      BEGIN SELECT RAISE(ABORT, 'injected'); END
    `;
    const first = yield* classification.classify(CommandId.make("command:a"));
    assert.strictEqual(first.intentRevision, 1);
    assert.deepStrictEqual(yield* revisionRows, [{ intent_revision: 1, command_id: "command:a" }]);
    const b = Option.getOrThrow(yield* receipts.get(second.commandId));
    assert.deepStrictEqual(
      b.holds.map((hold) => [hold.state, hold.classification]),
      [["held", "pending"]],
    );
  }).pipe(Effect.provide(returning(verdict("material")))),
);
