import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

const projectId = ProjectId.make("project:factory-delete");
const requestThread = ThreadId.make("checkout-chat");
const builderThread = ThreadId.make("factory:builder");
const stockThread = ThreadId.make("thread:stock");

const database = SqlitePersistence.layerMemory;
const layer = Layer.merge(
  ProviderReplayHarness.layerWithRegistry(
    { name: "factory-thread-delete" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { runEffectWorker: false, databaseLayer: database },
  ),
  database,
);

const create = (threadId: ThreadId, title: string) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:" + threadId),
      threadId,
      projectId,
      title,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "system",
      creationSource: "server",
    }),
  );

const remove = (threadId: ThreadId, attempt: string) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator
      .dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`delete:${threadId}:${attempt}`),
        threadId,
      })
      .pipe(Effect.exit),
  );

const deletedAt = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.getThreadProjection(threadId).pipe(
      Effect.map((projection) => projection.thread.deletedAt),
      Effect.orElseSucceed(() => "gone"),
    ),
  );

const seedDispatch = (status: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO factory_dispatch_outbox (
        dispatch_id, correlation_id, node_id, step_id, attempt_id, provider_family, model,
        thread_id, status, project_id, request_id, created_at_ms, updated_at_ms
      ) VALUES (
        'disp:builder', 'corr:builder', 'build', 'build', 'run-1:build', 'codex', 'gpt-5.4',
        ${builderThread}, ${status}, ${projectId}, ${requestThread}, 1, 1
      )
    `,
  );

it.effect("refuses deleting a builder thread while its factory step runs, then allows it", () =>
  Effect.gen(function* () {
    yield* create(requestThread, "Checkout banner");
    yield* create(builderThread, "Factory builder");
    yield* seedDispatch("dispatched");

    const refused = yield* remove(builderThread, "1");
    assert.isTrue(Exit.isFailure(refused));
    assert.include(
      String(refused),
      'This thread is doing Factory work for \\"Checkout banner\\". Stop the step in Factory first.',
    );
    assert.isNull(yield* deletedAt(builderThread));

    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE factory_dispatch_outbox SET status = 'interrupted' WHERE dispatch_id = 'disp:builder'`;
    assert.isTrue(Exit.isSuccess(yield* remove(builderThread, "2")));
    assert.notStrictEqual(yield* deletedAt(builderThread), null);
  }).pipe(Effect.provide(layer)),
);

it.effect("deletes a stock thread exactly as before, even beside running factory work", () =>
  Effect.gen(function* () {
    yield* create(requestThread, "Checkout banner");
    yield* create(builderThread, "Factory builder");
    yield* create(stockThread, "Notes");
    yield* seedDispatch("dispatched");

    assert.isTrue(Exit.isSuccess(yield* remove(stockThread, "1")));
    assert.notStrictEqual(yield* deletedAt(stockThread), null);
  }).pipe(Effect.provide(layer)),
);

const setArchived = (
  type: "thread.archive" | "thread.unarchive",
  threadId: ThreadId,
  attempt: string,
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator
      .dispatch({ type, commandId: CommandId.make(`${type}:${threadId}:${attempt}`), threadId })
      .pipe(Effect.exit),
  );

const archivedAt = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator
      .getThreadProjection(threadId)
      .pipe(Effect.map((projection) => projection.thread.archivedAt)),
  );

// The step's lease, as the dispatcher holds it while the step runs.
const seedLease = (expiresAtMs: number, leaseId = "lease:builder") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
    INSERT OR IGNORE INTO factory_fleet_workers (
      worker_id, host_name, os, labels_json, capabilities_json, isolation_mode,
      interactive_slots_total, headless_slots_total, status, enrolled_at_ms, last_check_in_at_ms
    ) VALUES (
      'worker:local', 'local', 'macos', '{}', '[]', 'os_user_and_exclusive_slot', 1, 2, 'active', 1, 1
    )
  `;
    yield* sql`
    INSERT INTO factory_fleet_leases (
      lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id, slot_id,
      pool_kind, fence_token, emitter_id, emitter_epoch, acquired_at_ms, expires_at_ms, active
    ) VALUES (
      ${leaseId}, 'worker:local', ${projectId}, ${requestThread}, 'run-1', 'build',
      'run-1:build', 'slot:builder', 'headless', 1, 'emitter', 1, 0, ${expiresAtMs}, 1
    )
  `;
  });

it.effect("refuses archiving a builder thread while its factory step runs, then allows it", () =>
  Effect.gen(function* () {
    yield* create(requestThread, "Checkout banner");
    yield* create(builderThread, "Factory builder");
    yield* seedDispatch("dispatched");
    yield* seedLease(10_000_000);

    const refused = yield* setArchived("thread.archive", builderThread, "1");
    assert.isTrue(Exit.isFailure(refused));
    assert.include(
      String(refused),
      'This thread is doing Factory work for \\"Checkout banner\\". Stop the step in Factory first.',
    );
    assert.isNull(yield* archivedAt(builderThread));

    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE factory_dispatch_outbox SET status = 'completed' WHERE dispatch_id = 'disp:builder'`;
    assert.isTrue(Exit.isSuccess(yield* setArchived("thread.archive", builderThread, "2")));
    assert.notStrictEqual(yield* archivedAt(builderThread), null);
  }).pipe(Effect.provide(layer)),
);

it.effect("archives a stock thread exactly as before, even beside running factory work", () =>
  Effect.gen(function* () {
    yield* create(requestThread, "Checkout banner");
    yield* create(builderThread, "Factory builder");
    yield* create(stockThread, "Notes");
    yield* seedDispatch("dispatched");

    assert.isTrue(Exit.isSuccess(yield* setArchived("thread.archive", stockThread, "1")));
    assert.notStrictEqual(yield* archivedAt(stockThread), null);
  }).pipe(Effect.provide(layer)),
);

it.effect("archives a finished factory thread, and always lets it be brought back", () =>
  Effect.gen(function* () {
    yield* create(requestThread, "Checkout banner");
    yield* create(builderThread, "Factory builder");
    yield* seedDispatch("completed");

    assert.isTrue(Exit.isSuccess(yield* setArchived("thread.archive", builderThread, "1")));
    assert.notStrictEqual(yield* archivedAt(builderThread), null);
    // Unarchive is never refused, even if factory work has reopened in the thread since.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE factory_dispatch_outbox SET status = 'dispatched' WHERE dispatch_id = 'disp:builder'`;
    assert.isTrue(Exit.isSuccess(yield* setArchived("thread.unarchive", builderThread, "1")));
    assert.isNull(yield* archivedAt(builderThread));
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "says plainly when an unfinished step blocks archiving, and that recovery clears it",
  () =>
    Effect.gen(function* () {
      yield* create(requestThread, "Checkout banner");
      yield* create(builderThread, "Factory builder");
      const running =
        'This thread is doing Factory work for \\"Checkout banner\\". Stop the step in Factory first.';
      const stopped =
        'Factory still counts a step for \\"Checkout banner\\" as running in this thread, but the step stopped without finishing, for example because the server restarted. You can archive this thread once Factory recovery settles that step.';
      yield* seedDispatch("dispatched");
      const sql = yield* SqlClient.SqlClient;
      // A stopped step in another thread says nothing about this one.
      yield* sql`
      INSERT INTO factory_dispatch_outbox (
        dispatch_id, correlation_id, node_id, step_id, attempt_id, provider_family, model,
        thread_id, status, project_id, request_id, created_at_ms, updated_at_ms
      ) VALUES (
        'disp:other', 'corr:other', 'review', 'review', 'run-1:review', 'codex', 'gpt-5.4',
        ${stockThread}, 'dispatched', ${projectId}, ${requestThread}, 0, 0
      )
    `;
      yield* seedLease(10_000_000);
      yield* sql`UPDATE factory_fleet_leases SET step_id = 'review', active = 0`;
      // Steps that never take a lease (ideation rounds) are not judged by one.
      assert.include(String(yield* setArchived("thread.archive", builderThread, "1")), running);
      yield* seedLease(1_000, "lease:builder-2");
      assert.include(String(yield* setArchived("thread.archive", builderThread, "2")), running);

      // Still marked dispatched, but its lease lapsed: the step stopped without finishing.
      yield* TestClock.setTime(1_001);
      const refused = yield* setArchived("thread.archive", builderThread, "3");
      assert.isTrue(Exit.isFailure(refused));
      assert.include(String(refused), stopped);
      assert.notInclude(String(refused), "Stop the step");
      assert.isNull(yield* archivedAt(builderThread));

      // Renewed, it runs again; revoked before it lapses, it stopped.
      yield* sql`UPDATE factory_fleet_leases SET expires_at_ms = 10000000 WHERE lease_id = 'lease:builder-2'`;
      assert.include(String(yield* setArchived("thread.archive", builderThread, "4")), running);
      yield* sql`UPDATE factory_fleet_leases SET active = 0 WHERE lease_id = 'lease:builder-2'`;
      assert.include(String(yield* setArchived("thread.archive", builderThread, "5")), stopped);

      yield* sql`UPDATE factory_dispatch_outbox SET status = 'interrupted' WHERE dispatch_id = 'disp:builder'`;
      assert.isTrue(Exit.isSuccess(yield* setArchived("thread.archive", builderThread, "6")));
    }).pipe(Effect.provide(layer)),
);
