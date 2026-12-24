import { afterEach, assert, beforeEach, it, vi } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, CommandId } from "@t3tools/contracts/baseSchemas";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as FactoryStockSendGate from "./FactoryStockSendGate.ts";
import * as FactoryUnheldSends from "./FactoryUnheldSends.ts";
import { backfillUnheldGapPeriods, runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";

// These tests are about other gates; builds are on for every project here.
beforeEach(() => void vi.stubEnv("T3CODE_FACTORY_EXECUTION_ENABLED", "1"));
afterEach(() => void vi.unstubAllEnvs());

const layerWith = (factory = true) =>
  Layer.mergeAll(FactoryUnheldSends.layer, FactoryStockSendGate.layer).pipe(
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FactoryCoordinator.layer),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(SteeringIdentity.layer),
    Layer.provide(
      Layer.succeed(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(
          factory
            ? { T3CODE_FACTORY: true, T3CODE_FACTORY_EXECUTION_ENABLED: "1" }
            : { T3CODE_FACTORY_EXECUTION_ENABLED: "1" },
        ),
      ),
    ),
  );

const at = (second: number) => `2026-12-06T10:00:${String(second).padStart(2, "0")}.000Z`;

/** One upstream thread as its projection stores it; `parent` makes it a subagent. */
const thread = (threadId: string, parent?: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => {
    const payload = {
      lineage: {
        relationshipToParent: parent === undefined ? null : "subagent",
        rootThreadId: parent ?? threadId,
        parentThreadId: parent ?? null,
        workflowStep: false,
      },
    };
    return sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${threadId}, 'project', ${threadId}, 'codex', 'full-access', 'default',
        ${at(0)}, ${at(0)}, ${JSON.stringify(payload)}
      )
    `;
  });

let eventCount = 0;
/** One upstream event, appended at the next sequence as upstream commits it. */
const event = (threadId: string, type: string, payload: Record<string, unknown>, at: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`event:${(eventCount += 1)}`}, 'thread', ${threadId},
        COALESCE((SELECT MAX(stream_version) + 1 FROM orchestration_events
                  WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}), 0),
        ${type}, ${at}, 'server', ${JSON.stringify(payload)}, '{}', 2
      )
    `,
  );

const runEvent = (input: {
  readonly runId: string;
  readonly threadId: string;
  readonly status: string;
  readonly at: string;
  readonly userMessageId?: string;
}) =>
  event(
    input.threadId,
    input.status === "queued" || input.status === "running" ? "run.created" : "run.updated",
    {
      id: input.runId,
      threadId: input.threadId,
      status: input.status,
      requestedAt: input.at,
      userMessageId: input.userMessageId ?? `message:${input.runId}`,
    },
    input.at,
  );

const messageEvent = (
  messageId: string,
  threadId: string,
  at: string,
  source: Record<string, unknown> = { createdBy: "user", creationSource: "web" },
) =>
  event(
    threadId,
    "message.updated",
    { id: messageId, threadId, role: "user", createdAt: at, ...source },
    at,
  );

/** Upstream's projection of a run, which the first scan reads; its events may be pruned. */
const projectedRun = (runId: string, threadId: string, status: string, userMessageId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (
        ${runId}, ${threadId}, ${(eventCount += 1)}, 'codex', ${status}, ${at(0)},
        ${JSON.stringify({ userMessageId })}
      )
    `,
  );

const projectedMessage = (messageId: string, threadId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
        payload_json
      ) VALUES (
        ${messageId}, ${threadId}, NULL, NULL, 'user', 0, ${at(0)}, ${at(0)},
        ${JSON.stringify({ createdBy: "user", creationSource: "web" })}
      )
    `,
  );

/** A question upstream projected for a thread; a person's answer to it lands as `async-answer:<id>`. */
const projectedRequest = (requestId: string, threadId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_runtime_requests (
        runtime_request_id, thread_id, node_id, provider_turn_id, kind, status, created_at,
        resolved_at, payload_json
      ) VALUES (
        ${requestId}, ${threadId}, ${`node:${requestId}`}, NULL, 'user_input', 'resolved',
        ${at(0)}, ${at(0)}, '{}'
      )
    `,
  );

const pruned = (eventType: string, id: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      DELETE FROM orchestration_events
      WHERE event_type = ${eventType} AND json_extract(payload_json, '$.id') = ${id}
    `,
  );

/** The scan has read through `sequence`, as if the factory had been running since then. */
const scannedThrough = (sequence: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO factory_steering_unheld_scan (id, scanned_through) VALUES (1, ${sequence})
    `,
  );

/** A root and its subagent, both idle. */
const request = Effect.gen(function* () {
  yield* thread("root");
  yield* thread("child", "root");
  yield* scannedThrough(0);
});

const scanned = Effect.gen(function* () {
  const unheld = yield* FactoryUnheldSends.FactoryUnheldSends;
  yield* unheld.scan;
  return yield* unheld.all;
});

it.effect("records a person's Send that committed just after another run started", () =>
  Effect.gen(function* () {
    yield* request;
    const gate = yield* FactoryStockSendGate.FactoryStockSendGate;
    const send = {
      type: "message.dispatch",
      commandId: CommandId.make("command:race"),
      threadId: "root",
      messageId: "message:race",
    };
    const session = {
      sessionId: AuthSessionId.make("session-1"),
      subject: "desktop",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    // The injected interleaving: the gate finds the request idle, then the server wakes the
    // child before the Send commits behind it. The Send was stamped first.
    yield* gate.guard(
      send,
      session,
    )(
      Effect.gen(function* () {
        yield* runEvent({ runId: "run:wake", threadId: "child", status: "running", at: at(6) });
        yield* runEvent({
          runId: "run:race",
          threadId: "root",
          status: "queued",
          at: at(5),
          userMessageId: "message:race",
        });
        yield* messageEvent("message:race", "root", at(5));
      }),
    );
    assert.deepEqual(yield* scanned, [
      {
        messageId: "message:race",
        threadId: "root",
        requestId: "root",
        committedAt: at(5),
        activeRunId: "run:wake",
      },
    ]);
    // A second scan adds nothing.
    assert.lengthOf(yield* scanned, 1);
  }).pipe(Effect.provide(layerWith())),
);

it.effect("leaves a message the gate let in while the request ran alone", () =>
  Effect.gen(function* () {
    yield* request;
    const sql = yield* SqlClient.SqlClient;
    const gate = yield* FactoryStockSendGate.FactoryStockSendGate;
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.projectId', 'project', '$.createdBy', 'user')`;
    yield* projectedRun("run:busy", "root", "running", "message:first");
    yield* runEvent({ runId: "run:busy", threadId: "root", status: "running", at: at(1) });
    const send = (messageId: string, second: number) => {
      const command = {
        type: "message.dispatch",
        commandId: CommandId.make(messageId),
        threadId: "root",
        messageId,
      };
      return gate
        .guard(command, {
          sessionId: AuthSessionId.make("session-1"),
          subject: "desktop",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        })(messageEvent(messageId, "root", at(second)))
        .pipe(Effect.exit, Effect.map(Exit.isSuccess));
    };

    // Nobody owns the project yet, so a person may type while the agent works.
    assert.isTrue(yield* send("message:joins", 2));
    yield* sql`INSERT INTO factory_project_memberships (project_id, actor_id, role, updated_at_ms)
      VALUES ('project', 'person', 'owner', 1)`;
    assert.isFalse(yield* send("message:refused", 3));
    // An owner's own message may follow a paused queue.
    yield* sql`UPDATE orchestration_v2_projection_runs
      SET status = 'queued', payload_json = json_set(payload_json, '$.queueHeld', json('true'))`;
    assert.isTrue(yield* send("message:after-pause", 4));
    assert.deepEqual(yield* scanned, []);
    // One that went past the gate is still found.
    yield* messageEvent("message:refused", "root", at(5));
    assert.deepEqual(
      (yield* scanned).map((row) => row.messageId),
      ["message:refused"],
    );
  }).pipe(Effect.provide(layerWith())),
);

it.effect("leaves a Send into an idle request, or after the other run ended, alone", () =>
  Effect.gen(function* () {
    yield* request;
    // The Send starts the request's only run, in the same command.
    yield* runEvent({
      runId: "run:idle",
      threadId: "root",
      status: "queued",
      at: at(10),
      userMessageId: "message:idle",
    });
    yield* messageEvent("message:idle", "root", at(10));
    yield* runEvent({
      runId: "run:idle",
      threadId: "root",
      status: "completed",
      at: at(20),
      userMessageId: "message:idle",
    });
    yield* messageEvent("message:after", "child", at(21));
    // A run that started after the Send committed did not hold it up, nor does a later edit.
    yield* runEvent({ runId: "run:later", threadId: "child", status: "running", at: at(31) });
    yield* messageEvent("message:after", "child", at(32));
    assert.deepEqual(yield* scanned, []);
  }).pipe(Effect.provide(layerWith())),
);

it.effect("counts only a person's client message, not steers, answers or agent sends", () =>
  Effect.gen(function* () {
    yield* request;
    yield* runEvent({ runId: "run:busy", threadId: "child", status: "running", at: at(1) });
    yield* messageEvent("factory-steer:turn/command%231", "child", at(2), {
      createdBy: "user",
      creationSource: "server",
    });
    // An agent's answer: upstream marks it a person's, but the server writes it.
    yield* messageEvent("async-answer:question-1", "child", at(3), {
      createdBy: "user",
      creationSource: "server",
    });
    yield* messageEvent("message:agent", "child", at(4), {
      createdBy: "agent",
      creationSource: "mcp",
    });
    // A schedule keeps the source its author created it from.
    yield* messageEvent("message:scheduled", "root", at(5), {
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: "schedule-1",
    });
    yield* messageEvent("message:mobile", "root", at(6), {
      createdBy: "user",
      creationSource: "mobile",
    });
    // A person's answer keeps their client, but it answers a question of its own thread.
    yield* projectedRequest("question-2", "child");
    yield* messageEvent("async-answer:question-2", "child", at(7), {
      createdBy: "user",
      creationSource: "web",
    });
    // A sender can choose an answer's id: without that thread's question it is a Send.
    yield* messageEvent("async-answer:question-none", "child", at(8), {
      createdBy: "user",
      creationSource: "web",
    });
    yield* projectedRequest("question-3", "child");
    yield* messageEvent("async-answer:question-3", "root", at(9), {
      createdBy: "user",
      creationSource: "web",
    });
    assert.deepEqual(
      (yield* scanned).map((row) => row.messageId),
      ["message:mobile", "async-answer:question-none", "async-answer:question-3"],
    );
  }).pipe(Effect.provide(layerWith())),
);

it.effect("starts at the factory's first scan and skips stock threads", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* thread("root");
    yield* thread("stock");
    yield* runEvent({ runId: "run:busy", threadId: "root", status: "running", at: at(1) });
    yield* projectedRun("run:busy", "root", "running", "message:run:busy");
    yield* messageEvent("message:before-factory", "root", at(2));
    assert.deepEqual(yield* scanned, []);
    yield* messageEvent("message:after-factory", "root", at(3));
    yield* sql`INSERT INTO factory_stock_threads (thread_id, refused_at) VALUES ('stock', 0)`;
    yield* runEvent({ runId: "run:stock", threadId: "stock", status: "running", at: at(4) });
    yield* messageEvent("message:stock", "stock", at(5));
    assert.deepEqual(
      (yield* scanned).map((row) => row.messageId),
      ["message:after-factory"],
    );
  }).pipe(Effect.provide(layerWith())),
);

it.effect("reads a backlog longer than one page", () =>
  Effect.gen(function* () {
    yield* request;
    yield* runEvent({ runId: "run:busy", threadId: "child", status: "running", at: at(1) });
    for (let index = 0; index < 600; index += 1) {
      yield* event("child", "message.updated", { id: "message:stream", role: "assistant" }, at(2));
    }
    yield* messageEvent("message:late", "root", at(3));
    assert.deepEqual(
      (yield* scanned).map((row) => row.messageId),
      ["message:late"],
    );
  }).pipe(Effect.provide(layerWith())),
);

it.effect("with the factory off, scans nothing", () =>
  Effect.gen(function* () {
    yield* request;
    yield* runEvent({ runId: "run:busy", threadId: "child", status: "running", at: at(1) });
    yield* messageEvent("message:busy", "root", at(2));
    assert.deepEqual(yield* scanned, []);
  }).pipe(Effect.provide(layerWith(false))),
);

it.effect("starts from upstream's projection when old events were pruned", () =>
  Effect.gen(function* () {
    yield* thread("root");
    yield* thread("child", "root");
    // A run that ended long ago: upstream keeps its running event, prunes its end.
    yield* runEvent({ runId: "run:old", threadId: "child", status: "running", at: at(1) });
    yield* runEvent({ runId: "run:old", threadId: "child", status: "completed", at: at(2) });
    yield* pruned("run.updated", "run:old");
    yield* projectedRun("run:old", "child", "completed", "message:run:old");
    // A message sent while idle, whose first commit was pruned since.
    yield* messageEvent("message:queued", "root", at(3));
    yield* pruned("message.updated", "message:queued");
    yield* projectedMessage("message:queued", "root");
    assert.deepEqual(yield* scanned, []);
    yield* messageEvent("message:fresh", "root", at(4));
    yield* runEvent({ runId: "run:busy", threadId: "child", status: "running", at: at(5) });
    // An edit of the queued message while a run is active is not a Send.
    yield* messageEvent("message:queued", "root", at(6));
    assert.deepEqual(yield* scanned, []);
  }).pipe(Effect.provide(layerWith())),
);

it.effect("takes a fresh snapshot and records a gap when pruning outran the cursor", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const unheld = yield* FactoryUnheldSends.FactoryUnheldSends;
    yield* thread("root");
    yield* thread("child", "root");
    assert.deepEqual(yield* scanned, []);
    // The factory is off for a day: a run ends and a message is queued, then both first events
    // and the run's end are pruned before any scan reads them.
    yield* runEvent({ runId: "run:old", threadId: "child", status: "running", at: at(1) });
    yield* runEvent({ runId: "run:old", threadId: "child", status: "completed", at: at(2) });
    yield* messageEvent("message:queued", "root", at(3));
    const [head] = yield* sql<{ readonly sequence: number }>`
      SELECT MAX(sequence) AS sequence FROM orchestration_events
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      ) VALUES ('event-log-pruned-through', 1, ${head?.sequence ?? 0}, ${at(4)})
    `;
    yield* pruned("run.updated", "run:old");
    yield* pruned("message.updated", "message:queued");
    yield* projectedRun("run:old", "child", "completed", "message:run:old");
    yield* projectedMessage("message:queued", "root");
    assert.deepEqual(yield* scanned, []);
    assert.deepEqual(
      (yield* unheld.gaps).map((gap) => [
        gap.cause,
        gap.threadId,
        gap.requestId,
        gap.startAt,
        gap.endAt,
      ]),
      // Nothing was read before it; its last event was pruned, so it ends at the detection.
      [["pruned", null, null, null, "1970-01-01T00:00:00.000Z"]],
    );
    // The snapshot knows the run ended and the message was seen.
    yield* messageEvent("message:fresh", "root", at(5));
    yield* runEvent({ runId: "run:busy", threadId: "child", status: "running", at: at(6) });
    yield* messageEvent("message:queued", "root", at(7));
    assert.deepEqual(yield* scanned, []);
    // Detection goes on after the gap.
    yield* messageEvent("message:race", "root", at(8));
    assert.deepEqual(
      (yield* scanned).map((row) => row.messageId),
      ["message:race"],
    );
    assert.lengthOf(yield* unheld.gaps, 1);
  }).pipe(Effect.provide(layerWith())),
);

it.effect("keeps its cursor at the head, so routine pruning never overtakes a running scan", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const unheld = yield* FactoryUnheldSends.FactoryUnheldSends;
    yield* request;
    yield* messageEvent("message:idle", "root", at(1));
    for (let index = 0; index < 10; index += 1) {
      yield* event("child", "message.updated", { id: "message:stream", role: "assistant" }, at(2));
    }
    assert.deepEqual(yield* scanned, []);
    // Upstream then prunes through everything the scan has already passed.
    yield* sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      ) VALUES (
        'event-log-pruned-through', 1, (SELECT MAX(sequence) FROM orchestration_events), ${at(3)}
      )
    `;
    yield* runEvent({ runId: "run:busy", threadId: "child", status: "running", at: at(4) });
    yield* messageEvent("message:race", "root", at(5));
    assert.deepEqual(
      (yield* scanned).map((row) => row.messageId),
      ["message:race"],
    );
    assert.deepEqual(yield* unheld.gaps, []);
  }).pipe(Effect.provide(layerWith())),
);

it.effect("drops a deleted thread's runs and records a gap for its request", () =>
  Effect.gen(function* () {
    const unheld = yield* FactoryUnheldSends.FactoryUnheldSends;
    yield* request;
    yield* runEvent({ runId: "run:child", threadId: "child", status: "running", at: at(1) });
    assert.deepEqual(yield* scanned, []);
    // Before the next scan the child ends, the person sends to the idle root, and the child is
    // deleted. Upstream purges its events, all but the deletion, and leaves the boundary alone.
    yield* runEvent({ runId: "run:child", threadId: "child", status: "completed", at: at(2) });
    yield* messageEvent("message:idle", "root", at(3));
    yield* messageEvent("message:child", "child", at(4));
    yield* event("child", "thread.deleted", { threadId: "child" }, at(5));
    // The purge also turns the stream's head into a second marker.
    yield* event("child", "thread.deleted", { threadId: "child" }, at(5));
    yield* pruned("run.updated", "run:child");
    yield* pruned("message.updated", "message:child");
    assert.deepEqual(yield* scanned, []);
    assert.deepEqual(
      (yield* unheld.gaps).map((gap) => [
        gap.cause,
        gap.threadId,
        gap.requestId,
        gap.startAt,
        gap.endAt,
      ]),
      // From the last event the scan read to the deletion's last marker.
      [["thread-deleted", "child", "root", at(1), at(5)]],
    );
    // The child's run no longer holds up the root.
    yield* messageEvent("message:fresh", "root", at(6));
    assert.deepEqual(yield* scanned, []);
  }).pipe(Effect.provide(layerWith())),
);

it.effect("starts a deleted thread's gap before its purged events, pages away", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const unheld = yield* FactoryUnheldSends.FactoryUnheldSends;
    yield* request;
    yield* runEvent({ runId: "run:child", threadId: "child", status: "running", at: at(1) });
    assert.deepEqual(yield* scanned, []);
    const [cursor] = yield* sql<{ readonly scanned_through: number }>`
      SELECT scanned_through FROM factory_steering_unheld_scan
    `;
    yield* messageEvent("message:lost", "child", at(2));
    for (let index = 0; index < 600; index += 1) {
      yield* runEvent({ runId: `run:${index}`, threadId: "other", status: "completed", at: at(3) });
    }
    yield* event("child", "thread.deleted", { threadId: "child" }, at(4));
    yield* pruned("message.updated", "message:lost");
    assert.deepEqual(yield* scanned, []);
    assert.deepEqual(
      (yield* unheld.gaps).map((gap) => gap.afterSequence),
      [cursor?.scanned_through],
    );
  }).pipe(Effect.provide(layerWith())),
);

it.effect("gives a gap recorded before migration 17 its period", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const unheld = yield* FactoryUnheldSends.FactoryUnheldSends;
    yield* messageEvent("message:before", "root", at(1));
    yield* messageEvent("message:end", "root", at(4));
    yield* sql`
      INSERT INTO factory_steering_unheld_gaps (
        cause, thread_id, request_id, after_sequence, through_sequence, detected_at
      ) VALUES
        ('pruned', NULL, NULL, 1, 2, ${at(9)}),
        ('pruned', NULL, NULL, 0, 99, ${at(9)})
    `;
    yield* backfillUnheldGapPeriods;
    assert.deepEqual(
      (yield* unheld.gaps).map((gap) => [gap.startAt, gap.endAt]),
      [
        [at(1), at(4)],
        // Nothing survives before it, and its last event is gone: it ends at its detection.
        [null, at(9)],
      ],
    );
  }).pipe(Effect.provide(layerWith())),
);
