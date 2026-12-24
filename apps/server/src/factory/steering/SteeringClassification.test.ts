import { assert, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  SteeringAuthorId,
  type SteeringClassifierVerdict,
  type SteeringSend,
} from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeRevisionsLeaveSteps } from "./revisionScope.ts";
import * as SteeringClassification from "./SteeringClassification.ts";
import * as SteeringClassifierModel from "./SteeringClassifierModel.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as FakeSteeringClassifierModel from "./testing/FakeSteeringClassifierModel.ts";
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
  attestation?: SteeringClassifierModel.SteeringClassifierUnattested,
) =>
  Layer.mergeAll(SteeringClassification.layer, SteeringReceipts.layer).pipe(
    Layer.provideMerge(
      Layer.succeed(
        SteeringClassifierModel.SteeringClassifierModel,
        FakeSteeringClassifierModel.make(classify, attestation),
      ),
    ),
    Layer.provideMerge(FactoryDrainControl.layer),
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

const classificationRows = (commandId = "command:a") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly attempt: number;
      readonly evaluated_revision: number;
      readonly classification: string;
      readonly cause: string;
      readonly model: string | null;
      readonly prompt_template: string | null;
    }>`
      SELECT attempt, evaluated_revision, classification, cause, model, prompt_template
      FROM factory_steering_classifications WHERE command_id = ${commandId} ORDER BY attempt
    `;
  });

const causes = Effect.map(classificationRows(), (rows) => rows.map((row) => row.cause));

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
    assert.deepStrictEqual(yield* classificationRows(), [
      {
        attempt: 1,
        evaluated_revision: 0,
        classification: "immaterial",
        cause: "model",
        model: "test-model",
        prompt_template: "classifier@1",
      },
    ]);
  }).pipe(Effect.provide(returning(verdict("immaterial")))),
);

it.effect("treats scope_change as material without a model call and advances the revision", () =>
  Effect.gen(function* () {
    const outcome = yield* receiveAndClassify(makeSend({ kind: "scope_change" }));
    assert.strictEqual(outcome.classification, "material");
    assert.strictEqual(outcome.intentRevision, 1);
    assert.deepStrictEqual(yield* holds, [["released", "material"]]);
    assert.deepStrictEqual(yield* revisionRows, [{ intent_revision: 1, command_id: "command:a" }]);
    const [row] = yield* classificationRows();
    assert.deepStrictEqual([row?.cause, row?.model], ["scope_change", null]);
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
    assert.deepStrictEqual(yield* causes, ["error"]);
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
    assert.deepStrictEqual(yield* causes, ["low_confidence"]);
  }).pipe(Effect.provide(returning(verdict("immaterial", 0.5)))),
);

it.effect(
  "preserves raw model confidence on low_confidence without advancing intent_revision (Fix 3)",
  () =>
    Effect.gen(function* () {
      const outcome = yield* receiveAndClassify();
      assert.strictEqual(outcome.classification, "ambiguous");
      assert.strictEqual(outcome.intentRevision, null);
      assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
      assert.deepStrictEqual(yield* revisionRows, []);
      assert.deepStrictEqual(yield* eventTypes, ["steer.received", "hold.ambiguous"]);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{
        readonly classification: string;
        readonly cause: string;
        readonly confidence: number;
        readonly affected_step_ids_json: string;
        readonly constraints_json: string;
      }>`
        SELECT classification, cause, confidence, affected_step_ids_json, constraints_json
        FROM factory_steering_classifications WHERE command_id = 'command:a'
      `;
      assert.deepStrictEqual(rows, [
        {
          classification: "ambiguous",
          cause: "low_confidence",
          confidence: 0.72,
          affected_step_ids_json: "[]",
          constraints_json: "[]",
        },
      ]);
    }).pipe(
      Effect.provide(
        returning({
          classification: "material",
          confidence: 0.72,
          affectedStepIds: [stepId],
          constraints: ["do not touch foo.ts"],
        }),
      ),
    ),
);

it.effect("keeps confidence 0 on classifier error where no model confidence exists (Fix 3)", () =>
  Effect.gen(function* () {
    const outcome = yield* receiveAndClassify();
    assert.strictEqual(outcome.classification, "ambiguous");
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly cause: string; readonly confidence: number }>`
      SELECT cause, confidence FROM factory_steering_classifications WHERE command_id = 'command:a'
    `;
    assert.deepStrictEqual(rows, [{ cause: "error", confidence: 0 }]);
  }).pipe(
    Effect.provide(
      testLayer(() => Effect.fail(new SteeringClassifierModel.SteeringClassifierModelError({}))),
    ),
  ),
);

it.effect("holds when the classifier times out", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(receiveAndClassify());
    yield* TestClock.adjust("8 seconds");
    const outcome = yield* Fiber.join(fiber);
    assert.strictEqual(outcome.classification, "ambiguous");
    assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
    assert.deepStrictEqual(yield* causes, ["timeout"]);
    // Counted with the runner's refusals (Sol R1 S3).
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly refusal: string | null }>`
      SELECT refusal FROM factory_steering_classifications
    `;
    assert.deepStrictEqual(
      rows.map((row) => row.refusal),
      ["timeout"],
    );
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
    // One prompt for the author, though both receipt and classification found it stale.
    const prompts = (yield* FakeSteeringCoordinator.events).filter(
      (event) => event.type === "steer.needs_confirmation" && event.commandId === "command:b",
    );
    assert.strictEqual(prompts.length, 1);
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

// Fable's Q1 ruling (2026-12-05 22:43 UTC): an immaterial verdict is valid only for the revision
// it was evaluated against. Covered in both orders of classification finishing.
type ModelInput = Parameters<
  SteeringClassifierModel.SteeringClassifierModel["Service"]["classify"]
>[0];

const sendB = makeSend({ commandId: CommandId.make("command:b"), content: "second" });

const receiveBoth = Effect.gen(function* () {
  const receipts = yield* SteeringReceipts.SteeringReceipts;
  yield* receipts.receive(makeSend({ content: "first" }));
  yield* receipts.receive(sendB);
});

const holdsOf = (commandId: CommandId) =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const receipt = Option.getOrThrow(yield* receipts.get(commandId));
    return receipt.holds.map((hold) => [hold.state, hold.classification]);
  });

const seenChanges = (calls: ReadonlyArray<ModelInput>) =>
  calls
    .filter((call) => call.content === "second")
    .map((call) => [call.intentRevision, call.changesSinceSeen.map((change) => change.content)]);

it.effect("re-checks a released immaterial Send when an earlier command turns material", () =>
  Effect.gen(function* () {
    const calls: Array<ModelInput> = [];
    const gate = yield* Deferred.make<SteeringClassifierVerdict>();
    yield* Effect.gen(function* () {
      const classification = yield* SteeringClassification.SteeringClassification;
      yield* receiveBoth;
      const first = yield* Effect.forkChild(classification.classify(CommandId.make("command:a")));
      assert.strictEqual(
        (yield* classification.classify(sendB.commandId)).classification,
        "immaterial",
      );
      assert.deepStrictEqual(yield* holdsOf(sendB.commandId), [["released", "immaterial"]]);

      yield* Deferred.succeed(gate, verdict("material"));
      assert.strictEqual((yield* Fiber.join(first)).intentRevision, 1);
      yield* classification.classify(sendB.commandId);

      assert.deepStrictEqual(yield* holdsOf(sendB.commandId), [["released", "immaterial"]]);
      assert.deepStrictEqual(
        (yield* classificationRows("command:b")).map((row) => row.evaluated_revision),
        [0, 1],
      );
      assert.deepStrictEqual(seenChanges(calls).at(-1), [1, ["first"]]);
      const types = yield* eventTypes;
      assert.strictEqual(types.filter((type) => type === "hold.reopened").length, 1);
    }).pipe(
      Effect.provide(
        testLayer((input) => {
          calls.push(input);
          return input.content === "first"
            ? Deferred.await(gate)
            : Effect.succeed(verdict("immaterial"));
        }),
      ),
    );
  }),
);

it.effect("sends a re-checked Send to confirmation when it is material in the new context", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<SteeringClassifierVerdict>();
    yield* Effect.gen(function* () {
      const classification = yield* SteeringClassification.SteeringClassification;
      const receipts = yield* SteeringReceipts.SteeringReceipts;
      yield* receiveBoth;
      const first = yield* Effect.forkChild(classification.classify(CommandId.make("command:a")));
      yield* classification.classify(sendB.commandId);
      yield* Deferred.succeed(gate, verdict("material"));
      yield* Fiber.join(first);
      yield* classification.classify(sendB.commandId);

      const b = Option.getOrThrow(yield* receipts.get(sendB.commandId));
      assert.strictEqual(b.deliveryState, "needs_confirmation");
      assert.deepStrictEqual(yield* holdsOf(sendB.commandId), [["held", "material"]]);
    }).pipe(
      Effect.provide(
        testLayer((input) =>
          input.content === "first"
            ? Deferred.await(gate)
            : Effect.succeed(
                verdict(input.changesSinceSeen.length > 0 ? "material" : "immaterial"),
              ),
        ),
      ),
    );
  }),
);

it.effect("judges a later Send against an earlier material change that already applied", () => {
  const calls: Array<ModelInput> = [];
  return Effect.gen(function* () {
    const classification = yield* SteeringClassification.SteeringClassification;
    yield* receiveBoth;
    yield* classification.classify(CommandId.make("command:a"));
    yield* classification.classify(sendB.commandId);
    assert.deepStrictEqual(yield* holdsOf(sendB.commandId), [["released", "immaterial"]]);
    assert.deepStrictEqual(seenChanges(calls), [[1, ["first"]]]);
    assert.notInclude(yield* eventTypes, "hold.reopened");
  }).pipe(
    Effect.provide(
      testLayer((input) => {
        calls.push(input);
        return Effect.succeed(verdict(input.content === "first" ? "material" : "immaterial"));
      }),
    ),
  );
});

it.effect("judges again when the revision moves while the verdict is in flight", () =>
  Effect.gen(function* () {
    const calls: Array<ModelInput> = [];
    const gate = yield* Deferred.make<SteeringClassifierVerdict>();
    const entered = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const classification = yield* SteeringClassification.SteeringClassification;
      yield* receiveBoth;
      const second = yield* Effect.forkChild(classification.classify(sendB.commandId));
      yield* Deferred.await(entered);
      yield* classification.classify(CommandId.make("command:a"));
      yield* Deferred.succeed(gate, verdict("immaterial"));
      assert.strictEqual((yield* Fiber.join(second)).classification, "immaterial");

      assert.deepStrictEqual(seenChanges(calls), [
        [0, []],
        [1, ["first"]],
      ]);
      assert.notInclude(yield* eventTypes, "hold.reopened");
    }).pipe(
      Effect.provide(
        testLayer((input) => {
          calls.push(input);
          if (input.content === "first") return Effect.succeed(verdict("material"));
          return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate)));
        }),
      ),
    );
  }),
);

// Sol G1 (Fable 01:11 UTC): withdrawn, kept Blocked by item 4 or delivered, it is never held again.
it.effect("leaves a withdrawn Send alone when an earlier command turns material", () =>
  Effect.gen(function* () {
    const shapes = [
      [
        "adapter_error",
        `delivery_state = 'blocked', blocked_reason = 'adapter_error', delivery_id = 'command:b#1'`,
      ],
      ["delivered", `delivery_state = 'delivered', delivered_at = '2026-12-08T00:00:00.000Z'`],
    ] as const;
    for (const [shape, columns] of shapes) {
      const gate = yield* Deferred.make<SteeringClassifierVerdict>();
      yield* Effect.gen(function* () {
        const classification = yield* SteeringClassification.SteeringClassification;
        const sql = yield* SqlClient.SqlClient;
        yield* receiveBoth;
        const first = yield* Effect.forkChild(classification.classify(CommandId.make("command:a")));
        yield* classification.classify(sendB.commandId);
        yield* sql.unsafe(
          `UPDATE factory_steering_commands SET ${columns},
             withdrawn_at = '2026-12-08T00:00:01.000Z', withdrawn_by = 'pm:alice'
           WHERE command_id = 'command:b'`,
        );
        const before = yield* sql`
          SELECT delivery_state, blocked_reason FROM factory_steering_commands
          WHERE command_id = ${sendB.commandId}
        `;
        yield* Deferred.succeed(gate, verdict("material"));
        yield* Fiber.join(first);
        assert.deepStrictEqual(
          yield* holdsOf(sendB.commandId),
          [["released", "immaterial"]],
          shape,
        );
        assert.notInclude(yield* eventTypes, "hold.reopened", shape);
        // Even with its hold pending again, a material verdict leaves its state alone.
        yield* sql`
          UPDATE factory_steering_holds SET state = 'held', classification = 'pending',
            classified_at = NULL
          WHERE command_id = ${sendB.commandId}
        `;
        yield* classification.classify(sendB.commandId);
        assert.deepStrictEqual(
          yield* sql`
            SELECT delivery_state, blocked_reason FROM factory_steering_commands
            WHERE command_id = ${sendB.commandId}
          `,
          before,
          shape,
        );
        assert.notInclude(yield* eventTypes, "steer.needs_confirmation", shape);
      }).pipe(
        Effect.provide(
          testLayer((input) =>
            input.content === "first"
              ? Deferred.await(gate)
              : Effect.succeed(
                  verdict(input.changesSinceSeen.length > 0 ? "material" : "immaterial"),
                ),
          ),
        ),
      );
    }
  }),
);

it.effect("leaves an Applied Send alone when an earlier command turns material", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<SteeringClassifierVerdict>();
    yield* Effect.gen(function* () {
      const classification = yield* SteeringClassification.SteeringClassification;
      yield* receiveBoth;
      const first = yield* Effect.forkChild(classification.classify(CommandId.make("command:a")));
      yield* classification.classify(sendB.commandId);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE factory_steering_commands SET delivery_state = 'applied'
        WHERE command_id = ${sendB.commandId}
      `;
      yield* Deferred.succeed(gate, verdict("material"));
      yield* Fiber.join(first);
      assert.deepStrictEqual(yield* holdsOf(sendB.commandId), [["released", "immaterial"]]);
      assert.notInclude(yield* eventTypes, "hold.reopened");
    }).pipe(
      Effect.provide(
        testLayer((input) =>
          input.content === "first" ? Deferred.await(gate) : Effect.succeed(verdict("immaterial")),
        ),
      ),
    );
  }),
);

it.effect("judges each reopened Send once at the new revision", () =>
  Effect.gen(function* () {
    const calls: Array<ModelInput> = [];
    const first = yield* Deferred.make<SteeringClassifierVerdict>();
    const secondAgain = yield* Deferred.make<SteeringClassifierVerdict>();
    const thirdAgain = yield* Deferred.make<SteeringClassifierVerdict>();
    yield* Effect.gen(function* () {
      const classification = yield* SteeringClassification.SteeringClassification;
      const receipts = yield* SteeringReceipts.SteeringReceipts;
      const sendC = makeSend({ commandId: CommandId.make("command:c"), content: "third" });
      yield* receiveBoth;
      yield* receipts.receive(sendC);
      const a = yield* Effect.forkChild(classification.classify(CommandId.make("command:a")));
      yield* classification.classify(sendB.commandId);
      yield* classification.classify(sendC.commandId);

      // A turns material and reopens B and C; both re-checks start in the background.
      yield* Deferred.succeed(first, verdict("material"));
      yield* Fiber.join(a);
      // B finishes first; its drain finds C still in flight and must not judge C again.
      yield* Deferred.succeed(secondAgain, verdict("immaterial"));
      yield* classification.classify(sendB.commandId);
      yield* Deferred.succeed(thirdAgain, verdict("immaterial"));
      yield* classification.classify(sendC.commandId);

      const atRevision1 = (content: string) =>
        calls.filter((call) => call.content === content && call.intentRevision === 1).length;
      assert.deepStrictEqual([atRevision1("second"), atRevision1("third")], [1, 1]);
      assert.deepStrictEqual(
        (yield* classificationRows("command:c")).map((row) => row.evaluated_revision),
        [0, 1],
      );
    }).pipe(
      Effect.provide(
        testLayer((input) => {
          calls.push(input);
          if (input.content === "first") return Deferred.await(first);
          if (input.changesSinceSeen.length === 0) return Effect.succeed(verdict("immaterial"));
          return Deferred.await(input.content === "second" ? secondAgain : thirdAgain);
        }),
      ),
    );
  }),
);

const setControl = (mode: "open" | "freeze") =>
  Effect.flatMap(FactoryDrainControl.FactoryDrainControl, (control) =>
    control.set({
      mode,
      setBy: SteeringAuthorId.make("owner:test"),
      role: "owner",
      reason: "drill",
    }),
  );

it.effect("holds a release under freeze, says why once, and releases after the lift", () => {
  let calls = 0;
  return Effect.gen(function* () {
    const classification = yield* SteeringClassification.SteeringClassification;
    yield* setControl("freeze");
    const outcome = yield* receiveAndClassify();
    assert.strictEqual(outcome.classification, "immaterial");
    assert.isTrue(outcome.frozen);
    assert.deepStrictEqual(yield* holds, [["held", "pending"]]);
    yield* classification.classify(CommandId.make("command:a"));
    assert.deepStrictEqual(yield* eventTypes, ["steer.received", "hold.frozen"]);
    yield* setControl("open");
    assert.strictEqual(yield* classification.classifyPending, 1);
    assert.deepStrictEqual(yield* holds, [["released", "immaterial"]]);
    assert.deepStrictEqual(yield* eventTypes, ["steer.received", "hold.frozen", "hold.released"]);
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

it.effect("does not advance the revision for a material verdict until the freeze lifts", () =>
  Effect.gen(function* () {
    const classification = yield* SteeringClassification.SteeringClassification;
    yield* setControl("freeze");
    const outcome = yield* receiveAndClassify(makeSend({ kind: "scope_change" }));
    assert.deepStrictEqual([outcome.classification, outcome.frozen], ["material", true]);
    assert.deepStrictEqual(yield* revisionRows, []);
    assert.deepStrictEqual(yield* holds, [["held", "pending"]]);
    yield* setControl("open");
    yield* classification.classifyPending;
    assert.deepStrictEqual(yield* revisionRows, [{ intent_revision: 1, command_id: "command:a" }]);
    assert.deepStrictEqual(yield* holds, [["released", "material"]]);
  }).pipe(Effect.provide(returning(verdict("immaterial")))),
);

it.effect("still holds an ambiguous verdict as ambiguous under freeze", () =>
  Effect.gen(function* () {
    yield* setControl("freeze");
    const outcome = yield* receiveAndClassify();
    assert.deepStrictEqual([outcome.classification, outcome.frozen], ["ambiguous", false]);
    assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
  }).pipe(Effect.provide(returning(verdict("ambiguous")))),
);

// Fable 21:03 UTC (Sol R1 S1): a stored model verdict releases a hold only when it names the model
// that answered, that model matches the one asked for now, and the Claude Code version is the one
// running now. Otherwise the Send is judged again. No such row is known to exist; this is a guard.
const storedVerdicts: ReadonlyArray<{
  readonly name: string;
  readonly answeredModel: string | null;
  readonly runtimeVersion: string | null;
  readonly judgedAgain: boolean;
}> = [
  {
    name: "no model that answered",
    answeredModel: null,
    runtimeVersion: "0.0.0-test",
    judgedAgain: true,
  },
  {
    name: "another model",
    answeredModel: "claude-sonnet-5-5",
    runtimeVersion: "0.0.0-test",
    judgedAgain: true,
  },
  {
    name: "another Claude Code version",
    answeredModel: "test-model",
    runtimeVersion: "0.0.0-old",
    judgedAgain: true,
  },
  { name: "no version", answeredModel: "test-model", runtimeVersion: null, judgedAgain: true },
  {
    name: "the model and version running now",
    answeredModel: "test-model",
    runtimeVersion: "0.0.0-test",
    judgedAgain: false,
  },
];

it.effect.each(storedVerdicts)(
  "a stored immaterial verdict from $name, frozen then lifted: judged again unless attested",
  (stored) => {
    let calls = 0;
    return Effect.gen(function* () {
      const receipts = yield* SteeringReceipts.SteeringReceipts;
      const classification = yield* SteeringClassification.SteeringClassification;
      const sql = yield* SqlClient.SqlClient;
      yield* setControl("freeze");
      yield* receipts.receive(makeSend());
      yield* sql`
        INSERT INTO factory_steering_classifications (
          command_id, attempt, evaluated_revision, classification, cause, confidence,
          affected_step_ids_json, constraints_json, model, prompt_template, runtime_version,
          answered_model, classified_at
        ) VALUES (
          'command:a', 1, 0, 'immaterial', 'model', 0.99, '[]', '[]', 'test-model',
          'classifier@1', ${stored.runtimeVersion}, ${stored.answeredModel},
          '2026-12-07T20:00:00.000Z'
        )
      `;
      yield* setControl("open");
      yield* classification.classifyPending;
      assert.strictEqual(calls, stored.judgedAgain ? 1 : 0);
      // Judged again, the fresh answer decides, and it is ambiguous: the hold stays.
      assert.deepStrictEqual(
        yield* holds,
        stored.judgedAgain ? [["held", "ambiguous"]] : [["released", "immaterial"]],
      );
    }).pipe(
      Effect.provide(
        testLayer(() =>
          Effect.sync(() => {
            calls += 1;
            return verdict("ambiguous");
          }),
        ),
      ),
    );
  },
);

it.effect("a fresh low-confidence answer from another model is refused as unattested", () =>
  Effect.gen(function* () {
    yield* receiveAndClassify();
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(
      (yield* sql<{ readonly cause: string; readonly refusal: string | null }>`
        SELECT cause, refusal FROM factory_steering_classifications
      `).map((row) => [row.cause, row.refusal]),
      [["error", "unattested"]],
    );
  }).pipe(
    Effect.provide(
      testLayer(() =>
        Effect.succeed({ ...verdict("immaterial", 0.5), answeredModel: "claude-sonnet-5-5" }),
      ),
    ),
  ),
);

it.effect("a fresh answer that names no model, or another, is recorded as a refusal", () =>
  Effect.gen(function* () {
    const outcome = yield* receiveAndClassify();
    assert.strictEqual(outcome.classification, "ambiguous");
    assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(
      (yield* sql<{ readonly cause: string; readonly refusal: string | null }>`
        SELECT cause, refusal FROM factory_steering_classifications
      `).map((row) => [row.cause, row.refusal]),
      [["error", "unattested"]],
    );
  }).pipe(
    Effect.provide(
      testLayer(() =>
        Effect.succeed({ ...verdict("immaterial"), answeredModel: "claude-sonnet-5-5" }),
      ),
    ),
  ),
);

// Fable 21:22 UTC: with no version attested, a stored verdict waits and the Send is judged again;
// the fresh answer is refused with why nothing is attested, so reports count the waits by cause.
it.effect.each(["attestation_timeout", "no_binary", "version_unreadable"] as const)(
  "with the version check refused as %s, a stored verdict waits and the refusal says why",
  (refusal) => {
    let calls = 0;
    return Effect.gen(function* () {
      const receipts = yield* SteeringReceipts.SteeringReceipts;
      const classification = yield* SteeringClassification.SteeringClassification;
      const sql = yield* SqlClient.SqlClient;
      yield* receipts.receive(makeSend());
      // Stored from the model and version that ran before the check failed.
      yield* sql`
        INSERT INTO factory_steering_classifications (
          command_id, attempt, evaluated_revision, classification, cause, confidence,
          affected_step_ids_json, constraints_json, model, prompt_template, runtime_version,
          answered_model, classified_at
        ) VALUES (
          'command:a', 1, 0, 'immaterial', 'model', 0.99, '[]', '[]', 'test-model',
          'classifier@1', '0.0.0-test', 'test-model', '2026-12-07T20:00:00.000Z'
        )
      `;
      const outcome = yield* classification.classify(CommandId.make("command:a"));
      assert.strictEqual(outcome.classification, "ambiguous");
      assert.strictEqual(calls, 1);
      assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
      assert.deepStrictEqual(
        (yield* sql<{ readonly cause: string; readonly refusal: string | null }>`
          SELECT cause, refusal FROM factory_steering_classifications ORDER BY attempt
        `).map((row) => [row.cause, row.refusal]),
        [
          ["model", null],
          ["error", refusal],
        ],
      );
    }).pipe(
      Effect.provide(
        testLayer(
          () =>
            Effect.sync(() => {
              calls += 1;
              return verdict("immaterial");
            }),
          { refusal },
        ),
      ),
    );
  },
);

it.effect("another Send's unattested verdict is not applied by this Send's drain", () =>
  Effect.gen(function* () {
    const classification = yield* SteeringClassification.SteeringClassification;
    const sql = yield* SqlClient.SqlClient;
    yield* receiveBoth;
    // Sent second, its stored verdict names no model that answered.
    yield* sql`
      INSERT INTO factory_steering_classifications (
        command_id, attempt, evaluated_revision, classification, cause, confidence,
        affected_step_ids_json, constraints_json, model, prompt_template, classified_at
      ) VALUES (
        'command:b', 1, 0, 'immaterial', 'model', 0.99, '[]', '[]', 'test-model', 'classifier@1',
        '2026-12-07T20:00:00.000Z'
      )
    `;
    yield* classification.classify(CommandId.make("command:a"));
    assert.deepStrictEqual(yield* holdsOf(CommandId.make("command:a")), [
      ["released", "immaterial"],
    ]);
    assert.notDeepEqual(yield* holdsOf(sendB.commandId), [["released", "immaterial"]]);
  }).pipe(
    Effect.provide(
      testLayer((input) =>
        Effect.succeed(verdict(input.content === "first" ? "immaterial" : "ambiguous")),
      ),
    ),
  ),
);

it.effect(
  "B2-2/B2-3: invokes EvidenceInvalidationHook only when a material verdict advances intent revision",
  () => {
    const seen: Array<SteeringClassification.MaterialRevisionEvent> = [];
    const hookLayer = Layer.succeed(
      SteeringClassification.EvidenceInvalidationHook,
      SteeringClassification.EvidenceInvalidationHook.of({
        onMaterialRevision: (event) =>
          Effect.sync(() => {
            seen.push(event);
          }),
      }),
    );
    const layerWithHook = Layer.mergeAll(SteeringClassification.layer, SteeringReceipts.layer).pipe(
      Layer.provideMerge(hookLayer),
      Layer.provideMerge(
        Layer.succeed(
          SteeringClassifierModel.SteeringClassifierModel,
          FakeSteeringClassifierModel.make(() =>
            Effect.succeed({
              classification: "material",
              confidence: 0.96,
              affectedStepIds: [FactoryStepId.make("step:verify")],
              constraints: [],
            }),
          ),
        ),
      ),
      Layer.provideMerge(FactoryDrainControl.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(
        FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: attempt1 } }),
      ),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );

    return Effect.gen(function* () {
      const outcome = yield* receiveAndClassify();
      assert.strictEqual(outcome.classification, "material");
      assert.strictEqual(outcome.intentRevision, 1);
      assert.strictEqual(seen.length, 1);
      assert.deepStrictEqual(seen[0], {
        requestId,
        commandId: CommandId.make("command:a"),
        intentRevision: FactoryIntentRevision.make(1),
        affectedStepIds: [stepId, FactoryStepId.make("step:verify")],
      });
    }).pipe(Effect.provide(layerWithHook));
  },
);

it.effect.each([
  {
    content: "Thanks",
    constraints: ["no Android files"],
    affectedStepIds: [],
    refusal: "conflicting_scope",
  },
  { content: "Thanks", constraints: [], affectedStepIds: [stepId], refusal: "conflicting_scope" },
  {
    content: "Thanks. Correction: leave Android alone.",
    constraints: [],
    affectedStepIds: [],
    refusal: "possible_correction",
  },
  {
    content: "Please don’t change the schema.",
    constraints: [],
    affectedStepIds: [],
    refusal: "possible_correction",
  },
])(
  "holds an immaterial answer conflicting with $content ($refusal)",
  ({ content, constraints, affectedStepIds, refusal }) =>
    Effect.gen(function* () {
      const result = yield* receiveAndClassify(makeSend({ content }));
      assert.strictEqual(result.classification, "ambiguous");
      assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
      assert.deepStrictEqual(yield* revisionRows, []);
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(
        yield* sql`SELECT refusal, confidence FROM factory_steering_classifications`,
        [{ refusal, confidence: 0.95 }],
      );
    }).pipe(Effect.provide(returning({ ...verdict("immaterial"), constraints, affectedStepIds }))),
);

it.effect(
  "checks saved verdicts against the correction policy before releasing a frozen hold",
  () =>
    Effect.gen(function* () {
      yield* setControl("freeze");
      yield* receiveAndClassify();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_steering_classifications SET constraints_json = '["no Android files"]'`;
      yield* setControl("open");
      yield* (yield* SteeringClassification.SteeringClassification).classifyPending;
      assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
      assert.deepStrictEqual(yield* causes, ["model", "error"]);
    }).pipe(Effect.provide(returning(verdict("immaterial")))),
);

it.effect("does not release a cached model verdict with missing revision history", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* setControl("freeze");
    yield* receiveAndClassify();
    yield* sql`UPDATE fake_requests SET revision = 1`;
    yield* sql`UPDATE factory_steering_classifications SET evaluated_revision = 1`;
    yield* setControl("open");
    yield* (yield* SteeringClassification.SteeringClassification).classifyPending;
    assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
    assert.deepStrictEqual(yield* causes, ["model", "error"]);
  }).pipe(Effect.provide(returning(verdict("immaterial")))),
);

it.effect("never describes missing revision history to the model as no changes", () => {
  let calls = 0;
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO fake_requests VALUES (${requestId}, 1)`;
    yield* receiveAndClassify();
    assert.strictEqual(calls, 0);
    assert.deepStrictEqual(yield* holds, [["held", "ambiguous"]]);
    assert.deepStrictEqual(yield* sql`SELECT refusal FROM factory_steering_classifications`, [
      { refusal: "incomplete_revision_history" },
    ]);
  }).pipe(
    Effect.provide(
      testLayer(() => {
        calls++;
        return Effect.succeed(verdict("immaterial"));
      }),
    ),
  );
});

it.effect(
  "requires a complete scope including the original target before reusing earlier proof",
  () =>
    Effect.gen(function* () {
      const leavesSteps = yield* makeRevisionsLeaveSteps;
      const sql = yield* SqlClient.SqlClient;
      yield* receiveAndClassify(makeSend({ kind: "scope_change" }));
      const unrelated = leavesSteps({ requestId, from: 0, stepIds: ["step:verify"] });
      assert.isTrue(yield* unrelated);
      assert.isFalse(yield* leavesSteps({ requestId, from: 0, stepIds: [stepId] }));
      for (const scope of ["[]", '["step:other"]', "malformed"]) {
        yield* sql`UPDATE factory_steering_revisions SET affected_step_ids_json = ${scope}`;
        assert.isFalse(yield* unrelated);
      }
    }).pipe(Effect.provide(returning(verdict("material")))),
);
