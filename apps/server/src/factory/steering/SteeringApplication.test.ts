import { assert, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { isReadOnlyAction } from "./readOnlyActions.ts";
import * as SteeringApplication from "./SteeringApplication.ts";
import * as SteeringConstraintChecker from "./SteeringConstraintChecker.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const requestId = FactoryRequestId.make("request:1");
const stepId = FactoryStepId.make("step:build");
const attempt1 = FactoryAttemptId.make("attempt:1");
const commandId = CommandId.make("command:1");

const testLayer = SteeringApplication.layer.pipe(
  Layer.provideMerge(
    Layer.succeed(
      SteeringConstraintChecker.SteeringConstraintChecker,
      SteeringConstraintChecker.SteeringConstraintChecker.of({
        check: ({ constraint, touchedPaths }) =>
          constraint !== "no Android files"
            ? "uncheckable"
            : touchedPaths.some((path) => path.startsWith("android/"))
              ? "violated"
              : "satisfied",
      }),
    ),
  ),
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(
    FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: attempt1 } }),
  ),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

// A Send to the attempt whose hand-off `deliveryId` has reached the agent.
const delivered = (deliveryId = `${commandId}#1`, deliveredAtMs = 0) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const deliveredAt = DateTime.formatIso(DateTime.makeUnsafe(deliveredAtMs));
    yield* sql`
      INSERT INTO factory_steering_commands (
        command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
        expected_intent_revision, received_at, delivery_state, target_attempt_id, delivery_id,
        delivered_at
      ) VALUES (
        ${commandId}, '{}', ${requestId}, 'pm:alice', 'steer', ${stepId}, ${attempt1}, 0,
        '1970-01-01T00:00:00.000Z', 'delivered', ${attempt1}, ${deliveryId}, ${deliveredAt}
      )
      ON CONFLICT (command_id) DO UPDATE SET
        delivery_id = excluded.delivery_id, delivered_at = excluded.delivered_at,
        delivery_state = 'delivered'
    `;
  });

const immaterial = (constraints: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO factory_steering_classifications (
        command_id, attempt, evaluated_revision, classification, cause, confidence,
        affected_step_ids_json, constraints_json, classified_at
      ) VALUES (
        ${commandId}, 1, 0, 'immaterial', 'model', 0.9, '[]', ${JSON.stringify(constraints)},
        '1970-01-01T00:00:00.000Z'
      )
    `;
  });

const material = (revision: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO factory_steering_revisions (
        request_id, intent_revision, command_id, affected_step_ids_json, constraints_json,
        created_at
      ) VALUES (
        ${requestId}, ${revision}, ${commandId}, ${JSON.stringify([stepId])}, '[]',
        '1970-01-01T00:00:00.000Z'
      )
    `;
  });

const action = (
  actionId: string,
  overrides: Partial<SteeringApplication.SteeringObservedAction> = {},
): SteeringApplication.SteeringObservedAction => {
  const startedAtMs = overrides.startedAtMs ?? 0;
  return {
    attemptId: attempt1,
    actionId,
    harness: "claudeAgent",
    itemType: "file_change",
    toolName: "Edit",
    touchedPaths: ["src/icon.ts"],
    ...overrides,
    startedAtMs,
    // A citation with no time of its own was made just as the action began.
    citations: (overrides.citations ?? []).map((citation) =>
      citation.citedAtMs === SAME_TIME ? { ...citation, citedAtMs: startedAtMs } : citation,
    ),
  };
};
const SAME_TIME = -1;
const CLOSED = 1_000_000;

const read = (actionId: string) =>
  action(actionId, { itemType: "dynamic_tool", toolName: "Read", touchedPaths: [] });
const cites = (intentRevision: number | null = null, citedAtMs = SAME_TIME) => [
  { commandId, revisions: intentRevision === null ? [] : [intentRevision], citedAtMs },
];

const deliveryState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly delivery_state: string }>`
    SELECT delivery_state FROM factory_steering_commands WHERE command_id = ${commandId}
  `;
  return row?.delivery_state;
});

const steerEvents = Effect.map(FakeSteeringCoordinator.events, (events) =>
  events.filter((event) => event.type.startsWith("steer.")),
);

it.effect("skips read-only actions and lets the first other action decide Applied", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* immaterial();
    assert.deepStrictEqual(yield* application.observeAction(read("a1")), [
      { commandId, effect: { _tag: "ReadOnlySkipped" } },
    ]);
    yield* application.observeAction(read("a2"));
    // The same action observed twice counts once.
    yield* application.observeAction(read("a2"));
    assert.deepStrictEqual(yield* application.observeAction(action("a3", { citations: cites() })), [
      { commandId, effect: { _tag: "Applied" } },
    ]);
    assert.strictEqual(yield* deliveryState, "applied");
    assert.deepStrictEqual(yield* steerEvents, [
      {
        type: "steer.applied",
        commandId,
        deliveryState: "applied",
        deliveryId: `${commandId}#1`,
        actionId: "a3",
        intentRevision: null,
        readOnlySkipped: 2,
      },
    ]);
    // Decided once: later actions change nothing.
    assert.deepStrictEqual(yield* application.observeAction(action("a4")), []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reports an ignored correction as not applied, and never upgrades it", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* immaterial();
    assert.deepStrictEqual(yield* application.observeAction(action("a1")), [
      { commandId, effect: { _tag: "NotApplied", cause: "ignored" } },
    ]);
    assert.deepStrictEqual(
      yield* application.observeAction(action("a2", { citations: cites() })),
      [],
    );
    assert.strictEqual(yield* deliveryState, "delivered");
    assert.deepStrictEqual(
      (yield* steerEvents).map((event) => event.type === "steer.not_applied" && event.cause),
      ["ignored"],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("treats a Codex shell command as deciding, never as read-only", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* immaterial();
    const shellRead = action("a1", {
      harness: "codex",
      itemType: "command_execution",
      toolName: null,
      touchedPaths: [],
    });
    assert.deepStrictEqual(yield* application.observeAction(shellRead), [
      { commandId, effect: { _tag: "NotApplied", cause: "ignored" } },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reports an action that breaks a checkable constraint as contradicted", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* immaterial(["no Android files"]);
    const touchesAndroid = action("a1", {
      citations: cites(),
      touchedPaths: ["android/app/Icon.kt"],
    });
    assert.deepStrictEqual(yield* application.observeAction(touchesAndroid), [
      { commandId, effect: { _tag: "NotApplied", cause: "contradicted" } },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("decides a material command only after its bound revision reaches the agent", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    // Unclassified: work in this gap is speculative and decides nothing.
    assert.deepStrictEqual(yield* application.observeAction(action("a1", { citations: cites() })), [
      { commandId, effect: { _tag: "Speculative" } },
    ]);
    yield* material(1);
    assert.deepStrictEqual(
      yield* application.observeAction(action("a2", { citations: cites(1) })),
      [{ commandId, effect: { _tag: "Speculative" } }],
    );
    assert.deepStrictEqual(
      yield* application.recordRevisionDelivered({
        commandId,
        intentRevision: FactoryIntentRevision.make(2),
      }),
      { recorded: false },
    );
    yield* TestClock.adjust(1_000);
    yield* application.recordRevisionDelivered({
      commandId,
      intentRevision: FactoryIntentRevision.make(1),
    });
    // Begun before the revision reached the agent: still speculative.
    const early = action("a3", { citations: cites(1), startedAtMs: 500 });
    assert.deepStrictEqual(yield* application.observeAction(early), [
      { commandId, effect: { _tag: "Speculative" } },
    ]);
    const after = action("a4", { citations: cites(1), startedAtMs: 1_000 });
    assert.deepStrictEqual(yield* application.observeAction(after), [
      { commandId, effect: { _tag: "Applied" } },
    ]);
    const applied = (yield* steerEvents).at(-1);
    assert.strictEqual(
      applied?.type === "steer.applied" && applied.intentRevision,
      FactoryIntentRevision.make(1),
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reports a material command cited without its revision as speculative", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* material(1);
    yield* application.recordRevisionDelivered({
      commandId,
      intentRevision: FactoryIntentRevision.make(1),
    });
    assert.deepStrictEqual(yield* application.observeAction(action("a1", { citations: cites() })), [
      { commandId, effect: { _tag: "NotApplied", cause: "speculative" } },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "does not decide on an immaterial verdict whose hold reopened for re-classification",
  () =>
    Effect.gen(function* () {
      const application = yield* SteeringApplication.SteeringApplication;
      const sql = yield* SqlClient.SqlClient;
      yield* delivered();
      yield* immaterial();
      // An earlier command turned material: the hold is pending again (Fable Q1).
      yield* sql`
      INSERT INTO factory_steering_holds (
        hold_id, command_id, request_id, step_id, state, classification, created_at
      ) VALUES ('hold:1', ${commandId}, ${requestId}, ${stepId}, 'held', 'pending', '1970-01-01')
    `;
      assert.deepStrictEqual(
        yield* application.observeAction(action("a1", { citations: cites() })),
        [{ commandId, effect: { _tag: "Speculative" } }],
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect("ignores an action that began before the correction reached the agent", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered(`${commandId}#1`, 2_000);
    yield* immaterial();
    assert.deepStrictEqual(
      yield* application.observeAction(action("a1", { startedAtMs: 1_000 })),
      [],
    );
    assert.deepStrictEqual(
      yield* application.observeAction(action("a2", { startedAtMs: 2_000, citations: cites() })),
      [{ commandId, effect: { _tag: "Applied" } }],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "closes a material correction whose revision never reached the agent, never ignored",
  () =>
    Effect.gen(function* () {
      const application = yield* SteeringApplication.SteeringApplication;
      yield* delivered();
      yield* material(1);
      assert.strictEqual(
        yield* application.closeWindow({ attemptId: attempt1, closedAtMs: CLOSED }),
        1,
      );
      const event = (yield* steerEvents).at(-1);
      // Fable 05:14 UTC: not Applied, with a cause saying the revision did not reach the agent.
      assert.strictEqual(
        event?.type === "steer.not_applied" && event.cause,
        "revision_not_delivered",
      );
    }).pipe(Effect.provide(testLayer)),
);

// Fable 22:24 UTC condition 2: the close judges only a hand-off that reached the agent, so
// `revision_not_delivered` always means the correction itself was delivered.
it.effect("never closes a hand-off that has not reached the agent as revision_not_delivered", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    const sql = yield* SqlClient.SqlClient;
    yield* delivered();
    yield* sql`
      UPDATE factory_steering_commands SET delivery_state = 'routed', delivered_at = NULL
      WHERE command_id = ${commandId}
    `;
    yield* material(1);
    assert.strictEqual(
      yield* application.closeWindow({ attemptId: attempt1, closedAtMs: CLOSED }),
      0,
    );
    assert.deepStrictEqual(yield* steerEvents, []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reads a revision that arrived only after the window closed as never delivered", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* material(1);
    yield* TestClock.adjust(CLOSED + 1);
    yield* application.recordRevisionDelivered({
      commandId,
      intentRevision: FactoryIntentRevision.make(1),
    });
    yield* application.closeWindow({ attemptId: attempt1, closedAtMs: CLOSED });
    const event = (yield* steerEvents).at(-1);
    assert.strictEqual(
      event?.type === "steer.not_applied" && event.cause,
      "revision_not_delivered",
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a blind period leaves an undelivered revision for its close to name (Sol K3)", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* material(1);
    assert.strictEqual(
      yield* application.markUndetermined({ requestId: null, throughMs: CLOSED, source: "prune" }),
      0,
    );
    yield* application.closeWindow({ attemptId: attempt1, closedAtMs: CLOSED });
    const event = (yield* steerEvents).at(-1);
    assert.strictEqual(
      event?.type === "steer.not_applied" && event.cause,
      "revision_not_delivered",
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "a blind period while classification is pending leaves the close to decide (Sol K3)",
  () =>
    Effect.gen(function* () {
      const application = yield* SteeringApplication.SteeringApplication;
      yield* delivered();
      assert.strictEqual(
        yield* application.markUndetermined({
          requestId: null,
          throughMs: CLOSED,
          source: "prune",
        }),
        0,
      );
      // Classified material before the turn closed; its revision never reached the agent.
      yield* material(1);
      yield* application.closeWindow({ attemptId: attempt1, closedAtMs: CLOSED });
      const event = (yield* steerEvents).at(-1);
      assert.strictEqual(
        event?.type === "steer.not_applied" && event.cause,
        "revision_not_delivered",
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect("a blind period that ended before the revision arrived decides nothing (Sol K3)", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* material(1);
    yield* TestClock.adjust(2_000);
    yield* application.recordRevisionDelivered({
      commandId,
      intentRevision: FactoryIntentRevision.make(1),
    });
    // Every action that could decide it began after the revision, past the blind period.
    assert.strictEqual(
      yield* application.markUndetermined({ requestId: null, throughMs: 1_000, source: "prune" }),
      0,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a blind period after the revision arrived is not determined (Sol K3)", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* material(1);
    yield* TestClock.adjust(1_000);
    yield* application.recordRevisionDelivered({
      commandId,
      intentRevision: FactoryIntentRevision.make(1),
    });
    assert.strictEqual(
      yield* application.markUndetermined({ requestId: null, throughMs: CLOSED, source: "prune" }),
      1,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("closes a material correction ignored once its revision reached the agent", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* material(1);
    yield* TestClock.adjust(1_000);
    yield* application.recordRevisionDelivered({
      commandId,
      intentRevision: FactoryIntentRevision.make(1),
    });
    yield* application.closeWindow({ attemptId: attempt1, closedAtMs: CLOSED });
    const event = (yield* steerEvents).at(-1);
    assert.strictEqual(event?.type === "steer.not_applied" && event.cause, "ignored");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps the first arrival time when the revision is acknowledged again", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* material(1);
    const revision = { commandId, intentRevision: FactoryIntentRevision.make(1) };
    yield* TestClock.adjust(1_000);
    assert.deepStrictEqual(yield* application.recordRevisionDelivered(revision), {
      recorded: true,
    });
    yield* TestClock.adjust(1_000);
    assert.deepStrictEqual(yield* application.recordRevisionDelivered(revision), {
      recorded: false,
    });
    const between = action("a1", { citations: cites(1), startedAtMs: 1_500 });
    assert.deepStrictEqual(yield* application.observeAction(between), [
      { commandId, effect: { _tag: "Applied" } },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("verifies a hand-off only once it has reached the agent", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    const sql = yield* SqlClient.SqlClient;
    yield* delivered();
    yield* sql`
      UPDATE factory_steering_commands SET delivered_at = NULL, delivery_state = 'routed'
      WHERE command_id = ${commandId}
    `;
    const check = { commandId, deliveryId: `${commandId}#1`, checkRef: "check:1", passed: true };
    assert.deepStrictEqual(yield* application.recordVerification(check), { recorded: false });
    yield* delivered();
    assert.deepStrictEqual(yield* application.recordVerification(check), { recorded: true });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("verifies only the hand-off that was checked", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* immaterial();
    yield* application.observeAction(action("a1"));
    yield* delivered(`${commandId}#2`);
    yield* application.observeAction(action("a2", { citations: cites() }));
    assert.strictEqual(yield* deliveryState, "applied");
    // A late pass for the first, not-applied hand-off does not verify the second.
    yield* application.recordVerification({
      commandId,
      deliveryId: `${commandId}#1`,
      checkRef: "check:late",
      passed: true,
    });
    assert.strictEqual(yield* deliveryState, "applied");
    const event = (yield* steerEvents).at(-1);
    assert.strictEqual(event?.type === "steer.verified" && event.deliveryId, `${commandId}#1`);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reports ignored when the window closes with no deciding action", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* immaterial();
    yield* application.observeAction(read("a1"));
    assert.strictEqual(
      yield* application.closeWindow({ attemptId: attempt1, closedAtMs: CLOSED }),
      1,
    );
    assert.strictEqual(
      yield* application.closeWindow({ attemptId: attempt1, closedAtMs: CLOSED }),
      0,
    );
    const event = (yield* steerEvents).at(-1);
    assert.deepStrictEqual(event, {
      type: "steer.not_applied",
      commandId,
      deliveryId: `${commandId}#1`,
      cause: "ignored",
      actionId: null,
      readOnlySkipped: 1,
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("gives a new delivery its own verdict", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* immaterial();
    yield* application.observeAction(action("a1"));
    yield* delivered(`${commandId}#2`);
    assert.deepStrictEqual(yield* application.observeAction(action("a2", { citations: cites() })), [
      { commandId, effect: { _tag: "Applied" } },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("records Verified separately: an applied correction can fail its check", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* immaterial();
    yield* application.observeAction(action("a1", { citations: cites() }));
    assert.deepStrictEqual(
      yield* application.recordVerification({
        commandId,
        deliveryId: `${commandId}#1`,
        checkRef: "check:1",
        passed: false,
      }),
      { recorded: true },
    );
    assert.strictEqual(yield* deliveryState, "applied");
    const passing = { commandId, deliveryId: `${commandId}#1`, checkRef: "check:2", passed: true };
    yield* application.recordVerification(passing);
    assert.strictEqual(yield* deliveryState, "verified");
    assert.deepStrictEqual(yield* application.recordVerification(passing), { recorded: false });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("never marks a correction verified that was not applied", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* immaterial();
    yield* application.observeAction(action("a1"));
    yield* application.recordVerification({
      commandId,
      deliveryId: `${commandId}#1`,
      checkRef: "check:1",
      passed: true,
    });
    assert.strictEqual(yield* deliveryState, "delivered");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("counts a citation only between the delivery and the action", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered(`${commandId}#1`, 1_000);
    yield* immaterial();
    // Named before the correction reached the agent: not a citation of it.
    assert.deepStrictEqual(
      yield* application.observeAction(
        action("a1", { startedAtMs: 2_000, citations: cites(null, 500) }),
      ),
      [{ commandId, effect: { _tag: "NotApplied", cause: "ignored" } }],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("counts no citation made after the deciding action began", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered(`${commandId}#1`, 1_000);
    yield* immaterial();
    assert.deepStrictEqual(
      yield* application.observeAction(
        action("a1", { startedAtMs: 2_000, citations: cites(null, 3_000) }),
      ),
      [{ commandId, effect: { _tag: "NotApplied", cause: "ignored" } }],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a material citation counts only with the revision, named after it arrived", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered();
    yield* material(1);
    yield* TestClock.adjust("1 second");
    yield* application.recordRevisionDelivered({
      commandId,
      intentRevision: FactoryIntentRevision.make(1),
    });
    // Named with the revision, but before the revision reached the agent.
    assert.deepStrictEqual(
      yield* application.observeAction(
        action("a1", { startedAtMs: 2_000, citations: cites(1, 500) }),
      ),
      [{ commandId, effect: { _tag: "NotApplied", cause: "speculative" } }],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a turn's close leaves a hand-off delivered after it open", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered(`${commandId}#1`, 5_000);
    yield* immaterial();
    assert.strictEqual(
      yield* application.closeWindow({ attemptId: attempt1, closedAtMs: 4_000 }),
      0,
    );
    assert.strictEqual(
      yield* application.closeWindow({ attemptId: attempt1, closedAtMs: 5_000 }),
      1,
    );
  }).pipe(Effect.provide(testLayer)),
);

// Fable, 22:50 UTC: what the window close recorded for the hand-off.
const closedRow = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly cause: string | null;
    readonly blind_source: string | null;
    readonly citation_seen: number | null;
    readonly speculative_actions: number;
  }>`
    SELECT cause, blind_source, citation_seen, speculative_actions
    FROM factory_steering_applications WHERE command_id = ${commandId}
  `;
  return row;
});

it.effect(
  "closes a never-classified hand-off as not determined, even when the agent named it",
  () =>
    Effect.gen(function* () {
      const application = yield* SteeringApplication.SteeringApplication;
      const sql = yield* SqlClient.SqlClient;
      yield* delivered();
      // The agent named it and acted, but nothing bound it: the action is only speculative.
      const acted = action("a1", { citations: cites(), startedAtMs: 100 });
      assert.deepStrictEqual(yield* application.observeAction(acted), [
        { commandId, effect: { _tag: "Speculative" } },
      ]);
      yield* sql`
      INSERT INTO factory_steering_citations (item_id, command_id, revision, attempt_id, cited_at_ms)
      VALUES ('item:1', ${commandId}, -1, ${attempt1}, 100)
    `;
      assert.strictEqual(
        yield* application.closeWindow({ attemptId: attempt1, closedAtMs: CLOSED }),
        1,
      );
      assert.deepStrictEqual((yield* steerEvents).at(-1), {
        type: "steer.not_applied",
        commandId,
        deliveryId: `${commandId}#1`,
        cause: "not_determined",
        blindSource: "unclassified",
        actionId: null,
        readOnlySkipped: 0,
      });
      assert.deepStrictEqual(yield* closedRow, {
        cause: "not_determined",
        blind_source: "unclassified",
        citation_seen: 1,
        speculative_actions: 1,
      });
      // Bound only after its window closed: nothing upgrades the verdict.
      yield* immaterial();
      const events = (yield* steerEvents).length;
      assert.deepStrictEqual(
        yield* application.observeAction(action("a2", { citations: cites(), startedAtMs: 200 })),
        [],
      );
      assert.strictEqual((yield* steerEvents).length, events);
      assert.strictEqual((yield* closedRow)?.cause, "not_determined");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps ignored for a bound hand-off nothing named by its close", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    const sql = yield* SqlClient.SqlClient;
    yield* delivered(`${commandId}#1`, 1_000);
    yield* immaterial();
    // Named before it reached the agent: not a response to it.
    yield* sql`
      INSERT INTO factory_steering_citations (item_id, command_id, revision, attempt_id, cited_at_ms)
      VALUES ('item:early', ${commandId}, -1, ${attempt1}, 500)
    `;
    assert.strictEqual(
      yield* application.closeWindow({ attemptId: attempt1, closedAtMs: CLOSED }),
      1,
    );
    assert.deepStrictEqual(yield* closedRow, {
      cause: "ignored",
      blind_source: null,
      citation_seen: 0,
      speculative_actions: 0,
    });
    const event = (yield* steerEvents).at(-1);
    assert.isFalse(event !== undefined && "blindSource" in event);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a blind period decides only hand-offs delivered by its end, as not determined", () =>
  Effect.gen(function* () {
    const application = yield* SteeringApplication.SteeringApplication;
    yield* delivered(`${commandId}#1`, 5_000);
    yield* immaterial();
    assert.strictEqual(
      yield* application.markUndetermined({ requestId, throughMs: 4_000, source: "deletion" }),
      0,
    );
    assert.strictEqual(
      yield* application.markUndetermined({
        requestId: FactoryRequestId.make("request:other"),
        throughMs: 6_000,
        source: "deletion",
      }),
      0,
    );
    assert.strictEqual(
      yield* application.markUndetermined({ requestId: null, throughMs: 6_000, source: "prune" }),
      1,
    );
    const event = (yield* steerEvents).at(-1);
    assert.strictEqual(event?.type === "steer.not_applied" && event.cause, "not_determined");
    assert.strictEqual(event?.type === "steer.not_applied" && event.blindSource, "prune");
    // Counted by what made the scan blind (Fable, 21:21 UTC condition 4).
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly blind_source: string | null }>`
      SELECT blind_source FROM factory_steering_applications WHERE command_id = ${commandId}
    `;
    assert.strictEqual(row?.blind_source, "prune");
  }).pipe(Effect.provide(testLayer)),
);

it("keeps the read-only list closed per harness", () => {
  const kind = (harness: "claudeAgent" | "codex", itemType: string, toolName: string | null) =>
    isReadOnlyAction({ harness, itemType, toolName });
  assert.isTrue(kind("claudeAgent", "dynamic_tool", "Read"));
  assert.isTrue(kind("claudeAgent", "dynamic_tool", "Grep"));
  assert.isFalse(kind("claudeAgent", "dynamic_tool", "TodoWrite"));
  // Claude projects WebSearch and WebFetch alike, with no tool name.
  assert.isFalse(kind("claudeAgent", "web_search", null));
  assert.isFalse(kind("claudeAgent", "command_execution", "Bash"));
  assert.isTrue(kind("codex", "file_search", null));
  assert.isFalse(kind("codex", "command_execution", null));
});
