import { assert, it } from "@effect/vitest";
import {
  CommandId,
  FactoryAttemptId,
  type FactoryControlMode,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  RunId,
  SteeringAuthorId,
  type SteeringSend,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringDeliveryAdapter from "./SteeringDeliveryAdapter.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as SteeringRouting from "./SteeringRouting.ts";
import * as SteeringStopHolds from "./SteeringStopHolds.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const requestId = FactoryRequestId.make("request:1");
const stepId = FactoryStepId.make("step:build");
const attempt1 = FactoryAttemptId.make("attempt:1");
const nextAttempt = FactoryAttemptId.make("attempt:next");
const run2 = RunId.make("run:2");
const commandId = CommandId.make("command:a");

const makeSend = (overrides: Partial<SteeringSend> = {}): SteeringSend => ({
  commandId,
  author: SteeringAuthorId.make("pm:alice"),
  requestId,
  target: { stepId, seenAttemptId: attempt1 },
  expectedIntentRevision: FactoryIntentRevision.make(0),
  kind: "steer",
  content: "Use the new icon.",
  ...overrides,
});

const claude: SteeringDeliveryAdapter.SteeringDeliveryCapabilities = {
  sameTurn: true,
  nextTurn: true,
  waitsForTools: true,
};
/** Claude's Q8 rules alone: what it does with a hand-off after its turn is the last word. */
const claudeQueueOnly: SteeringDeliveryAdapter.SteeringDeliveryCapabilities = {
  sameTurn: true,
  nextTurn: false,
  waitsForTools: true,
};
const codex: SteeringDeliveryAdapter.SteeringDeliveryCapabilities = {
  sameTurn: true,
  nextTurn: true,
  waitsForTools: false,
};

type DeliverInput = Parameters<
  SteeringDeliveryAdapter.SteeringDeliveryAdapter["Service"]["deliver"]
>[0];
type ContinueInput = Parameters<
  SteeringDeliveryAdapter.SteeringDeliveryAdapter["Service"]["continueTurn"]
>[0];

interface FakeAdapter {
  capabilities: SteeringDeliveryAdapter.SteeringDeliveryCapabilities | null | "error";
  ack: SteeringDeliveryAdapter.SteeringDeliveryAck | "error";
  /** Runs when routing asks for capabilities, before the claim. */
  onCapabilities?: Effect.Effect<void, never, FactoryDrainControl.FactoryDrainControl>;
  /** Runs inside the hand-off, before the ack is returned. */
  onDeliver?: (input: DeliverInput) => Effect.Effect<void>;
  delivered: Array<DeliverInput>;
  /** "die" stands in for the process exiting during the call. */
  continueAck: SteeringDeliveryAdapter.SteeringContinuationAck | "error" | "die";
  /** Replaces continueAck when set. */
  onContinue?: (
    input: ContinueInput,
  ) => Effect.Effect<SteeringDeliveryAdapter.SteeringContinuationAck>;
  continued: Array<ContinueInput>;
  /** Whether the continuation's run has ended upstream. */
  runEnded?: boolean;
  /** Runs while upstream is asked whether the continuation's run ended. */
  onContinuationEnded?: Effect.Effect<void>;
}

const fakeAdapter = (overrides: Partial<FakeAdapter> = {}): FakeAdapter => ({
  capabilities: codex,
  ack: { _tag: "Acknowledged", level: "recorded" },
  delivered: [],
  continueAck: { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] },
  continued: [],
  ...overrides,
});

/** A step whose attempt 1 is running turn 7; tests change it as upstream moves on. */
const activeState = (): FakeSteeringCoordinator.FakeCoordinatorState => ({
  step: { _tag: "Active", currentAttemptId: attempt1 },
  turnEpoch: 7,
});

/** Attempt 1's run ends (condition (i)4), so the continuation recorded for it may start. */
const endAttempt = (state: FakeSteeringCoordinator.FakeCoordinatorState) =>
  Effect.gen(function* () {
    state.step = { _tag: "Ended", lastAttemptId: attempt1 };
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* routing.attemptEnded({ attemptId: attempt1 });
  });

/** The continuation's run registers as the step's next attempt, its first turn begun. */
/** When upstream began the continuation's first turn. */
const nextTurnAtMs = 1_000;
const registerNext = Effect.flatMap(SteeringRouting.SteeringRouting, (routing) =>
  Effect.andThen(
    routing.attemptRegistered({ attemptId: nextAttempt, runId: run2 }),
    routing.turnStarted({ attemptId: nextAttempt, turnEpoch: 1, observedAtMs: nextTurnAtMs }),
  ),
);

const testLayer = (
  adapter: FakeAdapter,
  state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
  },
  initialRevision = 0,
) =>
  Layer.mergeAll(
    SteeringRouting.layerWith({ toolWaitBoundMs: SteeringRouting.DEFAULT_TOOL_WAIT_BOUND_MS }),
    SteeringReceipts.layer,
  ).pipe(
    Layer.provideMerge(
      Layer.effect(
        SteeringDeliveryAdapter.SteeringDeliveryAdapter,
        Effect.gen(function* () {
          const control = yield* FactoryDrainControl.FactoryDrainControl;
          const fail = (operation: string) =>
            Effect.fail(new SteeringDeliveryAdapter.SteeringDeliveryError({ operation }));
          return SteeringDeliveryAdapter.SteeringDeliveryAdapter.of({
            capabilities: () =>
              adapter.capabilities === "error"
                ? fail("capabilities")
                : (adapter.onCapabilities ?? Effect.void).pipe(
                    Effect.provideService(FactoryDrainControl.FactoryDrainControl, control),
                    Effect.as(adapter.capabilities),
                  ),
            deliver: (input) =>
              Effect.gen(function* () {
                adapter.delivered.push(input);
                if (adapter.onDeliver !== undefined) yield* adapter.onDeliver(input);
                if (adapter.ack === "error") return yield* fail("deliver");
                return adapter.ack;
              }),
            continueTurn: (input) =>
              Effect.gen(function* () {
                adapter.continued.push(input);
                if (adapter.onContinue !== undefined) return yield* adapter.onContinue(input);
                if (adapter.continueAck === "error") return yield* fail("continueTurn");
                if (adapter.continueAck === "die") return yield* Effect.die("process exited");
                return adapter.continueAck;
              }),
            continuationEnded: () =>
              Effect.suspend(() => adapter.onContinuationEnded ?? Effect.void).pipe(
                Effect.andThen(Effect.sync(() => adapter.runEnded ?? false)),
              ),
          });
        }),
      ),
    ),
    Layer.provideMerge(FactoryDrainControl.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FakeSteeringCoordinator.layer(state, initialRevision)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

const receive = (send: SteeringSend = makeSend()) =>
  Effect.flatMap(SteeringReceipts.SteeringReceipts, (receipts) => receipts.receive(send));

const deliveryEvents = Effect.map(FakeSteeringCoordinator.events, (events) =>
  events.filter((event) => event.type.startsWith("steer.") && event.type !== "steer.received"),
);

const firstDelivery = `${commandId}#1`;
const secondDelivery = `${commandId}#2`;

const setState = (state: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`
      UPDATE factory_steering_commands SET delivery_state = ${state}
      WHERE command_id = ${commandId}
    `.pipe(Effect.orDie),
  );

const commandState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly delivery_state: string;
    readonly delivered_at: string | null;
    readonly blocked_reason: string | null;
  }>`
    SELECT delivery_state, delivered_at, blocked_reason FROM factory_steering_commands
    WHERE command_id = ${commandId}
  `;
  return row;
});

const duplicateAt = (id: CommandId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly duplicate_at: string | null }>`
      SELECT duplicate_at FROM factory_steering_commands WHERE command_id = ${id}
    `.pipe(Effect.orDie);
    return row?.duplicate_at ?? null;
  });

const resendRefusal = (send: SteeringSend) =>
  receive(send).pipe(
    Effect.flip,
    Effect.map((error) =>
      error._tag === "SteeringResendRefused"
        ? { reason: error.reason, resentAs: error.resentAs }
        : error._tag,
    ),
  );

it.effect("delivers into the open turn and records the acknowledgment level", () => {
  const adapter = fakeAdapter();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    const outcome = yield* routing.route(commandId);
    assert.deepStrictEqual(outcome, { _tag: "Delivered", level: "recorded" });
    assert.strictEqual(adapter.delivered[0]?.turnEpoch, 7);
    assert.strictEqual(adapter.delivered[0]?.deliveryId, firstDelivery);
    // The agent reads the factory header first, then the person's text unchanged (17:50 UTC).
    assert.strictEqual(
      adapter.delivered[0]?.content,
      '[Factory correction command:a · revision pending]\nUse the new icon.\n\nWhen you act on this correction, first say "Acting on command:a".',
    );
    assert.deepStrictEqual(yield* deliveryEvents, [
      {
        type: "steer.routed",
        commandId,
        deliveryState: "routed",
        attemptId: attempt1,
        deliveryId: firstDelivery,
        nextTurn: false,
      },
      {
        type: "steer.delivered",
        commandId,
        deliveryState: "delivered",
        attemptId: attempt1,
        deliveryId: firstDelivery,
        level: "recorded",
      },
    ]);
    // A second route, or a racing one, never hands the Send off again.
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "NotRoutable",
      deliveryState: "delivered",
    });
    assert.strictEqual(adapter.delivered.length, 1);
  }).pipe(Effect.provide(testLayer(adapter)));
});

/** The command was classified material at `revision` (Q4). */
const boundTo = (revision: number) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`
      INSERT INTO factory_steering_revisions (
        request_id, intent_revision, command_id, affected_step_ids_json, constraints_json,
        created_at
      ) VALUES (${requestId}, ${revision}, ${commandId}, '[]', '[]', '1970-01-01T00:00:00.000Z')
    `.pipe(Effect.orDie),
  );

const revisionDelivered = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{
    readonly revision_delivered: number | null;
    readonly revision_delivered_ms: number | null;
  }>`
    SELECT revision_delivered, revision_delivered_ms FROM factory_steering_commands
    WHERE command_id = ${commandId}
  `.pipe(
    Effect.orDie,
    Effect.map(([row]) => [row?.revision_delivered ?? null, row?.revision_delivered_ms ?? null]),
  ),
);

const followUpOf = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ readonly delivery_id: string; readonly state: string; readonly failure: string | null }>`
    SELECT delivery_id, state, failure FROM factory_steering_revision_followups
    WHERE command_id = ${commandId}
  `.pipe(Effect.orDie),
);

it.effect("a header that names the revision delivers it with the steer (Q4 4b)", () => {
  const adapter = fakeAdapter();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* boundTo(1);
    yield* TestClock.adjust(5_000);
    yield* routing.route(commandId);
    assert.include(
      adapter.delivered[0]?.content,
      "[Factory correction command:a · intent revision 1]",
    );
    assert.deepStrictEqual(yield* revisionDelivered, [1, 5_000]);
    // Nothing more to send.
    assert.strictEqual(yield* routing.followUpRevisions(), 0);
    assert.lengthOf(adapter.delivered, 1);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("a revision bound after delivery reaches the agent by one follow-up (Q4 4b)", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "recorded" });
    yield* boundTo(1);
    assert.strictEqual(yield* routing.followUpRevisions(), 1);
    const followUp = adapter.delivered[1];
    assert.strictEqual(followUp?.deliveryId, `${commandId}#r1`);
    assert.strictEqual(followUp?.turnEpoch, 7);
    assert.strictEqual(
      followUp?.content,
      '[Factory correction command:a · intent revision 1]\nThe correction above is now bound to intent revision 1.\n\nWhen you act on this correction, first say "Acting on command:a at intent revision 1".',
    );
    // Not yet received: the revision has not reached the agent.
    assert.deepStrictEqual(yield* revisionDelivered, [null, null]);
    // At most one follow-up.
    assert.strictEqual(yield* routing.followUpRevisions(), 0);
    yield* TestClock.adjust(2_000);
    assert.deepStrictEqual(
      yield* routing.acknowledge({ commandId, deliveryId: `${commandId}#r1`, level: "recorded" }),
      { recorded: true },
    );
    assert.deepStrictEqual(yield* revisionDelivered, [1, 2_000]);
    assert.deepStrictEqual(yield* followUpOf, [
      { delivery_id: `${commandId}#r1`, state: "delivered", failure: null },
    ]);
    // The steer's own hand-off is untouched.
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    assert.lengthOf(adapter.delivered, 2);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("a follow-up that cannot reach the agent is recorded failed (Q4 4b)", () => {
  const adapter = fakeAdapter();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* boundTo(1);
    adapter.ack = { _tag: "Refused" };
    yield* routing.followUpRevisions();
    assert.deepStrictEqual(yield* followUpOf, [
      { delivery_id: `${commandId}#r1`, state: "failed", failure: "adapter_refused" },
    ]);
    assert.deepStrictEqual(yield* revisionDelivered, [null, null]);
    // A receipt after it failed changes nothing.
    assert.deepStrictEqual(
      yield* routing.acknowledge({ commandId, deliveryId: `${commandId}#r1`, level: "recorded" }),
      { recorded: false },
    );
    assert.deepStrictEqual(yield* revisionDelivered, [null, null]);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("no follow-up once the hand-off's turn has ended (Q4 4b)", () => {
  const adapter = fakeAdapter();
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* boundTo(1);
    state.turnEpoch = 8;
    yield* routing.followUpRevisions();
    assert.lengthOf(adapter.delivered, 1);
    assert.deepStrictEqual(yield* followUpOf, [
      { delivery_id: `${commandId}#r1`, state: "failed", failure: "turn_ended" },
    ]);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("a follow-up the Claude observer saw after its turn is recorded failed (Q4 4b)", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" });
    yield* boundTo(1);
    yield* routing.followUpRevisions();
    yield* routing.observeLate({
      commandId,
      deliveryId: `${commandId}#r1`,
      reason: "queued_after_turn",
    });
    assert.deepStrictEqual(yield* followUpOf, [
      { delivery_id: `${commandId}#r1`, state: "failed", failure: "queued_after_turn" },
    ]);
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("a follow-up still unanswered when its turn ends is recorded failed (Sol K4)", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "recorded" });
    yield* boundTo(1);
    yield* routing.followUpRevisions();
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    assert.deepStrictEqual(yield* followUpOf, [
      { delivery_id: `${commandId}#r1`, state: "failed", failure: "unanswered" },
    ]);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("a follow-up goes out even after a blind scan decided the steer (Sol K2)", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "recorded" });
    yield* sql`
      INSERT INTO factory_steering_applications (
        command_id, delivery_id, attempt_id, state, opened_at
      ) VALUES (${commandId}, ${firstDelivery}, ${attempt1}, 'decided', '1970-01-01T00:00:00.000Z')
    `;
    yield* boundTo(1);
    assert.strictEqual(yield* routing.followUpRevisions(), 1);
    assert.strictEqual(adapter.delivered[1]?.deliveryId, `${commandId}#r1`);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("hands a Send to the adapter once when two routes race", () => {
  const adapter = fakeAdapter();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    const outcomes = yield* Effect.all([routing.route(commandId), routing.route(commandId)], {
      concurrency: "unbounded",
    });
    assert.strictEqual(adapter.delivered.length, 1);
    assert.deepStrictEqual(outcomes.map((outcome) => outcome._tag).sort(), [
      "Delivered",
      "NotRoutable",
    ]);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("waits on a running tool, then delivers when the adapter acknowledges", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
    toolWait: {
      waitId: "wait:build",
      waitClass: "build_link",
      label: "build submission",
      deadlineAtMs: 600_000,
    },
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "WaitingOnTool",
      waitId: "wait:build",
      deadlineAtMs: 600_000,
    });
    assert.strictEqual((yield* commandState)?.delivery_state, "waiting_on_tool");
    // The tool's own label, for the composer to name the tool (Composer side finding (a)).
    const sql = yield* SqlClient.SqlClient;
    const [waiting] = yield* sql<{ readonly wait_label: string | null }>`
      SELECT wait_label FROM factory_steering_commands WHERE command_id = ${commandId}
    `;
    assert.strictEqual(waiting?.wait_label, "build submission");
    assert.deepStrictEqual(
      yield* routing.acknowledge({
        commandId,
        deliveryId: firstDelivery,
        level: "accepted",
        observedAtMs: 7,
      }),
      { recorded: true },
    );
    assert.deepStrictEqual(
      yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" }),
      { recorded: false },
    );
    // Delivered when the receipt was seen, however late the acknowledger wrote it.
    const row = yield* commandState;
    assert.strictEqual(row?.delivery_state, "delivered");
    assert.strictEqual(row?.delivered_at, "1970-01-01T00:00:00.007Z");
    assert.deepStrictEqual(
      (yield* deliveryEvents).map((event) => event.type),
      ["steer.routed", "steer.waiting_on_tool", "steer.delivered"],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("blocks a tool wait at its deadline, using the bound when the wait has none", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
    toolWait: { waitId: "wait:tool", waitClass: "tool", label: "sleep 900", deadlineAtMs: null },
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    const outcome = yield* routing.route(commandId);
    assert.deepStrictEqual(outcome, {
      _tag: "WaitingOnTool",
      waitId: "wait:tool",
      deadlineAtMs: SteeringRouting.DEFAULT_TOOL_WAIT_BOUND_MS,
    });
    yield* TestClock.adjust(SteeringRouting.DEFAULT_TOOL_WAIT_BOUND_MS - 1);
    assert.strictEqual(yield* routing.expireToolWaits(), 0);
    yield* TestClock.adjust(1);
    assert.strictEqual(yield* routing.expireToolWaits(), 1);
    assert.strictEqual(yield* routing.expireToolWaits(), 0);
    assert.deepStrictEqual(yield* commandState, {
      delivery_state: "blocked",
      delivered_at: null,
      blocked_reason: "tool_wait_deadline",
    });
    // A late acknowledgment still records delivery, which closes the Blocked row.
    yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" });
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    assert.deepStrictEqual(
      (yield* deliveryEvents).map((event) => event.type),
      ["steer.routed", "steer.waiting_on_tool", "steer.blocked", "steer.delivered"],
    );
    // The bound counts the steer's wait; the reason names the class and age, not a stuck tool.
    const blockedEvent = (yield* deliveryEvents).find((event) => event.type === "steer.blocked");
    assert.deepStrictEqual(blockedEvent?.type === "steer.blocked" && blockedEvent.toolWait, {
      waitClass: "tool",
      waitAgeMs: SteeringRouting.DEFAULT_TOOL_WAIT_BOUND_MS,
    });
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("blocks at once a steer that arrives after the tool's frozen deadline", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
    toolWait: { waitId: "wait:test", waitClass: "test_run", label: "tests", deadlineAtMs: 60_000 },
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* TestClock.adjust(90_000);
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Blocked",
      reason: "tool_wait_deadline",
    });
    const events = yield* deliveryEvents;
    assert.deepStrictEqual(
      events.map((event) => event.type),
      ["steer.routed", "steer.blocked"],
    );
    const blockedEvent = events[1];
    assert.deepStrictEqual(blockedEvent?.type === "steer.blocked" && blockedEvent.toolWait, {
      waitClass: "test_run",
      waitAgeMs: 0,
    });
    // A late acknowledgment still records delivery.
    yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" });
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("shows Blocked for an adapter that can deliver neither now nor next turn", () => {
  const adapter = fakeAdapter({
    capabilities: { sameTurn: false, nextTurn: false, waitsForTools: false },
  });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Blocked",
      reason: "adapter_cannot_deliver",
    });
    assert.strictEqual(adapter.delivered.length, 0);
    assert.deepStrictEqual(yield* deliveryEvents, [
      {
        type: "steer.blocked",
        commandId,
        deliveryState: "blocked",
        reason: "adapter_cannot_deliver",
      },
    ]);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("shows Blocked when no adapter is known for the attempt", () => {
  const adapter = fakeAdapter({ capabilities: null });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Blocked",
      reason: "adapter_cannot_deliver",
    });
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect(
  "carries a Send received after its turn ended into the step's continuation (Change A)",
  () => {
    const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: null,
      latestTurnEpoch: 7,
    };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      // Received while the run is still finishing: its step has not ended.
      yield* receive();
      assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: true });
      assert.deepStrictEqual(adapter.delivered, []);
      assert.deepStrictEqual(adapter.continued, []);
      yield* endAttempt(state);
      assert.deepStrictEqual(
        adapter.continued.map((input) => [input.fromTurnEpoch, input.deliveries[0]?.deliveryId]),
        [[7, firstDelivery]],
      );
      assert.strictEqual((yield* commandState)?.delivery_state, "routed");
      yield* registerNext;
      assert.strictEqual((yield* commandState)?.delivery_state, "delivered");

      // One received once the step has ended is not: no continuation for it.
      const late = CommandId.make("command:late");
      const receipt = yield* receive(makeSend({ commandId: late }));
      assert.strictEqual(receipt.receipt.deliveryState, "undeliverable");
      assert.strictEqual(receipt.receipt.undeliverableReason, "step_ended");
      assert.strictEqual(adapter.continued.length, 1);
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("blocks a Send before the attempt's first turn, with nothing to carry on", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Blocked",
      reason: "no_open_turn",
    });
    assert.deepStrictEqual(adapter.delivered, []);
  }).pipe(
    Effect.provide(
      testLayer(adapter, { step: { _tag: "Active", currentAttemptId: attempt1 }, turnEpoch: null }),
    ),
  );
});

it.effect("sends a queued Send to the continuation after the open turn, never into it", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive(makeSend({ kind: "queue" }));
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: true });
    assert.deepStrictEqual(adapter.delivered, []);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    assert.deepStrictEqual(
      adapter.continued.map((input) => [input.fromTurnEpoch, input.deliveries[0]?.deliveryId]),
      [[7, firstDelivery]],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("blocks without retrying when the adapter refuses or fails", () =>
  Effect.gen(function* () {
    for (const [ack, reason] of [
      [{ _tag: "Refused" }, "adapter_refused"],
      ["error", "adapter_error"],
    ] as const) {
      // A harness with no next turn: nothing could carry it on.
      const adapter = fakeAdapter({
        ack,
        capabilities: { sameTurn: true, nextTurn: false, waitsForTools: false },
      });
      const outcome = yield* Effect.gen(function* () {
        const routing = yield* SteeringRouting.SteeringRouting;
        yield* receive();
        const first = yield* routing.route(commandId);
        assert.deepStrictEqual(yield* routing.route(commandId), {
          _tag: "NotRoutable",
          deliveryState: "blocked",
        });
        return first;
      }).pipe(Effect.provide(testLayer(adapter)));
      assert.deepStrictEqual(outcome, { _tag: "Blocked", reason });
      assert.strictEqual(adapter.delivered.length, 1);
    }
    const unknown = fakeAdapter({ capabilities: "error" });
    const outcome = yield* Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      return yield* routing.route(commandId);
    }).pipe(Effect.provide(testLayer(unknown)));
    assert.deepStrictEqual(outcome, { _tag: "Blocked", reason: "adapter_error" });
    assert.strictEqual(unknown.delivered.length, 0);
  }),
);

it.effect(
  "carries a steer the turn refused, having closed upstream first, into its continuation",
  () => {
    const adapter = fakeAdapter({ ack: { _tag: "Refused" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: true });
      assert.strictEqual((yield* commandState)?.delivery_state, "routed");
      assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
        continued: 1,
      });
      yield* endAttempt(state);
      assert.deepStrictEqual(
        adapter.continued.map((input) => input.deliveries.map((delivery) => delivery.deliveryId)),
        [[secondDelivery]],
      );
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("keeps a verdict's needs_confirmation that lands during the hand-off", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const routing = yield* SteeringRouting.SteeringRouting;
    adapter.onDeliver = () =>
      setState("needs_confirmation").pipe(Effect.provideService(SqlClient.SqlClient, sql));
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Moved",
      deliveryState: "needs_confirmation",
    });
    // The agent did receive it: the fact is recorded, and the state stays for the author.
    yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "recorded" });
    const row = yield* commandState;
    assert.strictEqual(row?.delivery_state, "needs_confirmation");
    assert.notStrictEqual(row?.delivered_at, null);
    assert.deepStrictEqual((yield* deliveryEvents).at(-1), {
      type: "steer.delivered",
      commandId,
      deliveryState: "needs_confirmation",
      attemptId: attempt1,
      deliveryId: firstDelivery,
      level: "recorded",
    });
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("ignores an acknowledgment for a hand-off that is not the current one", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    assert.deepStrictEqual(
      yield* routing.acknowledge({ commandId, deliveryId: secondDelivery, level: "recorded" }),
      { recorded: false },
    );
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("does not route a Send that waits for the author's confirmation", () => {
  const adapter = fakeAdapter();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive(makeSend({ expectedIntentRevision: FactoryIntentRevision.make(0) }));
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "NotRoutable",
      deliveryState: "needs_confirmation",
    });
    assert.strictEqual(adapter.delivered.length, 0);
  }).pipe(
    Effect.provide(
      testLayer(adapter, { step: { _tag: "Active", currentAttemptId: attempt1 }, turnEpoch: 7 }, 1),
    ),
  );
});

it.effect("delivers again, as executable, after the author confirms a delivered Send", () => {
  const adapter = fakeAdapter();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    // A material verdict ordered behind another moves it to confirmation; confirming returns it
    // to `received` (SteeringResolution.confirm).
    yield* setState("needs_confirmation");
    yield* setState("received");
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Delivered",
      level: "recorded",
    });
    assert.strictEqual(adapter.delivered.length, 2);
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    assert.deepStrictEqual(
      (yield* deliveryEvents).map((event) => event.type),
      ["steer.routed", "steer.delivered", "steer.routed", "steer.delivered"],
    );
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect(
  "does not let the speculative hand-off's late acknowledgment settle the confirmed one",
  () => {
    const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: false });
      yield* setState("needs_confirmation");
      yield* setState("received");
      assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: false });
      assert.strictEqual(adapter.delivered[1]?.deliveryId, secondDelivery);
      assert.deepStrictEqual(
        yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" }),
        { recorded: false },
      );
      assert.strictEqual((yield* commandState)?.delivery_state, "routed");
      assert.deepStrictEqual(
        yield* routing.acknowledge({ commandId, deliveryId: secondDelivery, level: "accepted" }),
        { recorded: true },
      );
      assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    }).pipe(Effect.provide(testLayer(adapter)));
  },
);

it.effect("does not let a stale hand-off result block the newer hand-off", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Refused" } });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const routing = yield* SteeringRouting.SteeringRouting;
    // While the first hand-off is in flight, the Send is confirmed and handed off again; the
    // second is still awaiting its acknowledgment when the first returns its refusal.
    adapter.onDeliver = (input) =>
      input.deliveryId !== firstDelivery
        ? Effect.void
        : Effect.gen(function* () {
            adapter.ack = { _tag: "Pending" };
            yield* setState("needs_confirmation");
            yield* setState("received");
            assert.deepStrictEqual(yield* routing.route(commandId), {
              _tag: "Offered",
              nextTurn: false,
            });
            adapter.ack = { _tag: "Refused" };
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Moved",
      deliveryState: "routed",
    });
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    yield* routing.acknowledge({ commandId, deliveryId: secondDelivery, level: "recorded" });
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    assert.isFalse((yield* deliveryEvents).some((event) => event.type === "steer.blocked"));
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("shows Blocked when the acknowledgment arrives after the tool-wait deadline", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
    toolWait: {
      waitId: "wait:build",
      waitClass: "build_link",
      label: "build submission",
      deadlineAtMs: 600_000,
    },
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* TestClock.adjust(600_000);
    // No sweep has run yet.
    yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" });
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    assert.deepStrictEqual(
      (yield* deliveryEvents).map((event) => event.type),
      ["steer.routed", "steer.waiting_on_tool", "steer.blocked", "steer.delivered"],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect(
  "routes without the open-turn lookup when the adapter has only next-turn delivery",
  () => {
    const adapter = fakeAdapter({
      capabilities: { sameTurn: false, nextTurn: true, waitsForTools: false },
      ack: { _tag: "Pending" },
    });
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: true });
      assert.deepStrictEqual(adapter.delivered, []);
    }).pipe(
      Effect.provide(
        testLayer(adapter, {
          step: { _tag: "Active", currentAttemptId: attempt1 },
          turnEpoch: "fail",
        }),
      ),
    );
  },
);

it.effect("moves a steer the turn never read to one continuation, the step's next attempt", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: false });
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 1,
    });
    // Condition (i)4: nothing starts while the attempt's run is still going.
    assert.deepStrictEqual(adapter.continued, []);
    yield* endAttempt(state);
    assert.deepStrictEqual(adapter.continued, [
      {
        requestId,
        stepId,
        attemptId: attempt1,
        fromTurnEpoch: 7,
        deliveries: [
          {
            commandId,
            deliveryId: secondDelivery,
            content:
              '[Factory correction command:a · revision pending]\nUse the new icon.\n\nWhen you act on this correction, first say "Acting on command:a".',
          },
        ],
      },
    ]);
    // Delivered only once the continuation's run takes it as its first turn's input.
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    yield* registerNext;
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    const events = yield* deliveryEvents;
    assert.deepStrictEqual(events.slice(1), [
      {
        type: "steer.continued",
        commandId,
        deliveryState: "routed",
        attemptId: attempt1,
        fromDeliveryId: firstDelivery,
        deliveryId: secondDelivery,
        fromTurnEpoch: 7,
      },
      {
        type: "steer.continuation_dispatched",
        fromAttemptId: attempt1,
        fromTurnEpoch: 7,
        commandIds: [commandId],
        runId: run2,
        queuedAheadRunIds: [],
      },
      {
        type: "steer.continuation_linked",
        attemptId: nextAttempt,
        continuesAttemptId: attempt1,
        fromTurnEpoch: 7,
        cause: "continuation",
      },
      {
        type: "steer.delivered",
        commandId,
        deliveryState: "delivered",
        attemptId: nextAttempt,
        deliveryId: secondDelivery,
        level: "turn_started",
      },
    ]);
    // Delivered when upstream began that turn, not when the factory got to it (Q4 timing).
    assert.strictEqual((yield* commandState)?.delivered_at, "1970-01-01T00:00:01.000Z");
    // Its Applied window and citations belong to the attempt that read it.
    const sql = yield* SqlClient.SqlClient;
    const targets = yield* sql<{ readonly target_attempt_id: string }>`
      SELECT target_attempt_id FROM factory_steering_commands WHERE command_id = ${commandId}
    `;
    assert.deepStrictEqual(targets, [{ target_attempt_id: nextAttempt }]);
    // The same turn end, attempt end or registration, reported again, starts nothing.
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 0,
    });
    yield* endAttempt(state);
    yield* registerNext;
    assert.strictEqual(adapter.continued.length, 1);
    assert.strictEqual((yield* deliveryEvents).length, events.length);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("blocks a continuation's hand-offs when its run ends before any turn reads them", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    yield* routing.attemptRegistered({ attemptId: nextAttempt, runId: run2 });
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    yield* routing.attemptEnded({ attemptId: nextAttempt });
    assert.deepStrictEqual(yield* commandState, {
      delivery_state: "blocked",
      delivered_at: null,
      blocked_reason: "no_open_turn",
    });
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("blocks a continuation's hand-offs once its run ends upstream before registering", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    // Still queued upstream: nothing to settle.
    assert.strictEqual(yield* routing.settleEndedContinuations(), 0);
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    // Cancelled while queued: it never registers, so the sweep settles it.
    adapter.runEnded = true;
    assert.strictEqual(yield* routing.settleEndedContinuations(), 1);
    assert.strictEqual((yield* commandState)?.blocked_reason, "no_open_turn");
    assert.strictEqual(yield* routing.settleEndedContinuations(), 0);
    // A first turn the ingestor reaches only now still counts as delivered.
    yield* registerNext;
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("a Stop blocks a hand-off the server held for the continuation: step_stopped", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: null,
    latestTurnEpoch: 7,
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* receive();
    yield* routing.route(commandId);
    // A person stops the step through the real Stop delivery, which records what is in flight.
    const stop = {
      commandId: CommandId.make("stop:1"),
      requestId,
      stepId,
      actor: SteeringAuthorId.make("pm:alice"),
    };
    yield* sql`
      INSERT INTO factory_steering_stops (
        command_id, payload_json, request_id, attempt_id, state, received_at
      ) VALUES (${stop.commandId}, '{}', ${requestId}, ${attempt1}, 'received', '0')
    `;
    const deliverStop = yield* SteeringStopHolds.makeDeliverStop;
    yield* deliverStop(stop, attempt1, yield* DateTime.now, "no_open_turn");
    assert.deepStrictEqual(yield* sql`SELECT command_id FROM factory_steering_stop_in_flight`, []);
    yield* endAttempt(state);
    assert.deepStrictEqual(adapter.continued, []);
    assert.strictEqual((yield* commandState)?.blocked_reason, "step_stopped");
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

/** The Claude observer's tie for a hand-off, in the state it last saw. */
const claudeTie = (state: string, deliveryId = firstDelivery, command: string = commandId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`
      INSERT INTO factory_steering_claude_ties (
        prompt_uuid, thread_id, command_id, delivery_id, provider_turn_id, state, tied_at
      ) VALUES (
        ${`uuid:${deliveryId}`}, 'thread:1', ${command}, ${deliveryId}, 'provider-turn:7',
        ${state}, '0'
      )
      ON CONFLICT (prompt_uuid) DO UPDATE SET state = excluded.state
    `.pipe(Effect.orDie),
  );

const continuedDeliveries = (adapter: FakeAdapter) =>
  adapter.continued.map((input) => input.deliveries.map((delivery) => delivery.deliveryId));

// B1-14 test 4 (Fable 15:39 UTC, section 3): one owner. Claude may still run what its queue holds.
it.effect.each([{ held: "offered" }, { held: "queued" }])(
  "never carries on a hand-off Claude's queue holds ($held): Claude's to run",
  ({ held }) => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      yield* routing.route(commandId);
      yield* claudeTie(held);
      assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
        continued: 0,
      });
      const late = (reason: SteeringRouting.SteeringLateReason) =>
        Effect.map(
          routing.observeLate({ commandId, deliveryId: firstDelivery, reason }),
          (r) => r.recorded,
        );
      assert.isTrue(yield* late("queued_after_turn"));
      yield* endAttempt(state);
      // Claude runs it after all: a late delivery, never a second application.
      assert.isTrue(yield* late("ran_after_turn"));
      assert.deepStrictEqual(adapter.continued, []);
      assert.strictEqual((yield* commandState)?.blocked_reason, "ran_after_turn");
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("carries a hand-off Claude dropped in its turn into the turn's continuation", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* claudeTie("dropped");
    assert.isTrue(
      (yield* routing.observeLate({
        commandId,
        deliveryId: firstDelivery,
        reason: "adapter_refused",
      })).recorded,
    );
    assert.deepStrictEqual(yield* commandState, {
      delivery_state: "routed",
      delivered_at: null,
      blocked_reason: null,
    });
    assert.deepStrictEqual((yield* deliveryEvents).at(-1), {
      type: "steer.continued",
      commandId,
      deliveryState: "routed",
      attemptId: attempt1,
      fromDeliveryId: firstDelivery,
      deliveryId: secondDelivery,
      fromTurnEpoch: 7,
    });
    // The turn's end finds it already joined and records the continuation.
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    assert.deepStrictEqual(continuedDeliveries(adapter), [[secondDelivery]]);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("carries on a hand-off Claude queued, then never ran before its session ended", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const late = (reason: SteeringRouting.SteeringLateReason) =>
      routing.observeLate({ commandId, deliveryId: firstDelivery, reason });
    yield* receive();
    yield* routing.route(commandId);
    yield* claudeTie("offered");
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* late("queued_after_turn");
    yield* endAttempt(state);
    assert.deepStrictEqual(adapter.continued, []);
    yield* claudeTie("ended");
    assert.isTrue((yield* late("session_ended_unrun")).recorded);
    // The turn ended and its run with it: the continuation starts at once.
    assert.deepStrictEqual(continuedDeliveries(adapter), [[secondDelivery]]);
    // A stale report about the old hand-off changes nothing now.
    assert.isFalse((yield* late("session_ended_unrun")).recorded);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

const blockAtDeadline = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql`
    UPDATE factory_steering_commands
    SET delivery_state = 'blocked', blocked_reason = 'tool_wait_deadline'
    WHERE command_id = ${commandId}
  `.pipe(Effect.orDie),
);

it.effect("carries on a Claude hand-off dropped after its tool wait ran out (Sol S2)", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* claudeTie("offered");
    yield* blockAtDeadline;
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    yield* claudeTie("dropped");
    yield* routing.observeLate({ commandId, deliveryId: firstDelivery, reason: "adapter_refused" });
    assert.deepStrictEqual(continuedDeliveries(adapter), [[secondDelivery]]);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("never carries on a Claude hand-off its author has sent again (Sol S3)", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* claudeTie("offered");
    yield* blockAtDeadline;
    assert.isFalse(
      (yield* receive(
        makeSend({ commandId: CommandId.make("command:again"), resendOf: commandId }),
      )).duplicate,
    );
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    yield* claudeTie("ended");
    yield* routing.observeLate({
      commandId,
      deliveryId: firstDelivery,
      reason: "session_ended_unrun",
    });
    assert.deepStrictEqual(adapter.continued, []);
    assert.strictEqual((yield* commandState)?.blocked_reason, "session_ended_unrun");
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("carries every hand-off a Claude session left unrun in one continuation (Sol S4)", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  const second = CommandId.make("command:b");
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* receive(makeSend({ commandId: second }));
    yield* routing.route(commandId);
    yield* routing.route(second);
    yield* claudeTie("offered");
    yield* claudeTie("offered", `${second}#1`, second);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    // The session's end marks every unrun tie, then reports each in turn.
    yield* claudeTie("ended");
    yield* claudeTie("ended", `${second}#1`, second);
    const late = (command: CommandId, deliveryId: string) =>
      routing.observeLate({ commandId: command, deliveryId, reason: "session_ended_unrun" });
    assert.isTrue((yield* late(commandId, firstDelivery)).recorded);
    assert.isFalse((yield* late(second, `${second}#1`)).recorded);
    assert.deepStrictEqual(continuedDeliveries(adapter), [[secondDelivery, `${second}#2`]]);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect.each([{ first: "the old prompt" }, { first: "the continuation" }])(
  "records a duplicate when the old Claude prompt and its continuation both run: $first first",
  ({ first }) => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      yield* routing.route(commandId);
      yield* claudeTie("offered");
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      yield* endAttempt(state);
      yield* claudeTie("ended");
      yield* routing.observeLate({
        commandId,
        deliveryId: firstDelivery,
        reason: "session_ended_unrun",
      });
      // A resumed session runs the old prompt as well (Sol S5).
      const oldRuns = Effect.andThen(
        claudeTie("ran"),
        routing.observeLate({ commandId, deliveryId: firstDelivery, reason: "ran_after_turn" }),
      );
      if (first === "the old prompt") {
        yield* oldRuns;
        assert.isNull(yield* duplicateAt(commandId));
        yield* registerNext;
      } else {
        yield* registerNext;
        assert.isNull(yield* duplicateAt(commandId));
        yield* oldRuns;
      }
      assert.isNotNull(yield* duplicateAt(commandId));
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("never carries on a session-end report Claude has since run (Sol R2-1)", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* claudeTie("offered");
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    // A resumed session ran it before routing read the session's end.
    yield* claudeTie("ran");
    yield* routing.observeLate({
      commandId,
      deliveryId: firstDelivery,
      reason: "session_ended_unrun",
    });
    yield* routing.observeLate({ commandId, deliveryId: firstDelivery, reason: "ran_after_turn" });
    assert.deepStrictEqual(adapter.continued, []);
    assert.strictEqual((yield* commandState)?.blocked_reason, "ran_after_turn");
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect(
  "carries on a Claude hand-off refused before it was tied: it never reached Claude",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      yield* routing.route(commandId);
      yield* routing.observeLate({
        commandId,
        deliveryId: firstDelivery,
        reason: "adapter_refused",
      });
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      yield* endAttempt(state);
      assert.deepStrictEqual(continuedDeliveries(adapter), [[secondDelivery]]);
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect(
  "blocks an untied Claude refusal for its author when capabilities fail (Sol R4-1)",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      yield* routing.route(commandId);
      yield* blockAtDeadline;
      adapter.capabilities = "error";
      // No tie: no sweep could find it again, so it is not left at the deadline.
      assert.isTrue(
        (yield* routing.observeLate({
          commandId,
          deliveryId: firstDelivery,
          reason: "adapter_refused",
        })).recorded,
      );
      assert.strictEqual((yield* commandState)?.blocked_reason, "adapter_refused");
    }).pipe(Effect.provide(testLayer(adapter)));
  },
);

it.effect("carries on what a Claude session left unrun when its report was lost (Sol R2-2)", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* claudeTie("offered");
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* routing.observeLate({
      commandId,
      deliveryId: firstDelivery,
      reason: "queued_after_turn",
    });
    yield* endAttempt(state);
    // The observer recorded the session's end; the process stopped before routing read it.
    yield* claudeTie("ended");
    // A capability lookup that fails leaves it for the next sweep (Sol R3-1).
    adapter.capabilities = "error";
    assert.strictEqual(yield* routing.carryReleased(), 0);
    assert.strictEqual((yield* commandState)?.blocked_reason, "queued_after_turn");
    adapter.capabilities = claude;
    assert.strictEqual(yield* routing.carryReleased(), 1);
    assert.deepStrictEqual(continuedDeliveries(adapter), [[secondDelivery]]);
    assert.strictEqual(yield* routing.carryReleased(), 0);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("blocks, never carries on, a dropped Claude hand-off a Stop caught in flight", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.route(commandId);
    yield* claudeTie("dropped");
    yield* sql`
      INSERT INTO factory_steering_stops (
        command_id, payload_json, request_id, attempt_id, state, received_at
      ) VALUES ('stop:1', '{}', ${requestId}, ${attempt1}, 'received', '0')
    `;
    yield* sql`
      INSERT INTO factory_steering_stop_in_flight (stop_command_id, command_id)
      VALUES ('stop:1', ${commandId})
    `;
    yield* routing.observeLate({ commandId, deliveryId: firstDelivery, reason: "adapter_refused" });
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    assert.deepStrictEqual(adapter.continued, []);
    assert.strictEqual((yield* commandState)?.blocked_reason, "adapter_refused");
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("a turn the attempt opens itself takes a waiting queued Send too (i)4", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive(makeSend({ kind: "queue" }));
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    state.turnEpoch = 8;
    yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.withTransaction(
        routing.turnStarted({ attemptId: attempt1, turnEpoch: 8, observedAtMs: 0 }),
      ),
    );
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.deliveryId, input.turnEpoch]),
      [[secondDelivery, 8]],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect(
  "the sweep routes a Send a self-opened turn took, into that turn, after a restart",
  () => {
    const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive(makeSend({ kind: "queue" }));
      yield* routing.route(commandId);
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      state.turnEpoch = 8;
      // The process stops after the turn start commits and before its routing runs.
      adapter.onCapabilities = Effect.die("process exited");
      yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.withTransaction(
          routing.turnStarted({ attemptId: attempt1, turnEpoch: 8, observedAtMs: 0 }),
        ),
      );
      assert.strictEqual((yield* commandState)?.delivery_state, "received");
      delete adapter.onCapabilities;
      assert.strictEqual(yield* routing.rerouteKeptChanging(), 1);
      assert.deepStrictEqual(
        adapter.delivered.map((input) => [input.deliveryId, input.turnEpoch]),
        [[secondDelivery, 8]],
      );
      assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("the freeze lift routes a Send a self-opened turn took into that turn", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive(makeSend({ kind: "queue" }));
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    state.turnEpoch = 8;
    // The process stops after the turn start commits, and the factory is frozen meanwhile.
    adapter.onCapabilities = Effect.die("process exited");
    yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.withTransaction(
        routing.turnStarted({ attemptId: attempt1, turnEpoch: 8, observedAtMs: 0 }),
      ),
    );
    delete adapter.onCapabilities;
    yield* setControl("freeze");
    yield* setControl("open");
    assert.strictEqual(yield* routing.releaseFrozen(), 1);
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.deliveryId, input.turnEpoch]),
      [[secondDelivery, 8]],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("stores a receipt from the old turn as late, and it changes nothing", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    assert.deepStrictEqual(
      yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" }),
      { recorded: false },
    );
    assert.deepStrictEqual(
      yield* sql`SELECT command_id, delivery_id, level FROM factory_steering_late_receipts`,
      [{ command_id: commandId, delivery_id: firstDelivery, level: "accepted" }],
    );
    assert.deepStrictEqual(yield* commandState, {
      delivery_state: "routed",
      delivered_at: null,
      blocked_reason: null,
    });
    assert.deepStrictEqual(
      yield* routing.acknowledge({ commandId, deliveryId: secondDelivery, level: "accepted" }),
      { recorded: true },
    );
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("leaves a steer the agent acknowledged in its turn where it is", () => {
  const adapter = fakeAdapter({ capabilities: claude });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 0,
    });
    assert.strictEqual(adapter.continued.length, 0);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("blocks a Claude hand-off seen after its turn, moving its reason only forward", () => {
  const adapter = fakeAdapter({ capabilities: claudeQueueOnly, ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    const late = (reason: SteeringRouting.SteeringLateReason, deliveryId = firstDelivery) =>
      Effect.map(routing.observeLate({ commandId, deliveryId, reason }), (r) => r.recorded);
    assert.isFalse(yield* late("queued_after_turn", secondDelivery));
    assert.isTrue(yield* late("queued_after_turn"));
    assert.isFalse(yield* late("queued_after_turn"));
    assert.isTrue(yield* late("session_ended_unrun"));
    assert.isFalse(yield* late("queued_after_turn"));
    // A resumed session can still run it: shown, never counted delivered (Fable, 18:08 UTC).
    assert.isTrue(yield* late("ran_after_turn"));
    assert.isFalse(yield* late("session_ended_unrun"));
    assert.isFalse(yield* late("adapter_refused"));
    assert.deepStrictEqual(
      yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" }),
      { recorded: false },
    );
    assert.deepStrictEqual(yield* commandState, {
      delivery_state: "blocked",
      delivered_at: null,
      blocked_reason: "ran_after_turn",
    });
    // Never sent again, so running late is no duplicate.
    assert.isNull(yield* duplicateAt(commandId));
    assert.deepStrictEqual(
      (yield* deliveryEvents).map((event) => event.type),
      ["steer.routed", "steer.blocked", "steer.blocked", "steer.blocked"],
    );
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 0,
    });
    assert.strictEqual(adapter.continued.length, 0);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("lets what Claude did with an offered steer replace its tool-wait deadline", () => {
  const adapter = fakeAdapter({ capabilities: claudeQueueOnly, ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql`
        UPDATE factory_steering_commands
        SET delivery_state = 'blocked', blocked_reason = 'tool_wait_deadline'
        WHERE command_id = ${commandId}
      `.pipe(Effect.orDie),
    );
    const late = yield* routing.observeLate({
      commandId,
      deliveryId: firstDelivery,
      reason: "queued_after_turn",
    });
    assert.isTrue(late.recorded);
    assert.strictEqual((yield* commandState)?.blocked_reason, "queued_after_turn");
    // An offer that failed after the turn's result was never queued (Sol S2).
    const refused = yield* routing.observeLate({
      commandId,
      deliveryId: firstDelivery,
      reason: "adapter_refused",
    });
    assert.isTrue(refused.recorded);
    assert.strictEqual((yield* commandState)?.blocked_reason, "adapter_refused");
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect(
  "binds a steer that races the turn end to that turn's continuation, never the turn",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      // The coordinator still reports turn 7 open; steering has already seen it end.
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: true });
      assert.deepStrictEqual(adapter.delivered, []);
      // A later turn's end is not this hand-off's to continue.
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 8 });
      assert.strictEqual(adapter.continued.length, 0);
      yield* endAttempt(state);
      assert.deepStrictEqual(
        adapter.continued.map((input) => [input.fromTurnEpoch, input.deliveries[0]?.deliveryId]),
        [[7, firstDelivery]],
      );
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("shows Blocked when the continuation is refused", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: { _tag: "Refused" },
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    assert.deepStrictEqual(yield* commandState, {
      delivery_state: "blocked",
      delivered_at: null,
      blocked_reason: "adapter_refused",
    });
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("leaves a hand-off that went back to the author out of the continuation", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* setState("needs_confirmation");
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 0,
    });
    assert.strictEqual((yield* commandState)?.delivery_state, "needs_confirmation");
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("starts the continuation only once the turn-end transaction commits", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.route(commandId);
    // The attempt ends in the same ingest step as its turn (endOpenTurn).
    state.step = { _tag: "Ended", lastAttemptId: attempt1 };
    // The coordinator's endTurn and steering's record share one transaction; this one fails.
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
          return yield* Effect.fail("ingest failed" as const);
        }),
      )
      .pipe(Effect.flip);
    assert.strictEqual(adapter.continued.length, 0);
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
        assert.strictEqual(adapter.continued.length, 0);
      }),
    );
    assert.strictEqual(adapter.continued.length, 1);
    assert.strictEqual(adapter.continued[0]?.deliveries[0]?.deliveryId, secondDelivery);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("keeps no late receipt for a hand-off that was never issued", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.acknowledge({ commandId, deliveryId: `${commandId}#9`, level: "accepted" });
    yield* routing.acknowledge({ commandId, deliveryId: `${commandId}#01`, level: "accepted" });
    assert.deepStrictEqual(yield* sql`SELECT * FROM factory_steering_late_receipts`, []);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("resumes a continuation the process never finished starting, once per turn", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    // Replaying the turn end finds nothing to move; the recorded continuation is what resumes.
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 0,
    });
    adapter.continueAck = { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
    assert.strictEqual(yield* routing.resumeContinuations(), 1);
    assert.strictEqual(adapter.continued.length, 2);
    assert.strictEqual(adapter.continued[1]?.fromTurnEpoch, 7);
    assert.strictEqual(adapter.continued[1]?.deliveries[0]?.deliveryId, secondDelivery);
    yield* registerNext;
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    // Once started, nothing resumes it again: one record and one dispatch event per turn.
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    yield* endAttempt(state);
    assert.strictEqual(adapter.continued.length, 2);
    assert.deepStrictEqual(
      yield* sql`SELECT attempt_id, turn_epoch, outcome FROM factory_steering_continuations`,
      [{ attempt_id: attempt1, turn_epoch: 7, outcome: "dispatched" }],
    );
    assert.strictEqual(
      (yield* deliveryEvents).filter((event) => event.type === "steer.continuation_dispatched")
        .length,
      1,
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("drops the old tool wait from a continued hand-off", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: { _tag: "Refused" },
  });
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
    toolWait: { waitId: "wait:tool", waitClass: "tool", label: "sleep 900", deadlineAtMs: null },
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    assert.deepStrictEqual(
      yield* sql`
        SELECT delivery_state, blocked_reason, wait_id, wait_class, wait_started_ms
        FROM factory_steering_commands
      `,
      [
        {
          delivery_state: "blocked",
          blocked_reason: "adapter_refused",
          wait_id: null,
          wait_class: null,
          wait_started_ms: null,
        },
      ],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("recovers the receipt of a continuation started just before a crash", () => {
  // The adapter keeps one continuation per key and replays its acknowledgment on a repeat call.
  const started = new Set<string>();
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    onContinue: (input) =>
      Effect.gen(function* () {
        const key = `${input.attemptId}#${input.fromTurnEpoch}`;
        if (started.has(key)) return { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
        started.add(key);
        // The turn started; the process exits before steering records the acknowledgment.
        return yield* Effect.die("process exited");
      }),
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    assert.strictEqual(yield* routing.resumeContinuations(), 1);
    assert.strictEqual(started.size, 1);
    yield* registerNext;
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("keeps a fresh claim out of an earlier continuation's recovery", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    // The command goes back to the author and is confirmed: a fresh claim, a new hand-off. The
    // continuation it would join is already starting, so it waits for the step's next attempt.
    yield* setState("received");
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Blocked",
      reason: "target_kept_changing",
    });
    adapter.continueAck = { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
    yield* routing.resumeContinuations();
    assert.strictEqual(adapter.continued.length, 1);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

const setControl = (mode: FactoryControlMode) =>
  Effect.flatMap(FactoryDrainControl.FactoryDrainControl, (control) =>
    control.set({
      mode,
      setBy: SteeringAuthorId.make("owner:test"),
      role: "owner",
      reason: "drill",
    }),
  );

it.effect("under freeze, steers into the open turn but starts no new turn", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* setControl("freeze");
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: false });
    yield* receive(makeSend({ commandId: CommandId.make("command:b") }));
    // The open turn ends: the unread steer's continuation and a next-turn Send both wait.
    state.turnEpoch = null;
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    assert.deepStrictEqual(yield* routing.route(CommandId.make("command:b")), { _tag: "Frozen" });
    assert.strictEqual(adapter.continued.length, 0);
    assert.strictEqual(adapter.delivered.length, 1);
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    assert.strictEqual(yield* routing.releaseFrozen(), 0);
    assert.strictEqual(adapter.continued.length, 0);

    // The run ends during the freeze; still nothing starts.
    state.latestTurnEpoch = 7;
    yield* endAttempt(state);
    assert.strictEqual(adapter.continued.length, 0);

    // The lift routes the held Send first, in receipt order: it joins the turn's continuation,
    // which then starts once, carrying both.
    yield* setControl("open");
    assert.strictEqual(yield* routing.releaseFrozen(), 1);
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    assert.deepStrictEqual(
      adapter.continued.map((input) => input.deliveries.map((delivery) => delivery.commandId)),
      [[commandId, CommandId.make("command:b")]],
    );
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.commandId, input.turnEpoch]),
      [[commandId, 7]],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("under freeze, holds a Send whose open turn has already ended", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* setControl("freeze");
    yield* receive();
    // The coordinator still reports turn 7 open; steering has already seen it end.
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Frozen" });
    assert.strictEqual(adapter.delivered.length, 0);
    assert.strictEqual((yield* commandState)?.delivery_state, "received");
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("under drain, delivers as usual", () => {
  const adapter = fakeAdapter();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* setControl("drain");
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Delivered",
      level: "recorded",
    });
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("holds a next-turn Send when freeze commits just before its claim", () => {
  const adapter = fakeAdapter({
    capabilities: { sameTurn: false, nextTurn: true, waitsForTools: false },
    onCapabilities: Effect.asVoid(setControl("freeze").pipe(Effect.orDie)),
  });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Frozen" });
    assert.strictEqual(adapter.delivered.length, 0);
    assert.strictEqual((yield* commandState)?.delivery_state, "received");
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("on lift, applies the step's current state to each held Send", () => {
  const adapter = fakeAdapter({
    capabilities: { sameTurn: false, nextTurn: true, waitsForTools: false },
  });
  const attempt2 = FactoryAttemptId.make("attempt:2");
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* setControl("freeze");
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Frozen" });
    // During the freeze the step moved to a new attempt.
    state.step = { _tag: "Active", currentAttemptId: attempt2 };
    yield* setControl("open");
    assert.strictEqual(yield* routing.releaseFrozen(), 1);
    // Its next turn is attempt 2's continuation now.
    assert.ok(
      (yield* deliveryEvents).some(
        (event) => event.type === "steer.routed" && event.attemptId === attempt2,
      ),
    );
    assert.ok((yield* deliveryEvents).some((event) => event.type === "steer.retargeted"));

    // A Send held for a step that ended during the freeze is undeliverable, never sent elsewhere.
    yield* setControl("freeze");
    const late = CommandId.make("command:late");
    yield* receive(makeSend({ commandId: late, target: { stepId, seenAttemptId: attempt2 } }));
    yield* routing.route(late);
    state.step = { _tag: "Ended" };
    yield* setControl("open");
    assert.strictEqual(yield* routing.releaseFrozen(), 0);
    assert.strictEqual(
      (yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql<{ readonly delivery_state: string }>`
          SELECT delivery_state FROM factory_steering_commands WHERE command_id = ${late}
        `.pipe(Effect.orDie),
      ))[0]?.delivery_state,
      "undeliverable",
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

const commandB = CommandId.make("command:b");
const commandC = CommandId.make("command:c");

/** Attempt 1's turn 7 ends with nothing unread; no turn is open after it. */
const turnSevenEnded = (state: FakeSteeringCoordinator.FakeCoordinatorState) =>
  Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    state.turnEpoch = null;
    state.latestTurnEpoch = 7;
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
  });

const continuedAs = (adapter: FakeAdapter) =>
  adapter.continued.map((input) => [
    input.attemptId,
    input.fromTurnEpoch,
    input.deliveries.map((delivery) => delivery.commandId),
  ]);

const stateOf = (id: CommandId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{
      readonly delivery_state: string;
      readonly blocked_reason: string | null;
      readonly auto_reroutes: number;
      readonly target_attempt_id: string | null;
    }>`
      SELECT delivery_state, blocked_reason, auto_reroutes, target_attempt_id
      FROM factory_steering_commands WHERE command_id = ${id}
    `.pipe(
      Effect.orDie,
      Effect.map(([row]) => row),
    ),
  );

/** The control changes the owed lift covers, as FactoryControlLift passes them to its steps. */
const liftSeq = Effect.flatMap(FactoryDrainControl.FactoryDrainControl, (control) =>
  control.pendingLift.pipe(
    Effect.orDie,
    Effect.map((seq) => seq ?? undefined),
  ),
);

/** The lift finished its steps (FactoryControlLift marks it done). */
const liftDone = Effect.gen(function* () {
  const control = yield* FactoryDrainControl.FactoryDrainControl;
  const through = yield* control.pendingLift;
  assert.isNotNull(through);
  assert.isTrue(yield* control.markLifted(through ?? 0));
});

/**
 * Two Sends held by a freeze after attempt 1's turn 7 ended, then the lift; the run ends during
 * the freeze when `state` is given, as in drain trial 9a875fcf.
 */
const liftTwoHeld = (state?: FakeSteeringCoordinator.FakeCoordinatorState) =>
  Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* setControl("freeze");
    yield* receive();
    yield* receive(makeSend({ commandId: commandB }));
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Frozen" });
    assert.deepStrictEqual(yield* routing.route(commandB), { _tag: "Frozen" });
    if (state !== undefined) yield* endAttempt(state);
    yield* setControl("open");
    return yield* routing.releaseFrozen();
  });

it.effect("at a lift after the run ended, one continuation carries every held Send", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  return Effect.gen(function* () {
    yield* turnSevenEnded(state);
    // Fable 17:51 UTC (drain trial 9a875fcf): the second held Send no longer finds the
    // continuation already started by the first.
    assert.strictEqual(yield* liftTwoHeld(state), 2);
    assert.deepStrictEqual(continuedAs(adapter), [[attempt1, 7, [commandId, commandB]]]);
    assert.strictEqual((yield* stateOf(commandB))?.delivery_state, "routed");
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect(
  "at a lift while the run is still ending, one continuation carries every held Send",
  () => {
    const adapter = fakeAdapter();
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* turnSevenEnded(state);
      assert.strictEqual(yield* liftTwoHeld(), 2);
      // Condition (i)4: nothing starts while the attempt's run is going, and the lift is done.
      assert.lengthOf(adapter.continued, 0);
      yield* liftDone;
      yield* endAttempt(state);
      assert.strictEqual(yield* routing.resumeContinuations(), 0);
      assert.deepStrictEqual(continuedAs(adapter), [[attempt1, 7, [commandId, commandB]]]);
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("at a lift, a run ending between two held Sends still starts one continuation", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* turnSevenEnded(state);
    let asked = 0;
    // Sol L2: at the lift (the third and fourth asks), the run ends after the first held Send
    // joined, before the second is claimed.
    adapter.onCapabilities = Effect.suspend(() =>
      (asked += 1) === 4 ? endAttempt(state).pipe(Effect.orDie) : Effect.void,
    ).pipe(Effect.provideService(SteeringRouting.SteeringRouting, routing));
    assert.strictEqual(yield* liftTwoHeld(), 2);
    assert.deepStrictEqual(continuedAs(adapter), [[attempt1, 7, [commandId, commandB]]]);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect(
  "a run ending after the lift is owed, before its held Sends route, waits for them",
  () => {
    const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
    const state = activeState();
    const earlier = CommandId.make("command:earlier");
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      // An unread steer already waits on turn 7's continuation when the freeze starts.
      yield* receive(makeSend({ commandId: earlier }));
      yield* routing.route(earlier);
      yield* turnSevenEnded(state);
      yield* setControl("freeze");
      yield* receive();
      yield* receive(makeSend({ commandId: commandB }));
      yield* routing.route(commandId);
      yield* routing.route(commandB);
      yield* setControl("open");
      // Sol L2, round 2: the run ends between the lift's control change and its routing.
      yield* endAttempt(state);
      assert.lengthOf(adapter.continued, 0);
      assert.strictEqual(yield* routing.releaseFrozen(), 2);
      assert.deepStrictEqual(continuedAs(adapter), [[attempt1, 7, [earlier, commandId, commandB]]]);
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("a lift starts nothing once a newer lift is owed (Sol L4)", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    yield* turnSevenEnded(state);
    yield* setControl("freeze");
    yield* receive();
    yield* routing.route(commandId);
    yield* setControl("open");
    const first = yield* liftSeq;
    // While the first lift routes its held Send: frozen again, a Send held, the run ends, lifted.
    let asked = 0;
    adapter.onCapabilities = Effect.suspend(() =>
      (asked += 1) === 1
        ? Effect.gen(function* () {
            yield* setControl("freeze");
            yield* receipts.receive(makeSend({ commandId: commandB }));
            yield* routing.route(commandB);
            yield* endAttempt(state);
            yield* setControl("open");
          }).pipe(Effect.provideService(SteeringRouting.SteeringRouting, routing), Effect.orDie)
        : Effect.void,
    );
    assert.strictEqual(yield* routing.releaseFrozen(first), 1);
    assert.lengthOf(adapter.continued, 0);
    assert.strictEqual(yield* routing.releaseFrozen(yield* liftSeq), 1);
    assert.deepStrictEqual(continuedAs(adapter), [[attempt1, 7, [commandId, commandB]]]);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("starts one continuation per attempt and turn, also when its start is retried", () => {
  const adapter = fakeAdapter({ continueAck: "die" });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* turnSevenEnded(state);
    // The process stops while the continuation is being dispatched: started once, at the end.
    assert.strictEqual(yield* liftTwoHeld(state), 2);
    assert.lengthOf(adapter.continued, 1);
    adapter.continueAck = { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
    assert.strictEqual(yield* routing.releaseFrozen(), 0);
    assert.lengthOf(adapter.continued, 1);
    // Recovery replays the same continuation, for the same turn, once.
    assert.strictEqual(yield* routing.resumeContinuations(), 1);
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    assert.deepStrictEqual(continuedAs(adapter), [
      [attempt1, 7, [commandId, commandB]],
      [attempt1, 7, [commandId, commandB]],
    ]);
    const recorded = yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql`
        SELECT 1 FROM factory_steering_continuations
        WHERE attempt_id = ${attempt1} AND turn_epoch = 7
      `.pipe(Effect.orDie),
    );
    assert.lengthOf(recorded, 1);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

/**
 * Both received while attempt 1 ran; its continuation, carrying command:a, starts when the run
 * ends, and command:c is routed only after that.
 */
const continuationStarted = (state: FakeSteeringCoordinator.FakeCoordinatorState) =>
  Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* turnSevenEnded(state);
    yield* receive();
    yield* receive(makeSend({ commandId: commandC }));
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: true });
    yield* endAttempt(state);
    assert.deepStrictEqual(yield* routing.route(commandC), {
      _tag: "Blocked",
      reason: "target_kept_changing",
    });
  });

it.effect("routes a Send that found the continuation started once it links, no retry spent", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* continuationStarted(state);
    // Still linking: the sweep leaves it for the link.
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
    assert.deepStrictEqual(yield* stateOf(commandC), {
      delivery_state: "blocked",
      blocked_reason: "target_kept_changing",
      auto_reroutes: 0,
      target_attempt_id: attempt1,
    });
    // The continuation's run registers as the step's next attempt, its first turn open.
    state.step = { _tag: "Active", currentAttemptId: nextAttempt };
    state.turnEpoch = 1;
    yield* registerNext;
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.commandId, input.attemptId, input.turnEpoch]),
      [[commandC, nextAttempt, 1]],
    );
    assert.deepStrictEqual(yield* stateOf(commandC), {
      delivery_state: "delivered",
      blocked_reason: null,
      auto_reroutes: 0,
      target_attempt_id: nextAttempt,
    });
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("routes a Send at the retry cap when its continuation links (Fable 19:13 UTC)", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* continuationStarted(state);
    // Its three automatic re-routes are spent (say, sweeps in the window the limit names).
    yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql`
        UPDATE factory_steering_commands SET auto_reroutes = 3 WHERE command_id = ${commandC}
      `.pipe(Effect.orDie),
    );
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
    state.step = { _tag: "Active", currentAttemptId: nextAttempt };
    state.turnEpoch = 1;
    yield* registerNext;
    // Not left to its author: the link routes it into the new attempt.
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.commandId, input.attemptId]),
      [[commandC, nextAttempt]],
    );
    assert.deepInclude(yield* stateOf(commandC), {
      delivery_state: "delivered",
      auto_reroutes: 3,
    });
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("spends no retry while the continuation is still being dispatched", () => {
  const adapter = fakeAdapter({ continueAck: "die" });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* continuationStarted(state);
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
    assert.strictEqual((yield* stateOf(commandC))?.auto_reroutes, 0);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("holds a Send its continuation's link reopens under freeze, for the lift", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* continuationStarted(state);
    yield* setControl("freeze");
    state.step = { _tag: "Active", currentAttemptId: nextAttempt };
    // Its first turn has already ended, so nothing new starts under freeze (Q5).
    yield* registerNext;
    assert.strictEqual((yield* stateOf(commandC))?.delivery_state, "received");
    state.turnEpoch = 1;
    yield* setControl("open");
    assert.strictEqual(yield* routing.releaseFrozen(), 1);
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.commandId, input.attemptId]),
      [[commandC, nextAttempt]],
    );
    assert.strictEqual((yield* stateOf(commandC))?.auto_reroutes, 0);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect(
  "under freeze, a link still steers the waiting Send into a turn already open (Q5)",
  () => {
    const adapter = fakeAdapter();
    const state = activeState();
    return Effect.gen(function* () {
      yield* continuationStarted(state);
      yield* setControl("freeze");
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
      state.turnEpoch = 1;
      yield* registerNext;
      assert.deepStrictEqual(
        adapter.delivered.map((input) => [input.commandId, input.turnEpoch]),
        [[commandC, 1]],
      );
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("waits for the linked attempt's first turn before routing the Send (Sol L1)", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* continuationStarted(state);
    // The run registers before upstream reports its first turn: no turn to join yet.
    state.step = { _tag: "Active", currentAttemptId: nextAttempt };
    state.latestTurnEpoch = null;
    yield* routing.attemptRegistered({ attemptId: nextAttempt, runId: run2 });
    assert.strictEqual((yield* stateOf(commandC))?.blocked_reason, "target_kept_changing");
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
    state.turnEpoch = 1;
    state.latestTurnEpoch = 1;
    yield* routing.turnStarted({
      attemptId: nextAttempt,
      turnEpoch: 1,
      observedAtMs: nextTurnAtMs,
    });
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.commandId, input.attemptId, input.turnEpoch]),
      [[commandC, nextAttempt, 1]],
    );
    assert.strictEqual((yield* stateOf(commandC))?.auto_reroutes, 0);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("trusts only the factory's record once the continuation's run is an attempt", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* continuationStarted(state);
    state.step = { _tag: "Active", currentAttemptId: nextAttempt };
    state.latestTurnEpoch = null;
    yield* routing.attemptRegistered({ attemptId: nextAttempt, runId: run2 });
    // Sol L1, round 2: upstream reports the run ended before the factory took in its first turn.
    adapter.runEnded = true;
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
    assert.strictEqual((yield* stateOf(commandC))?.auto_reroutes, 0);
    // The factory sees the attempt end with no first turn: retried as before.
    state.step = { _tag: "Ended", lastAttemptId: nextAttempt };
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 1);
    assert.strictEqual((yield* stateOf(commandC))?.auto_reroutes, 1);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect(
  "never routes a Send into a continuation's attempt before its first turn (Sol L1)",
  () => {
    const adapter = fakeAdapter();
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* continuationStarted(state);
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
      state.latestTurnEpoch = null;
      // The run registers while upstream is asked whether it ended, which it then says it has.
      adapter.runEnded = true;
      adapter.onContinuationEnded = routing
        .attemptRegistered({ attemptId: nextAttempt, runId: run2 })
        .pipe(Effect.orDie);
      assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
      delete adapter.onContinuationEnded;
      assert.deepStrictEqual(yield* stateOf(commandC), {
        delivery_state: "blocked",
        blocked_reason: "target_kept_changing",
        auto_reroutes: 0,
        target_attempt_id: attempt1,
      });
      // Whatever routes it before that first turn leaves it waiting for the turn, not no_open_turn.
      yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql`
        UPDATE factory_steering_commands SET delivery_state = 'received', blocked_reason = NULL
        WHERE command_id = ${commandC}
      `.pipe(Effect.orDie),
      );
      yield* routing.routeToCurrent(commandC);
      assert.strictEqual((yield* stateOf(commandC))?.blocked_reason, "target_kept_changing");
      state.turnEpoch = 1;
      state.latestTurnEpoch = 1;
      yield* routing.turnStarted({
        attemptId: nextAttempt,
        turnEpoch: 1,
        observedAtMs: nextTurnAtMs,
      });
      assert.deepStrictEqual(
        adapter.delivered.map((input) => [input.commandId, input.attemptId]),
        [[commandC, nextAttempt]],
      );
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("retries as before a Send whose continuation's run ended without linking", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* continuationStarted(state);
    adapter.runEnded = true;
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 1);
    assert.strictEqual((yield* stateOf(commandC))?.auto_reroutes, 1);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("continues a Send whose continuation's run finished before it was routed again", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  const run3 = RunId.make("run:3");
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* continuationStarted(state);
    // The continuation's run took its turn and ended before the factory linked it.
    state.step = { _tag: "Ended", lastAttemptId: nextAttempt };
    state.latestTurnEpoch = 1;
    yield* routing.turnStarted({
      attemptId: nextAttempt,
      turnEpoch: 1,
      observedAtMs: nextTurnAtMs,
    });
    yield* routing.turnEnded({ attemptId: nextAttempt, turnEpoch: 1 });
    yield* routing.attemptEnded({ attemptId: nextAttempt });
    adapter.continueAck = { _tag: "Dispatched", runId: run3, queuedAheadRunIds: [] };
    yield* routing.attemptRegistered({ attemptId: nextAttempt, runId: run2 });
    // Received in time, so not step_ended: the next attempt's last turn carries it on.
    assert.deepStrictEqual(continuedAs(adapter), [
      [attempt1, 7, [commandId]],
      [nextAttempt, 1, [commandC]],
    ]);
    assert.deepStrictEqual(yield* stateOf(commandC), {
      delivery_state: "routed",
      blocked_reason: null,
      auto_reroutes: 0,
      target_attempt_id: nextAttempt,
    });
    assert.strictEqual((yield* stateOf(commandId))?.delivery_state, "delivered");
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("under freeze, holds a next-turn Send the adapter cannot deliver yet", () => {
  const adapter = fakeAdapter({
    capabilities: { sameTurn: false, nextTurn: false, waitsForTools: false },
  });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* setControl("freeze");
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Frozen" });
    assert.strictEqual((yield* commandState)?.delivery_state, "received");
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("resumes continuations in the receipt order of the Sends they carry", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  // Sorts before attempt:1, so neither key nor time order can pass by accident.
  const attempt2 = FactoryAttemptId.make("attempt:0");
  const step2 = FactoryStepId.make("step:test");
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    steps: { [step2]: { _tag: "Active", currentAttemptId: attempt2 } },
    turnEpoch: 7,
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    const later = CommandId.make("command:later");
    yield* receive(
      makeSend({ commandId: later, target: { stepId: step2, seenAttemptId: attempt2 } }),
    );
    yield* routing.route(later);
    // Both runs end; each step's continuation waits for the lift.
    state.step = { _tag: "Ended", lastAttemptId: attempt1 };
    state.steps = { [step2]: { _tag: "Ended", lastAttemptId: attempt2 } };
    yield* setControl("freeze");
    // The later Send's turn ends first.
    yield* routing.turnEnded({ attemptId: attempt2, turnEpoch: 7 });
    yield* TestClock.adjust(1_000);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* setControl("open");
    assert.strictEqual(yield* routing.resumeContinuations(yield* liftSeq), 2);
    assert.deepStrictEqual(
      adapter.continued.map((input) => input.attemptId),
      [attempt1, attempt2],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("counts only continuations the adapter accepted", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: { _tag: "Refused" },
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* setControl("freeze");
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    yield* setControl("open");
    assert.strictEqual(yield* routing.resumeContinuations(yield* liftSeq), 0);
    assert.strictEqual(adapter.continued.length, 1);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("orders resumed continuations by the Sends they still carry", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const attempt0 = FactoryAttemptId.make("attempt:0");
  const step0 = FactoryStepId.make("step:test");
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    steps: { [step0]: { _tag: "Active", currentAttemptId: attempt0 } },
    turnEpoch: 7,
  };
  const second = CommandId.make("command:b");
  const third = CommandId.make("command:c");
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* receive(
      makeSend({ commandId: second, target: { stepId: step0, seenAttemptId: attempt0 } }),
    );
    yield* routing.route(second);
    yield* receive(makeSend({ commandId: third }));
    yield* routing.route(third);
    state.step = { _tag: "Ended", lastAttemptId: attempt1 };
    state.steps = { [step0]: { _tag: "Ended", lastAttemptId: attempt0 } };
    yield* setControl("freeze");
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* routing.turnEnded({ attemptId: attempt0, turnEpoch: 7 });
    // The earliest Send is withdrawn during the freeze; attempt 1 now carries only the third.
    yield* setState("withdrawn");
    yield* setControl("open");
    yield* routing.resumeContinuations(yield* liftSeq);
    assert.deepStrictEqual(
      adapter.continued.map((input) => input.attemptId),
      [attempt0, attempt1],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect(
  "routes a confirmed Send to the attempt that replaced its target before the claim",
  () => {
    const attempt2 = FactoryAttemptId.make("attempt:2");
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: 7,
    };
    let moved = false;
    const adapter = fakeAdapter({
      // The step changes attempt after the re-resolve has committed, before the claim.
      onCapabilities: Effect.sync(() => {
        if (moved) return;
        moved = true;
        state.step = { _tag: "Active", currentAttemptId: attempt2 };
      }),
    });
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      assert.deepStrictEqual(yield* routing.routeToCurrent(commandId), {
        _tag: "Delivered",
        level: "recorded",
      });
      assert.deepStrictEqual(
        adapter.delivered.map((input) => input.attemptId),
        [attempt2],
      );
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("blocks a confirmed Send on its step when the attempt changes before every claim", () => {
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
  };
  let replacements = 0;
  const adapter = fakeAdapter({
    // Each try re-resolves, then finds the step on a newer attempt before its claim.
    onCapabilities: Effect.sync(() => {
      replacements += 1;
      state.step = {
        _tag: "Active",
        currentAttemptId: FactoryAttemptId.make(`attempt:${replacements + 1}`),
      };
    }),
  });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.deepStrictEqual(yield* routing.routeToCurrent(commandId), {
      _tag: "Blocked",
      reason: "target_kept_changing",
    });
    assert.strictEqual(adapter.delivered.length, 0);
    assert.strictEqual((yield* commandState)?.blocked_reason, "target_kept_changing");
    // Attributed to the step, not to any of the attempts it passed through.
    assert.deepStrictEqual(
      (yield* FakeSteeringCoordinator.eventAttempts).filter(([type]) => type === "steer.blocked"),
      [["steer.blocked", null]],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

/** A step that changes attempt before every claim while `churn.on`. */
const churningStep = () => {
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
  };
  const churn = { on: true, replacements: 0 };
  const adapter = fakeAdapter({
    onCapabilities: Effect.sync(() => {
      if (!churn.on) return;
      churn.replacements += 1;
      state.step = {
        _tag: "Active",
        currentAttemptId: FactoryAttemptId.make(`attempt:${churn.replacements + 1}`),
      };
    }),
  });
  return { state, churn, adapter };
};

it.effect("routes a target_kept_changing Send again on its own, after any freeze lifts", () => {
  const { state, churn, adapter } = churningStep();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.strictEqual((yield* routing.routeToCurrent(commandId))._tag, "Blocked");
    churn.on = false;
    yield* setControl("freeze");
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
    assert.strictEqual((yield* commandState)?.blocked_reason, "target_kept_changing");
    yield* setControl("open");
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 1);
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.commandId, input.attemptId]),
      [[commandId, state.step._tag === "Active" ? state.step.currentAttemptId : null]],
    );
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("never routes again a target_kept_changing Send that was sent again", () => {
  const { state, churn, adapter } = churningStep();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.routeToCurrent(commandId);
    churn.on = false;
    yield* receive(makeSend({ commandId: CommandId.make("command:again"), resendOf: commandId }));
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
    assert.strictEqual((yield* commandState)?.blocked_reason, "target_kept_changing");
    assert.deepStrictEqual(adapter.delivered, []);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("routes again a Send the sweep reopened whose routing failed, charging no retry", () => {
  const { state, churn, adapter } = churningStep();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.routeToCurrent(commandId);
    churn.on = false;
    // As an earlier sweep left it: reopened and charged, then never claimed.
    yield* sql`
      UPDATE factory_steering_commands
      SET delivery_state = 'received', blocked_reason = NULL, auto_reroutes = 1
      WHERE command_id = ${commandId}
    `;
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 1);
    assert.strictEqual(adapter.delivered.length, 1);
    const [row] = yield* sql<{ readonly auto_reroutes: number }>`
      SELECT auto_reroutes FROM factory_steering_commands WHERE command_id = ${commandId}
    `;
    assert.strictEqual(row?.auto_reroutes, 1);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("a freeze committed during a sweep stops its next reopen, spending no retry", () => {
  const { state, churn, adapter } = churningStep();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    const second = CommandId.make("command:second");
    yield* receive();
    yield* routing.routeToCurrent(commandId);
    yield* receive(makeSend({ commandId: second }));
    yield* routing.routeToCurrent(second);
    churn.on = false;
    // The first re-route's routing sees a freeze commit before the sweep reaches the second.
    let froze = false;
    adapter.onCapabilities = Effect.suspend(() => {
      if (froze) return Effect.void;
      froze = true;
      return setControl("freeze").pipe(Effect.orDie, Effect.asVoid);
    });
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 1);
    const [row] = yield* sql<{ readonly delivery_state: string; readonly auto_reroutes: number }>`
      SELECT delivery_state, auto_reroutes FROM factory_steering_commands
      WHERE command_id = ${second}
    `;
    assert.deepStrictEqual({ ...row }, { delivery_state: "blocked", auto_reroutes: 0 });
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("never routes again a target_kept_changing Send a Stop caught in flight", () => {
  const { state, churn, adapter } = churningStep();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.routeToCurrent(commandId);
    churn.on = false;
    // Its author may Send it again in any state, so the sweep leaves it to them.
    yield* sql`
      INSERT INTO factory_steering_stops (
        command_id, payload_json, request_id, attempt_id, state, received_at
      ) VALUES ('stop:1', '{}', 'request:1', ${attempt1}, 'delivered', '0')
    `;
    yield* sql`
      INSERT INTO factory_steering_stop_in_flight (command_id, stop_command_id)
      VALUES (${commandId}, 'stop:1')
    `;
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
    assert.deepStrictEqual(adapter.delivered, []);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("leaves a step that never settles to its author after the last re-route", () => {
  const { state, adapter } = churningStep();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.routeToCurrent(commandId);
    for (let round = 0; round < SteeringRouting.MAX_AUTO_REROUTES; round += 1) {
      assert.strictEqual(yield* routing.rerouteKeptChanging(), 1);
      assert.strictEqual((yield* commandState)?.blocked_reason, "target_kept_changing");
    }
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
    assert.deepStrictEqual(adapter.delivered, []);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("blocks a Send whose retries run out even when freeze starts during the last try", () => {
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
  };
  let replacements = 0;
  const adapter = fakeAdapter({
    onCapabilities: Effect.gen(function* () {
      replacements += 1;
      state.step = {
        _tag: "Active",
        currentAttemptId: FactoryAttemptId.make(`attempt:${replacements + 1}`),
      };
      if (replacements === 3) yield* setControl("freeze").pipe(Effect.orDie);
    }),
  });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.deepStrictEqual(yield* routing.routeToCurrent(commandId), {
      _tag: "Blocked",
      reason: "target_kept_changing",
    });
    assert.strictEqual(adapter.delivered.length, 0);
    assert.strictEqual((yield* commandState)?.delivery_state, "blocked");
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("sends a Claude steer again once, only after its session ended with it unrun", () => {
  const adapter = fakeAdapter({ capabilities: claudeQueueOnly, ack: { _tag: "Pending" } });
  const again = CommandId.make("command:again");
  const resend = makeSend({ commandId: again, resendOf: commandId });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const routing = yield* SteeringRouting.SteeringRouting;
    const late = (reason: SteeringRouting.SteeringLateReason) =>
      routing.observeLate({ commandId, deliveryId: firstDelivery, reason });
    yield* receive();
    yield* routing.route(commandId);
    // Still in flight: not Blocked.
    assert.deepStrictEqual(yield* resendRefusal(resend), {
      reason: "resend_not_blocked",
      resentAs: undefined,
    });
    // Queued behind its turn, it may still run: Stop and escalate only (Fable, 18:08 UTC).
    yield* late("queued_after_turn");
    assert.deepStrictEqual(yield* resendRefusal(resend), {
      reason: "resend_not_allowed",
      resentAs: undefined,
    });
    assert.deepStrictEqual(
      yield* sql`SELECT command_id FROM factory_steering_commands WHERE command_id = ${again}`,
      [],
    );

    yield* late("session_ended_unrun");
    // Only its author, and only from the same request.
    assert.deepStrictEqual(
      yield* resendRefusal({ ...resend, author: SteeringAuthorId.make("pm:bob") }),
      { reason: "not_permitted", resentAs: undefined },
    );
    assert.deepStrictEqual(
      yield* resendRefusal({ ...resend, requestId: FactoryRequestId.make("request:2") }),
      { reason: "resend_not_blocked", resentAs: undefined },
    );
    const sent = yield* receive(resend);
    assert.isFalse(sent.duplicate);
    // A retry of the same Send again changes nothing; a second one names the first.
    assert.isTrue((yield* receive(resend)).duplicate);
    assert.deepStrictEqual(
      yield* resendRefusal(
        makeSend({ commandId: CommandId.make("command:third"), resendOf: commandId }),
      ),
      { reason: "resend_exists", resentAs: again },
    );
    assert.deepStrictEqual(
      yield* sql`SELECT resend_of FROM factory_steering_commands WHERE command_id = ${again}`,
      [{ resend_of: commandId }],
    );

    // A resumed session runs the old one after all: a duplicate application.
    assert.isNull(yield* duplicateAt(commandId));
    assert.isTrue((yield* late("ran_after_turn")).recorded);
    assert.isNotNull(yield* duplicateAt(commandId));
    assert.isNull(yield* duplicateAt(again));
    // Once the old one has moved on, a second Send again still names the first (Sol S2).
    assert.deepStrictEqual(
      yield* resendRefusal(
        makeSend({ commandId: CommandId.make("command:fourth"), resendOf: commandId }),
      ),
      { reason: "resend_exists", resentAs: again },
    );
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("marks a duplicate when a command sent again is still acknowledged late", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const again = CommandId.make("command:again");
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql`
        UPDATE factory_steering_commands
        SET delivery_state = 'blocked', blocked_reason = 'tool_wait_deadline'
        WHERE command_id = ${commandId}
      `.pipe(Effect.orDie),
    );
    yield* receive(makeSend({ commandId: again, resendOf: commandId }));
    // Q3: a late acknowledgment still records delivery, now of a command sent again.
    assert.deepStrictEqual(
      yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" }),
      { recorded: true },
    );
    assert.isNotNull(yield* duplicateAt(commandId));
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("marks a duplicate when the old steer runs after a verdict moved it on", () => {
  const adapter = fakeAdapter({ capabilities: claudeQueueOnly, ack: { _tag: "Pending" } });
  const again = CommandId.make("command:again");
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.observeLate({
      commandId,
      deliveryId: firstDelivery,
      reason: "session_ended_unrun",
    });
    yield* receive(makeSend({ commandId: again, resendOf: commandId }));
    // A stale material verdict sends the old command back to its author (Sol S1).
    yield* sql`
      UPDATE factory_steering_commands SET delivery_state = 'needs_confirmation'
      WHERE command_id = ${commandId}
    `.pipe(Effect.orDie);
    const ran = yield* routing.observeLate({
      commandId,
      deliveryId: firstDelivery,
      reason: "ran_after_turn",
    });
    assert.isFalse(ran.recorded);
    assert.strictEqual((yield* commandState)?.delivery_state, "needs_confirmation");
    assert.isNotNull(yield* duplicateAt(commandId));
  }).pipe(Effect.provide(testLayer(adapter)));
});

const continuationRows = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{
    readonly outcome: string;
    readonly run_id: string | null;
    readonly queued_ahead_json: string;
    readonly linked_attempt_id: string | null;
  }>`
    SELECT outcome, run_id, queued_ahead_json, linked_attempt_id
    FROM factory_steering_continuations
  `.pipe(Effect.orDie),
);

it.effect("never starts a continuation on a stopped step: its hand-offs show step_stopped", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    // A person stops the step before the run ends.
    yield* sql`
      INSERT INTO factory_steering_stops (
        command_id, payload_json, request_id, attempt_id, state, received_at
      ) VALUES ('stop:1', '{}', ${requestId}, ${attempt1}, 'delivered', '0')
    `;
    yield* sql`
      INSERT INTO factory_steering_stop_holds (
        command_id, request_id, step_id, stopped_at, cursor_attempt_id, cursor_epoch, state
      ) VALUES ('stop:1', ${requestId}, ${stepId}, '0', ${attempt1}, 7, 'holding')
    `;
    yield* endAttempt(state);
    assert.deepStrictEqual(adapter.continued, []);
    assert.deepStrictEqual(yield* commandState, {
      delivery_state: "blocked",
      delivered_at: null,
      blocked_reason: "step_stopped",
    });
    assert.deepStrictEqual(
      (yield* continuationRows).map((row) => row.outcome),
      ["stopped"],
    );
    // Settled with the gate: never left `starting`, which a restart would dispatch.
    assert.deepStrictEqual(
      yield* sql`SELECT continuation FROM factory_steering_turn_ends WHERE turn_epoch = 7`,
      [{ continuation: "started" }],
    );
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    assert.deepStrictEqual(adapter.continued, []);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("waits under freeze after the run ends, and starts on the lift (drain allows)", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* setControl("freeze");
    yield* endAttempt(state);
    assert.deepStrictEqual(adapter.continued, []);
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    yield* setControl("drain");
    assert.strictEqual(yield* routing.resumeContinuations(yield* liftSeq), 1);
    assert.strictEqual(adapter.continued.length, 1);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("records and shows the runs already queued ahead of a continuation (Change B)", () => {
  const queued = RunId.make("run:queued");
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [queued] },
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    assert.deepStrictEqual(yield* continuationRows, [
      {
        outcome: "dispatched",
        run_id: run2,
        queued_ahead_json: JSON.stringify([queued]),
        linked_attempt_id: null,
      },
    ]);
    const dispatched = (yield* deliveryEvents).find(
      (event) => event.type === "steer.continuation_dispatched",
    );
    assert.deepStrictEqual(
      dispatched?.type === "steer.continuation_dispatched" ? dispatched.queuedAheadRunIds : null,
      [queued],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect(
  "stores an old-attempt receipt after the continuation as late; it changes nothing",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const sql = yield* SqlClient.SqlClient;
      yield* receive();
      yield* routing.route(commandId);
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      yield* endAttempt(state);
      yield* registerNext;
      const before = yield* deliveryEvents;
      assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
      // The old turn's own receipt arrives after all.
      assert.deepStrictEqual(
        yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" }),
        { recorded: false },
      );
      assert.deepStrictEqual(
        yield* sql`SELECT delivery_id, level FROM factory_steering_late_receipts`,
        [{ delivery_id: firstDelivery, level: "accepted" }],
      );
      // So do the old attempt's turn end and run end again.
      assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
        continued: 0,
      });
      yield* routing.attemptEnded({ attemptId: attempt1 });
      yield* routing.turnStarted({ attemptId: attempt1, turnEpoch: 8, observedAtMs: 0 });
      assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
      assert.deepStrictEqual(yield* deliveryEvents, before);
      assert.strictEqual(adapter.continued.length, 1);
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("a turn the attempt opens itself takes the waiting hand-offs as steers (i)4", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    // Upstream opens turn 8 in the same attempt before its run ends.
    state.turnEpoch = 8;
    yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.withTransaction(
        routing.turnStarted({ attemptId: attempt1, turnEpoch: 8, observedAtMs: 0 }),
      ),
    );
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.deliveryId, input.turnEpoch]),
      [
        [firstDelivery, 7],
        [`${commandId}#3`, 8],
      ],
    );
    // Its continuation is settled; the run's end starts nothing.
    yield* endAttempt(state);
    assert.deepStrictEqual(adapter.continued, []);
    assert.deepStrictEqual(
      (yield* continuationRows).map((row) => row.outcome),
      ["rerouted"],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("sends the hand-offs to the step's next attempt when it moved on first", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const attempt2 = FactoryAttemptId.make("attempt:2");
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    // A run queued by someone else starts before this one's continuation could.
    state.step = { _tag: "Active", currentAttemptId: attempt2 };
    yield* routing.attemptEnded({ attemptId: attempt1 });
    assert.deepStrictEqual(adapter.continued, []);
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.attemptId, input.turnEpoch]),
      [
        [attempt1, 7],
        [attempt2, 7],
      ],
    );
    assert.ok((yield* deliveryEvents).some((event) => event.type === "steer.retargeted"));
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("links the continuation when its run registered before the dispatch was recorded", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    ...activeState(),
    // The ingestor saw the new run before steering recorded what it dispatched.
    runAttempts: { [run2]: nextAttempt },
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* routing.turnStarted({
      attemptId: nextAttempt,
      turnEpoch: 1,
      observedAtMs: nextTurnAtMs,
    });
    yield* endAttempt(state);
    assert.deepStrictEqual(
      (yield* continuationRows).map((row) => row.linked_attempt_id),
      [nextAttempt],
    );
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    // The registration hook, arriving after, links nothing twice.
    const before = (yield* deliveryEvents).length;
    yield* registerNext;
    assert.strictEqual((yield* deliveryEvents).length, before);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});
