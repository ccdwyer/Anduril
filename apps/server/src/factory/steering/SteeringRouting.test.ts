import { assert, it } from "@effect/vitest";
import {
  CommandId,
  FactoryAttemptId,
  type FactoryControlMode,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringAuthorId,
  type SteeringSend,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringDeliveryAdapter from "./SteeringDeliveryAdapter.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as SteeringRouting from "./SteeringRouting.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const requestId = FactoryRequestId.make("request:1");
const stepId = FactoryStepId.make("step:build");
const attempt1 = FactoryAttemptId.make("attempt:1");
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
  continueAck: SteeringDeliveryAdapter.SteeringDeliveryAck | "error" | "die";
  /** Replaces continueAck when set. */
  onContinue?: (input: ContinueInput) => Effect.Effect<SteeringDeliveryAdapter.SteeringDeliveryAck>;
  continued: Array<ContinueInput>;
}

const fakeAdapter = (overrides: Partial<FakeAdapter> = {}): FakeAdapter => ({
  capabilities: codex,
  ack: { _tag: "Acknowledged", level: "recorded" },
  delivered: [],
  continueAck: { _tag: "Acknowledged", level: "turn_started" },
  continued: [],
  ...overrides,
});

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

it.effect("offers a steer to the next turn when no turn is open, until it starts", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: true });
    assert.strictEqual(adapter.delivered[0]?.turnEpoch, null);
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "turn_started" });
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
  }).pipe(
    Effect.provide(
      testLayer(adapter, { step: { _tag: "Active", currentAttemptId: attempt1 }, turnEpoch: null }),
    ),
  );
});

it.effect("sends a queued Send to the next turn even while a turn is open", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive(makeSend({ kind: "queue" }));
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: true });
    assert.strictEqual(adapter.delivered[0]?.turnEpoch, null);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("blocks without retrying when the adapter refuses or fails", () =>
  Effect.gen(function* () {
    for (const [ack, reason] of [
      [{ _tag: "Refused" }, "adapter_refused"],
      ["error", "adapter_error"],
    ] as const) {
      const adapter = fakeAdapter({ ack });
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
      assert.strictEqual(adapter.delivered[0]?.turnEpoch, null);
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

it.effect("moves a steer the turn never read to one continuation in the same attempt", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: false });
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 1,
    });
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
        type: "steer.delivered",
        commandId,
        deliveryState: "delivered",
        attemptId: attempt1,
        deliveryId: secondDelivery,
        level: "turn_started",
      },
    ]);
    // The same turn end, reported again, starts nothing.
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 0,
    });
    assert.strictEqual(adapter.continued.length, 1);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("stores a receipt from the old turn as late, and it changes nothing", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: { _tag: "Pending" },
  });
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
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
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
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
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

it.effect("binds a steer that races the turn end to the next turn, not the ended one", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    // The coordinator still reports turn 7 open; steering has already seen it end.
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    assert.deepStrictEqual(yield* routing.route(commandId), { _tag: "Offered", nextTurn: true });
    assert.strictEqual(adapter.delivered[0]?.turnEpoch, null);
    // A hand-off for the next turn is not the ended turn's to continue.
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 8 });
    assert.strictEqual(adapter.continued.length, 0);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("shows Blocked when the continuation is refused", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: { _tag: "Refused" },
  });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    assert.deepStrictEqual(yield* commandState, {
      delivery_state: "blocked",
      delivered_at: null,
      blocked_reason: "adapter_refused",
    });
  }).pipe(Effect.provide(testLayer(adapter)));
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
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* receive();
    yield* routing.route(commandId);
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
  }).pipe(Effect.provide(testLayer(adapter)));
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

it.effect("resumes a continuation the process never finished starting", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    // Replaying the turn end finds nothing to move; the recorded continuation is what resumes.
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 0,
    });
    adapter.continueAck = { _tag: "Acknowledged", level: "turn_started" };
    assert.strictEqual(yield* routing.resumeContinuations(), 1);
    assert.strictEqual(adapter.continued.length, 2);
    assert.strictEqual(adapter.continued[1]?.fromTurnEpoch, 7);
    assert.strictEqual(adapter.continued[1]?.deliveries[0]?.deliveryId, secondDelivery);
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    // Once started, nothing resumes it again.
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
  }).pipe(Effect.provide(testLayer(adapter)));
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
        if (started.has(key)) return { _tag: "Acknowledged", level: "turn_started" } as const;
        started.add(key);
        // The turn started; the process exits before steering records the acknowledgment.
        return yield* Effect.die("process exited");
      }),
  });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    assert.strictEqual(yield* routing.resumeContinuations(), 1);
    assert.strictEqual(started.size, 1);
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("keeps a fresh claim out of an earlier continuation's recovery", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    // The command goes back to the author and is confirmed: a fresh claim, a new hand-off.
    yield* setState("received");
    yield* routing.route(commandId);
    adapter.continueAck = { _tag: "Acknowledged", level: "turn_started" };
    yield* routing.resumeContinuations();
    assert.strictEqual(adapter.continued.length, 1);
  }).pipe(Effect.provide(testLayer(adapter)));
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

    // Lifting starts the continuation, then routes the held Send.
    yield* setControl("open");
    assert.strictEqual(yield* routing.resumeContinuations(), 1);
    assert.strictEqual(adapter.continued.length, 1);
    assert.strictEqual(yield* routing.releaseFrozen(), 1);
    assert.deepStrictEqual(
      adapter.delivered.map((input) => [input.commandId, input.turnEpoch]),
      [
        [commandId, 7],
        [CommandId.make("command:b"), null],
      ],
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
  const adapter = fakeAdapter({
    capabilities: { sameTurn: false, nextTurn: true, waitsForTools: false },
  });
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
    assert.strictEqual(adapter.delivered[0]?.attemptId, attempt2);
    assert.ok((yield* deliveryEvents).some((event) => event.type === "steer.retargeted"));

    // A Send held for a step that ended during the freeze is undeliverable, never sent elsewhere.
    yield* setControl("freeze");
    const late = CommandId.make("command:late");
    yield* receive(makeSend({ commandId: late, target: { stepId, seenAttemptId: attempt2 } }));
    yield* routing.route(late);
    state.step = { _tag: "Ended" };
    yield* setControl("open");
    assert.strictEqual(yield* routing.releaseFrozen(), 0);
    assert.strictEqual(adapter.delivered.length, 1);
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
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    state.step = { _tag: "Active", currentAttemptId: attempt2 };
    const later = CommandId.make("command:later");
    yield* receive(makeSend({ commandId: later, target: { stepId, seenAttemptId: attempt2 } }));
    yield* routing.route(later);
    yield* setControl("freeze");
    // The later Send's turn ends first.
    yield* routing.turnEnded({ attemptId: attempt2, turnEpoch: 7 });
    yield* TestClock.adjust(1_000);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* setControl("open");
    assert.strictEqual(yield* routing.resumeContinuations(), 2);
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
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* setControl("freeze");
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* setControl("open");
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    assert.strictEqual(adapter.continued.length, 1);
  }).pipe(Effect.provide(testLayer(adapter)));
});

it.effect("orders resumed continuations by the Sends they still carry", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const attempt0 = FactoryAttemptId.make("attempt:0");
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: 7,
  };
  const second = CommandId.make("command:b");
  const third = CommandId.make("command:c");
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    state.step = { _tag: "Active", currentAttemptId: attempt0 };
    yield* receive(makeSend({ commandId: second, target: { stepId, seenAttemptId: attempt0 } }));
    yield* routing.route(second);
    state.step = { _tag: "Active", currentAttemptId: attempt1 };
    yield* receive(makeSend({ commandId: third }));
    yield* routing.route(third);
    yield* setControl("freeze");
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* routing.turnEnded({ attemptId: attempt0, turnEpoch: 7 });
    // The earliest Send is withdrawn during the freeze; attempt 1 now carries only the third.
    yield* setState("withdrawn");
    yield* setControl("open");
    yield* routing.resumeContinuations();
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
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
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
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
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
