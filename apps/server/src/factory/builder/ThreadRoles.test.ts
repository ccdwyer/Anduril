import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  OrchestrationV2AppThreadLineage,
  OrchestrationV2CreationSource,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { dispatchHash } from "../execution/DispatchIdentity.ts";
import { isProjectRoot } from "../roles/RequestRoot.ts";
import { readControlMode } from "../steering/FactoryDrainControl.ts";
import {
  FactoryThreadRoleRefused,
  launchRole,
  recordCreatedThread,
  roleForCreatedThread,
  THREAD_CREATION_ROLES,
  threadsMissingRoles,
} from "./ThreadRoles.ts";

const layerWith = (factory: boolean) =>
  OrchestrationEventStore.layer.pipe(
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(
      Layer.succeed(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(factory ? { T3CODE_FACTORY: true } : {}),
      ),
    ),
  );

const providerInstanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:roles");
const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 7, 18, 0));

interface Created {
  readonly id: string;
  readonly creationSource?: OrchestrationV2AppThread["creationSource"];
  readonly parent?: string;
  readonly root?: string;
  readonly relationship?: OrchestrationV2AppThread["lineage"]["relationshipToParent"];
  readonly workflowRunId?: string;
  readonly extra?: Record<string, unknown>;
}

const created = (input: Created): OrchestrationV2DomainEvent => {
  const threadId = ThreadId.make(input.id);
  const parent = input.parent === undefined ? null : ThreadId.make(input.parent);
  return {
    id: EventId.make(`created:${input.id}`),
    type: "thread.created",
    threadId,
    providerInstanceId,
    occurredAt: at,
    payload: {
      createdBy: "user",
      creationSource: input.creationSource ?? "web",
      id: threadId,
      projectId,
      title: input.id,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: parent,
        relationshipToParent:
          input.relationship !== undefined
            ? input.relationship
            : parent === null
              ? null
              : "subagent",
        rootThreadId: ThreadId.make(input.root ?? input.parent ?? input.id),
        ...(input.workflowRunId === undefined ? {} : { workflowStep: true }),
      },
      ...(input.workflowRunId === undefined
        ? {}
        : {
            workflowRun: {
              environmentId: "environment" as never,
              runId: input.workflowRunId,
              workflow: "build",
              step: "compile",
            },
          }),
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...input.extra,
    },
  } as OrchestrationV2DomainEvent;
};

/** Creates threads through the store's real insert, as every upstream creation path does. */
const create = (...threads: ReadonlyArray<Created>) =>
  Effect.flatMap(OrchestrationEventStore.OrchestrationEventStore, (store) =>
    store.appendAgentEvents({ events: threads.map(created) }),
  );

/** The upstream thread record the gate reads lineage from. */
const project = (id: string, parent: string | null, root: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => {
    const payload = {
      lineage: { parentThreadId: parent, rootThreadId: root, relationshipToParent: null },
    };
    return sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${id}, ${projectId}, ${id}, 'codex', 'full-access', 'default',
        '2026-12-07T18:00:00.000Z', '2026-12-07T18:00:00.000Z', ${JSON.stringify(payload)}
      )
    `;
  });

const roleOf = (threadId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{
      readonly role: string;
      readonly creation_path: string;
      readonly written_by: string;
    }>`
      SELECT role, creation_path, written_by FROM factory_thread_roles WHERE thread_id = ${threadId}
    `,
  ).pipe(Effect.map(([row]) => row));

const setMode = (mode: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO factory_steering_control_changes (
        mode, previous_mode, set_by, role, set_at, reason
      ) VALUES (${mode}, 'open', 'environment-owner', 'owner', '2026-12-07T18:00:00.000Z', 'test')
    `,
  );

const refusal = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
    ? (exit.cause.reasons[0].error as FactoryThreadRoleRefused)
    : undefined;

it.layer(layerWith(true))("factory thread roles, factory on", (it) => {
  // Criterion 1: readable inside the creating transaction, with no ingestor anywhere in the layer.
  it.effect("writes the role in the transaction that creates the thread", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const inside = yield* sql.withTransaction(
        Effect.andThen(create({ id: "root-1" }), roleOf("root-1")),
      );
      assert.deepStrictEqual(inside, {
        role: "builder",
        creation_path: "web/root",
        written_by: "OrchestrationEventStore.appendAgentEvents",
      });
    }),
  );

  it.effect("rolls the thread back when its role cannot be written", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TRIGGER fail_role_root_1b BEFORE INSERT ON factory_thread_roles
        WHEN NEW.thread_id = 'root-1b' BEGIN SELECT RAISE(ABORT, 'forced'); END
      `;
      const exit = yield* Effect.exit(create({ id: "other-1b" }, { id: "root-1b" }));
      yield* sql`DROP TRIGGER fail_role_root_1b`;
      assert.isTrue(Exit.isFailure(exit));
      const events = yield* sql`
        SELECT thread_id FROM orchestration_v2_events WHERE thread_id IN ('other-1b', 'root-1b')
      `;
      assert.deepStrictEqual(events, []);
      assert.isUndefined(yield* roleOf("other-1b"));
    }),
  );

  // Criterion 3: delegate (MCP), provider-made subagent, workflow step and fork.
  it.effect("makes every child of a builder a builder, whatever path creates it", () =>
    Effect.gen(function* () {
      yield* create(
        { id: "root-2" },
        { id: "delegate-2", creationSource: "mcp", parent: "root-2" },
        { id: "provider-2", creationSource: "provider", parent: "root-2" },
        { id: "grandchild-2", creationSource: "provider", parent: "provider-2", root: "root-2" },
        { id: "fork-2", parent: "root-2", relationship: "fork", root: "fork-2" },
        {
          id: "step-2",
          creationSource: "server",
          parent: "root-2",
          relationship: null,
          root: "step-2",
          workflowRunId: "run-2",
        },
      );
      for (const id of ["delegate-2", "provider-2", "grandchild-2", "fork-2", "step-2"]) {
        assert.equal((yield* roleOf(id))?.role, "builder", id);
      }
    }),
  );

  // Criterion 4: a role carried by the creation request is never read.
  it.effect("ignores a role named in the creation request", () =>
    Effect.gen(function* () {
      yield* create({ id: "root-3", extra: { role: "pm" } });
      assert.equal((yield* roleOf("root-3"))?.role, "builder");
      assert.equal(
        roleForCreatedThread({ role: "pm", ...created({ id: "x" }).payload } as never, null),
        "builder",
      );
    }),
  );

  // Criterion 6: no update or delete, and a second insert changes nothing.
  it.effect("keeps a role row as first written", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* create({ id: "root-4" });
      const update = yield* Effect.exit(
        sql`UPDATE factory_thread_roles SET role = 'pm' WHERE thread_id = 'root-4'`,
      );
      const remove = yield* Effect.exit(
        sql`DELETE FROM factory_thread_roles WHERE thread_id = 'root-4'`,
      );
      assert.isTrue(Exit.isFailure(update));
      assert.isTrue(Exit.isFailure(remove));
      // A replayed creation (same thread, another source) changes nothing.
      yield* recordCreatedThread(
        (
          created({ id: "root-4", creationSource: "server" }) as Extract<
            OrchestrationV2DomainEvent,
            { type: "thread.created" }
          >
        ).payload,
      );
      yield* sql`
        INSERT OR REPLACE INTO factory_thread_roles (
          thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at
        ) VALUES ('root-4', 'pm', 'root-4', 'root-4', 'forged', 'forged', 0)
      `;
      assert.deepStrictEqual(yield* roleOf("root-4"), {
        role: "builder",
        creation_path: "web/root",
        written_by: "OrchestrationEventStore.appendAgentEvents",
      });
    }),
  );

  it.effect("starts no row for a subagent of a thread outside the factory", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_stock_threads (thread_id, refused_at) VALUES ('stock-5', 0)`;
      yield* create({ id: "child-5", creationSource: "provider", parent: "stock-5" });
      assert.isUndefined(yield* roleOf("child-5"));
    }),
  );

  it.effect.each(["open", "drain"] as const)(
    "keeps a metered builder on the original request during %s",
    (mode) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const requestId = `pm-${mode}`;
        yield* setMode("open");
        yield* create({ id: requestId });
        const reserve = (dispatchId: string) =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO factory_dispatch_outbox
              (dispatch_id,correlation_id,node_id,step_id,attempt_id,provider_family,model,
               project_id,request_id,input_digest,status,created_at_ms,updated_at_ms)
              VALUES (${dispatchId},${requestId},'build','build',${dispatchId},'codex','gpt-5',
                ${projectId},${requestId},'digest','reserved',0,0)`;
            return `factory:${dispatchHash({ dispatchId, correlationId: requestId, stepId: "build" })}`;
          });
        const id = yield* reserve(`disp-${mode}`);
        const lookalike = yield* reserve(`user-${mode}`);
        const other = yield* reserve(`other-${mode}`);
        yield* setMode(mode);
        yield* create(
          { id, creationSource: "server", extra: { createdBy: "system" } },
          { id: lookalike, creationSource: "web" },
          {
            id: other,
            creationSource: "server",
            extra: { createdBy: "system", projectId: "other" },
          },
        );
        yield* setMode("open");
        assert.equal(yield* launchRole(id), "builder");
        const rows = yield* sql<{ thread_id: string }>`
          SELECT thread_id FROM factory_thread_roles WHERE request_key=${requestId} AND thread_id<>${requestId}
        `;
        assert.deepStrictEqual(
          rows.map((row) => row.thread_id),
          [id],
        );
        assert.isEmpty(yield* sql`SELECT 1 FROM factory_stock_threads WHERE thread_id=${id}`);
        yield* project(requestId, null, requestId);
        yield* project(id, null, id);
        assert.isTrue(yield* isProjectRoot(sql, requestId, projectId));
        assert.isFalse(yield* isProjectRoot(sql, id, projectId));
        if (mode === "open") {
          yield* project(lookalike, null, lookalike);
          assert.isTrue(yield* isProjectRoot(sql, lookalike, projectId));
        }
      }),
  );

  // Fable 02:39: a root the drain refuses gets no row, and stays stock for the ingestor too.
  it.effect("writes no row for a root the drain refuses, and records it stock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setMode("drain");
      assert.equal(yield* readControlMode(sql), "drain");
      yield* create(
        { id: "root-6" },
        { id: "child-6", creationSource: "provider", parent: "root-6" },
      );
      assert.isUndefined(yield* roleOf("root-6"));
      assert.isUndefined(yield* roleOf("child-6"));
      const stock =
        yield* sql`SELECT thread_id FROM factory_stock_threads WHERE thread_id = 'root-6'`;
      assert.lengthOf(stock, 1);
      // A builder's fork starts a new request: the drain refuses it, and it cannot start as stock.
      yield* setMode("open");
      yield* create({ id: "root-6b" });
      yield* setMode("drain");
      yield* create({ id: "fork-6b", parent: "root-6b", relationship: "fork", root: "fork-6b" });
      yield* setMode("open");
      assert.isUndefined(yield* roleOf("fork-6b"));
      yield* project("fork-6b", "root-6b", "fork-6b");
      assert.equal(refusal(yield* Effect.exit(launchRole("fork-6b")))?.reason, "role_missing");
    }),
  );

  // Criterion 5, and the ambiguous case.
  it.effect("refuses to start a thread whose role is missing or contradicted", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* create(
        { id: "root-7" },
        { id: "child-7", creationSource: "provider", parent: "root-7" },
      );
      yield* project("root-7", null, "root-7");
      yield* project("child-7", "root-7", "root-7");
      assert.equal(yield* launchRole("child-7"), "builder");
      // A test database only: drop the guard to simulate a lost row.
      yield* sql`DROP TRIGGER factory_thread_roles_no_delete`;
      yield* sql`DELETE FROM factory_thread_roles WHERE thread_id = 'child-7'`;
      const missing = refusal(yield* Effect.exit(launchRole("child-7")));
      assert.equal(missing?.reason, "role_missing");
      yield* sql`
        INSERT INTO factory_thread_roles (
          thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at
        ) VALUES ('child-7', 'pm', 'root-7', 'root-7', 'test', 'test', 0)
      `;
      const ambiguous = refusal(yield* Effect.exit(launchRole("child-7")));
      assert.equal(ambiguous?.reason, "role_ambiguous");
      assert.deepStrictEqual(yield* threadsMissingRoles(), []);
    }),
  );

  it.effect("reports factory threads whose root has a role and which have none", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* create({ id: "root-8" });
      yield* project("lost-8", "root-8", "root-8");
      yield* sql`
        INSERT INTO factory_threads (thread_id, request_id, step_id, parent_step_id, label)
        VALUES ('lost-8', 'root-8', 'step:lost-8', 'step:root-8', 'Lost')
      `;
      assert.deepStrictEqual(yield* threadsMissingRoles(), ["lost-8"]);
    }),
  );
});

it.layer(layerWith(false))("factory thread roles, factory off", (it) => {
  // Criterion 8 (the role side): no rows, and the gate leaves the thread stock.
  it.effect("writes nothing and starts threads as stock", () =>
    Effect.gen(function* () {
      yield* create(
        { id: "root-9" },
        { id: "child-9", creationSource: "provider", parent: "root-9" },
      );
      yield* project("root-9", null, "root-9");
      yield* project("child-9", "root-9", "root-9");
      assert.isUndefined(yield* roleOf("root-9"));
      assert.equal(yield* launchRole("root-9"), "stock");
      assert.equal(yield* launchRole("child-9"), "stock");
    }),
  );

  // Criterion 9: an existing builder row is honoured; a child made with the flag off gets no row
  // and cannot start, so it never runs as stock under a builder.
  it.effect("honours an existing builder row", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO factory_thread_roles (
          thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at
        ) VALUES ('root-10', 'builder', 'root-10', 'root-10', 'web/root', 'test', 0)
      `;
      yield* project("root-10", null, "root-10");
      assert.equal(yield* launchRole("root-10"), "builder");
      yield* create({ id: "child-10", creationSource: "provider", parent: "root-10" });
      assert.isUndefined(yield* roleOf("child-10"));
      yield* project("child-10", "root-10", "root-10");
      assert.equal(refusal(yield* Effect.exit(launchRole("child-10")))?.reason, "role_missing");
    }),
  );

  // Criterion 10 (the role side): a `pm` row launches as `pm`.
  it.effect("starts a pm root as pm", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO factory_thread_roles (
          thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at
        ) VALUES ('root-11', 'pm', 'root-11', 'root-11', 'web/root', 'test', 0)
      `;
      yield* project("root-11", null, "root-11");
      assert.equal(yield* launchRole("root-11"), "pm");
    }),
  );
});

// Criterion 11: the mapping is one constant, and a new upstream path fails here until mapped.
it("maps every upstream creation path, and an unknown one to builder", () => {
  const relationships = [
    "root",
    ...OrchestrationV2AppThreadLineage.fields.relationshipToParent.members[0].literals,
  ];
  for (const source of OrchestrationV2CreationSource.literals) {
    for (const relationship of relationships) {
      assert.isDefined(THREAD_CREATION_ROLES[source]?.[relationship], `${source}/${relationship}`);
    }
  }
  assert.deepStrictEqual(
    Object.keys(THREAD_CREATION_ROLES).toSorted(),
    [...OrchestrationV2CreationSource.literals].toSorted(),
  );
  // sideChat, sideChatContextThreadId, workflowStep and ownProject (a subagent delegated into another
  // project keeps its parent's request) do not change the role; a new lineage field must be decided here.
  assert.deepStrictEqual(Object.keys(OrchestrationV2AppThreadLineage.fields).toSorted(), [
    "ownProject",
    "parentThreadId",
    "relationshipToParent",
    "rootThreadId",
    "sideChat",
    "sideChatContextThreadId",
    "workflowStep",
  ]);
  const unknown = { creationSource: "satellite", lineage: { relationshipToParent: null } };
  assert.equal(roleForCreatedThread(unknown as never, null), "builder");
  for (const [creationSource, relationshipToParent] of [
    ["constructor", null],
    ["web", "constructor"],
    ["__proto__", "toString"],
  ]) {
    const inherited = { creationSource, lineage: { relationshipToParent } };
    assert.equal(roleForCreatedThread(inherited as never, null), "builder");
  }
});
