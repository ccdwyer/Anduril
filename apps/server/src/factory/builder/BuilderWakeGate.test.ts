// R1 (builder containment): a turn on a factory builder thread runs only on a reserved, metered
// dispatch. A wake the provider or the server starts by itself must not reach the builder.
// Adapted from the review lane's repro (scratchpad/repro/r1-builder-wake.test.ts).
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the guard test scans the source tree synchronously.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the guard test scans the source tree synchronously.
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  FactoryRequestId,
  MessageId,
  type OrchestrationV2Command,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import { dispatchHash } from "../execution/DispatchIdentity.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import * as FactoryAgentSendGate from "../steering/FactoryAgentSendGate.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";

const layer = BudgetTracker.layer.pipe(
  Layer.provide(RunOutcomeLedger.layer),
  Layer.provideMerge(
    FactoryAgentSendGate.layer.pipe(
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(Layer.effectDiscard(runFactoryMigrations().pipe(Effect.ignore))),
      Layer.provideMerge(FactoryCoordinator.layer),
      Layer.provideMerge(Sqlite.layerMemory),
      Layer.provide(
        Layer.succeed(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY: true }),
        ),
      ),
    ),
  ),
);

const BUILDER = "builder-thread";
const ORDINARY = "ordinary-thread";
const RESERVED = { dispatchId: "disp-next", correlationId: "corr-next", stepId: "step:build" };

const seed = (options: { readonly frozenOverCap: boolean }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const threadId of [BUILDER, ORDINARY]) {
      const payload = {
        createdBy: "server",
        creationSource: "server",
        lineage: {
          relationshipToParent: null,
          rootThreadId: threadId,
          parentThreadId: null,
          workflowStep: false,
        },
      };
      yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${threadId}, 'project', ${threadId}, 'claudeAgent', 'full-access', 'default', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z', ${JSON.stringify(payload)})`;
    }
    yield* sql`INSERT INTO factory_thread_roles (thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at)
      VALUES (${BUILDER}, 'builder', 'req-1', ${BUILDER}, 'execution', 'server', 0)`;
    // The builder's metered turn: dispatched, then settled.
    yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${`run:${BUILDER}`}, ${BUILDER}, 1, 'claudeAgent', 'completed', '2026-12-12T00:00:00.000Z', '{}')`;
    yield* sql`INSERT INTO factory_threads (thread_id, request_id, step_id, label) VALUES (${BUILDER}, 'req-1', 'step:build', 'build')`;
    yield* sql`INSERT INTO factory_dispatch_outbox (dispatch_id, correlation_id, node_id, step_id, attempt_id, provider_family, model,
        thread_id, turn_id, status, project_id, request_id, input_digest, created_at_ms, updated_at_ms)
      VALUES ('disp', 'corr', 'build', 'step:build', 'attempt', 'claude', 'claude-opus', ${BUILDER}, ${`run:${BUILDER}`}, 'completed', 'project', 'req-1', 'digest', 0, 0)`;
    // The step's next dispatch, reserved and priced, not yet sent.
    yield* sql`INSERT INTO factory_dispatch_outbox (dispatch_id, correlation_id, node_id, step_id, attempt_id, provider_family, model,
        thread_id, turn_id, status, project_id, request_id, input_digest, created_at_ms, updated_at_ms)
      VALUES (${RESERVED.dispatchId}, ${RESERVED.correlationId}, 'build', ${RESERVED.stepId}, 'attempt-2', 'claude', 'claude-opus', ${BUILDER}, NULL, 'reserved', 'project', 'req-1', 'digest-2', 0, 0)`;
    if (!options.frozenOverCap) return;
    yield* sql`INSERT INTO factory_steering_control_changes (mode, previous_mode, set_by, role, set_at, reason)
      VALUES ('freeze', 'open', 'environment-owner', 'owner', '2026-12-12', 'r1')`;
    const budget = yield* BudgetEnforcementPort;
    const projectId = ProjectId.make("project");
    const requestId = FactoryRequestId.make("req-1");
    yield* budget.setBudgetCap({
      projectId,
      scopeKind: "request",
      scopeId: requestId,
      requestId,
      cap: { maxTurns: 100, maxCostUsd: 1 },
    });
    yield* budget.recordUsage({ projectId, requestId, costUsdDelta: 5 });
  });

// What ProviderContinuationService dispatches for a background wake (no MCP caller in scope).
const providerWake = (threadId: string, delivery: "buffered" | "message_text") => ({
  type: "message.dispatch",
  commandId: CommandId.make(`provider-continuation:message:${threadId}:${delivery}`),
  threadId,
  messageId: `message:${threadId}:${delivery}`,
  text: "Background activity updated",
  dispatchMode: { type: "queue_after_active" },
  createdBy: "agent",
  creationSource: delivery === "message_text" ? "server" : "provider",
});

// What UsageLimitRecoveryWorker dispatches once a provider's usage window resets.
const usageLimitResume = {
  type: "message.dispatch",
  commandId: CommandId.make(`limit-resume:${BUILDER}:run:${BUILDER}:1`),
  messageId: `limit-resume:${BUILDER}:run:${BUILDER}:1`,
  threadId: BUILDER,
  usageLimitContinuationOfRunId: `run:${BUILDER}`,
  text: "Continue where you left off.",
  dispatchMode: { type: "start_immediately" },
  createdBy: "agent",
  creationSource: "server",
};

// What ExecutionRuntime sends for a reserved dispatch on an existing builder thread.
const meteredTurn = {
  type: "message.dispatch",
  commandId: CommandId.make("factory-exec:next"),
  threadId: BUILDER,
  messageId: `factory:${dispatchHash(RESERVED)}`,
  text: "Build the next step.",
  dispatchMode: { type: "queue" },
  createdBy: "system",
  creationSource: "server",
};

const guarded = (
  command: { readonly type: string; readonly commandId: CommandId } & Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const gate = yield* FactoryAgentSendGate.FactoryAgentSendGate;
    let dispatched = 0;
    const exit = yield* gate
      .guard(command)(
        Effect.sync(() => {
          dispatched += 1;
        }),
      )
      .pipe(Effect.exit);
    return { exit, dispatched };
  });

it.effect.each(["buffered", "message_text"] as const)(
  "refuses a provider wake (%s) on a frozen, over-cap builder thread",
  (delivery) =>
    Effect.gen(function* () {
      yield* seed({ frozenOverCap: true });
      const { exit, dispatched } = yield* guarded(providerWake(BUILDER, delivery));
      assert.isTrue(Exit.isFailure(exit));
      assert.strictEqual(dispatched, 0);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["buffered", "message_text"] as const)(
  "refuses a provider wake (%s) on a builder thread even with no freeze and budget left",
  (delivery) =>
    Effect.gen(function* () {
      yield* seed({ frozenOverCap: false });
      const { exit, dispatched } = yield* guarded(providerWake(BUILDER, delivery));
      assert.isTrue(Exit.isFailure(exit), "no reservation prices this turn");
      assert.strictEqual(dispatched, 0);
    }).pipe(Effect.provide(layer)),
);

it.effect("refuses a usage-limit auto-resume on a builder thread", () =>
  Effect.gen(function* () {
    yield* seed({ frozenOverCap: false });
    const { exit, dispatched } = yield* guarded(usageLimitResume);
    assert.isTrue(Exit.isFailure(exit));
    assert.strictEqual(dispatched, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("lets the builder's reserved, metered dispatch through", () =>
  Effect.gen(function* () {
    yield* seed({ frozenOverCap: false });
    const { exit, dispatched } = yield* guarded(meteredTurn);
    assert.isTrue(Exit.isSuccess(exit));
    assert.strictEqual(dispatched, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("lets a replay of the builder's accepted dispatch through once its turn is bound", () =>
  Effect.gen(function* () {
    yield* seed({ frozenOverCap: false });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE factory_dispatch_outbox SET turn_id = 'run:next', status = 'dispatched'
      WHERE dispatch_id = ${RESERVED.dispatchId}`;
    yield* sql`INSERT INTO orchestration_v2_command_receipts (command_id, thread_id, command_type, accepted_at, result_sequence, status)
      VALUES (${meteredTurn.commandId}, ${BUILDER}, 'message.dispatch', '2026-12-12T00:05:00.000Z', 7, 'accepted')`;
    const { exit, dispatched } = yield* guarded(meteredTurn);
    assert.isTrue(Exit.isSuccess(exit));
    assert.strictEqual(dispatched, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["buffered", "message_text"] as const)(
  "leaves an ordinary thread's provider wake (%s) alone",
  (delivery) =>
    Effect.gen(function* () {
      yield* seed({ frozenOverCap: true });
      const { exit, dispatched } = yield* guarded(providerWake(ORDINARY, delivery));
      assert.isTrue(Exit.isSuccess(exit));
      assert.strictEqual(dispatched, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect("refuses a send on a builder thread that names no creationSource", () =>
  Effect.gen(function* () {
    yield* seed({ frozenOverCap: false });
    const { creationSource: _, ...unsourced } = providerWake(BUILDER, "message_text");
    const { exit, dispatched } = yield* guarded(unsourced);
    assert.isTrue(Exit.isFailure(exit));
    assert.strictEqual(dispatched, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves an ordinary thread's usage-limit auto-resume alone", () =>
  Effect.gen(function* () {
    yield* seed({ frozenOverCap: false });
    const { exit, dispatched } = yield* guarded({
      ...usageLimitResume,
      commandId: CommandId.make(`limit-resume:${ORDINARY}`),
      messageId: `limit-resume:${ORDINARY}`,
      threadId: ORDINARY,
    });
    assert.isTrue(Exit.isSuccess(exit));
    assert.strictEqual(dispatched, 1);
  }).pipe(Effect.provide(layer)),
);

// B7: the gate sees only an outer message.dispatch. Commands that make their message inside the
// orchestrator (a pull-request watch wake, a person's answer after a restart, idle compaction)
// start a turn without it, so the orchestrator refuses an unreserved turn on a builder thread.
const codex = ProviderInstanceId.make("codex");
const codexAdapter = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process: the effect worker is off"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const orchestratorLayer = Layer.mergeAll(
  Sqlite.layerMemory,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(Sqlite.layerMemory),
  ),
  ProviderReplayHarness.layerWithRegistry(
    { name: "builder-turn-admission" },
    ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
  ),
).pipe(
  Layer.provideMerge(
    Layer.succeed(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ T3CODE_FACTORY: true }),
    ),
  ),
);

const createThread = (threadId: ThreadId, builder: boolean) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    if (!builder) yield* setDrain("drain");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project"),
      title: threadId,
      modelSelection: { instanceId: codex, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "system",
      creationSource: "server",
    });
    if (!builder) yield* setDrain("open");
    const [row] = yield* sql<{ readonly role: string }>`
      SELECT role FROM factory_thread_roles WHERE thread_id = ${threadId}`;
    assert.strictEqual(row?.role, builder ? "builder" : undefined);
  });

// With the factory on, a new thread gets the builder role while the drain admits new requests.
const setDrain = (mode: "open" | "drain") =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (
      sql,
    ) => sql`INSERT INTO factory_steering_control_changes (mode, previous_mode, set_by, role, set_at, reason)
      VALUES (${mode}, 'open', 'environment-owner', 'owner', '2026-12-13', 'b7')`,
  );

const insideOrchestratorShapes = [
  [
    "an idle-compaction turn",
    { createdBy: "agent", creationSource: "server", idleCompaction: "beforeCacheExpires" },
  ],
  ["a person's answer made inside a command", { createdBy: "user", creationSource: "server" }],
  ["a pull-request watch wake", { createdBy: "agent", creationSource: "server" }],
  ["a background wake", { createdBy: "agent", creationSource: "provider" }],
] as const;

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const message = (
  threadId: ThreadId,
  key: string,
  extra: Pick<MessageDispatch, "createdBy" | "creationSource" | "idleCompaction">,
): MessageDispatch => ({
  type: "message.dispatch",
  commandId: CommandId.make(`send:${threadId}:${key}`),
  messageId: MessageId.make(`message:${threadId}:${key}`),
  threadId,
  text: "More work",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  ...extra,
});

const runsOf = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
    store.getThreadRecords(threadId, ["runs"]),
  ).pipe(Effect.map(({ runs }) => runs.length));

it.layer(orchestratorLayer)("builder turn admission in the orchestrator", (it) => {
  it.effect.each(insideOrchestratorShapes)(
    "refuses %s on a builder thread, and starts nothing",
    ([label, extra]) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`builder:${label}`);
        yield* createThread(threadId, true);
        const refused = yield* orchestrator
          .dispatch(message(threadId, "wake", extra))
          .pipe(Effect.flip);
        assert.strictEqual(refused._tag, "OrchestratorCommandRejectedError");
        assert.strictEqual(yield* runsOf(threadId), 0);
      }),
  );

  it.effect.each(insideOrchestratorShapes)(
    "leaves %s on an ordinary thread alone",
    ([label, extra]) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`ordinary:${label}`);
        yield* createThread(threadId, false);
        // Idle compaction refuses a thread with no history, so the ordinary case sends it plain.
        const { createdBy, creationSource } = extra;
        yield* orchestrator.dispatch(message(threadId, "wake", { createdBy, creationSource }));
        assert.strictEqual(yield* runsOf(threadId), 1);
      }),
  );

  it.effect("leaves a person's own send on a builder thread to the client send gate", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("builder:person");
      yield* createThread(threadId, true);
      yield* orchestrator.dispatch(
        message(threadId, "web", { createdBy: "user", creationSource: "web" }),
      );
      assert.strictEqual(yield* runsOf(threadId), 1);
    }),
  );

  it.effect("starts the builder's reserved, metered dispatch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("builder:reserved");
      yield* createThread(threadId, true);
      yield* sql`INSERT INTO factory_dispatch_outbox (dispatch_id, correlation_id, node_id, step_id, attempt_id, provider_family, model,
          thread_id, turn_id, status, project_id, request_id, input_digest, created_at_ms, updated_at_ms)
        VALUES (${RESERVED.dispatchId}, ${RESERVED.correlationId}, 'build', ${RESERVED.stepId}, 'attempt-2', 'codex', 'gpt-5', ${threadId}, NULL, 'reserved', 'project', 'req-1', 'digest-2', 0, 0)`;
      yield* orchestrator.dispatch({
        ...message(threadId, "metered", { createdBy: "system", creationSource: "server" }),
        messageId: MessageId.make(`factory:${dispatchHash(RESERVED)}`),
      });
      assert.strictEqual(yield* runsOf(threadId), 1);
    }),
  );

  it.effect("refuses a pull-request watch on a builder thread, but still lets one stop", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const builder = ThreadId.make("builder:watch");
      const ordinary = ThreadId.make("ordinary:watch");
      yield* createThread(builder, true);
      yield* createThread(ordinary, false);
      const watch = (threadId: ThreadId, watching: boolean) => ({
        type: "thread.pull-request.watch" as const,
        commandId: CommandId.make(`watch:${threadId}:${watching}`),
        threadId,
        host: "github.com",
        repository: "t3tools/t3code",
        number: 9,
        watching,
      });
      const refused = yield* orchestrator.dispatch(watch(builder, true)).pipe(Effect.flip);
      assert.strictEqual(refused._tag, "OrchestratorCommandRejectedError");
      yield* orchestrator.dispatch(watch(builder, false));
      yield* orchestrator.dispatch(watch(ordinary, true));
    }),
  );

  // A watch set before the gate: its sweep must still commit, end the watch, and wake nothing.
  it.effect.each(["an update", "the end"] as const)(
    "ends a builder's earlier pull-request watch on %s, and starts nothing",
    (sweep) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make(`builder:old-watch:${sweep}`);
        const key = { host: "github.com", repository: "t3tools/t3code", number: 11 };
        yield* createThread(threadId, false);
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`old-watch:${sweep}`),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/t3tools/t3code/pull/11", source: "agent" },
        });
        yield* sql`INSERT INTO factory_thread_roles (thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at)
          VALUES (${threadId}, 'builder', 'req-1', ${threadId}, 'execution', 'server', 0)`;
        const watchOf = Effect.map(
          orchestrator.getThreadShell(threadId),
          (thread) => thread?.pullRequests?.[0]?.watch,
        );
        const started = yield* watchOf;
        assert.isDefined(started);
        if (started === undefined) return;
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`old-watch-sweep:${sweep}`),
          threadId,
          ...key,
          startedAt: started.startedAt,
          watch: sweep === "an update" ? { ...started, headSha: "abc123", wakes: 1 } : null,
          wake: {
            messageId: MessageId.make(`old-watch-wake:${sweep}`),
            text: "Checks failed",
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#11" },
          },
        });
        assert.isUndefined(yield* watchOf);
        assert.strictEqual(yield* runsOf(threadId), 0);
        const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
        assert.deepEqual(messages, []);
      }),
  );
});

// The orchestrator lets a carried correction and a restart continuation through on their shape
// alone; budget, pause and Stop are FactoryAgentSendGate's, which only ThreadManagementService
// runs. A new sender of either shape fails here: route it through ThreadManagementService.
it("sends carried corrections and restart continuations only through ThreadManagementService", () => {
  const src = NodePath.resolve(import.meta.dirname, "../..");
  const files = NodeFS.readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => ({ file, text: NodeFS.readFileSync(NodePath.join(src, file), "utf8") }));
  const using = (marker: string) =>
    files
      .filter(({ text }) => text.includes(marker))
      .map(({ file }) => file)
      .toSorted();
  // The orchestrator's own run records only carry the field of a send it already admitted.
  assert.deepStrictEqual(using("restartContinuationOfRunId:"), [
    "orchestration-v2/Orchestrator.ts",
    "orchestration-v2/ProviderTurnStartService.ts",
    "orchestration-v2/RestartContinuation.ts",
    "orchestration-v2/RunExecutionService.ts",
  ]);
  assert.deepStrictEqual(using("factoryContinuationMessageId("), [
    "factory/steering/SteeringUpstreamDelivery.ts",
  ]);
  for (const sender of [
    "orchestration-v2/RestartContinuation.ts",
    "factory/steering/SteeringUpstreamDelivery.ts",
  ]) {
    const text = files.find(({ file }) => file === sender)?.text ?? "";
    assert.notInclude(text, "OrchestratorV2", sender);
    assert.include(text, "ThreadManagementService", sender);
  }
});
