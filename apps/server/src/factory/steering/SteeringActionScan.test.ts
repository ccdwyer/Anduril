import { assert, it } from "@effect/vitest";
import { FactoryAttemptId, FactoryStepId } from "@t3tools/contracts/factory";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as SteeringActionScan from "./SteeringActionScan.ts";
import * as SteeringApplication from "./SteeringApplication.ts";
import * as SteeringConstraintChecker from "./SteeringConstraintChecker.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const threadId = "thread:root";
const attemptId = FactoryAttemptId.make("attempt:1");
const commandId = "command:1";
const providerTurn = "provider-turn:1";

const testLayer = SteeringActionScan.layer.pipe(
  Layer.provideMerge(
    Layer.succeed(SteeringActionScan.SteeringActionHarness, {
      harnessOf: () => Effect.succeed("claudeAgent" as const),
    }),
  ),
  Layer.provideMerge(SteeringApplication.layer),
  Layer.provide(SteeringConstraintChecker.layerUncheckable),
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provide(
    FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: attemptId } }),
  ),
  Layer.provideMerge(FactoryCoordinator.layer),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(
    Layer.succeed(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ T3CODE_FACTORY: true }),
    ),
  ),
);

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const scanned = Effect.flatMap(SteeringActionScan.SteeringActionScan, (scan) => scan.scan);

/** The attempt and its turn as the ingestor records them; the thread is its own request. */
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO factory_attempts (
      attempt_id, request_id, run_id, step_id, lease_fence, label, updated_at
    ) VALUES (${attemptId}, ${threadId}, 'run:1', ${FactoryStepId.make(`step:${threadId}`)}, 1, 'Root', 0)
  `;
  yield* sql`
    INSERT INTO factory_turns (attempt_id, native_turn_ref, turn_epoch)
    VALUES (${attemptId}, ${providerTurn}, 1)
  `;
  // The first scan starts where the ingestor stands, before this hand-off.
  yield* scanned;
  yield* delivered(1_000);
  // The server clock reads after the hand-off reached the agent.
  yield* TestClock.adjust("10 seconds");
});

/** An immaterial steer handed to the attempt, reaching the agent at `atMs`. */
const delivered = (atMs: number) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO factory_steering_commands (
          command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
          expected_intent_revision, received_at, delivery_state, target_attempt_id, delivery_id,
          delivered_at
        ) VALUES (
          ${commandId}, '{}', ${threadId}, 'pm:alice', 'steer', ${`step:${threadId}`},
          ${attemptId}, 0, ${iso(0)}, 'delivered', ${attemptId}, ${`${commandId}#1`}, ${iso(atMs)}
        )
      `;
      yield* sql`
        INSERT INTO factory_steering_classifications (
          command_id, attempt, evaluated_revision, classification, cause, confidence,
          affected_step_ids_json, constraints_json, classified_at
        ) VALUES (${commandId}, 1, 0, 'immaterial', 'model', 0.9, '[]', '[]', ${iso(0)})
      `;
    }),
  );

let eventCount = 0;
/** One upstream event at the next sequence, written at `atMs`. */
const event = (type: string, payload: Record<string, unknown>, atMs = 0, stream = threadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`event:${(eventCount += 1)}`}, 'thread', ${stream},
        COALESCE((SELECT MAX(stream_version) + 1 FROM orchestration_events
                  WHERE aggregate_kind = 'thread' AND stream_id = ${stream}), 0),
        ${type}, ${iso(atMs)}, 'server', ${JSON.stringify(payload)}, '{}', 2
      )
    `,
  );

const item = (
  id: string,
  type: string,
  startedAtMs: number,
  extra: Record<string, unknown> = {},
  turn = providerTurn,
) =>
  event("turn-item.updated", {
    id,
    type,
    threadId,
    providerTurnId: turn,
    status: "completed",
    startedAt: iso(startedAtMs),
    updatedAt: iso(startedAtMs + 100),
    ...extra,
  });
/** The agent's message as it stands at `updatedAtMs`. */
const message = (id: string, startedAtMs: number, text: string, updatedAtMs = startedAtMs + 100) =>
  item(id, "assistant_message", startedAtMs, { text, updatedAt: iso(updatedAtMs) });
const edit = (id: string, startedAtMs: number, turn = providerTurn) =>
  item(id, "file_change", startedAtMs, { fileName: "src/ledger.mjs" }, turn);

const head = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ readonly sequence: number }>`
    SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events
  `.pipe(Effect.map(([row]) => row?.sequence ?? 0)),
);

/** The factory ingestor has committed every upstream event so far, or through `sequence`. */
const ingested = (sequence?: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const through = sequence ?? (yield* head);
    yield* sql`
      INSERT INTO factory_ingest_cursor (name, upstream_sequence)
      VALUES ('orchestration-v2', ${through})
      ON CONFLICT (name) DO UPDATE SET upstream_sequence = excluded.upstream_sequence
    `;
  });

/**
 * The ingestor applies the event that ends the turn: steering's hook runs inside that step, so
 * the cursor stands just before it. Not yet committed.
 */
const turnEnds = (epoch = 1, turn = providerTurn) =>
  Effect.gen(function* () {
    const scan = yield* SteeringActionScan.SteeringActionScan;
    yield* ingested();
    yield* scan.requestClose({ attemptId, turnEpoch: epoch, nativeTurnRef: turn });
    yield* event("turn.ended", {});
  });

/** Upstream pruned through `sequence`, its marker stamped `ranAt` (the pass's start). */
const prunedThrough = (sequence: number, ranAt: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      ) VALUES ('event-log-pruned-through', 1, ${sequence}, ${ranAt})
      ON CONFLICT (projection_name) DO UPDATE SET
        last_sequence = excluded.last_sequence, updated_at = excluded.updated_at
    `,
  );

const verdict = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ readonly state: string; readonly verdict: string | null; readonly cause: string | null }>`
    SELECT state, verdict, cause FROM factory_steering_applications WHERE command_id = ${commandId}
  `.pipe(Effect.map(([row]) => row ?? null)),
);

const blindSource = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ readonly blind_source: string | null }>`
    SELECT blind_source FROM factory_steering_applications WHERE command_id = ${commandId}
  `.pipe(Effect.map(([row]) => row?.blind_source ?? null)),
);
const unclassify = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`DELETE FROM factory_steering_classifications WHERE command_id = ${commandId}`,
);
const classifyImmaterial = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`
    INSERT INTO factory_steering_classifications (
      command_id, attempt, evaluated_revision, classification, cause, confidence,
      affected_step_ids_json, constraints_json, classified_at
    ) VALUES (${commandId}, 9, 0, 'immaterial', 'model', 0.9, '[]', '[]', ${iso(20_000)})
  `,
);

const APPLIED = { state: "decided", verdict: "applied", cause: null };
const IGNORED = { state: "decided", verdict: "not_applied", cause: "ignored" };
const NOT_DETERMINED = { state: "decided", verdict: "not_applied", cause: "not_determined" };

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("decides Applied at the turn's end from the agent's citing message", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* message("item:msg", 2_000, "Acting on command:1. Updating the ledger.");
      yield* edit("item:edit", 3_000);
      yield* ingested();
      yield* scanned;
      // Nothing is decided while the turn can still add evidence.
      assert.isNull(yield* verdict);
      yield* turnEnds();
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, APPLIED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("sees a citing message committed in a later scan than the action it preceded", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* edit("item:edit", 3_000);
      yield* ingested();
      yield* scanned;
      yield* message("item:msg", 2_000, "Acting on command:1.");
      yield* turnEnds();
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, APPLIED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("an action that names nothing decides Ignored", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* message("item:msg", 2_000, "Updating the ledger.");
      yield* edit("item:edit", 3_000);
      yield* turnEnds();
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, IGNORED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect(
    "a correction unbound when its turn ended stays not determined though bound later",
    () =>
      Effect.gen(function* () {
        yield* setup;
        // Not classified yet: nothing binds the steer while the agent names it and acts.
        yield* unclassify;
        yield* message("item:msg", 2_000, "Acting on command:1. Updating the ledger.");
        yield* edit("item:edit", 3_000);
        yield* turnEnds();
        // Classified after the turn ended, before the scan decides it (Fable, 22:50 UTC).
        yield* classifyImmaterial;
        yield* ingested();
        yield* scanned;
        assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
        assert.strictEqual(yield* blindSource, "unclassified");
      }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("each queued close keeps the binding its own turn ended with", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      yield* message("item:msg", 2_000, "Acting on command:1. Updating the ledger.");
      yield* edit("item:edit", 3_000);
      // Bound when the first turn ends; unbound only when a second one ends, both unscanned.
      yield* turnEnds();
      yield* unclassify;
      yield* sql`
        INSERT INTO factory_turns (attempt_id, native_turn_ref, turn_epoch)
        VALUES (${attemptId}, 'provider-turn:2', 2)
      `;
      yield* turnEnds(2, "provider-turn:2");
      yield* classifyImmaterial;
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, APPLIED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect(
    "a later queued close's record does not keep the blind period from an earlier one",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* delivered(1_000);
        yield* TestClock.adjust("10 seconds");
        const scan = yield* SteeringActionScan.SteeringActionScan;
        // Bound when turn 1 ends, unbound when turn 2 ends, bound again: all before the first scan.
        yield* scan.requestClose({ attemptId, turnEpoch: 1, nativeTurnRef: providerTurn });
        yield* event("turn.ended", {});
        yield* unclassify;
        yield* sql`
        INSERT INTO factory_turns (attempt_id, native_turn_ref, turn_epoch)
        VALUES (${attemptId}, 'provider-turn:2', 2)
      `;
        yield* ingested();
        yield* scan.requestClose({ attemptId, turnEpoch: 2, nativeTurnRef: "provider-turn:2" });
        yield* event("turn.ended", {});
        yield* classifyImmaterial;
        yield* ingested();
        yield* scanned;
        // Turn 1 decides it, and the scan could not see that turn.
        assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
        assert.strictEqual(yield* blindSource, "start");
      }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect(
    "the earliest queued close that found it unbound decides, though a later one is bound",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* delivered(1_000);
        yield* unclassify;
        yield* TestClock.adjust("10 seconds");
        const scan = yield* SteeringActionScan.SteeringActionScan;
        // Unbound when turn 1 ends, bound when turn 2 ends: both before the first scan.
        yield* scan.requestClose({ attemptId, turnEpoch: 1, nativeTurnRef: providerTurn });
        yield* event("turn.ended", {});
        yield* classifyImmaterial;
        yield* sql`
        INSERT INTO factory_turns (attempt_id, native_turn_ref, turn_epoch)
        VALUES (${attemptId}, 'provider-turn:2', 2)
      `;
        yield* ingested();
        yield* scan.requestClose({ attemptId, turnEpoch: 2, nativeTurnRef: "provider-turn:2" });
        yield* event("turn.ended", {});
        yield* ingested();
        yield* scanned;
        // Turn 1 decides it, and found it unbound (Fable, 22:50 and 23:14 UTC).
        assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
        assert.strictEqual(yield* blindSource, "unclassified");
      }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("an unbound close queued before the first scan says unclassified, not start", () =>
    Effect.gen(function* () {
      yield* delivered(1_000);
      yield* unclassify;
      yield* TestClock.adjust("10 seconds");
      const scan = yield* SteeringActionScan.SteeringActionScan;
      yield* scan.requestClose({ attemptId, turnEpoch: 1, nativeTurnRef: providerTurn });
      yield* event("turn.ended", {});
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
      assert.strictEqual(yield* blindSource, "unclassified");
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a citation that streams in after the action began is too late", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* message("item:msg", 2_000, "Acting on");
      yield* edit("item:edit", 3_000);
      yield* message("item:msg", 2_000, "Acting on command:1.", 3_500);
      yield* turnEnds();
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, IGNORED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a partial id that grows into another id cites nothing", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* message("item:msg", 2_000, "Acting on command:1");
      yield* message("item:msg", 2_000, "Acting on command:12.", 2_200);
      yield* edit("item:edit", 3_000);
      yield* turnEnds();
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, IGNORED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("never reads past the factory ingestor", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      const before = yield* head;
      yield* message("item:msg", 2_000, "Acting on command:1.");
      yield* edit("item:edit", 3_000);
      yield* ingested(before);
      yield* scanned;
      const seen = yield* sql`SELECT item_id FROM factory_steering_action_items`;
      const cited = yield* sql`SELECT item_id FROM factory_steering_citations`;
      assert.deepStrictEqual([seen.length, cited.length], [0, 0]);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a turn's window closes only once the scan has read the event that ended it", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* message("item:msg", 2_000, "Acting on command:1, but nothing to do.");
      yield* turnEnds();
      // The ending event is not yet committed by the ingestor: the window stays open.
      yield* scanned;
      assert.isNull(yield* verdict);
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, IGNORED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("output that lands after the turn ended does not decide it", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* message("item:msg", 2_000, "Acting on command:1.");
      yield* turnEnds();
      yield* edit("item:edit", 3_000);
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, IGNORED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("an earlier turn's late action does not decide this one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      yield* sql`
        INSERT INTO factory_turns (attempt_id, native_turn_ref, turn_epoch)
        VALUES (${attemptId}, 'provider-turn:0', 0)
      `;
      yield* message("item:msg", 2_000, "Acting on command:1.");
      yield* edit("item:edit", 3_000, "provider-turn:0");
      yield* turnEnds();
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, IGNORED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a period upstream pruned before the scan read it is not determined", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* message("item:msg", 2_000, "Acting on command:1.");
      yield* edit("item:edit", 3_000);
      yield* ingested();
      yield* prunedThrough(yield* head, iso(5_000));
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a steer delivered after the prune ran stays decidable", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* event("thread.meta-updated", {}, 0);
      yield* ingested();
      yield* prunedThrough(yield* head, iso(500));
      yield* scanned;
      assert.isNull(yield* verdict);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a late receipt is covered even when the first kept event's time is earlier", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      // Not yet written when the scan finds the prune; the agent got it at 1000.
      yield* sql`UPDATE factory_steering_commands SET delivered_at = NULL`;
      yield* message("item:msg", 2_000, "Acting on command:1.");
      yield* edit("item:edit", 2_100);
      const pruned = yield* head;
      // The first event kept says 500, though it committed after the pruned ones.
      yield* event("thread.meta-updated", {}, 500);
      yield* ingested();
      yield* prunedThrough(pruned, iso(5_000));
      yield* scanned;
      yield* sql`UPDATE factory_steering_commands SET delivered_at = ${iso(1_000)}`;
      yield* turnEnds();
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a hand-off within the period stays not determined though its evidence was kept", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* event("thread.meta-updated", {}, 0);
      const pruned = yield* head;
      yield* ingested();
      yield* prunedThrough(pruned, iso(5_000));
      yield* scanned;
      // The citing message and the action are kept, after the pruned events.
      yield* message("item:msg", 2_000, "Acting on command:1.");
      yield* edit("item:edit", 3_000);
      yield* turnEnds();
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a marker written in whole seconds covers the rest of its second", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      // The agent got it at 0.999 s; the marker says the prune ran in second 0.
      yield* event("thread.meta-updated", {}, 0);
      yield* ingested();
      yield* prunedThrough(yield* head, "1970-01-01T00:00:00Z");
      yield* sql`UPDATE factory_steering_commands SET delivered_at = ${iso(999)}`;
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a later prune extends the period and never shrinks it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      yield* sql`UPDATE factory_steering_commands SET delivered_at = NULL`;
      for (const ranAtMs of [3_000, 8_000, 2_000]) {
        yield* event("thread.meta-updated", {}, 0);
        yield* ingested();
        yield* prunedThrough(yield* head, iso(ranAtMs));
        yield* scanned;
      }
      // A receipt seen at 7000, written after all three: within the extended period.
      yield* sql`UPDATE factory_steering_commands SET delivered_at = ${iso(7_000)}`;
      yield* turnEnds();
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a marker time the scan cannot read falls back to its own clock", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* event("thread.meta-updated", {}, 0);
      yield* ingested();
      yield* prunedThrough(yield* head, "not a time");
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a deleted thread's request is not determined, even ahead of the ingestor", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* turnEnds();
      yield* ingested();
      // Upstream deleted the thread, and purged its items, before the ingestor reached it; the
      // ended turn's window would otherwise close with nothing seen.
      yield* event("thread.deleted", { threadId }, 5_000);
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a deletion before the steer was delivered leaves it open", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* event("thread.deleted", { threadId }, 500);
      yield* ingested();
      yield* scanned;
      assert.isNull(yield* verdict);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("a turn is decided from what was committed by its end, not from later updates", () =>
    Effect.gen(function* () {
      yield* setup;
      yield* message("item:msg", 2_000, "Acting on command:1.");
      yield* edit("item:edit", 3_000);
      yield* turnEnds();
      // An update committed after the end no longer names it; it changes nothing for this turn.
      yield* message("item:msg", 2_000, "Done.", 9_000);
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, APPLIED);
    }),
  );
});

it.layer(testLayer)("SteeringActionScan", (it) => {
  it.effect("what came before the first scan is not determined", () =>
    Effect.gen(function* () {
      yield* delivered(1_000);
      yield* TestClock.adjust("10 seconds");
      const scan = yield* SteeringActionScan.SteeringActionScan;
      // The ingestor ended a turn before the scan ever ran.
      yield* scan.requestClose({ attemptId, turnEpoch: 1, nativeTurnRef: providerTurn });
      yield* event("turn.ended", {});
      yield* ingested();
      yield* scanned;
      assert.deepStrictEqual(yield* verdict, NOT_DETERMINED);
    }),
  );
});
