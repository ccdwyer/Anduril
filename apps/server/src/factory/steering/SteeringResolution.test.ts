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
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SteeringClassification from "./SteeringClassification.ts";
import * as SteeringClassifierModel from "./SteeringClassifierModel.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as SteeringResolution from "./SteeringResolution.ts";
import * as FakeSteeringClassifierModel from "./testing/FakeSteeringClassifierModel.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const requestId = FactoryRequestId.make("request:1");
const stepId = FactoryStepId.make("step:build");
const attempt1 = FactoryAttemptId.make("attempt:1");
const alice = SteeringAuthorId.make("pm:alice");
const bob = SteeringAuthorId.make("pm:bob");
const owner = SteeringAuthorId.make("owner:olga");
const commandA = CommandId.make("command:a");

const makeSend = (overrides: Partial<SteeringSend> = {}): SteeringSend => ({
  commandId: commandA,
  author: alice,
  requestId,
  target: { stepId, seenAttemptId: attempt1 },
  expectedIntentRevision: FactoryIntentRevision.make(0),
  kind: "steer",
  content: "Use the blue button.",
  ...overrides,
});

const verdict = (
  classification: SteeringClassifierVerdict["classification"],
): SteeringClassifierVerdict => ({
  classification,
  confidence: 0.95,
  affectedStepIds: [],
  constraints: [],
});

/** Each escalation as written when it fired: its level and who it went to, or why nobody. */
const escalated = Effect.map(FakeSteeringCoordinator.events, (events) =>
  events.flatMap((event) => {
    if (event.type !== "hold.escalated") return [];
    const { type: _type, holdId: _holdId, commandId: _commandId, ...written } = event;
    return [written];
  }),
);
const toAuthor = { level: "author", recipient: alice } as const;
const toOwner = { level: "owner", recipient: owner } as const;

const testLayer = (
  classification: SteeringClassifierVerdict["classification"],
  deadlines = SteeringResolution.DEFAULT_ESCALATION_DEADLINES,
) => testLayerOn(SteeringResolution.layerWith(deadlines), classification);

const defaultDeadlines = SteeringResolution.layerWith(
  SteeringResolution.DEFAULT_ESCALATION_DEADLINES,
);

const testLayerOn = (
  resolutionLayer: typeof SteeringResolution.layer,
  classification: SteeringClassifierVerdict["classification"],
  coordinatorState: Parameters<typeof FakeSteeringCoordinator.layer>[0] = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    owner,
  },
) =>
  resolutionLayer.pipe(
    Layer.provideMerge(Layer.mergeAll(SteeringClassification.layer, SteeringReceipts.layer)),
    Layer.provideMerge(
      Layer.succeed(
        SteeringClassifierModel.SteeringClassifierModel,
        FakeSteeringClassifierModel.make(() => Effect.succeed(verdict(classification))),
      ),
    ),
    Layer.provideMerge(FactoryDrainControl.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FakeSteeringCoordinator.layer(coordinatorState)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

const receipt = (commandId = commandA) =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    return Option.getOrThrow(yield* receipts.get(commandId));
  });

const holdStates = (commandId = commandA) =>
  Effect.map(receipt(commandId), (found) =>
    found.holds.map((hold) => [hold.state, hold.classification]),
  );

const eventTypes = Effect.map(FakeSteeringCoordinator.events, (events) =>
  events.map((event) => event.type),
);

/** The held hold's escalation as recorded for the composer: level, recipient, why nobody. */
const recipientRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly escalation_level: string | null;
    readonly escalation_recipient: string | null;
    readonly escalation_recipient_missing: string | null;
  }>`
    SELECT escalation_level, escalation_recipient, escalation_recipient_missing
    FROM factory_steering_holds WHERE command_id = ${commandA}
  `;
  return rows.map((row) => [
    row.escalation_level,
    row.escalation_recipient,
    row.escalation_recipient_missing,
  ]);
});

const revisionRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly intent_revision: number; readonly command_id: string }>`
    SELECT intent_revision, command_id FROM factory_steering_revisions ORDER BY intent_revision
  `;
});

const receiveAndClassify = (send: SteeringSend) =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const classification = yield* SteeringClassification.SteeringClassification;
    yield* receipts.receive(send);
    return yield* classification.classify(send.commandId);
  });

// Lets the background classification that a resolution started run to completion.
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

// Two material commands; the second (bob's) loses the revision and waits for confirmation.
const competingMaterial = Effect.gen(function* () {
  yield* receiveAndClassify(makeSend({ kind: "scope_change" }));
  yield* receiveAndClassify(
    makeSend({ commandId: CommandId.make("command:b"), author: bob, kind: "scope_change" }),
  );
});

it.effect("confirm advances a stale material command from the current revision", () =>
  Effect.gen(function* () {
    yield* competingMaterial;
    const resolution = yield* SteeringResolution.SteeringResolution;
    const commandB = CommandId.make("command:b");
    const seenIntentRevision = FactoryIntentRevision.make(1);
    assert.strictEqual((yield* receipt(commandB)).deliveryState, "needs_confirmation");

    const result = yield* resolution.confirm({
      commandId: commandB,
      actor: bob,
      seenIntentRevision,
    });
    assert.isFalse(result.alreadyDone);
    yield* settle;

    assert.strictEqual((yield* receipt(commandB)).deliveryState, "received");
    assert.deepStrictEqual(yield* holdStates(commandB), [["released", "material"]]);
    assert.deepStrictEqual(yield* revisionRows, [
      { intent_revision: 1, command_id: "command:a" },
      { intent_revision: 2, command_id: "command:b" },
    ]);
    assert.include(yield* eventTypes, "steer.confirmed");
    assert.isTrue(
      (yield* resolution.confirm({ commandId: commandB, actor: bob, seenIntentRevision }))
        .alreadyDone,
    );
  }).pipe(Effect.provide(testLayer("immaterial"))),
);

it.effect("only the author or the project owner may resolve a command", () =>
  Effect.gen(function* () {
    yield* competingMaterial;
    const resolution = yield* SteeringResolution.SteeringResolution;
    const commandB = CommandId.make("command:b");
    const seenIntentRevision = FactoryIntentRevision.make(1);
    const refused = yield* Effect.flip(
      resolution.confirm({ commandId: commandB, actor: alice, seenIntentRevision }),
    );
    assert.strictEqual(refused._tag, "SteeringResolutionRefused");
    assert.strictEqual(
      refused._tag === "SteeringResolutionRefused" && refused.reason,
      "not_permitted",
    );
    assert.isFalse(
      (yield* resolution.confirm({ commandId: commandB, actor: owner, seenIntentRevision }))
        .alreadyDone,
    );
  }).pipe(Effect.provide(testLayer("immaterial"))),
);

it.effect("confirm is refused unless the command waits for confirmation", () =>
  Effect.gen(function* () {
    yield* receiveAndClassify(makeSend());
    const resolution = yield* SteeringResolution.SteeringResolution;
    const refused = yield* Effect.flip(
      resolution.confirm({
        commandId: commandA,
        actor: alice,
        seenIntentRevision: FactoryIntentRevision.make(0),
      }),
    );
    assert.strictEqual(
      refused._tag === "SteeringResolutionRefused" && refused.reason,
      "wrong_state",
    );
  }).pipe(Effect.provide(testLayer("immaterial"))),
);

it.effect("withdraw ends a held command and keeps it out of classification", () =>
  Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const resolution = yield* SteeringResolution.SteeringResolution;
    const classification = yield* SteeringClassification.SteeringClassification;
    yield* receipts.receive(makeSend());
    assert.isFalse((yield* resolution.withdraw({ commandId: commandA, actor: alice })).alreadyDone);
    assert.isTrue((yield* resolution.withdraw({ commandId: commandA, actor: alice })).alreadyDone);

    assert.strictEqual((yield* receipt()).deliveryState, "withdrawn");
    assert.deepStrictEqual(yield* holdStates(), [["withdrawn", "pending"]]);
    assert.strictEqual(yield* classification.classifyPending, 0);
    assert.deepStrictEqual(yield* eventTypes, [
      "steer.received",
      "hold.withdrawn",
      "steer.withdrawn",
    ]);
  }).pipe(Effect.provide(testLayer("immaterial"))),
);

it.effect("clarify settles an ambiguous hold with the actor's classification", () =>
  Effect.gen(function* () {
    yield* receiveAndClassify(makeSend());
    assert.deepStrictEqual(yield* holdStates(), [["held", "ambiguous"]]);
    const resolution = yield* SteeringResolution.SteeringResolution;

    yield* resolution.clarify({ commandId: commandA, actor: alice, classification: "material" });
    yield* settle;
    assert.deepStrictEqual(yield* holdStates(), [["released", "material"]]);
    assert.deepStrictEqual(yield* revisionRows, [{ intent_revision: 1, command_id: "command:a" }]);
    assert.isTrue(
      (yield* resolution.clarify({ commandId: commandA, actor: alice, classification: "material" }))
        .alreadyDone,
    );
  }).pipe(Effect.provide(testLayer("ambiguous"))),
);

it.effect("an abandoned hold escalates to the author, then the owner, and is never released", () =>
  Effect.gen(function* () {
    yield* receiveAndClassify(makeSend());
    const resolution = yield* SteeringResolution.SteeringResolution;

    yield* TestClock.adjust("9 minutes");
    assert.strictEqual(yield* resolution.escalateDue, 0);
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* resolution.escalateDue, 1);
    assert.strictEqual(yield* resolution.escalateDue, 0);
    yield* TestClock.adjust("20 minutes");
    assert.strictEqual(yield* resolution.escalateDue, 1);
    yield* TestClock.adjust("10 hours");
    assert.strictEqual(yield* resolution.escalateDue, 0);

    assert.deepStrictEqual(yield* escalated, [toAuthor, toOwner]);
    assert.deepStrictEqual(yield* holdStates(), [["held", "ambiguous"]]);
  }).pipe(Effect.provide(testLayer("ambiguous"))),
);

const withEnv = (env: Record<string, string>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("the server's deadlines are register D8's unless the environment shortens them", () =>
  Effect.gen(function* () {
    const unset = yield* SteeringResolution.escalationDeadlinesConfig.pipe(withEnv({}));
    assert.deepStrictEqual(
      [Duration.toMillis(unset.author), Duration.toMillis(unset.owner)],
      [10 * 60_000, 30 * 60_000],
    );
    // An unordered or empty pair stops the server from starting.
    for (const [author, owner] of [
      ["2000", "2000"],
      ["4000", "2000"],
      ["0", "2000"],
    ] as const) {
      const failed = yield* Effect.flip(
        SteeringResolution.escalationDeadlinesConfig.pipe(
          withEnv({
            T3CODE_FACTORY_STEERING_ESCALATION_AUTHOR_MS: author,
            T3CODE_FACTORY_STEERING_ESCALATION_OWNER_MS: owner,
          }),
        ),
      );
      assert.strictEqual(failed._tag, "SteeringEscalationDeadlinesInvalid");
    }
  }),
);

it.effect("the drill's shortened deadlines reach the server's escalation", () =>
  Effect.gen(function* () {
    yield* receiveAndClassify(makeSend());
    const resolution = yield* SteeringResolution.SteeringResolution;
    yield* TestClock.adjust("1999 millis");
    assert.strictEqual(yield* resolution.escalateDue, 0);
    yield* TestClock.adjust("1 millis");
    assert.strictEqual(yield* resolution.escalateDue, 1);
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual(yield* resolution.escalateDue, 1);
    yield* TestClock.adjust("8 seconds");
    assert.strictEqual(yield* resolution.escalateDue, 0);
    assert.deepStrictEqual(yield* escalated, [toAuthor, toOwner]);
    assert.deepStrictEqual(yield* holdStates(), [["held", "ambiguous"]]);
  }).pipe(
    Effect.provide(testLayerOn(SteeringResolution.layer, "ambiguous")),
    withEnv({
      T3CODE_FACTORY_STEERING_ESCALATION_AUTHOR_MS: "2000",
      T3CODE_FACTORY_STEERING_ESCALATION_OWNER_MS: "4000",
    }),
  ),
);

it.effect("confirm is refused when the intent moved after the actor saw it", () =>
  Effect.gen(function* () {
    yield* competingMaterial;
    yield* receiveAndClassify(
      makeSend({
        commandId: CommandId.make("command:c"),
        kind: "scope_change",
        expectedIntentRevision: FactoryIntentRevision.make(1),
      }),
    );
    const resolution = yield* SteeringResolution.SteeringResolution;
    const commandB = CommandId.make("command:b");
    const refused = yield* Effect.flip(
      resolution.confirm({
        commandId: commandB,
        actor: bob,
        seenIntentRevision: FactoryIntentRevision.make(1),
      }),
    );
    assert.strictEqual(
      refused._tag === "SteeringResolutionRefused" && refused.reason,
      "revision_moved",
    );
    assert.strictEqual((yield* receipt(commandB)).deliveryState, "needs_confirmation");
  }).pipe(Effect.provide(testLayer("immaterial"))),
);

it.effect("a late first sweep escalates to the author, then the owner", () =>
  Effect.gen(function* () {
    yield* receiveAndClassify(makeSend());
    const resolution = yield* SteeringResolution.SteeringResolution;
    yield* TestClock.adjust("31 minutes");
    assert.strictEqual(yield* resolution.escalateDue, 1);
    assert.deepStrictEqual(yield* escalated, [toAuthor, toOwner]);
    assert.strictEqual(yield* resolution.escalateDue, 0);
  }).pipe(Effect.provide(testLayer("ambiguous"))),
);

it.effect("each escalation keeps the principal it was addressed to when it fired", () => {
  const coordinator: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    owner,
  };
  return Effect.gen(function* () {
    yield* receiveAndClassify(makeSend());
    const resolution = yield* SteeringResolution.SteeringResolution;
    yield* TestClock.adjust("10 minutes");
    assert.strictEqual(yield* resolution.escalateDue, 1);
    // The request changes owner after the author's escalation: the owner's names the new one.
    coordinator.owner = SteeringAuthorId.make("owner:oscar");
    yield* TestClock.adjust("20 minutes");
    assert.strictEqual(yield* resolution.escalateDue, 1);
    // And a later change rewrites neither.
    coordinator.owner = SteeringAuthorId.make("owner:otto");
    const sent = [
      toAuthor,
      { level: "owner", recipient: SteeringAuthorId.make("owner:oscar") } as const,
    ];
    assert.deepStrictEqual(yield* escalated, sent);
    assert.deepStrictEqual(yield* recipientRows, [["owner", "owner:oscar", null]]);
  }).pipe(Effect.provide(testLayerOn(defaultDeadlines, "ambiguous", coordinator)));
});

it.effect("an escalation with nobody to receive it still fires, null with the reason", () =>
  Effect.gen(function* () {
    yield* receiveAndClassify(makeSend());
    const sql = yield* SqlClient.SqlClient;
    // An author that does not read as a principal, as from a store written by hand.
    yield* sql`UPDATE factory_steering_commands SET author = ' ' WHERE command_id = ${commandA}`;
    const resolution = yield* SteeringResolution.SteeringResolution;
    yield* TestClock.adjust("10 minutes");
    assert.strictEqual(yield* resolution.escalateDue, 1);
    assert.deepStrictEqual(yield* recipientRows, [["author", null, "no_author"]]);
    yield* TestClock.adjust("20 minutes");
    assert.strictEqual(yield* resolution.escalateDue, 1);
    assert.deepStrictEqual(yield* escalated, [
      { level: "author", recipient: null, recipientMissingReason: "no_author" },
      { level: "owner", recipient: null, recipientMissingReason: "no_project_owner" },
    ]);
    assert.deepStrictEqual(yield* recipientRows, [["owner", null, "no_project_owner"]]);
    // Time never releases it.
    yield* TestClock.adjust("10 hours");
    assert.strictEqual(yield* resolution.escalateDue, 0);
    assert.deepStrictEqual(yield* holdStates(), [["held", "ambiguous"]]);
  }).pipe(
    Effect.provide(
      testLayerOn(defaultDeadlines, "ambiguous", {
        step: { _tag: "Active", currentAttemptId: attempt1 },
      }),
    ),
  ),
);

it.effect("withdrawing an earlier pending Send lets a queued material Send apply", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<SteeringClassifierVerdict>();
    yield* Effect.gen(function* () {
      const receipts = yield* SteeringReceipts.SteeringReceipts;
      const resolution = yield* SteeringResolution.SteeringResolution;
      const classification = yield* SteeringClassification.SteeringClassification;
      const commandB = CommandId.make("command:b");
      yield* receipts.receive(makeSend({ content: "first" }));
      yield* receipts.receive(makeSend({ commandId: commandB, author: bob, kind: "scope_change" }));
      yield* classification.start(commandA);
      assert.isTrue((yield* classification.classify(commandB)).queuedBehindEarlier);

      yield* resolution.withdraw({ commandId: commandA, actor: alice });
      yield* settle;
      assert.deepStrictEqual(yield* holdStates(commandB), [["released", "material"]]);
      assert.deepStrictEqual(yield* revisionRows, [
        { intent_revision: 1, command_id: "command:b" },
      ]);
    }).pipe(
      Effect.provide(
        SteeringResolution.layerWith(SteeringResolution.DEFAULT_ESCALATION_DEADLINES).pipe(
          Layer.provideMerge(Layer.mergeAll(SteeringClassification.layer, SteeringReceipts.layer)),
          Layer.provideMerge(
            Layer.succeed(
              SteeringClassifierModel.SteeringClassifierModel,
              FakeSteeringClassifierModel.make(() => Deferred.await(gate)),
            ),
          ),
          Layer.provideMerge(FactoryDrainControl.layer),
          Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
          Layer.provideMerge(
            FakeSteeringCoordinator.layer({
              step: { _tag: "Active", currentAttemptId: attempt1 },
              owner,
            }),
          ),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    );
  }),
);

it.effect("requires confirmation before an immaterial clarification can release a stale send", () =>
  Effect.gen(function* () {
    yield* receiveAndClassify(makeSend({ kind: "scope_change" }));
    const commandId = CommandId.make("command:b");
    yield* receiveAndClassify(makeSend({ commandId }));
    const resolution = yield* SteeringResolution.SteeringResolution;
    const clarify = resolution.clarify({ commandId, actor: alice, classification: "immaterial" });
    const refused = yield* Effect.flip(clarify);
    assert.strictEqual(
      refused._tag === "SteeringResolutionRefused" && refused.reason,
      "revision_moved",
    );
    assert.deepStrictEqual(yield* holdStates(commandId), [["held", "ambiguous"]]);
    yield* resolution.confirm({
      commandId,
      actor: alice,
      seenIntentRevision: FactoryIntentRevision.make(1),
    });
    yield* clarify;
    yield* (yield* SteeringClassification.SteeringClassification).classify(commandId);
    assert.deepStrictEqual(yield* holdStates(commandId), [["released", "immaterial"]]);
  }).pipe(Effect.provide(testLayer("ambiguous"))),
);
