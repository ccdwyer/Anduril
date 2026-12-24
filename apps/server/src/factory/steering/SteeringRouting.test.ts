import { assert, it } from "@effect/vitest";
import { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryWaitId,
} from "@t3tools/contracts/factory";
import {
  type FactoryControlMode,
  SteeringAuthorId,
  type SteeringSend,
} from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import * as FactoryControlLift from "./FactoryControlLift.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringClassification from "./SteeringClassification.ts";
import * as SteeringClassifierModel from "./SteeringClassifierModel.ts";
import * as SteeringCoordinatorAdapter from "./SteeringCoordinatorAdapter.ts";
import { continuationText } from "./SteeringDeliveredText.ts";
import * as SteeringDeliveryAdapter from "./SteeringDeliveryAdapter.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as SteeringResolution from "./SteeringResolution.ts";
import * as SteeringRouting from "./SteeringRouting.ts";
import * as SteeringStopHolds from "./SteeringStopHolds.ts";
import * as SteeringStops from "./SteeringStops.ts";
import * as SteeringTurnControl from "./SteeringTurnControl.ts";
import * as FakeSteeringClassifierModel from "./testing/FakeSteeringClassifierModel.ts";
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
  /** Hand-offs upstream holds as read by the provider (a durable native receipt). */
  recorded?: ReadonlySet<string>;
  /** "die" stands in for the process exiting during the call. */
  continueAck: SteeringDeliveryAdapter.SteeringContinuationAck | "error" | "die";
  /** Replaces continueAck when set. */
  onContinue?: (
    input: ContinueInput,
  ) => Effect.Effect<SteeringDeliveryAdapter.SteeringContinuationAck>;
  continued: Array<ContinueInput>;
  /** Whether a restart continuation of attempt 1's run is still to run upstream. */
  restartContinues?: boolean;
  /** Whether the continuation's run has ended upstream. */
  runEnded?: boolean;
  /** Runs while upstream is asked whether the continuation's run ended. */
  onContinuationEnded?: Effect.Effect<void>;
  /**
   * What upstream holds of a continuation: true holds it in run 2, false holds none. By default,
   * what reached upstream for that turn: a dispatch, or a send the process died during.
   */
  sent?: boolean | "rejected" | "error";
  receiptText?: string;
  /** The run each continuation that reached upstream is in, by `attemptId:turnEpoch`. */
  received: Map<string, RunId>;
}

const continuationKey = (input: { readonly attemptId: string; readonly fromTurnEpoch: number }) =>
  `${input.attemptId}:${input.fromTurnEpoch}`;

const fakeAdapter = (overrides: Partial<FakeAdapter> = {}): FakeAdapter => ({
  capabilities: codex,
  ack: { _tag: "Acknowledged", level: "recorded" },
  delivered: [],
  continueAck: { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] },
  continued: [],
  received: new Map(),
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
  classificationWaitMs = 0,
  offerHoldBoundMs = 0,
) =>
  Layer.mergeAll(
    SteeringRouting.layerWith({
      toolWaitBoundMs: SteeringRouting.DEFAULT_TOOL_WAIT_BOUND_MS,
      classificationWaitMs,
      offerHoldBoundMs,
    }),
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
                const ack =
                  adapter.onContinue === undefined
                    ? adapter.continueAck
                    : yield* adapter.onContinue(input);
                if (ack === "error") return yield* fail("continueTurn");
                if (ack === "die") {
                  adapter.received.set(continuationKey(input), run2);
                  return yield* Effect.die("process exited");
                }
                if (ack._tag === "Dispatched")
                  adapter.received.set(continuationKey(input), ack.runId);
                return ack;
              }),
            steerRecorded: (input) =>
              Effect.succeed(adapter.recorded?.has(input.deliveryId) ?? false),
            restartContinues: () => Effect.sync(() => adapter.restartContinues ?? false),
            continuationEnded: () =>
              Effect.suspend(() => adapter.onContinuationEnded ?? Effect.void).pipe(
                Effect.andThen(Effect.sync(() => adapter.runEnded ?? false)),
              ),
            continuationSent: (input) => {
              if (
                adapter.receiptText &&
                input.textSha256 &&
                sha256Hex(adapter.receiptText) !== input.textSha256
              )
                return fail("continuationSent");
              if (adapter.sent === "error") return fail("continuationSent");
              if (adapter.sent === "rejected") return Effect.succeed({ _tag: "Rejected" } as const);
              const runId =
                adapter.sent === undefined
                  ? adapter.received.get(continuationKey(input))
                  : adapter.sent
                    ? run2
                    : undefined;
              return Effect.succeed(
                runId === undefined
                  ? ({ _tag: "Absent" } as const)
                  : ({ _tag: "Held", runId, queuedAheadRunIds: [] } as const),
              );
            },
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

it.effect("steers a hand-off a restart cut off into the run's restart continuation, once", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" }, restartContinues: true });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    // Recovery cancels the run, and upstream will continue it: no second run is started.
    yield* endAttempt(state);
    assert.deepStrictEqual(adapter.continued, []);
    // A second restart before the continuation runs still waits for it.
    yield* routing.resumeContinuations();
    assert.deepStrictEqual(adapter.continued, []);
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    // The restart continuation becomes the step's next attempt; its first turn takes the Send.
    state.step = { _tag: "Active", currentAttemptId: nextAttempt };
    state.turnEpoch = 1;
    adapter.ack = { _tag: "Acknowledged", level: "recorded" };
    yield* registerNext;
    assert.deepStrictEqual(adapter.continued, []);
    const handOff = adapter.delivered.at(-1);
    assert.strictEqual(handOff?.attemptId, nextAttempt);
    assert.strictEqual(handOff?.turnEpoch, 1);
    assert.include(handOff?.content ?? "", "Use the new icon.");
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(
      yield* sql`SELECT target_attempt_id FROM factory_steering_commands WHERE command_id = ${commandId}`,
      [{ target_attempt_id: nextAttempt }],
    );
    const delivered = (yield* deliveryEvents).filter((event) => event.type === "steer.delivered");
    assert.lengthOf(delivered, 1);
    // Reported again, nothing is sent twice.
    yield* routing.resumeContinuations();
    yield* registerNext;
    assert.deepStrictEqual(adapter.continued, []);
    assert.lengthOf(
      (yield* deliveryEvents).filter((event) => event.type === "steer.delivered"),
      1,
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("starts the usual continuation once a restart continuation ends without it", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" }, restartContinues: true });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    assert.deepStrictEqual(adapter.continued, []);
    // It ended before registering, so the hand-off goes on in its own continuation.
    adapter.restartContinues = false;
    yield* routing.resumeContinuations();
    assert.lengthOf(adapter.continued, 1);
    assert.strictEqual(adapter.continued[0]?.attemptId, attempt1);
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
        ${`uuid:${deliveryId}`}, 'build', ${command}, ${deliveryId}, 'provider-turn:7',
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

it.effect.each(["received", "ran", "queued"] as const)(
  "recovers Claude's persisted %s observation after losing the in-memory report without resending",
  (observation) => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      yield* routing.route(commandId);
      yield* claudeTie(observation);
      assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
        continued: 0,
      });
      yield* endAttempt(state);
      assert.strictEqual(yield* routing.carryReleased(), 1);
      assert.strictEqual(yield* routing.carryReleased(), 0);
      const command = yield* commandState;
      if (observation === "received") {
        assert.strictEqual(command?.delivery_state, "delivered");
      } else {
        assert.strictEqual(
          command?.blocked_reason,
          observation === "ran" ? "ran_after_turn" : "queued_after_turn",
        );
      }
      assert.deepStrictEqual(adapter.continued, []);
    }).pipe(Effect.provide(testLayer(adapter, state)));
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

// RUN-04: Codex's receipt reaches routing only through memory. A crash before it is handed over
// must not turn a steer Codex already recorded into a second, automatic copy.
it.effect("never carries on a steer upstream recorded when its receipt was lost to a crash", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    assert.strictEqual((yield* commandState)?.delivery_state, "routed");
    // Codex recorded the steer; the process stopped before the acknowledger ran.
    adapter.recorded = new Set([firstDelivery]);
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 0,
    });
    yield* endAttempt(state);
    assert.strictEqual(adapter.delivered.length, 1);
    assert.deepStrictEqual(adapter.continued, []);
    const command = yield* commandState;
    assert.strictEqual(command?.delivery_state, "delivered");
    assert.isNotNull(command?.delivered_at);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("still carries on a steer upstream never recorded", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" }, recorded: new Set() });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    assert.deepStrictEqual(yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 }), {
      continued: 1,
    });
    yield* endAttempt(state);
    assert.deepStrictEqual(continuedDeliveries(adapter), [[secondDelivery]]);
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

// RUN-04: a hard crash skips the session's end, so its ties stay offered or queued. The CLI and
// its queue died with that process; left as they were, no sweep would ever move the Send again.
it.effect.each(["offered", "queued"] as const)(
  "carries on a Send a crashed process's Claude session still held (%s)",
  (held) => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      yield* routing.route(commandId);
      yield* claudeTie(held);
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      yield* endAttempt(state);
      // Offered: stranded as routed. Queued: Blocked as if a dead CLI might still run it.
      assert.strictEqual(yield* routing.carryReleased(), held === "queued" ? 1 : 0);
      assert.strictEqual(
        (yield* commandState)?.blocked_reason ?? null,
        held === "queued" ? "queued_after_turn" : null,
      );
      // The new process starts: ties from before it belong to sessions that no longer exist.
      assert.strictEqual(yield* routing.endDeadSessionTies(DateTime.makeUnsafe(1)), 1);
      assert.strictEqual(yield* routing.endDeadSessionTies(DateTime.makeUnsafe(1)), 0);
      assert.strictEqual(yield* routing.carryReleased(), 1);
      assert.deepStrictEqual(continuedDeliveries(adapter), [[secondDelivery]]);
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect("leaves a live session's ties alone at startup", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* claudeTie("offered");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE factory_steering_claude_ties SET tied_at = '2026-12-12T10:00:00.000Z'`;
    // Tied after this process started: its session is live and still owns the Send.
    const startedAt = DateTime.makeUnsafe("2026-12-12T09:00:00.000Z");
    assert.strictEqual(yield* routing.endDeadSessionTies(startedAt), 0);
    assert.strictEqual(yield* routing.carryReleased(), 0);
    assert.deepStrictEqual(adapter.continued, []);
  }).pipe(Effect.provide(testLayer(adapter)));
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

it.effect.each([attempt1, nextAttempt])(
  "a self-opened turn routes a queued Send to the current attempt %s",
  (currentAttemptId) => {
    const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive(makeSend({ kind: "queue" }));
      yield* routing.route(commandId);
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      state.turnEpoch = 8;
      adapter.onCapabilities = Effect.sync(() => {
        state.step = { _tag: "Active", currentAttemptId };
      });
      yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.withTransaction(
          routing.turnStarted({ attemptId: attempt1, turnEpoch: 8, observedAtMs: 0 }),
        ),
      );
      assert.deepStrictEqual(
        adapter.delivered.map((input) => [input.deliveryId, input.turnEpoch, input.attemptId]),
        [[secondDelivery, 8, currentAttemptId]],
      );
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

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
    // Upstream holds it (Fable 23:40 UTC, R3-1): recorded from its run, never sent again.
    assert.strictEqual(yield* routing.resumeContinuations(), 1);
    assert.strictEqual(adapter.continued.length, 1);
    assert.strictEqual(adapter.continued[0]?.deliveries[0]?.deliveryId, secondDelivery);
    yield* registerNext;
    assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
    // Once started, nothing resumes it again: one record and one dispatch event per turn.
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    yield* endAttempt(state);
    assert.strictEqual(adapter.continued.length, 1);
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
        adapter.received.set(`${input.attemptId}:${input.fromTurnEpoch}`, run2);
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
    assert.lengthOf(adapter.continued, 1);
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
    // Upstream holds the first dispatch: never sent again, and never the fresh claim.
    const sent = adapter.continued.map((input) =>
      input.deliveries.map((delivery) => delivery.deliveryId),
    );
    assert.deepStrictEqual(sent, [[`${commandId}#2`]]);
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
    // As the lift does: route the held Sends, then start the continuations owed (Sol R3-5).
    assert.strictEqual(yield* routing.resumeContinuations(yield* liftSeq), 1);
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
    // As the lift does: route the held Sends, then start the continuations owed (Sol R3-5).
    const released = yield* routing.releaseFrozen();
    yield* routing.resumeContinuations(yield* liftSeq);
    return released;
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
      yield* routing.resumeContinuations(yield* liftSeq);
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
    assert.strictEqual(yield* routing.releaseFrozen(), 1);
    yield* routing.resumeContinuations(first);
    assert.lengthOf(adapter.continued, 0);
    const newer = yield* liftSeq;
    assert.strictEqual(yield* routing.releaseFrozen(), 1);
    yield* routing.resumeContinuations(newer);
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
    // Recovery records what upstream holds, once, and sends nothing again.
    assert.strictEqual(yield* routing.resumeContinuations(), 1);
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    assert.deepStrictEqual(continuedAs(adapter), [[attempt1, 7, [commandId, commandB]]]);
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

// Fable 22:16 UTC, Option A: with a classifier configured, a continuation waits for the verdicts
// of the Sends it carries, at most CONTINUATION_CLASSIFICATION_WAIT_MS, before it starts.
const waitingLayer = (adapter: FakeAdapter, state: FakeSteeringCoordinator.FakeCoordinatorState) =>
  testLayer(adapter, state, 0, SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS);

/** The Send's verdict lands as the classifier would leave it; a material one binds `revision`. */
const verdictLands = (command: CommandId, verdict: "material" | "ambiguous", revision = 1) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.gen(function* () {
      if (verdict === "material") {
        yield* sql`
          INSERT INTO factory_steering_revisions (
            request_id, intent_revision, command_id, affected_step_ids_json, constraints_json,
            created_at
          ) VALUES (
            ${requestId}, ${revision}, ${command}, '[]', '[]', '1970-01-01T00:00:00.000Z'
          )
        `;
      }
      yield* sql`
        UPDATE factory_steering_holds
        SET state = ${verdict === "material" ? "released" : "held"}, classification = ${verdict}
        WHERE command_id = ${command}
      `;
    }).pipe(Effect.orDie),
  );

const holdOf = (command: CommandId = commandId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{ readonly state: string; readonly classification: string }>`
      SELECT state, classification FROM factory_steering_holds WHERE command_id = ${command}
    `.pipe(Effect.orDie),
  );

const continuations = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{
    readonly outcome: string;
    readonly classification_wait_ms: number | null;
    readonly queued_ahead_json: string;
  }>`
    SELECT outcome, classification_wait_ms, queued_ahead_json FROM factory_steering_continuations
  `.pipe(Effect.orDie),
);

const turnEndContinuation = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ readonly continuation: string | null }>`
    SELECT continuation FROM factory_steering_turn_ends
    WHERE attempt_id = ${attempt1} AND turn_epoch = 7
  `.pipe(
    Effect.orDie,
    Effect.map(([row]) => row?.continuation ?? null),
  ),
);

/** A steer the turn never read, carried to a continuation whose attempt's run has ended. */
const continuedAndEnded = (state: FakeSteeringCoordinator.FakeCoordinatorState) =>
  Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
  });

const pendingHeader = (command: string) => `[Factory correction ${command} · revision pending]`;

it.effect(
  "Option A (a): the continuation waits for the verdict; its header names the revision",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      yield* continuedAndEnded(state);
      // Condition 4: while it waits, nothing is sent and the receipt does not read delivered.
      yield* TestClock.adjust(2_000);
      assert.deepStrictEqual(adapter.continued, []);
      assert.strictEqual((yield* commandState)?.delivery_state, "routed");
      yield* verdictLands(commandId, "material");
      yield* TestClock.adjust(100);
      assert.deepStrictEqual(
        adapter.continued.map((input) => input.deliveries.map((delivery) => delivery.content)),
        [
          [
            '[Factory correction command:a · intent revision 1]\nUse the new icon.\n\nWhen you act on this correction, first say "Acting on command:a at intent revision 1".',
          ],
        ],
      );
      // Condition 7: the wait is recorded with the continuation.
      assert.deepStrictEqual(
        (yield* continuations).map((row) => [row.outcome, row.classification_wait_ms]),
        [["dispatched", 2_100]],
      );
      // The continuation's first turn delivers the steer and, with its header, the revision.
      yield* registerNext;
      assert.deepStrictEqual(yield* revisionDelivered, [1, nextTurnAtMs]);
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

it.effect.each([{ verdict: "none" }, { verdict: "ambiguous" }] as const)(
  "Option A (b): with $verdict, the continuation starts without a revision and the hold stays",
  ({ verdict }) => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      yield* continuedAndEnded(state);
      if (verdict === "ambiguous") {
        yield* TestClock.adjust(500);
        yield* verdictLands(commandId, "ambiguous");
        yield* TestClock.adjust(100);
      } else {
        yield* TestClock.adjust(SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS - 1);
        assert.deepStrictEqual(adapter.continued, []);
        yield* TestClock.adjust(1);
      }
      // Delayed, never dropped (condition 1).
      assert.lengthOf(adapter.continued, 1);
      assert.include(adapter.continued[0]?.deliveries[0]?.content, pendingHeader("command:a"));
      assert.deepStrictEqual(yield* holdOf(), [
        { state: "held", classification: verdict === "none" ? "pending" : "ambiguous" },
      ]);
      assert.deepStrictEqual(
        (yield* continuations).map((row) => row.classification_wait_ms),
        [verdict === "none" ? SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS : 600],
      );
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

/** The waiting layer with the Stop service, whose interrupts are recorded here. */
const withStops = (
  adapter: FakeAdapter,
  state: FakeSteeringCoordinator.FakeCoordinatorState,
  interrupted: Array<string>,
) =>
  SteeringStops.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(
        SteeringTurnControl.SteeringTurnControl,
        SteeringTurnControl.SteeringTurnControl.of({
          interrupt: ({ attemptId, turnEpoch }) =>
            Effect.sync(() => void interrupted.push(`${attemptId}@${turnEpoch}`)),
        }),
      ),
    ),
    Layer.provideMerge(waitingLayer(adapter, state)),
  );

const stopOf = (id: string) => ({
  commandId: CommandId.make(id),
  requestId,
  stepId,
  actor: SteeringAuthorId.make("pm:alice"),
});

const stopRows = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ readonly command_id: string; readonly state: string; readonly settled_by: string | null }>`
    SELECT command_id, state, settled_by FROM factory_steering_stops ORDER BY command_id
  `.pipe(Effect.orDie),
);

it.effect(
  "Option A (c): a Stop sent during the wait holds the step; no continuation starts",
  () => {
    const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: null,
      latestTurnEpoch: 7,
      pm: SteeringAuthorId.make("pm:alice"),
    };
    const interrupted: Array<string> = [];
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const stops = yield* SteeringStops.SteeringStops;
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      yield* receive();
      yield* routing.route(commandId);
      yield* endAttempt(state);
      yield* TestClock.adjust(1_000);
      // Fable 22:38 UTC (S1): the run has ended, yet the Stop is taken, through the Stop service.
      assert.deepStrictEqual(yield* stops.stop(stopOf("stop:1")), {
        state: "delivered",
        duplicate: false,
      });
      // No live run: nothing to interrupt, and never an interrupt timing sample.
      assert.deepStrictEqual(interrupted, []);
      assert.deepStrictEqual(yield* stopRows, [
        { command_id: "stop:1", state: "delivered", settled_by: "no_live_run" },
      ]);
      yield* verdictLands(commandId, "material");
      yield* TestClock.adjust(100);
      assert.deepStrictEqual(adapter.continued, []);
      assert.strictEqual((yield* commandState)?.blocked_reason, "step_stopped");
      assert.deepStrictEqual(
        (yield* continuations).map((row) => [row.outcome, row.classification_wait_ms]),
        [["stopped", 1_100]],
      );
    }).pipe(Effect.provide(withStops(adapter, state, interrupted)));
  },
);

it.effect("R2-1: a Stop with no live run is received and held in one transaction", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attempt1 },
    turnEpoch: null,
    latestTurnEpoch: 7,
    pm: SteeringAuthorId.make("pm:alice"),
  };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const stops = yield* SteeringStops.SteeringStops;
    const sql = yield* SqlClient.SqlClient;
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* receive();
    yield* routing.route(commandId);
    yield* endAttempt(state);
    // The hold cannot be written: the receipt must not commit without it, or a continuation
    // could be authorized between them.
    yield* sql`
      CREATE TRIGGER no_hold BEFORE INSERT ON factory_steering_stop_holds
      BEGIN SELECT RAISE(ABORT, 'hold refused'); END
    `.pipe(Effect.orDie);
    assert.isTrue((yield* Effect.exit(stops.stop(stopOf("stop:1"))))._tag === "Failure");
    assert.deepStrictEqual(yield* stopRows, []);
    yield* sql`DROP TRIGGER no_hold`.pipe(Effect.orDie);
    assert.strictEqual((yield* stops.stop(stopOf("stop:1"))).state, "delivered");
    yield* verdictLands(commandId, "material");
    yield* TestClock.adjust(100);
    assert.deepStrictEqual(adapter.continued, []);
    assert.strictEqual((yield* commandState)?.blocked_reason, "step_stopped");
  }).pipe(Effect.provide(withStops(adapter, state, [])));
});

it.effect("S1: a Stop is taken until the continuation's run registers, and refused after", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = { ...activeState(), pm: SteeringAuthorId.make("pm:alice") };
  const interrupted: Array<string> = [];
  return Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    const refusal = (id: string) =>
      stops.stop(stopOf(id)).pipe(
        Effect.flip,
        Effect.map((error) => (error._tag === "SteeringStopRefused" ? error.reason : error._tag)),
      );
    // An ended step with no continuation owed refuses a Stop, as before.
    state.step = { _tag: "Ended", lastAttemptId: attempt1 };
    assert.strictEqual(yield* refusal("stop:early"), "step_not_active");
    state.step = { _tag: "Active", currentAttemptId: attempt1 };
    yield* continuedAndEnded(state);
    yield* verdictLands(commandId, "material");
    yield* TestClock.adjust(100);
    // Dispatched, its run not registered yet: still the window a Stop covers.
    assert.lengthOf(adapter.continued, 1);
    assert.strictEqual((yield* stops.stop(stopOf("stop:1"))).state, "delivered");
    assert.deepStrictEqual(interrupted, []);
    // Once the continuation's run is linked, an ended step has nothing owed: refused.
    yield* registerNext;
    assert.strictEqual(yield* refusal("stop:late"), "step_not_active");
  }).pipe(Effect.provide(withStops(adapter, state, interrupted)));
});

it.effect(
  "Option A (d): a freeze during the wait holds the continuation; a drain lets it go",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      yield* continuedAndEnded(state);
      yield* setControl("freeze");
      yield* verdictLands(commandId, "material");
      yield* TestClock.adjust(SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS);
      assert.deepStrictEqual(adapter.continued, []);
      // Left pending for the lift, as a freeze always leaves it.
      assert.strictEqual(yield* turnEndContinuation, "pending");
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

it.effect("Option A (d): under drain, the continuation starts once the verdict lands", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    yield* continuedAndEnded(state);
    yield* setControl("drain");
    yield* verdictLands(commandId, "material");
    yield* TestClock.adjust(100);
    assert.lengthOf(adapter.continued, 1);
    assert.include(
      adapter.continued[0]?.deliveries[0]?.content,
      "[Factory correction command:a · intent revision 1]",
    );
  }).pipe(Effect.provide(waitingLayer(adapter, state)));
});

/** The waiting layer with the real classification and resolution services; every verdict material. */
const withClassifier = (
  adapter: FakeAdapter,
  state: FakeSteeringCoordinator.FakeCoordinatorState,
  classification: "material" | "immaterial" = "material",
) =>
  SteeringResolution.layerWith(SteeringResolution.DEFAULT_ESCALATION_DEADLINES).pipe(
    Layer.provideMerge(SteeringClassification.layer),
    Layer.provideMerge(
      Layer.succeed(
        SteeringClassifierModel.SteeringClassifierModel,
        FakeSteeringClassifierModel.make(() =>
          Effect.succeed({
            classification,
            confidence: 0.95,
            affectedStepIds: [],
            constraints: [],
          }),
        ),
      ),
    ),
    Layer.provideMerge(waitingLayer(adapter, state)),
  );

it.effect("startup rechecks a correction's attempt after the capability lookup", () => {
  const state = activeState();
  const adapter = fakeAdapter({
    onCapabilities: Effect.sync(() => {
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
    }),
  });
  return Effect.gen(function* () {
    const lift = yield* FactoryControlLift.FactoryControlLift;
    yield* receive();
    yield* lift.recoverAtStartup;
    yield* lift.recoverAtStartup;
    assert.deepStrictEqual(
      adapter.delivered.map((delivery) => delivery.attemptId),
      [nextAttempt],
    );
    assert.strictEqual((yield* stateOf(commandId))?.delivery_state, "delivered");
  }).pipe(
    Effect.provide(
      FactoryControlLift.layer.pipe(Layer.provideMerge(withClassifier(adapter, state))),
    ),
  );
});

it.effect(
  "startup recovers a committed correction before routing without a freeze or resend",
  () => {
    const adapter = fakeAdapter();
    const state = activeState();
    return Effect.gen(function* () {
      const lift = yield* FactoryControlLift.FactoryControlLift;
      yield* receive();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER interrupt_recovery BEFORE UPDATE OF delivery_state
        ON factory_steering_commands WHEN NEW.delivery_state='routed'
        BEGIN SELECT RAISE(ABORT, 'routing unavailable'); END`;
      const worker = yield* Effect.forkChild(lift.recoverThenSweep);
      // Recovery leaves a Send it cannot route to the sweep, which retries it on its own.
      const routing = yield* SteeringRouting.SteeringRouting;
      const sweep = yield* Effect.forkChild(
        routing
          .rerouteKeptChanging()
          .pipe(Effect.ignore, Effect.repeat(Schedule.spaced("10 seconds"))),
      );
      yield* TestClock.adjust("9 seconds");
      assert.strictEqual((yield* stateOf(commandId))?.delivery_state, "received");
      yield* sql`DROP TRIGGER interrupt_recovery`;
      yield* TestClock.adjust("1 second");
      yield* Fiber.interrupt(worker);
      yield* Fiber.interrupt(sweep);
      assert.strictEqual((yield* stateOf(commandId))?.delivery_state, "delivered");
      yield* lift.recoverAtStartup;
      assert.deepStrictEqual(
        adapter.delivered.map((delivery) => delivery.commandId),
        [commandId],
      );
      assert.strictEqual((yield* stateOf(commandId))?.delivery_state, "delivered");
      assert.deepStrictEqual(yield* holdOf(), [{ state: "released", classification: "material" }]);
    }).pipe(
      Effect.provide(
        FactoryControlLift.layer.pipe(Layer.provideMerge(withClassifier(adapter, state))),
      ),
    );
  },
);

const poisoned = CommandId.make("command:poisoned");
const poisonRouting = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`CREATE TRIGGER poison_routing BEFORE UPDATE OF delivery_state
    ON factory_steering_commands
    WHEN NEW.delivery_state = 'routed' AND OLD.command_id = 'command:poisoned'
    BEGIN SELECT RAISE(ABORT, 'routing unavailable'); END`,
);
const healRouting = Effect.flatMap(SqlClient.SqlClient, (sql) => sql`DROP TRIGGER poison_routing`);
const routeFailuresOf = (id: CommandId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{ readonly route_failures: number; readonly reroute_owed: string | null }>`
      SELECT route_failures, reroute_owed FROM factory_steering_commands WHERE command_id = ${id}
    `.pipe(Effect.map(([row]) => row)),
  );
const deliveredCommands = (adapter: FakeAdapter) =>
  adapter.delivered.map((delivery) => delivery.commandId);

it.effect("startup routes the other Sends when one cannot be routed, then retries it alone", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  const routedB = CommandId.make("command:b-routed");
  return Effect.gen(function* () {
    const lift = yield* FactoryControlLift.FactoryControlLift;
    const routing = yield* SteeringRouting.SteeringRouting;
    // Three receipts committed before a crash; the first in receipt order cannot be routed.
    yield* receive(makeSend({ commandId: poisoned }));
    yield* receive();
    yield* receive(makeSend({ commandId: routedB }));
    yield* poisonRouting;
    yield* lift.recoverAtStartup;
    assert.deepStrictEqual(deliveredCommands(adapter), [commandId, routedB]);
    assert.strictEqual((yield* stateOf(poisoned))?.delivery_state, "received");
    assert.deepStrictEqual(yield* routeFailuresOf(poisoned), {
      route_failures: 1,
      reroute_owed: "route",
    });
    // The sweep retries it on its own once routing works, and a success clears its count.
    yield* healRouting;
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 1);
    assert.deepStrictEqual(deliveredCommands(adapter), [commandId, routedB, poisoned]);
    assert.strictEqual((yield* stateOf(poisoned))?.delivery_state, "delivered");
    assert.strictEqual((yield* routeFailuresOf(poisoned))?.route_failures, 0);
    assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
  }).pipe(
    Effect.provide(
      FactoryControlLift.layer.pipe(
        Layer.provideMerge(withClassifier(adapter, state, "immaterial")),
      ),
    ),
  );
});

it.effect("a restart that cuts the turn mid hand-off carries the claimed Send on, once", () => {
  const adapter = fakeAdapter({ ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const lift = yield* FactoryControlLift.FactoryControlLift;
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    // The claim commits; the process dies during the hand-off, before upstream records anything.
    adapter.onDeliver = () => Effect.die("process exited");
    yield* Effect.exit(routing.route(commandId));
    delete adapter.onDeliver;
    assert.strictEqual((yield* stateOf(commandId))?.delivery_state, "routed");
    // Restart: recovery runs, then upstream's startup recovery cancels the cut turn and its run.
    yield* lift.recoverAtStartup;
    state.turnEpoch = null;
    state.latestTurnEpoch = 7;
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    yield* lift.recoverAtStartup;
    yield* routing.rerouteKeptChanging();
    assert.deepStrictEqual(continuedAs(adapter), [[attempt1, 7, [commandId]]]);
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(
      yield* sql`
        SELECT delivery_state, continued_from_epoch FROM factory_steering_commands
        WHERE command_id = ${commandId}
      `,
      [{ delivery_state: "routed", continued_from_epoch: 7 }],
    );
  }).pipe(
    Effect.provide(
      FactoryControlLift.layer.pipe(
        Layer.provideMerge(withClassifier(adapter, state, "immaterial")),
      ),
    ),
  );
});

it.effect("startup classifies and routes the other Sends when one cannot be classified", () => {
  const adapter = fakeAdapter();
  const state = activeState();
  const routedB = CommandId.make("command:b-routed");
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const lift = yield* FactoryControlLift.FactoryControlLift;
    const classification = yield* SteeringClassification.SteeringClassification;
    yield* receive(makeSend({ commandId: poisoned }));
    yield* receive();
    yield* receive(makeSend({ commandId: routedB }));
    yield* sql`CREATE TRIGGER poison_classification BEFORE INSERT
      ON factory_steering_classifications WHEN NEW.command_id = 'command:poisoned'
      BEGIN SELECT RAISE(ABORT, 'classifier store unavailable'); END`;
    yield* lift.recoverAtStartup;
    assert.deepStrictEqual(deliveredCommands(adapter), [poisoned, commandId, routedB]);
    const released = [{ state: "released", classification: "immaterial" }];
    assert.deepStrictEqual(yield* holdOf(commandId), released);
    assert.deepStrictEqual(yield* holdOf(routedB), released);
    // Its publication stays held until a later pass classifies it.
    assert.deepStrictEqual(yield* holdOf(poisoned), [{ state: "held", classification: "pending" }]);
    yield* sql`DROP TRIGGER poison_classification`;
    assert.strictEqual(yield* classification.classifyPending, 1);
    assert.deepStrictEqual(yield* holdOf(poisoned), released);
  }).pipe(
    Effect.provide(
      FactoryControlLift.layer.pipe(
        Layer.provideMerge(withClassifier(adapter, state, "immaterial")),
      ),
    ),
  );
});

it.effect(
  "a Send whose routing keeps failing shows Blocked, and Send again delivers it once",
  () => {
    const adapter = fakeAdapter();
    const state = activeState();
    const again = CommandId.make("command:poisoned-again");
    return Effect.gen(function* () {
      const lift = yield* FactoryControlLift.FactoryControlLift;
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive(makeSend({ commandId: poisoned }));
      yield* poisonRouting;
      yield* lift.recoverAtStartup;
      for (let failures = 1; failures < SteeringRouting.MAX_ROUTE_FAILURES - 1; failures += 1) {
        assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
      }
      // One short of the limit it is still retried; the next failure Blocks it.
      assert.strictEqual((yield* stateOf(poisoned))?.delivery_state, "received");
      assert.strictEqual(
        (yield* routeFailuresOf(poisoned))?.route_failures,
        SteeringRouting.MAX_ROUTE_FAILURES - 1,
      );
      assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
      assert.deepStrictEqual(yield* stateOf(poisoned), {
        delivery_state: "blocked",
        blocked_reason: "routing_failed",
        auto_reroutes: 0,
        target_attempt_id: attempt1,
      });
      assert.deepStrictEqual(yield* routeFailuresOf(poisoned), {
        route_failures: SteeringRouting.MAX_ROUTE_FAILURES,
        reroute_owed: null,
      });
      assert.deepStrictEqual(
        (yield* deliveryEvents).flatMap((event) =>
          event.type === "steer.blocked" ? [[event.commandId, event.reason]] : [],
        ),
        [[poisoned, "routing_failed"]],
      );
      // Never routed again on its own: only the author's Send again reaches the agent.
      assert.strictEqual(yield* routing.rerouteKeptChanging(), 0);
      yield* receive(makeSend({ commandId: again, resendOf: poisoned }));
      yield* healRouting;
      yield* lift.recoverAtStartup;
      yield* routing.rerouteKeptChanging();
      yield* routing.releaseFrozen();
      assert.deepStrictEqual(deliveredCommands(adapter), [again]);
      assert.strictEqual((yield* stateOf(poisoned))?.delivery_state, "blocked");
      assert.strictEqual((yield* stateOf(again))?.delivery_state, "delivered");
    }).pipe(
      Effect.provide(
        FactoryControlLift.layer.pipe(
          Layer.provideMerge(withClassifier(adapter, state, "immaterial")),
        ),
      ),
    );
  },
);

/** A steer, then a second Send received after its turn ended, both carried by one continuation. */
const twoCarried = (
  state: FakeSteeringCoordinator.FakeCoordinatorState,
  second: SteeringSend,
  beforeSecond: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* receive();
    yield* routing.route(commandId);
    state.turnEpoch = null;
    state.latestTurnEpoch = 7;
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* beforeSecond;
    // Received after the turn ended, while its run is still finishing: it joins (Change A).
    yield* receive(second);
    yield* routing.route(second.commandId);
    yield* endAttempt(state);
  });

const headersOf = (adapter: FakeAdapter) =>
  adapter.continued.map((input) =>
    input.deliveries.map((delivery) => delivery.content.split("\n")[0]),
  );

it.effect(
  "Option A (e): a second correction sent against the first's revision rides in the one continuation",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    const second = CommandId.make("command:b");
    return Effect.gen(function* () {
      const classification = yield* SteeringClassification.SteeringClassification;
      // The author of the second has seen the first's revision.
      yield* twoCarried(
        state,
        makeSend({
          commandId: second,
          content: "Use the old icon.",
          expectedIntentRevision: FactoryIntentRevision.make(1),
        }),
        Effect.orDie(Effect.asVoid(classification.classify(commandId))),
      );
      // The first verdict alone does not start it: the second is still being classified.
      yield* TestClock.adjust(1_000);
      assert.deepStrictEqual(adapter.continued, []);
      yield* classification.classify(second);
      yield* TestClock.adjust(100);
      // One continuation; each header names its own command's revision, the second the latest.
      assert.deepStrictEqual(headersOf(adapter), [
        [
          "[Factory correction command:a · intent revision 1]",
          "[Factory correction command:b · intent revision 2]",
        ],
      ]);
      assert.lengthOf(yield* continuations, 1);
      // A Send after the run ended finds the step ended, as before Option A.
      state.step = { _tag: "Ended", lastAttemptId: attempt1 };
      const late = yield* receive(makeSend({ commandId: CommandId.make("command:late") }));
      assert.strictEqual(late.receipt.undeliverableReason, "step_ended");
    }).pipe(Effect.provide(withClassifier(adapter, state)));
  },
);

it.effect(
  "S2: a second material correction at the same revision waits for its author, then goes to the continuation's attempt",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    const second = CommandId.make("command:b");
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const classification = yield* SteeringClassification.SteeringClassification;
      const resolution = yield* SteeringResolution.SteeringResolution;
      const sql = yield* SqlClient.SqlClient;
      yield* twoCarried(state, makeSend({ commandId: second, content: "Use the old icon." }));
      yield* classification.classify(commandId);
      yield* classification.classify(second);
      yield* TestClock.adjust(100);
      // Ordered behind the first change: it never rides unconfirmed (Fable 22:38 UTC, S2).
      assert.deepStrictEqual(headersOf(adapter), [
        ["[Factory correction command:a · intent revision 1]"],
      ]);
      const stateOf = (id: CommandId) =>
        sql<{ readonly delivery_state: string; readonly target_attempt_id: string | null }>`
          SELECT delivery_state, target_attempt_id FROM factory_steering_commands
          WHERE command_id = ${id}
        `.pipe(Effect.orDie);
      assert.strictEqual((yield* stateOf(second))[0]?.delivery_state, "needs_confirmation");
      assert.isTrue(
        (yield* FakeSteeringCoordinator.events).some(
          (event) => event.type === "steer.needs_confirmation" && event.commandId === second,
        ),
      );
      // The continuation's run begins; the author confirms and the Send is routed, as the RPC does.
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
      state.turnEpoch = 1;
      yield* registerNext;
      yield* resolution.confirm({
        commandId: second,
        actor: SteeringAuthorId.make("pm:alice"),
        seenIntentRevision: FactoryIntentRevision.make(1),
      });
      yield* routing.routeToCurrent(second);
      assert.deepStrictEqual(yield* stateOf(second), [
        { delivery_state: "routed", target_attempt_id: nextAttempt },
      ]);
      assert.strictEqual(adapter.delivered.at(-1)?.deliveryId.startsWith(`${second}#`), true);
    }).pipe(Effect.provide(withClassifier(adapter, state)));
  },
);

const revisionRows = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql`SELECT delivery_id FROM factory_steering_delivery_revisions`.pipe(Effect.orDie),
);

it.effect(
  "S3: a trigger while the continuation is being sent starts nothing beside it and credits no revision",
  () => {
    const sending = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      onContinue: () =>
        Deferred.succeed(sending, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({ _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] } as const),
        ),
    });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* continuedAndEnded(state);
      // The wait runs out: it is sent with no revision, and upstream has not answered yet.
      yield* TestClock.adjust(SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS);
      yield* Deferred.await(sending);
      assert.strictEqual(yield* turnEndContinuation, "starting");
      // The verdict lands, and the sweep runs meanwhile: the owner is still sending it.
      yield* verdictLands(commandId, "material");
      assert.strictEqual(yield* routing.resumeContinuations(), 0);
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust(100);
      assert.lengthOf(adapter.continued, 1);
      assert.include(adapter.continued[0]?.deliveries[0]?.content, pendingHeader("command:a"));
      assert.deepStrictEqual(yield* revisionRows, []);
      // Its first turn delivers the steer, never the revision it did not carry. The usual path
      // follows: recordDelivered dispatches the revision's follow-up immediately into that open
      // turn, without waiting for the 1 s sweep (Sol R3-2, Fable 14:27 UTC § 2).
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
      state.turnEpoch = 1;
      yield* registerNext;
      assert.deepStrictEqual(yield* revisionDelivered, [null, null]);
      assert.strictEqual(yield* routing.followUpRevisions(), 0);
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "sent", failure: null },
      ]);
      assert.deepStrictEqual(
        adapter.delivered.map((input) => [input.deliveryId, input.attemptId, input.turnEpoch]),
        [
          [`${commandId}#1`, attempt1, 7],
          [`${commandId}#r1`, nextAttempt, 1],
        ],
      );
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

it.effect(
  "S3: recovery records a started continuation without the revision it never carried",
  () => {
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      continueAck: "die",
    });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* continuedAndEnded(state);
      // Sent with no revision; the process exits before the dispatch is recorded.
      yield* TestClock.adjust(SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS);
      assert.lengthOf(adapter.continued, 1);
      assert.strictEqual(yield* turnEndContinuation, "starting");
      // The verdict lands before recovery finds upstream holds it (R3-1: never sent again).
      yield* verdictLands(commandId, "material");
      adapter.continueAck = { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
      assert.strictEqual(yield* routing.resumeContinuations(), 1);
      assert.lengthOf(adapter.continued, 1);
      assert.include(adapter.continued[0]?.deliveries[0]?.content, pendingHeader("command:a"));
      assert.deepStrictEqual(yield* revisionRows, []);
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
      state.turnEpoch = 1;
      yield* registerNext;
      assert.deepStrictEqual(yield* revisionDelivered, [null, null]);
      // Sol R3-2 + Fable 14:27 UTC § 2: recordDelivered sent the follow-up into that open turn
      // immediately, so the sweep finds nothing left to send.
      assert.strictEqual(yield* routing.followUpRevisions(), 0);
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "sent", failure: null },
      ]);
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

it.effect(
  "S4: a lift waits for the verdict, then starts the continuation before it returns",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* setControl("freeze");
      yield* continuedAndEnded(state);
      yield* setControl("open");
      const lift = yield* Effect.forkChild(routing.resumeContinuations(yield* liftSeq));
      yield* TestClock.adjust(500);
      assert.deepStrictEqual(adapter.continued, []);
      yield* verdictLands(commandId, "material");
      yield* TestClock.adjust(100);
      // The lift reports it started, so it can complete (06:08 rules otherwise).
      assert.strictEqual(yield* Fiber.join(lift), 1);
      assert.deepStrictEqual(headersOf(adapter), [
        ["[Factory correction command:a · intent revision 1]"],
      ]);
      assert.deepStrictEqual(
        (yield* continuations).map((row) => [row.outcome, row.classification_wait_ms]),
        [["dispatched", 600]],
      );
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

it.effect(
  "R2-2: at a lift, two material verdicts stored under freeze apply first; the second waits for its author and is delivered once",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    const second = CommandId.make("command:b");
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const classification = yield* SteeringClassification.SteeringClassification;
      const resolution = yield* SteeringResolution.SteeringResolution;
      const lift = yield* FactoryControlLift.FactoryControlLift;
      const sql = yield* SqlClient.SqlClient;
      yield* twoCarried(state, makeSend({ commandId: second, content: "Use the old icon." }));
      // Both verdicts are taken under freeze: stored, not applied.
      yield* setControl("freeze");
      yield* classification.classify(commandId);
      yield* classification.classify(second);
      yield* setControl("open");
      // The lift's one shared wait covers a verdict still being applied.
      const lifting = yield* Effect.forkChild(lift.liftPending);
      yield* TestClock.adjust(SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS);
      assert.strictEqual((yield* Fiber.join(lifting))._tag, "Completed");
      // The first rides alone; the second was ordered behind it before anything started.
      assert.deepStrictEqual(headersOf(adapter), [
        ["[Factory correction command:a · intent revision 1]"],
      ]);
      const secondRow = sql<{
        readonly delivery_state: string;
        readonly delivered_at: string | null;
      }>`
        SELECT delivery_state, delivered_at FROM factory_steering_commands
        WHERE command_id = ${second}
      `.pipe(Effect.orDie);
      assert.deepStrictEqual(yield* secondRow, [
        { delivery_state: "needs_confirmation", delivered_at: null },
      ]);
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
      state.turnEpoch = 1;
      yield* registerNext;
      yield* resolution.confirm({
        commandId: second,
        actor: SteeringAuthorId.make("pm:alice"),
        seenIntentRevision: FactoryIntentRevision.make(1),
      });
      yield* routing.routeToCurrent(second);
      // Handed to the agent once, after confirmation.
      const handedOff = [
        ...adapter.delivered.map((input) => input.commandId),
        ...adapter.continued.flatMap((input) => input.deliveries.map((d) => d.commandId)),
      ].filter((id) => id === second);
      assert.lengthOf(handedOff, 1);
    }).pipe(
      Effect.provide(
        FactoryControlLift.layer.pipe(Layer.provideMerge(withClassifier(adapter, state))),
      ),
    );
  },
);

it.effect(
  "R2-3: once a continuation is starting, a Send trying to join it leaves its set as it was",
  () => {
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      continueAck: "die",
    });
    const state = activeState();
    const late = CommandId.make("command:late");
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      yield* routing.route(commandId);
      state.turnEpoch = null;
      state.latestTurnEpoch = 7;
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      // Received while the run still went; routed only once the continuation is starting.
      yield* receive(makeSend({ commandId: late, content: "And the footer." }));
      yield* endAttempt(state);
      yield* verdictLands(commandId, "material");
      yield* TestClock.adjust(100);
      assert.strictEqual(yield* turnEndContinuation, "starting");
      yield* routing.route(late);
      const lateRow = yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql<{ readonly delivery_state: string; readonly blocked_reason: string | null }>`
        SELECT delivery_state, blocked_reason FROM factory_steering_commands
        WHERE command_id = ${late}
      `.pipe(Effect.orDie),
      );
      assert.deepStrictEqual(lateRow, [
        { delivery_state: "blocked", blocked_reason: "target_kept_changing" },
      ]);
      // Recovery records exactly the set it was authorized with, and sends nothing again.
      adapter.continueAck = { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
      yield* routing.resumeContinuations();
      assert.deepStrictEqual(
        adapter.continued.map((input) => input.deliveries.map((delivery) => delivery.commandId)),
        [[commandId]],
      );
      const recorded = yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql<{ readonly deliveries_json: string }>`
          SELECT deliveries_json FROM factory_steering_continuations
        `.pipe(Effect.orDie),
      );
      assert.deepStrictEqual(
        recorded.map((row) => row.deliveries_json.includes(commandId)),
        [true],
      );
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

it.effect(
  "R2-3: a Stop taken while a continuation is starting, then a crash: recovery settles every hand-off",
  () => {
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      continueAck: "die",
    });
    const state = { ...activeState(), pm: SteeringAuthorId.make("pm:alice") };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const stops = yield* SteeringStops.SteeringStops;
      const sql = yield* SqlClient.SqlClient;
      yield* continuedAndEnded(state);
      yield* verdictLands(commandId, "material");
      // Authorized and handed upstream; the process exits before the dispatch is recorded.
      yield* TestClock.adjust(100);
      assert.strictEqual(yield* turnEndContinuation, "starting");
      // The Stop is taken in that window, and marks the hand-off in flight.
      assert.strictEqual((yield* stops.stop(stopOf("stop:1"))).state, "delivered");
      adapter.continueAck = { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
      assert.strictEqual(yield* routing.resumeContinuations(), 1);
      // It was authorized before the Stop: upstream holds it, so the record carries it (02:47
      // narrowed), and it is not sent again (R3-1).
      assert.lengthOf(adapter.continued, 1);
      assert.deepStrictEqual(
        (yield* continuations).map((row) => row.outcome),
        ["dispatched"],
      );
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
      state.turnEpoch = 1;
      yield* registerNext;
      // Its first turn took the hand-off: delivered, nothing left routed; the hold stays.
      assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
      const routed = yield* sql`
        SELECT 1 FROM factory_steering_commands WHERE delivery_state = 'routed'
      `.pipe(Effect.orDie);
      assert.lengthOf(routed, 0);
      const holds = yield* sql<{ readonly state: string }>`
        SELECT state FROM factory_steering_stop_holds
      `.pipe(Effect.orDie);
      assert.deepStrictEqual(holds, [{ state: "holding" }]);
    }).pipe(Effect.provide(withStops(adapter, state, [])));
  },
);

it.effect("Option A (f): with no classifier configured, the continuation starts at once", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    yield* continuedAndEnded(state);
    // Its hold still waits for a verdict, yet nothing waits for it.
    assert.deepStrictEqual(yield* holdOf(), [{ state: "held", classification: "pending" }]);
    assert.lengthOf(adapter.continued, 1);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.classification_wait_ms),
      [null],
    );
  }).pipe(Effect.provide(testLayer(adapter, state)));
});

it.effect("Option A: a run queued ahead during the wait is still recorded (Change B)", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [RunId.make("run:ahead")] },
  });
  const state = activeState();
  return Effect.gen(function* () {
    yield* continuedAndEnded(state);
    yield* verdictLands(commandId, "material");
    yield* TestClock.adjust(100);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.queued_ahead_json),
      ['["run:ahead"]'],
    );
  }).pipe(Effect.provide(waitingLayer(adapter, state)));
});

it.effect("Option A (g): a new revision's follow-up goes at once, not at the next sweep", () => {
  const sent = Deferred.makeUnsafe<string>();
  const adapter = fakeAdapter({
    onDeliver: (input) =>
      input.deliveryId.endsWith("#r1") ? Deferred.succeed(sent, input.deliveryId) : Effect.void,
  });
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const classification = yield* SteeringClassification.SteeringClassification;
    yield* receive();
    // Delivered into the open turn before its verdict.
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Delivered",
      level: "recorded",
    });
    yield* classification.classify(commandId);
    // No sweep runs here: only the verdict's own trigger sends it.
    assert.strictEqual(yield* Deferred.await(sent), `${commandId}#r1`);
    assert.deepStrictEqual(yield* followUpOf, [
      { delivery_id: `${commandId}#r1`, state: "delivered", failure: null },
    ]);
  }).pipe(
    Effect.provide(
      SteeringClassification.layer.pipe(
        Layer.provideMerge(
          Layer.succeed(
            SteeringClassifierModel.SteeringClassifierModel,
            FakeSteeringClassifierModel.make(() =>
              Effect.succeed({
                classification: "material",
                confidence: 0.95,
                affectedStepIds: [],
                constraints: [],
              }),
            ),
          ),
        ),
        Layer.provideMerge(testLayer(adapter)),
      ),
    ),
  );
});

/** Stops and the author's resolutions together, for a continuation left `starting`. */
const withResolutions = (
  adapter: FakeAdapter,
  state: FakeSteeringCoordinator.FakeCoordinatorState,
) =>
  SteeringResolution.layerWith(SteeringResolution.DEFAULT_ESCALATION_DEADLINES).pipe(
    Layer.provideMerge(SteeringClassification.layer),
    Layer.provideMerge(
      Layer.succeed(
        SteeringClassifierModel.SteeringClassifierModel,
        FakeSteeringClassifierModel.make(() =>
          Effect.succeed({
            classification: "material",
            confidence: 0.95,
            affectedStepIds: [],
            constraints: [],
          }),
        ),
      ),
    ),
    Layer.provideMerge(withStops(adapter, state, [])),
  );

/** Authorized and handed upstream; the process exits before the dispatch is recorded. */
const startingThenCrash = (state: FakeSteeringCoordinator.FakeCoordinatorState) =>
  Effect.gen(function* () {
    yield* continuedAndEnded(state);
    yield* verdictLands(commandId, "material");
    yield* TestClock.adjust(100);
    assert.strictEqual(yield* turnEndContinuation, "starting");
  });

/** Recovery, with upstream answering `sent`; then the continuation's run registers. */
const recoverThenRegister = (
  adapter: FakeAdapter,
  state: FakeSteeringCoordinator.FakeCoordinatorState,
  sent: boolean,
) =>
  Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    adapter.sent = sent;
    adapter.continueAck = { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
    const started = yield* routing.resumeContinuations();
    if (sent) {
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
      state.turnEpoch = 1;
      yield* registerNext;
    }
    return started;
  });

const commandFacts = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{
    readonly delivery_state: string;
    readonly delivery_id: string | null;
    readonly delivered_at: string | null;
    readonly withdrawn_at: string | null;
    readonly duplicate_at: string | null;
    readonly blocked_reason: string | null;
  }>`
    SELECT delivery_state, delivery_id, delivered_at, withdrawn_at, duplicate_at, blocked_reason
    FROM factory_steering_commands WHERE command_id = ${commandId}
  `.pipe(
    Effect.map(([row]) => row),
    Effect.orDie,
  ),
);

const lateReceipts = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ readonly delivery_id: string }>`
    SELECT delivery_id FROM factory_steering_late_receipts
  `.pipe(Effect.orDie),
);

/** The hand-off a continuation carries: the steer's second, after the one into its turn. */
const continuedDelivery = `${commandId}#2`;

const deliveryIdsSent = (adapter: FakeAdapter) =>
  adapter.continued.map((input) => input.deliveries.map((delivery) => delivery.deliveryId));

it.effect("Option B: upstream holds it; a Stop taken while starting, its record settles it", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = { ...activeState(), pm: SteeringAuthorId.make("pm:alice") };
  return Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    yield* startingThenCrash(state);
    assert.strictEqual((yield* stops.stop(stopOf("stop:1"))).state, "delivered");
    assert.strictEqual(yield* recoverThenRegister(adapter, state, true), 1);
    // Upstream holds the one hand-off, under the id it was sent as: recorded, never sent again.
    assert.deepStrictEqual(deliveryIdsSent(adapter), [[continuedDelivery]]);
    const facts = yield* commandFacts;
    assert.strictEqual(facts?.delivery_state, "delivered");
    assert.isNotNull(facts?.delivered_at);
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

it.effect("Option B: upstream never got it; a Stop taken while starting, nothing is sent", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = { ...activeState(), pm: SteeringAuthorId.make("pm:alice") };
  return Effect.gen(function* () {
    const stops = yield* SteeringStops.SteeringStops;
    yield* startingThenCrash(state);
    assert.strictEqual((yield* stops.stop(stopOf("stop:1"))).state, "delivered");
    yield* recoverThenRegister(adapter, state, false);
    // Through the gate again: the step is stopped, so no second dispatch.
    assert.lengthOf(adapter.continued, 1);
    // It never left, so it is Blocked on the stopped step, not caught in flight.
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.outcome),
      ["stopped"],
    );
    const facts = yield* commandFacts;
    assert.strictEqual(facts?.delivery_state, "blocked");
    assert.strictEqual(facts?.blocked_reason, "step_stopped");
    assert.isNull(facts?.delivered_at);
    const marked = yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql`SELECT 1 FROM factory_steering_stop_in_flight`.pipe(Effect.orDie),
    );
    assert.lengthOf(marked, 0);
    assert.lengthOf(yield* revisionRows, 0);
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

it.effect(
  "Option B: upstream holds it; a withdrawal while starting reads delivered, too late",
  () => {
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      continueAck: "die",
    });
    const state = activeState();
    return Effect.gen(function* () {
      const resolution = yield* SteeringResolution.SteeringResolution;
      yield* startingThenCrash(state);
      yield* resolution.withdraw({ commandId, actor: SteeringAuthorId.make("pm:alice") });
      assert.strictEqual((yield* commandFacts)?.delivery_state, "withdrawn");
      yield* recoverThenRegister(adapter, state, true);
      assert.deepStrictEqual(deliveryIdsSent(adapter), [[continuedDelivery]]);
      // Condition 3: it reached the agent, so it never reads withdrawn.
      const facts = yield* commandFacts;
      assert.strictEqual(facts?.delivery_state, "delivered");
      assert.isNotNull(facts?.withdrawn_at);
      assert.isNotNull(facts?.delivered_at);
      assert.isTrue(
        (yield* FakeSteeringCoordinator.events).some(
          (event) =>
            event.type === "steer.delivered" &&
            event.commandId === commandId &&
            event.withdrawnTooLate === true,
        ),
      );
    }).pipe(Effect.provide(withResolutions(adapter, state)));
  },
);

it.effect("Option B: upstream never got it; a withdrawal while starting stays withdrawn", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = activeState();
  return Effect.gen(function* () {
    const resolution = yield* SteeringResolution.SteeringResolution;
    yield* startingThenCrash(state);
    yield* resolution.withdraw({ commandId, actor: SteeringAuthorId.make("pm:alice") });
    yield* recoverThenRegister(adapter, state, false);
    assert.lengthOf(adapter.continued, 1);
    const facts = yield* commandFacts;
    assert.strictEqual(facts?.delivery_state, "withdrawn");
    assert.isNull(facts?.delivered_at);
    assert.lengthOf(yield* revisionRows, 0);
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

it.effect.each([true, false])(
  "recovers a reclaimed correction without repeating the same approved revision (already bound=%s)",
  (bound) => {
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      continueAck: "die",
    });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      if (bound) {
        yield* startingThenCrash(state);
      } else {
        yield* continuedAndEnded(state);
        yield* verdictLands(commandId, "ambiguous");
        yield* TestClock.adjust(100);
        assert.strictEqual(yield* turnEndContinuation, "starting");
        yield* verdictLands(commandId, "material");
      }
      // Path 3: back to its author, confirmed, claimed again under a new hand-off.
      yield* setState("received");
      assert.deepStrictEqual(yield* routing.route(commandId), {
        _tag: "Blocked",
        reason: "target_kept_changing",
      });
      adapter.ack = { _tag: "Acknowledged", level: "recorded" };
      yield* recoverThenRegister(adapter, state, true);
      assert.deepStrictEqual(deliveryIdsSent(adapter), [[continuedDelivery]]);
      const facts = yield* commandFacts;
      assert.strictEqual(facts?.delivery_state, "delivered");
      assert.isNotNull(facts?.delivered_at);
      const sentAgain = adapter.delivered.filter((delivery) => delivery.attemptId === nextAttempt);
      if (bound) {
        assert.isEmpty(sentAgain);
        assert.strictEqual(facts?.delivery_id, continuedDelivery);
        assert.isNull(facts?.duplicate_at);
        assert.deepStrictEqual(yield* lateReceipts, []);
      } else {
        assert.lengthOf(sentAgain, 1);
        assert.strictEqual(facts?.delivery_id, `${commandId}#4`);
        assert.isNotNull(facts?.duplicate_at);
        assert.deepStrictEqual(yield* lateReceipts, [{ delivery_id: continuedDelivery }]);
      }
    }).pipe(Effect.provide(withResolutions(adapter, state)));
  },
);

it.effect("Option B: upstream never got it; a re-claim while starting is never sent twice", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* startingThenCrash(state);
    yield* setState("received");
    yield* routing.route(commandId);
    yield* recoverThenRegister(adapter, state, false);
    // Nothing reached upstream, and its unsent set is not sent now.
    assert.lengthOf(adapter.continued, 1);
    assert.lengthOf(yield* lateReceipts, 0);
    assert.lengthOf(yield* revisionRows, 0);
    // It stays Blocked where its author sees it, and may be sent again (not lost).
    assert.deepStrictEqual(yield* commandFacts, {
      delivery_state: "blocked",
      delivery_id: `${commandId}#3`,
      delivered_at: null,
      withdrawn_at: null,
      duplicate_at: null,
      blocked_reason: "target_kept_changing",
    });
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

const unconfirmedEvents = Effect.map(FakeSteeringCoordinator.events, (events) =>
  events.flatMap((event) =>
    event.type === "steer.continuation_unconfirmed"
      ? [[event.fromAttemptId, event.fromTurnEpoch, event.commandIds]]
      : [],
  ),
);

it.effect(
  "Option B: upstream cannot answer; it stays starting, counted, and is asked again",
  () => {
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      continueAck: "die",
    });
    const state = activeState();
    const failures = Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql<{ readonly continuation: string; readonly continuation_check_failures: number }>`
      SELECT continuation, continuation_check_failures FROM factory_steering_turn_ends
      WHERE attempt_id = ${attempt1} AND turn_epoch = 7
    `.pipe(Effect.orDie),
    );
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* startingThenCrash(state);
      adapter.sent = "error";
      adapter.continueAck = { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
      assert.strictEqual(yield* routing.resumeContinuations(), 0);
      assert.deepStrictEqual(yield* failures, [
        { continuation: "starting", continuation_check_failures: 1 },
      ]);
      assert.lengthOf(adapter.continued, 1);
      // R3-8: shown from the first failure, once.
      assert.deepStrictEqual(yield* unconfirmedEvents, [[attempt1, 7, [commandId]]]);
      // Asked again by itself; still no answer, still nothing sent.
      yield* TestClock.adjust(SteeringRouting.CONTINUATION_CHECK_RETRY);
      assert.deepStrictEqual(yield* failures, [
        { continuation: "starting", continuation_check_failures: 2 },
      ]);
      assert.lengthOf(adapter.continued, 1);
      assert.lengthOf(yield* unconfirmedEvents, 1);
      // Upstream answers: it holds it, so it is recorded from its run and not sent again.
      adapter.sent = true;
      yield* TestClock.adjust(SteeringRouting.CONTINUATION_CHECK_RETRY);
      assert.deepStrictEqual(deliveryIdsSent(adapter), [[continuedDelivery]]);
      assert.deepStrictEqual(
        (yield* continuations).map((row) => row.outcome),
        ["dispatched"],
      );
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

const turnEndFacts = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ readonly continuation: string; readonly continuation_check_failures: number }>`
    SELECT continuation, continuation_check_failures FROM factory_steering_turn_ends
    WHERE attempt_id = ${attempt1} AND turn_epoch = 7
  `.pipe(Effect.orDie),
);

// Fable 23:40 UTC, R3-1 test (i): the archived thread refuses any send, yet upstream holds it.
it.effect("R3-1 (i): thread archived before recovery, message held: dispatched, not sent", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* startingThenCrash(state);
    adapter.continueAck = { _tag: "Refused" };
    adapter.receiptText = continuationText(["A previous correction."]);
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    assert.strictEqual(yield* turnEndContinuation, "starting");
    assert.deepStrictEqual(yield* unconfirmedEvents, [[attempt1, 7, [commandId]]]);
    adapter.receiptText = continuationText(adapter.continued[0]!.deliveries.map((d) => d.content));
    assert.strictEqual(yield* routing.resumeContinuations(), 1);
    assert.lengthOf(adapter.continued, 1);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.outcome),
      ["dispatched"],
    );
    assert.strictEqual((yield* commandFacts)?.delivery_state, "routed");
    assert.isNull((yield* commandFacts)?.blocked_reason);
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

it.effect("reads an older continuation's hand-offs without resending its accepted message", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* startingThenCrash(state);
    yield* sql`UPDATE factory_steering_turn_ends SET starting_deliveries_json =
      json_array(json_object('commandId', ${commandId}, 'deliveryId', ${continuedDelivery}))
      WHERE attempt_id = ${attempt1} AND turn_epoch = 7`;
    assert.strictEqual(yield* routing.resumeContinuations(), 1);
    assert.deepStrictEqual(deliveryIdsSent(adapter), [[continuedDelivery]]);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.outcome),
      ["dispatched"],
    );
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

// R3-1 test (ii): never received, and the archived thread refuses the send: refused.
it.effect("R3-1 (ii): thread archived, message never received: refused", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* startingThenCrash(state);
    adapter.received.clear();
    adapter.continueAck = { _tag: "Refused" };
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    // Through the gate again and sent, refused, then upstream says it holds none of it.
    assert.lengthOf(adapter.continued, 2);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.outcome),
      ["refused"],
    );
    assert.strictEqual((yield* commandFacts)?.blocked_reason, "adapter_refused");
    assert.lengthOf(yield* unconfirmedEvents, 0);
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

// R3-1: upstream's own receipt says rejected: refused, and nothing is sent again.
it.effect("R3-1: upstream's receipt says rejected: refused without a send", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* startingThenCrash(state);
    adapter.sent = "rejected";
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    assert.lengthOf(adapter.continued, 1);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.outcome),
      ["refused"],
    );
    assert.strictEqual((yield* commandFacts)?.blocked_reason, "adapter_refused");
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

// R3-1: a send that reads refused while upstream holds it records what upstream holds.
it.effect("R3-1: a refused send upstream holds anyway is dispatched, not refused", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: { _tag: "Refused" },
    sent: true,
  });
  const state = activeState();
  return Effect.gen(function* () {
    yield* continuedAndEnded(state);
    yield* verdictLands(commandId, "material");
    yield* TestClock.adjust(100);
    assert.lengthOf(adapter.continued, 1);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.outcome),
      ["dispatched"],
    );
    assert.isNull((yield* commandFacts)?.blocked_reason);
  }).pipe(Effect.provide(waitingLayer(adapter, state)));
});

// R3-1 test (iii): dispatched, but the run's projection could not be read back.
it.effect("R3-1 (iii): a projection read error after a successful dispatch is not terminal", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "error",
  });
  const state = activeState();
  return Effect.gen(function* () {
    // Upstream took it; its run cannot be read yet, so neither the send nor the check answers.
    adapter.sent = "error";
    yield* continuedAndEnded(state);
    yield* verdictLands(commandId, "material");
    yield* TestClock.adjust(100);
    assert.lengthOf(adapter.continued, 1);
    assert.deepStrictEqual(yield* turnEndFacts, [
      { continuation: "starting", continuation_check_failures: 1 },
    ]);
    assert.lengthOf(yield* continuations, 0);
    const facts = yield* commandFacts;
    assert.strictEqual(facts?.delivery_state, "routed");
    assert.isNull(facts?.blocked_reason);
    // Condition 2: shown from the first failure, as neither delivered nor refused.
    assert.deepStrictEqual(yield* unconfirmedEvents, [[attempt1, 7, [commandId]]]);
    // Its run reads back: recorded from it, never sent again.
    adapter.sent = true;
    yield* TestClock.adjust(SteeringRouting.CONTINUATION_CHECK_RETRY);
    assert.lengthOf(adapter.continued, 1);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.outcome),
      ["dispatched"],
    );
  }).pipe(Effect.provide(waitingLayer(adapter, state)));
});

// R3-1 (b): a dispatch error upstream never saw is retried, counted, and sent again.
it.effect("R3-1: a dispatch error upstream never saw is retried, not recorded as an error", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "error",
  });
  const state = activeState();
  return Effect.gen(function* () {
    yield* continuedAndEnded(state);
    yield* verdictLands(commandId, "material");
    yield* TestClock.adjust(100);
    assert.deepStrictEqual(yield* turnEndFacts, [
      { continuation: "starting", continuation_check_failures: 1 },
    ]);
    yield* TestClock.adjust(SteeringRouting.CONTINUATION_CHECK_RETRY);
    assert.lengthOf(adapter.continued, 2);
    assert.deepStrictEqual(yield* turnEndFacts, [
      { continuation: "starting", continuation_check_failures: 2 },
    ]);
    assert.lengthOf(yield* unconfirmedEvents, 1);
    adapter.continueAck = { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
    yield* TestClock.adjust(SteeringRouting.CONTINUATION_CHECK_RETRY);
    assert.lengthOf(adapter.continued, 3);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.outcome),
      ["dispatched"],
    );
  }).pipe(Effect.provide(waitingLayer(adapter, state)));
});

// Sol R4-7 (Fable 00:21 UTC): a Stop marked it in flight, then upstream's receipt says rejected.
it.effect("R4-7: a rejected continuation leaves no Stop counting it in flight", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = { ...activeState(), pm: SteeringAuthorId.make("pm:alice") };
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const stops = yield* SteeringStops.SteeringStops;
    const sql = yield* SqlClient.SqlClient;
    yield* startingThenCrash(state);
    assert.strictEqual((yield* stops.stop(stopOf("stop:1"))).state, "delivered");
    assert.lengthOf(
      yield* sql`SELECT 1 FROM factory_steering_stop_in_flight`.pipe(Effect.orDie),
      1,
    );
    adapter.sent = "rejected";
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    assert.strictEqual((yield* commandFacts)?.blocked_reason, "adapter_refused");
    assert.lengthOf(
      yield* sql`SELECT 1 FROM factory_steering_stop_in_flight`.pipe(Effect.orDie),
      0,
    );
    assert.deepStrictEqual(
      yield* sql`SELECT in_flight_until FROM factory_steering_stop_holds`.pipe(Effect.orDie),
      [{ in_flight_until: null }],
    );
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

// Sol R4-3 (Fable 00:21 UTC): upstream accepted it, then recording it rolled back.
it.effect("R4-3: a record rolled back after upstream accepted it settles without a restart", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE fail_record (x INTEGER)`.pipe(Effect.orDie);
    yield* sql`INSERT INTO fail_record VALUES (1)`.pipe(Effect.orDie);
    yield* sql`
      CREATE TRIGGER fail_record BEFORE INSERT ON factory_steering_continuations
      WHEN EXISTS (SELECT 1 FROM fail_record)
      BEGIN SELECT RAISE(ABORT, 'record failed'); END
    `.pipe(Effect.orDie);
    yield* continuedAndEnded(state);
    yield* verdictLands(commandId, "material");
    yield* TestClock.adjust(100);
    assert.lengthOf(adapter.continued, 1);
    assert.lengthOf(yield* continuations, 0);
    assert.deepStrictEqual(yield* turnEndFacts, [
      { continuation: "starting", continuation_check_failures: 1 },
    ]);
    assert.deepStrictEqual(yield* unconfirmedEvents, [[attempt1, 7, [commandId]]]);
    yield* sql`DELETE FROM fail_record`.pipe(Effect.orDie);
    yield* TestClock.adjust(SteeringRouting.CONTINUATION_CHECK_RETRY);
    // Settled from upstream's receipt, never sent again.
    assert.lengthOf(adapter.continued, 1);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.outcome),
      ["dispatched"],
    );
  }).pipe(Effect.provide(waitingLayer(adapter, state)));
});

// Sol R4-2: a Send stands pending in the gap between the wait's last look and authorization. A hold taken back to pending stands in for one joining with its verdict pending.
const pendingInTheGap = (state: FakeSteeringCoordinator.FakeCoordinatorState) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.sync(() => {
      state.onStepTarget = sql`
        UPDATE factory_steering_holds SET classification = 'pending' WHERE command_id = ${commandId}
      `.pipe(Effect.asVoid, Effect.orDie);
    }),
  );

// Sol R5-1 (Fable 00:44 UTC): a stale verdict left it awaiting confirmation when its continuation
// delivered it; a withdrawal then cancels that confirmation, so nothing is sent again.
it.effect("R5-1: withdrawn after delivery, a pending confirmation is cancelled", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "die",
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const resolution = yield* SteeringResolution.SteeringResolution;
    yield* startingThenCrash(state);
    yield* setState("needs_confirmation");
    yield* recoverThenRegister(adapter, state, true);
    assert.strictEqual((yield* commandFacts)?.delivery_state, "needs_confirmation");
    assert.isNotNull((yield* commandFacts)?.delivered_at);
    const handedOff = adapter.delivered.length + adapter.continued.length;
    yield* resolution.withdraw({ commandId, actor: SteeringAuthorId.make("pm:alice") });
    assert.strictEqual((yield* commandFacts)?.delivery_state, "delivered");
    const confirmed = yield* resolution
      .confirm({
        commandId,
        actor: SteeringAuthorId.make("pm:alice"),
        seenIntentRevision: FactoryIntentRevision.make(1),
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(confirmed));
    yield* routing.routeToCurrent(commandId);
    yield* routing.resumeContinuations();
    // Nothing handed to the agent again.
    assert.strictEqual(adapter.delivered.length + adapter.continued.length, handedOff);
    assert.strictEqual((yield* commandFacts)?.delivery_state, "delivered");
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

// Sol R5-3 (Fable 00:44 UTC): the Send was re-claimed and a Stop marked its newer hand-off in
// flight; upstream never got the old continuation, and the newer hand-off keeps its mark.
it.effect(
  "R5-3: clearing an unsent continuation's marks leaves a re-claimed hand-off's mark",
  () => {
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      continueAck: "die",
    });
    const state = { ...activeState(), pm: SteeringAuthorId.make("pm:alice") };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const stops = yield* SteeringStops.SteeringStops;
      const sql = yield* SqlClient.SqlClient;
      yield* startingThenCrash(state);
      yield* setState("received");
      yield* routing.route(commandId);
      // The newer hand-off, handed to the agent (stands in for its routing on the next attempt).
      yield* sql`
      UPDATE factory_steering_commands
      SET delivery_state = 'routed', blocked_reason = NULL, continued_from_epoch = NULL
      WHERE command_id = ${commandId}
    `.pipe(Effect.orDie);
      assert.strictEqual((yield* stops.stop(stopOf("stop:1"))).state, "delivered");
      const marks = sql<{ readonly delivery_id: string | null }>`
      SELECT delivery_id FROM factory_steering_stop_in_flight
    `.pipe(Effect.orDie);
      assert.deepStrictEqual(yield* marks, [{ delivery_id: `${commandId}#3` }]);
      adapter.sent = false;
      yield* routing.resumeContinuations();
      assert.deepStrictEqual(yield* marks, [{ delivery_id: `${commandId}#3` }]);
    }).pipe(Effect.provide(withResolutions(adapter, state)));
  },
);

// Fable 00:44 UTC (Sol R5-2): the R4-2 wait at authorization is reverted. A Send pending in the gap
// rides with its verdict pending, and the run's end returns at once (known defect).
it.effect(
  "R5-2: a verdict pending only at authorization rides pending; nothing waits inline",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      yield* routing.route(commandId);
      yield* verdictLands(commandId, "ambiguous");
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      yield* pendingInTheGap(state);
      // Not forked: the run's end returns without advancing the clock.
      yield* endAttempt(state);
      assert.deepStrictEqual(headersOf(adapter), [[pendingHeader("command:a")]]);
      assert.deepStrictEqual(
        (yield* continuations).map((row) => [row.outcome, row.classification_wait_ms]),
        [["dispatched", null]],
      );
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

// Sol R4-4: a lift that has spent its wait never waits on for an owner that began later.
it.effect("R4-4: a lift's finished wait ends a later owner's wait with it", () => {
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const sql = yield* SqlClient.SqlClient;
    yield* setControl("freeze");
    yield* receive();
    yield* routing.route(commandId);
    yield* verdictLands(commandId, "ambiguous");
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    yield* sql`UPDATE factory_steering_holds SET classification = 'pending'`.pipe(Effect.orDie);
    yield* setControl("open");
    const lift = yield* Effect.forkChild(routing.resumeContinuations(yield* liftSeq));
    yield* TestClock.adjust(10_000);
    // The sweep's owner starts its own wait at 10 s; alone it would wait until 24 s.
    assert.strictEqual(yield* routing.resumeContinuations(), 0);
    yield* TestClock.adjust(SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS - 10_000 + 200);
    assert.deepStrictEqual(headersOf(adapter), [[pendingHeader("command:a")]]);
    assert.strictEqual(yield* Fiber.join(lift), 1);
  }).pipe(Effect.provide(waitingLayer(adapter, state)));
});

// Sol R4-5: a wait spent before a send upstream could not confirm still counts once it settles.
it.effect("R4-5: the wait before an unconfirmed send is recorded when it settles", () => {
  const adapter = fakeAdapter({
    capabilities: claude,
    ack: { _tag: "Pending" },
    continueAck: "error",
  });
  const state = activeState();
  return Effect.gen(function* () {
    yield* continuedAndEnded(state);
    yield* TestClock.adjust(SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS);
    assert.lengthOf(adapter.continued, 1);
    assert.strictEqual(yield* turnEndContinuation, "starting");
    yield* verdictLands(commandId, "ambiguous");
    adapter.continueAck = { _tag: "Dispatched", runId: run2, queuedAheadRunIds: [] };
    yield* TestClock.adjust(SteeringRouting.CONTINUATION_CHECK_RETRY);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => [row.outcome, row.classification_wait_ms]),
      [["dispatched", SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS]],
    );
  }).pipe(Effect.provide(waitingLayer(adapter, state)));
});

it.effect(
  "R3-6: a lift's wait that began first is counted when the sweep's owner started later",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const sql = yield* SqlClient.SqlClient;
      yield* setControl("freeze");
      // Its verdict is in when the run ends, so no owner waits then.
      yield* receive();
      yield* routing.route(commandId);
      yield* verdictLands(commandId, "ambiguous");
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      yield* endAttempt(state);
      // Taken again before the lift (a stale verdict, say): the lift waits for it from 0.
      yield* sql`UPDATE factory_steering_holds SET classification = 'pending'`.pipe(Effect.orDie);
      yield* setControl("open");
      const lift = yield* Effect.forkChild(routing.resumeContinuations(yield* liftSeq));
      yield* TestClock.adjust(300);
      // The sweep starts its own owner later; the lift owed keeps it from dispatching alone.
      assert.strictEqual(yield* routing.resumeContinuations(), 0);
      yield* TestClock.adjust(200);
      yield* verdictLands(commandId, "material");
      yield* TestClock.adjust(100);
      assert.strictEqual(yield* Fiber.join(lift), 1);
      // From the lift's start: its 600 ms, not only the sweep's 300.
      assert.deepStrictEqual(
        (yield* continuations).map((row) => [row.outcome, row.classification_wait_ms]),
        [["dispatched", 600]],
      );
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

it.effect("R3-7: an interrupted start leaves no owner behind; the next lift starts it", () => {
  const sending = Deferred.makeUnsafe<void>();
  const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    yield* setControl("freeze");
    yield* receive();
    yield* routing.route(commandId);
    yield* verdictLands(commandId, "ambiguous");
    yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
    yield* endAttempt(state);
    yield* setControl("open");
    adapter.onContinue = () => Effect.andThen(Deferred.succeed(sending, undefined), Effect.never);
    const first = yield* Effect.forkChild(routing.resumeContinuations(yield* liftSeq));
    yield* Deferred.await(sending);
    yield* Fiber.interrupt(first);
    // Upstream never got it, and no owner is left behind: the next lift starts it, and returns.
    delete adapter.onContinue;
    adapter.sent = false;
    assert.strictEqual(yield* routing.resumeContinuations(yield* liftSeq), 1);
    assert.lengthOf(adapter.continued, 2);
    assert.deepStrictEqual(
      (yield* continuations).map((row) => row.outcome),
      ["dispatched"],
    );
  }).pipe(Effect.provide(waitingLayer(adapter, state)));
});

it.effect(
  "R3-2: once the continuation's first turn has ended, the follow-up records turn_ended",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* continuedAndEnded(state);
      // The wait runs out: sent with no revision.
      yield* TestClock.adjust(SteeringRouting.CONTINUATION_CLASSIFICATION_WAIT_MS);
      assert.lengthOf(adapter.continued, 1);
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
      state.turnEpoch = 1;
      yield* registerNext;
      // That turn ends before the verdict lands: its window has closed.
      state.turnEpoch = null;
      yield* routing.turnEnded({ attemptId: nextAttempt, turnEpoch: 1 });
      yield* verdictLands(commandId, "material");
      assert.strictEqual(yield* routing.followUpRevisions(), 1);
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "failed", failure: "turn_ended" },
      ]);
    }).pipe(Effect.provide(waitingLayer(adapter, state)));
  },
);

it.effect(
  "R3-3: a Stop, then a withdrawal, and upstream never got it: no in-flight mark is left",
  () => {
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      continueAck: "die",
    });
    const state = { ...activeState(), pm: SteeringAuthorId.make("pm:alice") };
    return Effect.gen(function* () {
      const stops = yield* SteeringStops.SteeringStops;
      const resolution = yield* SteeringResolution.SteeringResolution;
      const sql = yield* SqlClient.SqlClient;
      yield* startingThenCrash(state);
      assert.strictEqual((yield* stops.stop(stopOf("stop:1"))).state, "delivered");
      yield* resolution.withdraw({ commandId, actor: SteeringAuthorId.make("pm:alice") });
      yield* recoverThenRegister(adapter, state, false);
      assert.lengthOf(adapter.continued, 1);
      assert.lengthOf(
        yield* sql`SELECT 1 FROM factory_steering_stop_in_flight`.pipe(Effect.orDie),
        0,
      );
      const [hold] = yield* sql<{ readonly in_flight_until: string | null }>`
      SELECT in_flight_until FROM factory_steering_stop_holds
    `.pipe(Effect.orDie);
      assert.isNull(hold?.in_flight_until);
      assert.strictEqual((yield* commandFacts)?.delivery_state, "withdrawn");
    }).pipe(Effect.provide(withResolutions(adapter, state)));
  },
);

it.effect(
  "R3-4: a withdrawal after delivery keeps it delivered and still withdraws its holds",
  () => {
    const adapter = fakeAdapter();
    const state = activeState();
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const resolution = yield* SteeringResolution.SteeringResolution;
      const sql = yield* SqlClient.SqlClient;
      yield* receive();
      // Delivered into the open turn first; its verdict is still ambiguous.
      assert.deepStrictEqual(yield* routing.route(commandId), {
        _tag: "Delivered",
        level: "recorded",
      });
      yield* verdictLands(commandId, "ambiguous");
      yield* resolution.withdraw({ commandId, actor: SteeringAuthorId.make("pm:alice") });
      const facts = yield* commandFacts;
      assert.strictEqual(facts?.delivery_state, "delivered");
      assert.isNotNull(facts?.withdrawn_at);
      // Nothing is published: its hold is withdrawn.
      assert.deepStrictEqual(yield* holdOf(), [
        { state: "withdrawn", classification: "ambiguous" },
      ]);
      const withdrawn = (yield* FakeSteeringCoordinator.events).filter(
        (event) => event.type === "steer.withdrawn",
      );
      assert.deepStrictEqual(withdrawn, [{ type: "steer.withdrawn", commandId, tooLate: true }]);
      // A second withdrawal changes nothing.
      yield* resolution.withdraw({ commandId, actor: SteeringAuthorId.make("pm:alice") });
      const [after] = yield* sql<{ readonly delivery_state: string }>`
      SELECT delivery_state FROM factory_steering_commands
    `.pipe(Effect.orDie);
      assert.strictEqual(after?.delivery_state, "delivered");
    }).pipe(Effect.provide(withResolutions(adapter, state)));
  },
);

const withdrawnEvents = Effect.map(FakeSteeringCoordinator.events, (events) =>
  events.filter((event) => event.type === "steer.withdrawn"),
);

// Fable 00:55 UTC (item 4, option b): a hand-off that failed may still have reached the agent.
it.effect("Item 4: withdrawing a Send whose hand-off failed keeps it Blocked, too late", () => {
  const adapter = fakeAdapter({
    ack: "error",
    capabilities: { sameTurn: true, nextTurn: false, waitsForTools: false },
  });
  const state = activeState();
  return Effect.gen(function* () {
    const routing = yield* SteeringRouting.SteeringRouting;
    const resolution = yield* SteeringResolution.SteeringResolution;
    yield* receive();
    assert.deepStrictEqual(yield* routing.route(commandId), {
      _tag: "Blocked",
      reason: "adapter_error",
    });
    assert.strictEqual(adapter.delivered.length, 1);
    yield* resolution.withdraw({ commandId, actor: SteeringAuthorId.make("pm:alice") });
    const facts = yield* commandFacts;
    assert.strictEqual(facts?.delivery_state, "blocked");
    assert.strictEqual(facts?.blocked_reason, "adapter_error");
    assert.isNotNull(facts?.withdrawn_at);
    // Nothing is published: its holds are withdrawn.
    const holds = yield* holdOf();
    assert.isAbove(holds.length, 0);
    assert.isTrue(holds.every((hold) => hold.state === "withdrawn"));
    assert.deepStrictEqual(yield* withdrawnEvents, [
      { type: "steer.withdrawn", commandId, tooLate: true },
    ]);
    // Labelled as one that may have reached the agent (Fable 01:00 UTC).
    assert.deepStrictEqual(yield* FakeSteeringCoordinator.handOffUnknownEvents, [
      "steer.withdrawn",
    ]);
    // A late receipt: it reached the agent, and its withdrawal came too late.
    yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "recorded" });
    assert.strictEqual((yield* commandFacts)?.delivery_state, "delivered");
    assert.isTrue(
      (yield* FakeSteeringCoordinator.events).some(
        (event) => event.type === "steer.delivered" && event.withdrawnTooLate === true,
      ),
    );
  }).pipe(Effect.provide(withResolutions(adapter, state)));
});

// Sol R5 fix F1 (Fable 01:00 UTC, option a): a withdrawn Send is never resent, Stop mark or not.
it.effect("F1: a withdrawn Send is never resent, even one a Stop caught in flight", () =>
  Effect.gen(function* () {
    const cases = [
      ["delivered", fakeAdapter(), true],
      [
        "adapter_error",
        fakeAdapter({
          ack: "error",
          capabilities: { sameTurn: true, nextTurn: false, waitsForTools: false },
        }),
        true,
      ],
      ["before dispatch", fakeAdapter(), false],
    ] as const;
    for (const [label, adapter, route] of cases) {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const routing = yield* SteeringRouting.SteeringRouting;
        const resolution = yield* SteeringResolution.SteeringResolution;
        yield* receive();
        if (route) yield* routing.route(commandId);
        yield* resolution.withdraw({ commandId, actor: SteeringAuthorId.make("pm:alice") });
        yield* sql`
          INSERT INTO factory_steering_stops (
            command_id, payload_json, request_id, attempt_id, state, received_at
          ) VALUES ('stop:1', '{}', ${requestId}, ${attempt1}, 'received', '0')
        `.pipe(Effect.orDie);
        yield* sql`
          INSERT INTO factory_steering_stop_in_flight (stop_command_id, command_id)
          VALUES ('stop:1', ${commandId})
        `.pipe(Effect.orDie);
        const again = CommandId.make("command:again");
        assert.deepStrictEqual(
          yield* resendRefusal(makeSend({ commandId: again, resendOf: commandId })),
          { reason: "resend_not_allowed", resentAs: undefined },
          label,
        );
        assert.deepStrictEqual(
          yield* sql`SELECT 1 FROM factory_steering_commands WHERE command_id = ${again}`.pipe(
            Effect.orDie,
          ),
          [],
          label,
        );
      }).pipe(Effect.provide(withResolutions(adapter, activeState())));
    }
  }),
);

it.effect("Item 4: a Send never handed off still becomes withdrawn", () =>
  Effect.gen(function* () {
    // Blocked adapter_error before any hand-off (its capabilities unknown), and never routed.
    for (const [adapter, route] of [
      [fakeAdapter({ capabilities: "error" }), true],
      [fakeAdapter(), false],
    ] as const) {
      yield* Effect.gen(function* () {
        const routing = yield* SteeringRouting.SteeringRouting;
        const resolution = yield* SteeringResolution.SteeringResolution;
        yield* receive();
        if (route) {
          assert.deepStrictEqual(yield* routing.route(commandId), {
            _tag: "Blocked",
            reason: "adapter_error",
          });
        }
        yield* resolution.withdraw({ commandId, actor: SteeringAuthorId.make("pm:alice") });
        assert.strictEqual((yield* commandFacts)?.delivery_state, "withdrawn");
        assert.deepStrictEqual(yield* withdrawnEvents, [{ type: "steer.withdrawn", commandId }]);
        assert.strictEqual(adapter.delivered.length, 0);
      }).pipe(Effect.provide(withResolutions(adapter, activeState())));
    }
  }),
);

it.effect(
  "Fix 1: waiting_on_tool steer dispatches #r<rev> cleanly without prematurely marking revision_delivered",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: 7,
      toolWait: {
        waitId: "tool:bash",
        waitClass: "command",
        label: "bash",
        deadlineAtMs: 60_000,
      },
    };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      const outcome = yield* routing.route(commandId);
      assert.strictEqual(outcome._tag, "WaitingOnTool");
      assert.strictEqual((yield* commandState)?.delivery_state, "waiting_on_tool");
      assert.strictEqual(adapter.delivered.length, 1);
      assert.include(adapter.delivered[0]?.content, "revision pending");

      // Material revision commits while the steer is still waiting on the running tool.
      yield* boundTo(1);
      assert.strictEqual(yield* routing.followUpRevisions(), 1);
      assert.lengthOf(adapter.delivered, 2);
      assert.deepStrictEqual(
        [
          adapter.delivered[1]?.deliveryId,
          adapter.delivered[1]?.attemptId,
          adapter.delivered[1]?.turnEpoch,
        ],
        [`${commandId}#r1`, attempt1, 7],
      );
      assert.strictEqual(
        adapter.delivered[1]?.content,
        '[Factory correction command:a · intent revision 1]\nThe correction above is now bound to intent revision 1.\n\nWhen you act on this correction, first say "Acting on command:a at intent revision 1".',
      );
      // Pending ack: revision_delivered MUST stay null until the adapter echoes #r1.
      assert.deepStrictEqual(yield* revisionDelivered, [null, null]);
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "sent", failure: null },
      ]);

      // When the tool finishes and the steer itself echoes, no duplicate follow-up is sent.
      yield* TestClock.adjust(1_000);
      assert.deepStrictEqual(
        yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" }),
        { recorded: true },
      );
      assert.strictEqual((yield* commandState)?.delivery_state, "delivered");
      assert.lengthOf(adapter.delivered, 2);
      assert.deepStrictEqual(yield* revisionDelivered, [null, null]);

      // Only once Claude echoes #r1 does revision_delivered record the echo timestamp.
      yield* TestClock.adjust(500);
      assert.deepStrictEqual(
        yield* routing.acknowledge({
          commandId,
          deliveryId: `${commandId}#r1`,
          level: "accepted",
        }),
        { recorded: true },
      );
      assert.deepStrictEqual(yield* revisionDelivered, [1, 1_500]);
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "delivered", failure: null },
      ]);
      assert.strictEqual(yield* routing.followUpRevisions(), 0);
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect(
  "Fix 1: waiting_on_tool steer whose header already carried rev N does not send a duplicate follow-up",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: 7,
      toolWait: {
        waitId: "tool:bash",
        waitClass: "command",
        label: "bash",
        deadlineAtMs: 60_000,
      },
    };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      yield* boundTo(1);
      const outcome = yield* routing.route(commandId);
      assert.strictEqual(outcome._tag, "WaitingOnTool");
      assert.include(
        adapter.delivered[0]?.content,
        "[Factory correction command:a · intent revision 1]",
      );
      // Header already carried rev 1 (recorded in factory_steering_delivery_revisions).
      assert.strictEqual(yield* routing.followUpRevisions(), 0);
      assert.lengthOf(adapter.delivered, 1);
      assert.deepStrictEqual(yield* followUpOf, []);
      // Echoing the steer itself delivers rev 1 from factory_steering_delivery_revisions.
      yield* TestClock.adjust(2_000);
      yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" });
      assert.deepStrictEqual(yield* revisionDelivered, [1, 2_000]);
      assert.lengthOf(adapter.delivered, 1);
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect(
  "Fix 1: recordDelivered triggers followUpRevisions immediately without blocking acknowledge or waiting for the 1 s sweep",
  () => {
    const started = Deferred.makeUnsafe<string>();
    const release = Deferred.makeUnsafe<void>();
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      onDeliver: (input) =>
        input.deliveryId.endsWith("#r1")
          ? Deferred.succeed(started, input.deliveryId).pipe(
              Effect.andThen(Deferred.await(release)),
            )
          : Effect.void,
    });
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      // Routed (not waiting_on_tool), delivered_at still null.
      const outcome = yield* routing.route(commandId);
      assert.deepStrictEqual(outcome, { _tag: "Offered", nextTurn: false });
      assert.lengthOf(adapter.delivered, 1);

      // Material revision commits while still in 'routed': sweep skips it before delivery.
      yield* boundTo(1);
      assert.strictEqual(yield* routing.followUpRevisions(), 0);
      assert.lengthOf(adapter.delivered, 1);

      // Sol R1 N1: acknowledge returns immediately without waiting for #r1's adapter.deliver.
      assert.deepStrictEqual(
        yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" }),
        { recorded: true },
      );
      assert.strictEqual(yield* Deferred.await(started), `${commandId}#r1`);
      yield* Deferred.succeed(release, undefined);
      assert.lengthOf(adapter.delivered, 2);
      assert.deepStrictEqual(
        [
          adapter.delivered[1]?.deliveryId,
          adapter.delivered[1]?.attemptId,
          adapter.delivered[1]?.turnEpoch,
        ],
        [`${commandId}#r1`, attempt1, 7],
      );
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "sent", failure: null },
      ]);
      // Subsequent sweep has nothing left to send.
      assert.strictEqual(yield* routing.followUpRevisions(), 0);
    }).pipe(Effect.provide(testLayer(adapter)));
  },
);

it.effect(
  "Fix 1: waiting_on_tool steer rolled into a continuation carries rev cleanly with no stale follow-up",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: 7,
      toolWait: {
        waitId: "tool:bash",
        waitClass: "command",
        label: "bash",
        deadlineAtMs: 60_000,
      },
    };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool");
      yield* boundTo(1);
      // #r1 is sent into turn 7 while waiting_on_tool, still pending.
      assert.strictEqual(yield* routing.followUpRevisions(), 1);
      assert.deepStrictEqual(yield* revisionDelivered, [null, null]);

      // Turn 7 ends before the steer echoes: #r1 fails unanswered, steer rolls into continuation.
      state.turnEpoch = null;
      yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "failed", failure: "unanswered" },
      ]);
      assert.deepStrictEqual(yield* revisionDelivered, [null, null]);

      // Attempt ends and continuation dispatches with rev 1 directly in its header.
      state.step = { _tag: "Ended", lastAttemptId: attempt1 };
      yield* routing.attemptEnded({ attemptId: attempt1 });
      assert.lengthOf(adapter.continued, 1);
      assert.include(
        adapter.continued[0]?.deliveries[0]?.content,
        "[Factory correction command:a · intent revision 1]",
      );

      // Continuation's first turn delivers the steer AND rev 1 cleanly; no follow-up into turn 1.
      state.step = { _tag: "Active", currentAttemptId: nextAttempt };
      state.turnEpoch = 1;
      yield* registerNext;
      assert.deepStrictEqual(yield* revisionDelivered, [1, nextTurnAtMs]);
      assert.strictEqual(yield* routing.followUpRevisions(), 0);
      assert.deepStrictEqual(
        adapter.delivered.map((input) => [input.deliveryId, input.attemptId, input.turnEpoch]),
        [
          [`${commandId}#1`, attempt1, 7],
          [`${commandId}#r1`, attempt1, 7],
        ],
      );
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect(
  "Fix 1 negative: never sends a revision follow-up for waiting_on_tool into a turn the steer never reached",
  () =>
    Effect.gen(function* () {
      const toolWait = {
        waitId: "tool:bash",
        waitClass: "command",
        label: "bash",
        deadlineAtMs: 60_000,
      };
      const cases = [
        "turn_ended_epoch_changed",
        "turn_ended_in_db",
        "superseded_attempt",
        "step_ended",
        "continuation",
        "withdrawn",
        "blocked_deadline",
        "deadline_past_before_sweep",
        "stopped_step",
        "claude_tie_dropped",
      ] as const;

      for (const scenario of cases) {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
        const state: FakeSteeringCoordinator.FakeCoordinatorState = {
          step: { _tag: "Active", currentAttemptId: attempt1 },
          turnEpoch: 7,
          toolWait: { ...toolWait, deadlineAtMs: nowMs + 60_000 },
          pm: SteeringAuthorId.make("pm:alice"),
        };
        yield* Effect.gen(function* () {
          const routing = yield* SteeringRouting.SteeringRouting;
          const resolution = yield* SteeringResolution.SteeringResolution;
          const stops = yield* SteeringStops.SteeringStops;
          const sql = yield* SqlClient.SqlClient;
          yield* receive();
          assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool", scenario);
          assert.lengthOf(adapter.delivered, 1, scenario);

          switch (scenario) {
            case "turn_ended_epoch_changed":
              state.turnEpoch = 8;
              break;
            case "turn_ended_in_db":
              yield* sql`
                INSERT INTO factory_steering_turn_ends (attempt_id, turn_epoch, ended_at)
                VALUES (${attempt1}, 7, '1970-01-01T00:00:01.000Z')
              `.pipe(Effect.orDie);
              break;
            case "superseded_attempt":
              state.step = { _tag: "Active", currentAttemptId: nextAttempt };
              break;
            case "step_ended":
              state.step = { _tag: "Ended", lastAttemptId: attempt1 };
              break;
            case "continuation":
              state.turnEpoch = null;
              yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
              break;
            case "withdrawn":
              yield* resolution.withdraw({
                commandId,
                actor: SteeringAuthorId.make("pm:alice"),
              });
              break;
            case "blocked_deadline":
              yield* TestClock.adjust(60_000);
              assert.strictEqual(yield* routing.expireToolWaits(), 1, scenario);
              break;
            case "deadline_past_before_sweep":
              yield* TestClock.adjust(60_000);
              break;
            case "stopped_step":
              yield* stops.stop(stopOf("stop:1"));
              break;
            case "claude_tie_dropped":
              yield* sql`
                INSERT INTO factory_steering_claude_ties (
                  prompt_uuid, thread_id, command_id, delivery_id, provider_turn_id, state, tied_at
                ) VALUES (
                  'uuid:1', 'thread:1', ${commandId}, ${firstDelivery}, 'turn:7', 'dropped',
                  '1970-01-01T00:00:01.000Z'
                )
              `.pipe(Effect.orDie);
              break;
          }

          yield* boundTo(1);
          assert.strictEqual(yield* routing.followUpRevisions(), 0, scenario);
          assert.lengthOf(adapter.delivered, 1, scenario);
          assert.deepStrictEqual(yield* followUpOf, [], scenario);
          assert.deepStrictEqual(yield* revisionDelivered, [null, null], scenario);
        }).pipe(Effect.provide(withResolutions(adapter, state)));
      }
    }),
);

it.effect(
  "Fix 1: material classification on a waiting_on_tool steer triggers #r<rev> immediately without a sweep",
  () => {
    const sent = Deferred.makeUnsafe<string>();
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      onDeliver: (input) =>
        input.deliveryId.endsWith("#r1") ? Deferred.succeed(sent, input.deliveryId) : Effect.void,
    });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: 7,
      toolWait: {
        waitId: "tool:bash",
        waitClass: "command",
        label: "bash",
        deadlineAtMs: 60_000,
      },
    };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const classification = yield* SteeringClassification.SteeringClassification;
      yield* receive();
      assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool");
      yield* classification.classify(commandId);
      // Classification's afterCommit trigger dispatches #r1 immediately while waiting_on_tool.
      assert.strictEqual(yield* Deferred.await(sent), `${commandId}#r1`);
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "sent", failure: null },
      ]);
      // Still unacknowledged: revision_delivered remains null until Claude echoes #r1.
      assert.deepStrictEqual(yield* revisionDelivered, [null, null]);
    }).pipe(
      Effect.provide(
        SteeringClassification.layer.pipe(
          Layer.provideMerge(
            Layer.succeed(
              SteeringClassifierModel.SteeringClassifierModel,
              FakeSteeringClassifierModel.make(() =>
                Effect.succeed({
                  classification: "material",
                  confidence: 0.95,
                  affectedStepIds: [],
                  constraints: [],
                }),
              ),
            ),
          ),
          Layer.provideMerge(testLayer(adapter, state)),
        ),
      ),
    );
  },
);

it.effect(
  "Sol R1 B1: binds follow-up to source_delivery_id and fails pending #r1 when the unread original is invalidated",
  () =>
    Effect.gen(function* () {
      const scenarios = ["withdrawn", "dropped_carried", "expired"] as const;
      for (const scenario of scenarios) {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
        const state: FakeSteeringCoordinator.FakeCoordinatorState = {
          step: { _tag: "Active", currentAttemptId: attempt1 },
          turnEpoch: 7,
          toolWait: {
            waitId: "tool:bash",
            waitClass: "command",
            label: "bash",
            deadlineAtMs: nowMs + 60_000,
          },
          pm: SteeringAuthorId.make("pm:alice"),
        };
        yield* Effect.gen(function* () {
          const routing = yield* SteeringRouting.SteeringRouting;
          const resolution = yield* SteeringResolution.SteeringResolution;
          const sql = yield* SqlClient.SqlClient;
          yield* receive();
          assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool", scenario);
          yield* boundTo(1);
          assert.strictEqual(yield* routing.followUpRevisions(), 1, scenario);
          const [boundRow] = yield* sql<{
            readonly source_delivery_id: string | null;
            readonly state: string;
          }>`
            SELECT source_delivery_id, state FROM factory_steering_revision_followups
            WHERE command_id = ${commandId}
          `;
          assert.deepStrictEqual(
            boundRow,
            { source_delivery_id: firstDelivery, state: "sent" },
            scenario,
          );

          switch (scenario) {
            case "withdrawn":
              yield* resolution.withdraw({
                commandId,
                actor: SteeringAuthorId.make("pm:alice"),
              });
              assert.deepStrictEqual(
                yield* followUpOf,
                [{ delivery_id: `${commandId}#r1`, state: "failed", failure: "withdrawn" }],
                scenario,
              );
              break;
            case "dropped_carried":
              yield* routing.observeLate({
                commandId,
                deliveryId: firstDelivery,
                reason: "adapter_refused",
              });
              assert.deepStrictEqual(
                yield* followUpOf,
                [
                  {
                    delivery_id: `${commandId}#r1`,
                    state: "failed",
                    failure: "original_carried",
                  },
                ],
                scenario,
              );
              break;
            case "expired":
              yield* TestClock.adjust(60_000);
              assert.strictEqual(yield* routing.expireToolWaits(), 1, scenario);
              assert.deepStrictEqual(
                yield* followUpOf,
                [
                  {
                    delivery_id: `${commandId}#r1`,
                    state: "failed",
                    failure: "tool_wait_deadline",
                  },
                ],
                scenario,
              );
              break;
          }
        }).pipe(Effect.provide(withResolutions(adapter, state)));
      }
    }),
);

it.effect(
  "Sol R1 B2: atomic claim rejects stale attempt, closed turn (without turn_ends), or closed tool wait on interleaving",
  () =>
    Effect.gen(function* () {
      const scenarios = [
        "superseded_between_select_and_claim",
        "turn_closed_without_turn_end_row",
        "tool_wait_closed_between_select_and_claim",
        "tool_wait_replaced_with_different_wait_id",
      ] as const;
      for (const scenario of scenarios) {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
        const state: FakeSteeringCoordinator.FakeCoordinatorState = {
          step: { _tag: "Active", currentAttemptId: attempt1 },
          turnEpoch: 7,
          toolWait: {
            waitId: "tool:bash",
            waitClass: "command",
            label: "bash",
            deadlineAtMs: nowMs + 60_000,
          },
        };
        yield* Effect.gen(function* () {
          const routing = yield* SteeringRouting.SteeringRouting;
          yield* receive();
          assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool", scenario);
          yield* boundTo(1);
          // Mutate live coordinator state AFTER the outer `due` SELECT, right as the atomic claim
          // transaction begins — with NO factory_steering_turn_ends row written.
          state.onStepTarget = Effect.sync(() => {
            switch (scenario) {
              case "superseded_between_select_and_claim":
                state.step = { _tag: "Active", currentAttemptId: nextAttempt };
                break;
              case "turn_closed_without_turn_end_row":
                state.turnEpoch = null;
                break;
              case "tool_wait_closed_between_select_and_claim":
                state.toolWait = null;
                break;
              case "tool_wait_replaced_with_different_wait_id":
                state.toolWait = {
                  waitId: "tool:other",
                  waitClass: "command",
                  label: "other",
                  deadlineAtMs: nowMs + 60_000,
                };
                break;
            }
          });
          assert.strictEqual(yield* routing.followUpRevisions(), 0, scenario);
          assert.lengthOf(adapter.delivered, 1, scenario);
          assert.deepStrictEqual(yield* followUpOf, [], scenario);
        }).pipe(Effect.provide(testLayer(adapter, state)));
      }
    }),
);

it.effect(
  "Sol R1 B2 (real FactoryCoordinator): rejects follow-up when registerAttempt supersedes or wait closes without turn_ends",
  () => {
    const runRealScenario = (scenario: "superseded" | "wait_closed" | "still_open") => {
      const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
      const realLayer = Layer.mergeAll(
        SteeringRouting.layerWith({
          toolWaitBoundMs: SteeringRouting.DEFAULT_TOOL_WAIT_BOUND_MS,
        }),
        SteeringReceipts.layer,
      ).pipe(
        Layer.provideMerge(
          Layer.succeed(
            SteeringDeliveryAdapter.SteeringDeliveryAdapter,
            SteeringDeliveryAdapter.SteeringDeliveryAdapter.of({
              capabilities: () => Effect.succeed(claude),
              deliver: (input) =>
                Effect.sync(() => {
                  adapter.delivered.push(input);
                }).pipe(Effect.as({ _tag: "Pending" } as const)),
              continueTurn: () => Effect.die("unused"),
              continuationEnded: () => Effect.die("unused"),
              continuationSent: () => Effect.die("unused"),
            }),
          ),
        ),
        Layer.provideMerge(FactoryDrainControl.layer),
        Layer.provideMerge(SteeringCoordinatorAdapter.layer),
        Layer.provideMerge(SteeringIdentity.layer),
        Layer.provideMerge(FactoryCoordinator.layer),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      return Effect.gen(function* () {
        const fc = yield* FactoryCoordinator.FactoryCoordinator;
        const routing = yield* SteeringRouting.SteeringRouting;
        const sql = yield* SqlClient.SqlClient;
        yield* fc.registerAttempt({
          requestId,
          runId: FactoryRunId.make("run:1"),
          stepId,
          parentStepId: null,
          attemptId: attempt1,
          label: "Build",
        });
        const epoch = yield* fc.beginTurn(attempt1, "turn-1");
        yield* fc.appendEvent({
          eventId: FactoryEventId.make(`evt-open-${scenario}`),
          requestId,
          runId: null,
          stepId,
          attemptId: attempt1,
          turnEpoch: null,
          leaseFence: null,
          emitterId: FactoryEmitterId.make("coordinator:test:request:1"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          sourceSeq: 1,
          observedAt: 1_000,
          replayed: false,
          kind: "wait_opened",
          label: "Running bash",
          payload: {
            type: "wait_opened",
            waitId: FactoryWaitId.make("tool:bash"),
            waitClass: "tool",
            unblocker: "the tool",
            warnMs: 1_000,
            deadlineMs: 60_000,
          },
        });
        yield* receive();
        assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool", scenario);
        yield* boundTo(1);
        assert.strictEqual(epoch, 1, scenario);

        if (scenario === "superseded") {
          // Superseding the attempt clears active=0 and turn_open=0 in factory_attempts
          // WITHOUT inserting any row into factory_steering_turn_ends!
          yield* fc.registerAttempt({
            requestId,
            runId: FactoryRunId.make("run:2"),
            stepId,
            parentStepId: null,
            attemptId: nextAttempt,
            label: "Build retry",
          });
          const turnEnds = yield* sql`SELECT 1 FROM factory_steering_turn_ends`;
          assert.lengthOf(turnEnds, 0, scenario);
        } else if (scenario === "wait_closed") {
          yield* fc.appendEvent({
            eventId: FactoryEventId.make(`evt-close-${scenario}`),
            requestId,
            runId: null,
            stepId,
            attemptId: attempt1,
            turnEpoch: null,
            leaseFence: null,
            emitterId: FactoryEmitterId.make("coordinator:test:request:1"),
            emitterEpoch: FactoryEmitterEpoch.make(1),
            sourceSeq: 2,
            observedAt: 2_000,
            replayed: false,
            kind: "wait_closed",
            label: "Running bash",
            payload: {
              type: "wait_closed",
              waitId: FactoryWaitId.make("tool:bash"),
              outcome: "completed",
            },
          });
        }

        const count = yield* routing.followUpRevisions();
        if (scenario === "still_open") {
          assert.strictEqual(count, 1, scenario);
          assert.lengthOf(adapter.delivered, 2, scenario);
          assert.deepStrictEqual(
            yield* followUpOf,
            [{ delivery_id: `${commandId}#r1`, state: "sent", failure: null }],
            scenario,
          );
        } else {
          assert.strictEqual(count, 0, scenario);
          assert.lengthOf(adapter.delivered, 1, scenario);
          assert.deepStrictEqual(yield* followUpOf, [], scenario);
        }
      }).pipe(Effect.provide(realLayer));
    };
    return Effect.gen(function* () {
      yield* runRealScenario("superseded");
      yield* runRealScenario("wait_closed");
      yield* runRealScenario("still_open");
    });
  },
);

it.effect(
  "Sol R1 N1: interrupting followUpRevisions mid-dispatch fails the claimed row instead of leaving it stuck in sent",
  () => {
    const delivering = Deferred.makeUnsafe<void>();
    const neverFinish = Deferred.makeUnsafe<void>();
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      onDeliver: (input) =>
        input.deliveryId.endsWith("#r1")
          ? Deferred.succeed(delivering, undefined).pipe(
              Effect.andThen(Deferred.await(neverFinish)),
            )
          : Effect.void,
    });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: 7,
      toolWait: {
        waitId: "tool:bash",
        waitClass: "command",
        label: "bash",
        deadlineAtMs: 60_000,
      },
    };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      yield* receive();
      assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool");
      yield* boundTo(1);
      const fiber = yield* Effect.forkChild(routing.followUpRevisions());
      yield* Deferred.await(delivering);
      // Claim is 'sent' while deliver is in flight; interrupting the fiber must settle it failed.
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "sent", failure: null },
      ]);
      yield* Fiber.interrupt(fiber);
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "failed", failure: "interrupted" },
      ]);
    }).pipe(Effect.provide(testLayer(adapter, state)));
  },
);

it.effect(
  "Sol R2 B2 (real FactoryCoordinator): rejects #r1 receipt and marks it failed when registerAttempt supersedes after tie/send",
  () => {
    const runScenario = (mode: "waiting_on_tool" | "delivered") => {
      const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
      const realLayer = Layer.mergeAll(
        SteeringRouting.layerWith({
          toolWaitBoundMs: SteeringRouting.DEFAULT_TOOL_WAIT_BOUND_MS,
        }),
        SteeringReceipts.layer,
      ).pipe(
        Layer.provideMerge(
          Layer.succeed(
            SteeringDeliveryAdapter.SteeringDeliveryAdapter,
            SteeringDeliveryAdapter.SteeringDeliveryAdapter.of({
              capabilities: () => Effect.succeed(claude),
              deliver: (input) =>
                Effect.sync(() => {
                  adapter.delivered.push(input);
                }).pipe(Effect.as({ _tag: "Pending" } as const)),
              continueTurn: () => Effect.die("unused"),
              continuationEnded: () => Effect.die("unused"),
              continuationSent: () => Effect.die("unused"),
            }),
          ),
        ),
        Layer.provideMerge(FactoryDrainControl.layer),
        Layer.provideMerge(SteeringCoordinatorAdapter.layer),
        Layer.provideMerge(SteeringIdentity.layer),
        Layer.provideMerge(FactoryCoordinator.layer),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      return Effect.gen(function* () {
        const fc = yield* FactoryCoordinator.FactoryCoordinator;
        const routing = yield* SteeringRouting.SteeringRouting;
        yield* fc.registerAttempt({
          requestId,
          runId: FactoryRunId.make("run:1"),
          stepId,
          parentStepId: null,
          attemptId: attempt1,
          label: "Build",
        });
        yield* fc.beginTurn(attempt1, "turn-1");
        if (mode === "waiting_on_tool") {
          yield* fc.appendEvent({
            eventId: FactoryEventId.make(`evt-r2b2-open-${mode}`),
            requestId,
            runId: null,
            stepId,
            attemptId: attempt1,
            turnEpoch: null,
            leaseFence: null,
            emitterId: FactoryEmitterId.make("coordinator:test:request:1"),
            emitterEpoch: FactoryEmitterEpoch.make(1),
            sourceSeq: 1,
            observedAt: 1_000,
            replayed: false,
            kind: "wait_opened",
            label: "Running bash",
            payload: {
              type: "wait_opened",
              waitId: FactoryWaitId.make("tool:bash"),
              waitClass: "tool",
              unblocker: "the tool",
              warnMs: 1_000,
              deadlineMs: 60_000,
            },
          });
        }
        yield* receive();
        yield* routing.route(commandId);
        if (mode === "delivered") {
          yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" });
        }
        yield* boundTo(1);
        assert.strictEqual(yield* routing.followUpRevisions(), 1, mode);
        assert.deepStrictEqual(
          yield* followUpOf,
          [{ delivery_id: `${commandId}#r1`, state: "sent", failure: null }],
          mode,
        );

        // Attempt is superseded via registerAttempt AFTER #r1 is sent and BEFORE receipt arrives.
        yield* fc.registerAttempt({
          requestId,
          runId: FactoryRunId.make("run:2"),
          stepId,
          parentStepId: null,
          attemptId: nextAttempt,
          label: "Build retry",
        });
        // Follow-up is still 'sent' because registerAttempt did not settle it.
        assert.deepStrictEqual(
          yield* followUpOf,
          [{ delivery_id: `${commandId}#r1`, state: "sent", failure: null }],
          mode,
        );

        // Receipt for #r1 arrives now: must be rejected, follow-up marked failed, revision NOT delivered.
        assert.deepStrictEqual(
          yield* routing.acknowledge({
            commandId,
            deliveryId: `${commandId}#r1`,
            level: "accepted",
          }),
          { recorded: false },
          mode,
        );
        assert.deepStrictEqual(
          yield* followUpOf,
          [{ delivery_id: `${commandId}#r1`, state: "failed", failure: "attempt_superseded" }],
          mode,
        );
        assert.deepStrictEqual(yield* revisionDelivered, [null, null], mode);
      }).pipe(Effect.provide(realLayer));
    };
    return Effect.gen(function* () {
      yield* runScenario("waiting_on_tool");
      yield* runScenario("delivered");
    });
  },
);

it.effect(
  "Sol R2 B2: rejects #r1 receipt and marks it failed when source is withdrawn, dropped, replaced, or turn closes post-send",
  () =>
    Effect.gen(function* () {
      const scenarios = [
        ["withdrawn_unread", "withdrawn"],
        ["original_dropped_in_ties", "source_invalidated"],
        ["original_replaced", "source_invalidated"],
        ["turn_closed_no_row", "turn_ended"],
        ["tool_wait_deadline_passed", "source_invalidated"],
      ] as const;
      for (const [scenario, expectedFailure] of scenarios) {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
        const state: FakeSteeringCoordinator.FakeCoordinatorState = {
          step: { _tag: "Active", currentAttemptId: attempt1 },
          turnEpoch: 7,
          toolWait: {
            waitId: "tool:bash",
            waitClass: "command",
            label: "bash",
            deadlineAtMs: nowMs + 60_000,
          },
        };
        yield* Effect.gen(function* () {
          const routing = yield* SteeringRouting.SteeringRouting;
          const sql = yield* SqlClient.SqlClient;
          yield* receive();
          assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool", scenario);
          yield* boundTo(1);
          assert.strictEqual(yield* routing.followUpRevisions(), 1, scenario);
          assert.deepStrictEqual(
            yield* followUpOf,
            [{ delivery_id: `${commandId}#r1`, state: "sent", failure: null }],
            scenario,
          );

          switch (scenario) {
            case "withdrawn_unread":
              yield* sql`
                UPDATE factory_steering_commands
                SET delivery_state = 'withdrawn', withdrawn_at = '1970-01-01T00:00:02.000Z'
                WHERE command_id = ${commandId}
              `.pipe(Effect.orDie);
              break;
            case "original_dropped_in_ties":
              yield* sql`
                INSERT INTO factory_steering_claude_ties (
                  prompt_uuid, thread_id, command_id, delivery_id, provider_turn_id, state, tied_at
                ) VALUES (
                  'uuid:orig', 'thread:1', ${commandId}, ${firstDelivery}, 'turn:7', 'dropped',
                  '1970-01-01T00:00:02.000Z'
                )
              `.pipe(Effect.orDie);
              break;
            case "original_replaced":
              yield* sql`
                UPDATE factory_steering_commands
                SET delivery_id = ${`${commandId}#2`}
                WHERE command_id = ${commandId}
              `.pipe(Effect.orDie);
              break;
            case "turn_closed_no_row":
              state.turnEpoch = null;
              break;
            case "tool_wait_deadline_passed":
              yield* TestClock.adjust(60_000);
              break;
          }

          assert.deepStrictEqual(
            yield* routing.acknowledge({
              commandId,
              deliveryId: `${commandId}#r1`,
              level: "accepted",
            }),
            { recorded: false },
            scenario,
          );
          assert.deepStrictEqual(
            yield* followUpOf,
            [{ delivery_id: `${commandId}#r1`, state: "failed", failure: expectedFailure }],
            scenario,
          );
          assert.deepStrictEqual(yield* revisionDelivered, [null, null], scenario);
        }).pipe(Effect.provide(testLayer(adapter, state)));
      }
    }),
);

const deliveryPathOf = (id: string = commandId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{ readonly delivery_path: string | null }>`
      SELECT delivery_path FROM factory_steering_commands WHERE command_id = ${id}
    `.pipe(Effect.map(([row]) => row?.delivery_path ?? null)),
  );

const singleMsgToolWait = (deadlineAtMs = 60_000) => ({
  waitId: "tool:bash",
  waitClass: "command",
  label: "bash",
  deadlineAtMs,
});

const withSingleMsgClassification = (
  adapter: FakeAdapter,
  state: FakeSteeringCoordinator.FakeCoordinatorState,
  classifier: () => Effect.Effect<
    SteeringClassifierModel.SteeringClassifierAnswer,
    SteeringClassifierModel.SteeringClassifierModelError
  >,
  offerHoldBoundMs = SteeringRouting.OFFER_HOLD_BOUND_MS,
) =>
  SteeringClassification.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(
        SteeringClassifierModel.SteeringClassifierModel,
        FakeSteeringClassifierModel.make(classifier),
      ),
    ),
    Layer.provideMerge(testLayer(adapter, state, 0, 0, offerHoldBoundMs)),
  );

it.effect(
  "Fable 22:32 § 2 (Case 1): already-settled revision during Claude tool wait offers #1 immediately as single_message_with_revision with zero #r1 follow-up",
  () => {
    const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: 7,
      toolWait: singleMsgToolWait(),
    };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const classification = yield* SteeringClassification.SteeringClassification;
      yield* receive(makeSend({ kind: "scope_change" }));
      // Classification settles BEFORE route() runs (e.g. scope_change or re-routed command).
      yield* classification.classify(commandId);
      assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool");

      assert.lengthOf(adapter.delivered, 1);
      assert.strictEqual(adapter.delivered[0]?.deliveryId, firstDelivery);
      assert.include(adapter.delivered[0]?.content ?? "", "intent revision 1");
      assert.strictEqual(yield* deliveryPathOf(), "single_message_with_revision");
      assert.strictEqual(yield* routing.followUpRevisions(), 0);
      assert.deepStrictEqual(yield* followUpOf, []);

      // When #1 is echoed, revision_delivered = 1 and revision_delivered_ms = observedAtMs.
      assert.deepStrictEqual(
        yield* routing.acknowledge({
          commandId,
          deliveryId: firstDelivery,
          level: "accepted",
          observedAtMs: 4_321,
        }),
        { recorded: true },
      );
      assert.deepStrictEqual(yield* revisionDelivered, [1, 4_321]);
      assert.deepStrictEqual(yield* followUpOf, []);
    }).pipe(
      Effect.provide(
        withSingleMsgClassification(adapter, state, () =>
          Effect.die("scope_change should not invoke classifier model"),
        ),
      ),
    );
  },
);

it.effect(
  "Fable 22:32 § 2 (Case 2): async material verdict during Claude tool wait releases ONE #1 carrying intent revision 1, zero #r1 follow-ups, and preserves R9",
  () => {
    const offered = Deferred.makeUnsafe<DeliverInput>();
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      onDeliver: (input) => Deferred.succeed(offered, input).pipe(Effect.asVoid),
    });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: 7,
      toolWait: singleMsgToolWait(),
    };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const classification = yield* SteeringClassification.SteeringClassification;
      yield* receive();
      // Route returns WaitingOnTool immediately (preserving R9 <= 0.01 s) while holding the offer.
      const outcome = yield* routing.route(commandId);
      assert.strictEqual(outcome._tag, "WaitingOnTool");
      assert.lengthOf(adapter.delivered, 0);
      assert.isNull(yield* deliveryPathOf());
      assert.deepStrictEqual(
        (yield* deliveryEvents).map((e) => e.type),
        ["steer.routed", "steer.waiting_on_tool"],
      );

      // Classification commits material revision 1 -> wakes offer hold immediately via afterCommit.
      yield* classification.classify(commandId);
      const delivery = yield* Deferred.await(offered);
      assert.strictEqual(delivery.deliveryId, firstDelivery);
      assert.include(delivery.content, "intent revision 1");
      assert.include(delivery.content, `Acting on ${commandId} at intent revision 1`);
      assert.lengthOf(adapter.delivered, 1);
      assert.strictEqual(yield* deliveryPathOf(), "single_message_with_revision");

      // Sweep must NEVER send #r1 because #1 carried intent revision 1.
      assert.strictEqual(yield* routing.followUpRevisions(), 0);
      assert.deepStrictEqual(yield* followUpOf, []);

      // Echo of #1 marks revision_delivered = 1 directly with 0 follow-up rows.
      assert.deepStrictEqual(
        yield* routing.acknowledge({
          commandId,
          deliveryId: firstDelivery,
          level: "accepted",
          observedAtMs: 9_876,
        }),
        { recorded: true },
      );
      assert.deepStrictEqual(yield* revisionDelivered, [1, 9_876]);
      assert.deepStrictEqual(yield* followUpOf, []);
      assert.lengthOf(adapter.delivered, 1);
    }).pipe(
      Effect.provide(
        withSingleMsgClassification(adapter, state, () =>
          Effect.succeed({
            classification: "material",
            confidence: 0.96,
            affectedStepIds: [],
            constraints: [],
          }),
        ),
      ),
    );
  },
);

it.effect(
  "Fable 22:32 § 2 (Condition 3): immaterial, ambiguous, low_confidence, and error verdicts all deliver #1 as single_message_no_revision",
  () =>
    Effect.gen(function* () {
      const verdicts: ReadonlyArray<{
        readonly name: string;
        readonly classifier: () => Effect.Effect<
          SteeringClassifierModel.SteeringClassifierAnswer,
          SteeringClassifierModel.SteeringClassifierModelError
        >;
        readonly expectsPendingHeader: boolean;
      }> = [
        {
          name: "immaterial",
          classifier: () =>
            Effect.succeed({
              classification: "immaterial",
              confidence: 0.94,
              affectedStepIds: [],
              constraints: [],
            }),
          expectsPendingHeader: false,
        },
        {
          name: "ambiguous",
          classifier: () =>
            Effect.succeed({
              classification: "ambiguous",
              confidence: 0.5,
              affectedStepIds: [],
              constraints: [],
            }),
          expectsPendingHeader: true,
        },
        {
          name: "low_confidence",
          classifier: () =>
            Effect.succeed({
              classification: "material",
              confidence: 0.65,
              affectedStepIds: [],
              constraints: [],
            }),
          expectsPendingHeader: true,
        },
        {
          name: "error",
          classifier: () =>
            Effect.fail(
              new SteeringClassifierModel.SteeringClassifierModelError({ refusal: "exit" }),
            ),
          expectsPendingHeader: true,
        },
      ];
      for (const scenario of verdicts) {
        const offered = Deferred.makeUnsafe<DeliverInput>();
        const adapter = fakeAdapter({
          capabilities: claude,
          ack: { _tag: "Pending" },
          onDeliver: (input) => Deferred.succeed(offered, input).pipe(Effect.asVoid),
        });
        const state: FakeSteeringCoordinator.FakeCoordinatorState = {
          step: { _tag: "Active", currentAttemptId: attempt1 },
          turnEpoch: 7,
          toolWait: singleMsgToolWait(),
        };
        yield* Effect.gen(function* () {
          const routing = yield* SteeringRouting.SteeringRouting;
          const classification = yield* SteeringClassification.SteeringClassification;
          yield* receive();
          assert.strictEqual(
            (yield* routing.route(commandId))._tag,
            "WaitingOnTool",
            scenario.name,
          );
          assert.lengthOf(adapter.delivered, 0, scenario.name);
          yield* classification.classify(commandId);
          yield* TestClock.adjust("50 millis");
          const delivery = yield* Deferred.await(offered);
          assert.strictEqual(delivery.deliveryId, firstDelivery, scenario.name);
          if (scenario.expectsPendingHeader) {
            assert.include(delivery.content, "revision pending", scenario.name);
          } else {
            assert.notInclude(delivery.content, "revision pending", scenario.name);
            assert.notInclude(delivery.content, "intent revision", scenario.name);
          }
          assert.strictEqual(yield* deliveryPathOf(), "single_message_no_revision", scenario.name);
          assert.deepStrictEqual(yield* followUpOf, [], scenario.name);
        }).pipe(Effect.provide(withSingleMsgClassification(adapter, state, scenario.classifier)));
      }
    }),
);

it.effect(
  "Fable 22:32 § 2 (fallback_tool_returned): tool closes before verdict -> immediate #1 with revision pending, then #r1 follow-up when material settles",
  () => {
    const firstOffered = Deferred.makeUnsafe<DeliverInput>();
    const followUpOffered = Deferred.makeUnsafe<DeliverInput>();
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      onDeliver: (input) =>
        input.deliveryId === firstDelivery
          ? Deferred.succeed(firstOffered, input).pipe(Effect.asVoid)
          : Deferred.succeed(followUpOffered, input).pipe(Effect.asVoid),
    });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: 7,
      toolWait: singleMsgToolWait(),
    };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const classification = yield* SteeringClassification.SteeringClassification;
      yield* receive();
      assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool");
      assert.lengthOf(adapter.delivered, 0);

      // Tool finishes before classification settles.
      state.toolWait = null;
      yield* TestClock.adjust("50 millis");
      const first = yield* Deferred.await(firstOffered);
      assert.strictEqual(first.deliveryId, firstDelivery);
      assert.include(first.content, "revision pending");
      assert.strictEqual(yield* deliveryPathOf(), "fallback_tool_returned");

      // Claude echoes #1 now that tool returned; then classification settles material -> #r1 sent!
      assert.deepStrictEqual(
        yield* routing.acknowledge({ commandId, deliveryId: firstDelivery, level: "accepted" }),
        { recorded: true },
      );
      yield* classification.classify(commandId);
      const followUp = yield* Deferred.await(followUpOffered);
      assert.strictEqual(followUp.deliveryId, `${commandId}#r1`);
      assert.include(followUp.content, "intent revision 1");
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "sent", failure: null },
      ]);
    }).pipe(
      Effect.provide(
        withSingleMsgClassification(adapter, state, () =>
          Effect.succeed({
            classification: "material",
            confidence: 0.95,
            affectedStepIds: [],
            constraints: [],
          }),
        ),
      ),
    );
  },
);

it.effect(
  "Fable 22:32 § 2 (Condition 2 fallback_bound_expired): bound expiry releases #1 with revision pending, then #r1 follow-up when material settles",
  () => {
    const firstOffered = Deferred.makeUnsafe<DeliverInput>();
    const followUpOffered = Deferred.makeUnsafe<DeliverInput>();
    const adapter = fakeAdapter({
      capabilities: claude,
      ack: { _tag: "Pending" },
      onDeliver: (input) =>
        input.deliveryId === firstDelivery
          ? Deferred.succeed(firstOffered, input).pipe(Effect.asVoid)
          : Deferred.succeed(followUpOffered, input).pipe(Effect.asVoid),
    });
    const state: FakeSteeringCoordinator.FakeCoordinatorState = {
      step: { _tag: "Active", currentAttemptId: attempt1 },
      turnEpoch: 7,
      toolWait: singleMsgToolWait(60_000),
    };
    return Effect.gen(function* () {
      const routing = yield* SteeringRouting.SteeringRouting;
      const classification = yield* SteeringClassification.SteeringClassification;
      yield* receive();
      assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool");
      assert.lengthOf(adapter.delivered, 0);

      // Before the bound expires, offer remains held.
      yield* TestClock.adjust(SteeringRouting.OFFER_HOLD_BOUND_MS - 100);
      assert.lengthOf(adapter.delivered, 0);

      // At the bound (8_000 ms), offer releases immediately as fallback_bound_expired.
      yield* TestClock.adjust(100);
      const first = yield* Deferred.await(firstOffered);
      assert.strictEqual(first.deliveryId, firstDelivery);
      assert.include(first.content, "revision pending");
      assert.strictEqual(yield* deliveryPathOf(), "fallback_bound_expired");

      // Material classification settles later -> #r1 follow-up dispatches cleanly while waiting_on_tool!
      yield* classification.classify(commandId);
      const followUp = yield* Deferred.await(followUpOffered);
      assert.strictEqual(followUp.deliveryId, `${commandId}#r1`);
      assert.deepStrictEqual(yield* followUpOf, [
        { delivery_id: `${commandId}#r1`, state: "sent", failure: null },
      ]);
    }).pipe(
      Effect.provide(
        withSingleMsgClassification(adapter, state, () =>
          Effect.succeed({
            classification: "material",
            confidence: 0.95,
            affectedStepIds: [],
            constraints: [],
          }),
        ),
      ),
    );
  },
);

it.effect(
  "Fable 22:32 § 2: withdrawal, Stop, turn end, and attempt supersession while offer is held never offer to Claude",
  () =>
    Effect.gen(function* () {
      const scenarios = ["withdraw", "stop", "turn_end", "attempt_superseded"] as const;
      for (const scenario of scenarios) {
        const adapter = fakeAdapter({ capabilities: claude, ack: { _tag: "Pending" } });
        const state: FakeSteeringCoordinator.FakeCoordinatorState = {
          step: { _tag: "Active", currentAttemptId: attempt1 },
          turnEpoch: 7,
          toolWait: singleMsgToolWait(60_000),
          pm: SteeringAuthorId.make("pm:alice"),
        };
        const layer = SteeringResolution.layerWith(
          SteeringResolution.DEFAULT_ESCALATION_DEADLINES,
        ).pipe(
          Layer.provideMerge(
            SteeringStops.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  SteeringTurnControl.SteeringTurnControl,
                  SteeringTurnControl.SteeringTurnControl.of({
                    interrupt: () => Effect.void,
                  }),
                ),
              ),
            ),
          ),
          Layer.provideMerge(
            withSingleMsgClassification(adapter, state, () =>
              Effect.succeed({
                classification: "material",
                confidence: 0.95,
                affectedStepIds: [],
                constraints: [],
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const routing = yield* SteeringRouting.SteeringRouting;
          const resolution = yield* SteeringResolution.SteeringResolution;
          const stops = yield* SteeringStops.SteeringStops;
          const sql = yield* SqlClient.SqlClient;
          yield* receive();
          assert.strictEqual((yield* routing.route(commandId))._tag, "WaitingOnTool", scenario);
          assert.lengthOf(adapter.delivered, 0, scenario);

          if (scenario === "withdraw") {
            yield* resolution.withdraw({ commandId, actor: SteeringAuthorId.make("pm:alice") });
          } else if (scenario === "stop") {
            yield* stops.stop({
              commandId: CommandId.make("stop:1"),
              actor: SteeringAuthorId.make("pm:alice"),
              requestId,
              stepId,
            });
          } else if (scenario === "turn_end") {
            state.turnEpoch = null;
            yield* routing.turnEnded({ attemptId: attempt1, turnEpoch: 7 });
          } else {
            state.step = { _tag: "Active", currentAttemptId: nextAttempt };
          }

          // Advance past the offer-hold bound to verify the fiber exited without ever delivering.
          yield* TestClock.adjust(SteeringRouting.OFFER_HOLD_BOUND_MS + 100);
          assert.lengthOf(adapter.delivered, 0, scenario);
          assert.isNull(yield* deliveryPathOf(), scenario);

          if (scenario === "stop") {
            assert.deepStrictEqual(
              yield* commandState,
              { delivery_state: "blocked", delivered_at: null, blocked_reason: "step_stopped" },
              scenario,
            );
            const inFlight = yield* sql`SELECT 1 FROM factory_steering_stop_in_flight`;
            assert.lengthOf(inFlight, 0, scenario);
          } else if (scenario === "turn_end") {
            const [cmd] = yield* sql<{
              readonly delivery_id: string | null;
              readonly continued_from_epoch: number | null;
            }>`
              SELECT delivery_id, continued_from_epoch FROM factory_steering_commands
              WHERE command_id = ${commandId}
            `;
            assert.deepStrictEqual(
              cmd,
              { delivery_id: secondDelivery, continued_from_epoch: 7 },
              scenario,
            );
          }
        }).pipe(Effect.provide(layer));
      }
    }),
);

it.effect(
  "Fable 22:32 § 2 (Conditions 1 & 6): Claude without tool wait AND Codex (even with tool wait + offerHoldBoundMs) deliver immediately on direct path",
  () =>
    Effect.gen(function* () {
      const cases = [
        {
          name: "codex_with_tool_wait",
          capabilities: codex,
          ack: { _tag: "Acknowledged", level: "recorded" } as const,
          toolWait: singleMsgToolWait(),
          expectedOutcome: "Delivered",
        },
        {
          name: "claude_without_tool_wait",
          capabilities: claude,
          ack: { _tag: "Pending" } as const,
          toolWait: null,
          expectedOutcome: "Offered",
        },
      ] as const;
      for (const c of cases) {
        const adapter = fakeAdapter({ capabilities: c.capabilities, ack: c.ack });
        const state: FakeSteeringCoordinator.FakeCoordinatorState = {
          step: { _tag: "Active", currentAttemptId: attempt1 },
          turnEpoch: 7,
          toolWait: c.toolWait,
        };
        yield* Effect.gen(function* () {
          const routing = yield* SteeringRouting.SteeringRouting;
          yield* receive();
          const outcome = yield* routing.route(commandId);
          assert.strictEqual(outcome._tag, c.expectedOutcome, c.name);
          assert.lengthOf(adapter.delivered, 1, c.name);
          assert.strictEqual(adapter.delivered[0]?.deliveryId, firstDelivery, c.name);
          assert.strictEqual(yield* deliveryPathOf(), "direct", c.name);
        }).pipe(
          Effect.provide(testLayer(adapter, state, 0, 0, SteeringRouting.OFFER_HOLD_BOUND_MS)),
        );
      }
    }),
);
