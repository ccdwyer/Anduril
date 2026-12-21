// R1 (builder containment): a turn on a factory builder thread runs only on a reserved, metered
// dispatch. A wake the provider or the server starts by itself must not reach the builder.
// Adapted from the review lane's repro (scratchpad/repro/r1-builder-wake.test.ts).
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the guard test scans the source tree synchronously.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the guard test scans the source tree synchronously.
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  FactoryRequestId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type { SqlError } from "effect/sql/SqlError";

import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import { dispatchHash } from "../execution/DispatchIdentity.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import * as FactoryAgentSendGate from "../steering/FactoryAgentSendGate.ts";
import * as FactoryStockSendGate from "../steering/FactoryStockSendGate.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { CONTROLS_UNREADABLE, FACTORY_FROZEN } from "../steering/FactoryDrainControl.ts";
import { backgroundResultCommandId, QUEUED_BY_FACTORY } from "../steering/chatTurns.ts";
import { lineageQuery, runStarterQuery, workStartersQuery } from "../steering/requestMembership.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { BUILDER_UNMETERED_TURN } from "./BuilderSessions.ts";
import { TEAM_REQUEST_WORKFLOW, WORKFLOW_TURN_ID } from "../../workflows/WorkflowAgents.ts";
import { recordThreadSpawner } from "./ThreadRoles.ts";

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
      VALUES (${BUILDER}, 'builder', 'req-1', ${BUILDER}, 'server/root', 'server', 0)`;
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
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process: the effect worker is off"),
} as ProviderAdapter.ProviderAdapter["Service"];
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
const setDrain = (mode: "open" | "drain" | "freeze") =>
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

// Every new thread on a Factory server has the builder role, a person's own chat included. Both
// gates together decide which unpriced turns each kind of chat takes; the real code writes the roles.
const bothGates = Layer.merge(orchestratorLayer, layer).pipe(
  Layer.provideMerge(
    Layer.succeed(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ T3CODE_FACTORY: true }),
    ),
  ),
);
const project = ProjectId.make("project");
const STEP = `factory:${dispatchHash(RESERVED)}`;

interface Chat {
  readonly id: string;
  readonly made?: Partial<Pick<OrchestrationV2AppThread, "createdBy" | "creationSource">>;
  readonly parent?: readonly [string, "subagent" | "fork"];
  readonly spawner?: string;
  /** Named by the workflow it is a step of. */
  readonly workflow?: string;
  /** Its workflow run; steps of one run count as one request. */
  readonly workflowRun?: string;
  /** Opened under a drain, so outside Factory. */
  readonly stock?: boolean;
  /** It names a workflow, but its lineage does not call it a step. */
  readonly unmarked?: true;
  /** Who sent the message its cut-off run answers; by default whoever made the chat. */
  readonly startedBy?: {
    readonly createdBy: "user" | "agent" | "system";
    readonly senderThreadId?: string;
    readonly scheduledTaskId?: string;
  };
}
const agentMade = { createdBy: "agent", creationSource: "mcp" } as const;
const serverMade = { createdBy: "system", creationSource: "server" } as const;

/** The turn handed work to a helper, whose result is ready to go out. */
const helperFinished = (chat: string) => ({
  delegatedCompletion: {
    disposition: "open" as const,
    nextGeneration: 2,
    delivery: {
      generation: 1,
      messageId: MessageId.make(`message:${chat}:helper-result`),
      taskIds: [],
    },
  },
});

const openChat = (chat: Chat) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(chat.id);
    const runId = RunId.make(`run:${chat.id}`);
    if (chat.spawner !== undefined) yield* recordThreadSpawner(chat.id, chat.spawner);
    if (chat.stock) yield* setDrain("drain");
    const [parentThreadId, relationshipToParent] = chat.parent ?? [null, null];
    const maker = parentThreadId ?? chat.spawner;
    const { createdBy, senderThreadId, scheduledTaskId } = chat.startedBy ?? {
      createdBy: chat.made?.createdBy ?? "user",
      senderThreadId: chat.made === undefined ? undefined : maker,
      scheduledTaskId: undefined,
    };
    const run = makeRun(threadId, runId, now, {
      status: "cancelled",
      completedAt: now,
      ...helperFinished(chat.id),
    });
    yield* sink.write({
      events: [
        threadCreatedEvent(
          `created:${chat.id}`,
          makeThread(threadId, now, {
            projectId: project,
            modelSelection: { instanceId: codex, model: "gpt-5" },
            ...chat.made,
            lineage: {
              parentThreadId: parentThreadId === null ? null : ThreadId.make(parentThreadId),
              relationshipToParent,
              // A fork keeps its source's root too.
              rootThreadId: ThreadId.make(parentThreadId ?? chat.id),
              ...(chat.workflow === undefined || chat.unmarked ? {} : { workflowStep: true }),
            },
            ...(chat.workflow === undefined
              ? {}
              : {
                  workflowRun: {
                    environmentId: EnvironmentId.make("environment"),
                    runId: chat.workflowRun ?? (chat.stock ? `${chat.id}-run` : "workflow-run"),
                    workflow: chat.workflow,
                    step: "draft",
                  },
                }),
          }),
        ),
        messageUpdatedEvent(
          `asked:${chat.id}`,
          makeMessage(threadId, run.userMessageId, now, {
            role: "user",
            createdBy,
            ...(senderThreadId === undefined
              ? {}
              : { senderThreadId: ThreadId.make(senderThreadId) }),
            ...(scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: ScheduledTaskId.make(scheduledTaskId) }),
          }),
        ),
        runEvent(`run:${chat.id}`, "run.created", run),
      ],
    });
    const [row] = yield* sql<{ readonly role: string }>`
      SELECT role FROM factory_thread_roles WHERE thread_id = ${chat.id}`;
    assert.strictEqual(row?.role, chat.stock ? undefined : "builder", chat.id);
    if (chat.stock) yield* setDrain("open");
  });

/** The build whose step is `STEP`, all of its turns over, on a server that allows builds. */
const openBuild = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO factory_builds_switches (scope, enabled, updated_by, updated_at_ms)
    VALUES ('server', 1, 'owner', 1), ('project:project', 1, 'owner', 1)`;
  yield* openChat({ id: "request" });
  yield* sql`INSERT INTO factory_dispatch_outbox (dispatch_id, correlation_id, node_id, step_id, attempt_id, provider_family, model,
      thread_id, turn_id, status, project_id, request_id, input_digest, created_at_ms, updated_at_ms)
    VALUES (${RESERVED.dispatchId}, ${RESERVED.correlationId}, 'build', ${RESERVED.stepId}, 'attempt', 'codex', 'gpt-5', NULL, NULL, 'reserved', 'project', 'request', 'digest', 0, 0)`;
  yield* openChat({ id: STEP, made: serverMade });
  yield* sql`UPDATE factory_dispatch_outbox SET thread_id = ${STEP}, turn_id = 'run:other', status = 'completed'`;
});

/** Every way a chat can be held after its message was accepted. */
const loseControls = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`ALTER TABLE factory_steering_control_changes RENAME TO lost`,
);
const restoreControls = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lost = yield* sql`SELECT 1 FROM sqlite_master WHERE name = 'lost'`;
  if (lost.length > 0) yield* sql`ALTER TABLE lost RENAME TO factory_steering_control_changes`;
});
const stopStep = (chat: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_threads (thread_id, request_id, step_id, label)
      VALUES (${chat}, ${chat}, ${`step:${chat}`}, ${chat})`;
    yield* sql`INSERT INTO factory_steering_stops (command_id, payload_json, request_id, attempt_id, state, received_at)
      VALUES (${`stop:${chat}`}, '{}', ${chat}, ${`attempt:${chat}`}, 'delivered', '0')`;
    yield* sql`INSERT INTO factory_steering_stop_holds (command_id, request_id, step_id, stopped_at, cursor_attempt_id, cursor_epoch, state)
      VALUES (${`stop:${chat}`}, ${chat}, ${`step:${chat}`}, '0', ${`attempt:${chat}`}, 1, 'holding')`;
  });
const releaseSteps = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`UPDATE factory_steering_stop_holds SET state = 'released'`,
);
const pauseRequest = (request: string, column: "settled_through" | "deferred_at_ms") =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO factory_collab_shared (project, request, ${sql(column)})
      VALUES ('project', ${request}, 1)`,
  );
const reopenRequests = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`DELETE FROM factory_collab_shared`,
);
/** Off counts only where somebody owns the project, who could turn builds on again. */
const switchBuilds = (enabled: 0 | 1) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_project_memberships (project_id, actor_id, role, updated_at_ms)
      VALUES ('project', 'owner', 'owner', 0) ON CONFLICT DO NOTHING`;
    yield* sql`UPDATE factory_builds_switches SET enabled = ${enabled} WHERE scope = 'project:project'`;
  });

/** The question as recovery leaves it on an ordinary chat: open, answered by a message. */
const askQuestion = (chat: string, key = "question") =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(chat);
    const requestId = RuntimeRequestId.make(`${key}:${chat}`);
    const nodeId = NodeId.make(`node:${key}:${chat}`);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`asked:${requestId}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        },
        turnItemUpdatedEvent(`item:${requestId}`, {
          id: TurnItemId.make(`item:${requestId}`),
          threadId,
          runId: RunId.make(`run:${chat}`),
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "user_input_request",
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          requestId,
          questions: [{ id: "q1", header: "Pick", question: "Which?", options: [] }],
        }),
      ],
    });
    return requestId;
  });

type Unpriced = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" | "runtime-request.respond" }
>;
const answerBy = (
  chat: string,
  createdBy: "user" | "agent" | undefined,
  key = "question",
  attempt = "1",
): Unpriced => ({
  type: "runtime-request.respond",
  commandId: CommandId.make(`answer:${chat}:${key}:${String(createdBy)}:${attempt}`),
  threadId: ThreadId.make(chat),
  requestId: RuntimeRequestId.make(`${key}:${chat}`),
  answers: { q1: "The first one" },
  ...(createdBy === undefined
    ? {}
    : { createdBy, creationSource: createdBy === "agent" ? ("mcp" as const) : ("web" as const) }),
});
const continuation = (chat: string, attempt = "1"): Unpriced => ({
  ...message(ThreadId.make(chat), `continuation:${attempt}`, {
    createdBy: "agent",
    creationSource: "server",
  }),
  restartContinuationOfRunId: RunId.make(`run:${chat}`),
});

/** As ProviderContinuationService reports what a chat's own turn left running. */
const helperResult = (chat: string, parentRun = `run:${chat}`): MessageDispatch => ({
  ...message(ThreadId.make(chat), "helper-result", {
    createdBy: "agent",
    creationSource: "server",
  }),
  commandId: CommandId.make(`helper-result:${parentRun}`),
  delegatedCompletion: { parentRunId: RunId.make(parentRun), generation: 1, taskIds: [] },
  dispatchMode: { type: "queue_after_active" },
});
const commandResult = (chat: string): MessageDispatch => {
  const result = message(ThreadId.make(chat), "command-result", {
    createdBy: "agent",
    creationSource: "server",
  });
  return { ...result, commandId: backgroundResultCommandId(result.messageId) };
};

/** As the workflow engine asks again for a step's result, or sends a later step to the same chat. */
const engineTurn = (
  chat: string,
  key = "next",
  sender: Pick<MessageDispatch, "createdBy" | "creationSource"> = serverMade,
): Unpriced => ({
  ...message(ThreadId.make(chat), `${key}:${sender.createdBy}`, sender),
  messageId: MessageId.make(`${WORKFLOW_TURN_ID}${key}:${chat}`),
});

/** What ThreadManagementService does with a command; `between` runs after the send gate's look. */
const send = (
  command: Unpriced,
  between: Effect.Effect<unknown, SqlError, SqlClient.SqlClient> = Effect.void,
) =>
  Effect.gen(function* () {
    const gate = yield* FactoryAgentSendGate.FactoryAgentSendGate;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const before = yield* runsOf(command.threadId);
    const exit = yield* gate
      .guard(command)(Effect.andThen(between, orchestrator.dispatch(command)))
      .pipe(Effect.exit);
    const started = (yield* runsOf(command.threadId)) - before;
    assert.strictEqual(started, Exit.isSuccess(exit) ? 1 : 0, String(command.commandId));
    return Exit.isSuccess(exit) ? "started" : Cause.pretty(exit.cause);
  });

const questionStatus = (chat: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_projection_runtime_requests
      WHERE runtime_request_id = ${`question:${chat}`}`,
  ).pipe(Effect.map(([row]) => row?.status));

it.effect(
  "starts an unpriced turn only where it belongs: a person's chat, or the workflow engine's own",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* openBuild;
      const own: ReadonlyArray<Chat> = [
        { id: "ordinary" },
        { id: "ordinary-subagent", made: agentMade, parent: ["ordinary", "subagent"] },
        { id: "ordinary-fork", parent: ["ordinary", "fork"] },
        { id: "ordinary-spawned", made: agentMade, spawner: "ordinary" },
      ];
      const builds: ReadonlyArray<Chat> = [
        { id: "step-subagent", made: agentMade, parent: [STEP, "subagent"] },
        { id: "step-fork", parent: [STEP, "fork"] },
        { id: "step-spawned", made: agentMade, spawner: STEP },
        { id: "step-spawned-subagent", made: agentMade, parent: ["step-spawned", "subagent"] },
        { id: "step-fork-spawned", made: agentMade, spawner: "step-fork" },
        // A step's agent can fork a chat it can read; the fork names the chat, not the agent.
        { id: "agent-fork", made: agentMade, parent: ["ordinary", "fork"] },
        { id: "agent-fork-subagent", made: agentMade, parent: ["agent-fork", "subagent"] },
        { id: "agent-fork-of-its-fork", parent: ["agent-fork", "fork"] },
      ];
      // Where the record does not say who began the work, it counts as a build's.
      const unknown: ReadonlyArray<Chat> = [
        { id: "moved-here-or-started-from-outside", made: agentMade },
        { id: "imported-session", made: { createdBy: "system", creationSource: "server" } },
        { id: "workflow-below-a-chat", made: serverMade, workflow: "review", spawner: "ordinary" },
        { id: "workflow-fork", parent: ["workflow-chat", "fork"], workflow: "review" },
        {
          id: "workflow-subagent",
          made: agentMade,
          parent: ["workflow-chat", "subagent"],
          workflow: "review",
        },
        { id: "workflow-from-a-link", made: agentMade, workflow: "review" },
        { id: "team-request", made: serverMade, workflow: TEAM_REQUEST_WORKFLOW },
        { id: "workflow-by-name", made: serverMade, workflow: "review", unmarked: true },
        { id: "below-a-workflow", made: agentMade, spawner: "workflow-below-a-chat" },
        { id: "parent-missing", parent: ["deleted", "fork"] },
        { id: "spawner-missing", made: agentMade },
        { id: "two-origins", made: agentMade, parent: ["ordinary", "subagent"], spawner: STEP },
        {
          id: "two-origins-turned",
          made: agentMade,
          parent: [STEP, "subagent"],
          spawner: "ordinary",
        },
        {
          id: "two-own-origins",
          made: agentMade,
          parent: ["ordinary", "subagent"],
          spawner: "ordinary",
        },
        { id: "below-two-origins", made: agentMade, spawner: "two-own-origins" },
        { id: "loop-a", made: agentMade },
        { id: "loop-b", made: agentMade },
        { id: "someone-elses-request" },
        { id: "step-under-a-chat", made: agentMade, spawner: "ordinary" },
      ];
      yield* sql`INSERT INTO factory_thread_spawners (thread_id, spawner_thread_id)
        VALUES ('spawner-missing', 'deleted'), ('loop-a', 'loop-b'), ('loop-b', 'loop-a')`;
      yield* sql`INSERT INTO factory_thread_roles (thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at)
        VALUES ('someone-elses-request', 'builder', 'request', 'request', 'web/root', 'server', 0),
          ('step-under-a-chat', 'builder', 'request', 'request', 'server/root', 'server', 0)`;
      yield* openChat({ id: "workflow-chat", made: serverMade, workflow: "review" });
      yield* Effect.forEach([...own, ...builds, ...unknown], openChat);
      let last = "ordinary";
      for (let depth = 2; depth <= 65; depth++) {
        const id = `chain-${depth}`;
        yield* openChat({ id, made: agentMade, spawner: last });
        last = id;
      }

      const sends = {
        "agent's answer": (chat: string) => answerBy(chat, "agent"),
        "answer of unknown origin": (chat: string) => answerBy(chat, undefined),
        // The shape of an answer, sent as a message: the server's stamp is what counts.
        "message posing as an answer": (chat: string): Unpriced => ({
          ...message(ThreadId.make(chat), "posing", {
            createdBy: "user",
            creationSource: "server",
          }),
          messageId: MessageId.make(`async-answer:question:${chat}`),
        }),
        "an app's message with the engine's id": (chat: string) =>
          engineTurn(chat, "next", { createdBy: "user", creationSource: "server" }),
        "a tool's message with the engine's id": (chat: string) =>
          engineTurn(chat, "next", { createdBy: "agent", creationSource: "server" }),
        "a provider's message with the engine's id": (chat: string) =>
          engineTurn(chat, "provider", { createdBy: "system", creationSource: "provider" }),
        "the server's message without the engine's id": (chat: string) =>
          message(ThreadId.make(chat), "other", serverMade),
        "background wake": (chat: string) =>
          message(ThreadId.make(chat), "wake", { createdBy: "agent", creationSource: "provider" }),
        "pull-request watch or linked computer": (chat: string) =>
          message(ThreadId.make(chat), "result", { createdBy: "agent", creationSource: "server" }),
        "usage-limit resume": (chat: string): Unpriced => ({
          ...message(ThreadId.make(chat), "limit", {
            createdBy: "agent",
            creationSource: "server",
          }),
          usageLimitContinuationOfRunId: RunId.make(`run:${chat}`),
        }),
        "workflow engine's turn": (chat: string) => engineTurn(chat),
        // Last, so no refusal above rests on a turn already there; upstream drops a continuation
        // once a newer turn exists, so it goes before the answer.
        "restart continuation": (chat: string) => continuation(chat),
        "person's answer": (chat: string) => answerBy(chat, "user"),
        "own helper's result": (chat: string) => helperResult(chat),
        "own background command's result": commandResult,
      };
      const taken = (chat: string) =>
        Effect.gen(function* () {
          yield* askQuestion(chat);
          const started: Array<string> = [];
          for (const [kind, make] of Object.entries(sends)) {
            const outcome = yield* send(make(chat));
            if (outcome === "started") started.push(kind);
            else assert.include(outcome, BUILDER_UNMETERED_TURN, `${chat}: ${kind}`);
          }
          return started;
        });
      const persons = [
        "restart continuation",
        "person's answer",
        "own helper's result",
        "own background command's result",
      ];
      for (const chat of ["request", ...own.map(({ id }) => id), "chain-64"])
        assert.deepStrictEqual(yield* taken(chat), persons, chat);
      assert.deepStrictEqual(yield* taken("workflow-chat"), ["workflow engine's turn"]);
      for (const chat of [STEP, ...[...builds, ...unknown].map(({ id }) => id), "chain-65"])
        assert.deepStrictEqual(yield* taken(chat), [], chat);
    }).pipe(Effect.provide(bothGates)),
);

it.effect(
  "meets a pause that lands after the send gate's look, keeps the question, and works once lifted",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* openBuild;
      // Without an owner a person's answer asks for no switch.
      yield* sql`INSERT INTO factory_project_memberships (project_id, actor_id, role, updated_at_ms)
        VALUES ('project', 'owner', 'owner', 0)`;
      const collab = (column: string) => ({
        on: (chat: string) =>
          sql`INSERT INTO factory_collab_shared (project, request, ${sql(column)}) VALUES ('project', ${chat}, 1)`,
        off: sql`DELETE FROM factory_collab_shared`,
      });
      const builds = (scope: string) => ({
        on: () => sql`UPDATE factory_builds_switches SET enabled = 0 WHERE scope = ${scope}`,
        off: sql`UPDATE factory_builds_switches SET enabled = 1`,
      });
      // As while a server starts: the state is there but cannot be read.
      const unreadable = (table: string, column: string) => ({
        on: () => sql`ALTER TABLE ${sql(table)} RENAME COLUMN ${sql(column)} TO unread`,
        off: sql`ALTER TABLE ${sql(table)} RENAME COLUMN unread TO ${sql(column)}`,
      });
      const stop = {
        on: (chat: string) =>
          sql`INSERT INTO factory_steering_stop_holds (command_id, request_id, step_id, stopped_at, cursor_attempt_id, cursor_epoch, state)
            VALUES ('stop', ${chat}, 'step:chat', '0', 'attempt', 1, 'holding')`,
        off: sql`DELETE FROM factory_steering_stop_holds`,
      };
      const pauses = [
        ["This factory request was settled", collab("settled_through")],
        ["This factory request is deferred", collab("deferred_at_ms")],
        [FACTORY_FROZEN, { on: () => setDrain("freeze"), off: setDrain("open") }],
        ["Builds are not allowed on this server", builds("server")],
        ["Builds are switched off for this project", builds("project:project")],
        ["This step was stopped", stop],
        ["could not be checked", unreadable("factory_builds_switches", "enabled")],
        [BUILDER_UNMETERED_TURN, unreadable("factory_collab_shared", "settled_through")],
      ] as const;
      for (const [index, [reason, pause]] of pauses.entries()) {
        const chat = `paused-${index}`;
        yield* openChat({ id: chat });
        yield* askQuestion(chat);
        yield* sql`INSERT INTO factory_threads (thread_id, request_id, step_id, label)
          VALUES (${chat}, ${chat}, 'step:chat', 'chat')`;
        if (index === 0)
          yield* sql`INSERT INTO factory_steering_stops (command_id, payload_json, request_id, attempt_id, state, received_at)
            VALUES ('stop', '{}', ${chat}, 'attempt', 'delivered', '0')`;
        for (const command of [
          continuation(chat, "paused"),
          answerBy(chat, "user", "question", "paused"),
        ]) {
          assert.include(yield* send(command, pause.on(chat)), reason, command.type);
          yield* pause.off;
        }
        // The refused command itself stays refused; only a new one starts.
        assert.include(yield* send(continuation(chat, "paused")), "previously rejected", reason);
        assert.strictEqual(yield* questionStatus(chat), "pending", reason);
        assert.strictEqual(yield* send(continuation(chat)), "started", reason);
        assert.strictEqual(yield* send(answerBy(chat, "user")), "started", reason);
        assert.strictEqual(yield* questionStatus(chat), "resolved", reason);

        // The workflow engine repeats the same command, so neither a pause nor a failed read may
        // leave it refused.
        const step = `workflow-paused-${index}`;
        const request = "workflow:workflow-run";
        yield* openChat({ id: step, made: serverMade, workflow: "review" });
        yield* sql`INSERT INTO factory_threads (thread_id, request_id, step_id, label)
          VALUES (${step}, ${request}, 'step:chat', 'chat')`;
        yield* pause.on(request);
        assert.include(yield* send(engineTurn(step)), reason, "at the send gate");
        yield* pause.off;
        assert.include(
          yield* send(engineTurn(step), pause.on(request)),
          reason === BUILDER_UNMETERED_TURN ? CONTROLS_UNREADABLE : reason,
          "after it",
        );
        yield* pause.off;
        assert.strictEqual(yield* send(engineTurn(step)), "started", reason);
      }
      // A chat that is not the engine's own is no pause: that refusal is kept.
      yield* openChat({ id: "not-its-own", made: serverMade, workflow: "review" });
      const named = (workflow: string) => sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.workflowRun.workflow', ${workflow})
        WHERE thread_id = 'not-its-own'`;
      const refused = yield* send(engineTurn("not-its-own"), named(TEAM_REQUEST_WORKFLOW));
      assert.include(refused, BUILDER_UNMETERED_TURN);
      yield* named("review");
      assert.include(yield* send(engineTurn("not-its-own")), "previously rejected");
    }).pipe(Effect.provide(bothGates)),
);

it.effect(
  "continues a person's chat, and reports finished work to it, only when no build began that turn",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* openBuild;
      yield* openChat({ id: "helper" });
      yield* openChat({ id: "step-subagent", made: agentMade, parent: [STEP, "subagent"] });
      const byAgentOf = (senderThreadId?: string) => ({
        createdBy: "agent" as const,
        ...(senderThreadId === undefined ? {} : { senderThreadId }),
      });
      const starters: ReadonlyArray<
        readonly [string, NonNullable<Chat["startedBy"]>, "started" | "refused"]
      > = [
        ["person", { createdBy: "user" }, "started"],
        ["own-agent", byAgentOf("begun-by-own-agent"), "started"],
        ["other-chats-agent", byAgentOf("helper"), "started"],
        ["step", byAgentOf(STEP), "refused"],
        ["step-subagent", byAgentOf("step-subagent"), "refused"],
        // As from the command line, an outside client or a linked computer.
        ["unnamed-agent", byAgentOf(), "refused"],
        ["unknown-thread", byAgentOf("deleted"), "refused"],
        ["server", { createdBy: "system" }, "refused"],
        ["server-for-a-chat", { createdBy: "system", senderThreadId: "helper" }, "refused"],
        ["no-actor", byAgentOf("helper"), "refused"],
        ["persons-schedule", { createdBy: "user", scheduledTaskId: "nightly" }, "refused"],
        ["agents-schedule", { ...byAgentOf("helper"), scheduledTaskId: "nightly" }, "refused"],
        ["lost-message", { createdBy: "user" }, "refused"],
      ];
      for (const [name, startedBy, expected] of starters) {
        const id = `begun-by-${name}`;
        yield* openChat({ id, startedBy });
        if (name === "lost-message")
          yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${id}`;
        if (name === "no-actor")
          yield* sql`UPDATE orchestration_v2_projection_messages
            SET payload_json = json_remove(payload_json, '$.createdBy') WHERE thread_id = ${id}`;
        // A second restart cuts off the continuation, whose own message names no one.
        const threadId = ThreadId.make(id);
        const again = makeRun(threadId, RunId.make(`again:${id}`), now, {
          ordinal: 2,
          status: "cancelled",
          completedAt: now,
          restartContinuationOfRunId: RunId.make(`run:${id}`),
          ...helperFinished(id),
        });
        yield* sink.write({
          events: [
            messageUpdatedEvent(
              `again-asked:${id}`,
              makeMessage(threadId, again.userMessageId, now, {
                role: "user",
                createdBy: "agent",
                creationSource: "server",
              }),
            ),
            runEvent(`again:${id}`, "run.created", again),
          ],
        });
        const outcome = yield* send({
          ...continuation(id),
          restartContinuationOfRunId: again.id,
        } as Unpriced);
        if (expected === "started") assert.strictEqual(outcome, "started", name);
        else assert.include(outcome, BUILDER_UNMETERED_TURN, name);
        for (const result of [helperResult(id, again.id), commandResult(id)]) {
          const delivered = yield* send(result);
          const label = `${name}: ${result.commandId}`;
          if (expected === "started") assert.strictEqual(delivered, "started", label);
          else assert.include(delivered, BUILDER_UNMETERED_TURN, label);
        }
      }

      // A build's agent wrote to the chat later. A helper names its turn; a command does not.
      yield* openChat({ id: "both" });
      const both = ThreadId.make("both");
      const later = makeRun(both, RunId.make("later:both"), now, {
        ordinal: 2,
        status: "cancelled",
        completedAt: now,
        ...helperFinished("both"),
      });
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "later-asked:both",
            makeMessage(both, later.userMessageId, now, {
              role: "user",
              createdBy: "agent",
              senderThreadId: ThreadId.make(STEP),
            }),
          ),
          runEvent("later:both", "run.created", later),
        ],
      });
      assert.include(yield* send(helperResult("both", later.id)), BUILDER_UNMETERED_TURN);
      assert.include(yield* send(commandResult("both")), BUILDER_UNMETERED_TURN);
      assert.include(yield* send(helperResult("both", "run:elsewhere")), BUILDER_UNMETERED_TURN);
      assert.strictEqual(yield* send(helperResult("both")), "started");
    }).pipe(Effect.provide(bothGates)),
);

// Each start offers an undelivered result again, and the server no longer knows it was refused.
it.effect("refuses a build's helper result once for each start of the server", () => {
  const logged: Array<string> = [];
  return Effect.gen(function* () {
    const database = Layer.succeedContext(yield* Layer.build(Sqlite.layerMemory));
    const serve = <A, E>(
      use: Effect.Effect<
        A,
        E,
        Orchestrator.OrchestratorV2 | EventSink.EventSinkV2 | SqlClient.SqlClient
      >,
    ) =>
      use.pipe(
        Effect.provide(
          Layer.fresh(
            ProviderReplayHarness.layerWithRegistry(
              { name: "refused-result" },
              ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
              { databaseLayer: database, runEffectWorker: false },
            ),
          ).pipe(Layer.provideMerge(database)),
        ),
        Effect.scoped,
      );
    yield* serve(
      Effect.gen(function* () {
        yield* openBuild;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(STEP);
        const providerThread = makeProviderThread(threadId, ProviderThreadId.make("native"), now);
        const run = makeRun(threadId, RunId.make("delegated"), now, {
          ordinal: 2,
          providerThreadId: providerThread.id,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: {
              generation: 1,
              messageId: MessageId.make("result"),
              taskIds: [NodeId.make("task")],
            },
          },
        });
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            providerThreadUpdatedEvent("native", providerThread),
            runEvent("delegated", "run.created", run),
          ],
        });
      }),
    );
    for (const start of ["first", "second"]) {
      logged.length = 0;
      yield* serve(
        Effect.gen(function* () {
          yield* (yield* Orchestrator.OrchestratorV2).recoverDelegatedTasks;
          yield* TestClock.adjust("10 minutes");
        }),
      );
      assert.deepEqual(
        logged.filter((line) => line.startsWith("orchestration-v2.provider-continuation")),
        ["orchestration-v2.provider-continuation.delegated-completion-refused"],
        start,
      );
    }
  }).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ T3CODE_FACTORY: true }),
    ),
    Effect.provide(
      Logger.layer([
        Logger.make(({ message }) => {
          logged.push(String(Array.isArray(message) ? message[0] : message));
        }),
      ]),
    ),
  );
});

it.effect(
  "takes a person's messages in their own chat without the Build switch while nobody owns the project",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const clients = yield* FactoryStockSendGate.FactoryStockSendGate;
      yield* openBuild;
      yield* sql`DELETE FROM factory_builds_switches`;
      const NOT_ALLOWED = "Builds are not allowed on this server";
      const session = {
        sessionId: AuthSessionId.make("session"),
        subject: "desktop",
        scopes: [AuthOrchestrationOperateScope],
      };
      /** As the app sends it: the client gate, then the server's stamp and the orchestrator. */
      const type = (chat: string, key = "typed") =>
        Effect.gen(function* () {
          const command = message(ThreadId.make(chat), key, {
            createdBy: "user",
            creationSource: "web",
          });
          const exit = yield* clients
            .guard(
              command,
              session,
            )(orchestrator.dispatch(command))
            .pipe(Effect.exit);
          return Exit.isSuccess(exit) ? "started" : Cause.pretty(exit.cause);
        });
      const own: ReadonlyArray<Chat> = [
        { id: "ordinary" },
        { id: "ordinary-fork", parent: ["ordinary", "fork"] },
        { id: "ordinary-spawned", made: agentMade, spawner: "ordinary" },
      ];
      const others: ReadonlyArray<Chat> = [
        { id: "step-fork", parent: [STEP, "fork"] },
        { id: "step-spawned", made: agentMade, spawner: STEP },
        { id: "agent-fork", made: agentMade, parent: ["ordinary", "fork"] },
        { id: "imported-session", made: serverMade },
        { id: "workflow-chat", made: serverMade, workflow: "review" },
        { id: "team-request", made: serverMade, workflow: TEAM_REQUEST_WORKFLOW },
      ];
      yield* Effect.forEach([...own, ...others], openChat);
      for (const { id } of others) assert.include(yield* type(id), NOT_ALLOWED, id);
      assert.include(yield* type(STEP), "has ended");
      for (const { id } of own) assert.strictEqual(yield* type(id), "started", id);

      // Every other hold still refuses, and the same message goes through once it is lifted.
      const owner = (projectId: string) =>
        sql`INSERT INTO factory_project_memberships (project_id, actor_id, role, updated_at_ms)
          VALUES (${projectId}, 'person', 'owner', 1)`;
      const nobody = sql`DELETE FROM factory_project_memberships`;
      const settled = (column: string, chat: string) =>
        sql`INSERT INTO factory_collab_shared (project, request, ${sql(column)}) VALUES ('project', ${chat}, 1)`;
      const rename = (from: string, to: string) =>
        sql`ALTER TABLE factory_project_memberships RENAME COLUMN ${sql(from)} TO ${sql(to)}`;
      const holds: ReadonlyArray<
        readonly [
          string,
          string,
          (chat: string) => Effect.Effect<unknown, SqlError, SqlClient.SqlClient>,
          Effect.Effect<unknown, SqlError, SqlClient.SqlClient>,
        ]
      > = [
        ["frozen", FACTORY_FROZEN, () => setDrain("freeze"), setDrain("drain")],
        [
          "settled",
          "was settled",
          (chat) => settled("settled_through", chat),
          sql`DELETE FROM factory_collab_shared`,
        ],
        [
          "deferred",
          "is deferred",
          (chat) => settled("deferred_at_ms", chat),
          sql`DELETE FROM factory_collab_shared`,
        ],
        [
          "stopped",
          "This step was stopped",
          (chat) =>
            Effect.all([
              sql`INSERT INTO factory_threads (thread_id, request_id, step_id, label)
                VALUES (${chat}, ${chat}, 'step:chat', 'chat')`,
              sql`INSERT INTO factory_steering_stops (command_id, payload_json, request_id, attempt_id, state, received_at)
                VALUES ('stop', '{}', ${chat}, 'attempt', 'delivered', '0')`,
              sql`INSERT INTO factory_steering_stop_holds (command_id, request_id, step_id, stopped_at, cursor_attempt_id, cursor_epoch, state)
                VALUES ('stop', ${chat}, 'step:chat', '0', 'attempt', 1, 'holding')`,
            ]),
          sql`DELETE FROM factory_steering_stop_holds`,
        ],
        // A project that gets an owner follows their switch from the next message on.
        ["owned", NOT_ALLOWED, () => owner(project), nobody],
        [
          "owner-unread",
          CONTROLS_UNREADABLE,
          () => rename("role", "unread"),
          rename("unread", "role"),
        ],
        [
          "project-unknown",
          NOT_ALLOWED,
          () => sql`UPDATE orchestration_v2_projection_threads
            SET payload_json = json_remove(payload_json, '$.projectId') WHERE thread_id = 'project-unknown'`,
          sql`UPDATE orchestration_v2_projection_threads
            SET payload_json = json_set(payload_json, '$.projectId', ${project}) WHERE thread_id = 'project-unknown'`,
        ],
      ];
      for (const [id] of holds) yield* openChat({ id });
      yield* owner("another-project");
      for (const [id, reason, hold, lift] of holds) {
        yield* hold(id);
        assert.include(yield* type(id), reason, id);
        yield* lift;
        assert.strictEqual(yield* type(id), "started", id);
      }

      yield* setDrain("open");
      // The first message asks for no switch either, so one set to off changes nothing.
      const pinnedOff = ConfigProvider.fromUnknown({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" });
      yield* openChat({ id: "pinned-off" });
      assert.strictEqual(
        yield* type("pinned-off").pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, pinnedOff),
        ),
        "started",
      );

      // A restart goes on with the person's own turn.
      yield* openChat({ id: "restarted" });
      yield* owner(project);
      assert.include(yield* send(continuation("restarted", "owned")), NOT_ALLOWED);
      yield* nobody;
      assert.strictEqual(yield* send(continuation("restarted")), "started");

      // An answer is typed too; nobody typed the others, so they meet what they met before.
      yield* openChat({ id: "asked" });
      yield* askQuestion("asked");
      assert.include(yield* send(answerBy("asked", "agent")), BUILDER_UNMETERED_TURN);
      yield* owner(project);
      assert.include(yield* send(answerBy("asked", "user", "question", "owned")), NOT_ALLOWED);
      yield* nobody;
      assert.strictEqual(yield* send(answerBy("asked", "user")), "started");
      yield* openChat({ id: "untyped", made: serverMade, workflow: "review" });
      assert.include(yield* send(engineTurn("untyped")), NOT_ALLOWED);

      // Trying a failed start again sends the run's own message, whoever wrote it.
      const retry = (chat: string) =>
        clients
          .guard(
            {
              type: "prepared-run.retry",
              commandId: CommandId.make(`retry:${chat}`),
              threadId: chat,
              runId: `run:${chat}`,
            } as never,
            session,
          )(Effect.void)
          .pipe(Effect.exit, Effect.map(Exit.isSuccess));
      yield* openChat({ id: "retried" });
      yield* openChat({
        id: "retried-schedule",
        startedBy: { createdBy: "user", scheduledTaskId: "nightly" },
      });
      yield* openChat({
        id: "retried-agent",
        startedBy: { createdBy: "agent", senderThreadId: "ordinary" },
      });
      assert.isTrue(yield* retry("retried"));
      assert.isFalse(yield* retry("retried-agent"));
      assert.isFalse(yield* retry("retried-schedule"));
    }).pipe(
      Effect.provide(
        FactoryStockSendGate.layer.pipe(
          Layer.provide(SteeringIdentity.layer),
          Layer.provideMerge(bothGates),
        ),
      ),
    ),
);

// A schedule's next fresh run passes the holds that a provider failure or an older message leaves
// on the queue. It must still meet Factory's own.
it.effect.each(
  (["a provider failure", "a held queue and a restart"] as const).flatMap((path) =>
    (
      [
        ["open", "starting", undefined],
        ["frozen", "queued", "frozen"],
        ["builds off", "queued", "builds_off"],
        ["builds off where nobody owns the project", "starting", undefined],
      ] as const
    ).map((state) => [path, ...state] as const),
  ),
)("after %s, with Factory %s, leaves a schedule's next run %s", ([path, factory, status, reason]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("nightly-chat");
    const runs = Effect.map(store.getThreadRecords(threadId, ["runs"]), ({ runs }) => runs);
    const runOf = (key: string) =>
      Effect.map(runs, (all) => all.find((run) => run.userMessageId.endsWith(`:${key}`))!);
    const typed = { createdBy: "user", creationSource: "web" } as const;
    const occurrence = (key: string): MessageDispatch => ({
      ...message(threadId, key, typed),
      dispatchMode: { type: "queue_after_active" },
      scheduledTaskId: ScheduledTaskId.make("nightly"),
      freshContext: true,
    });
    yield* openBuild;
    yield* openChat({ id: threadId });
    yield* orchestrator.dispatch(occurrence("first"));
    const first = yield* runOf("first");
    if (path === "a held queue and a restart") {
      yield* orchestrator.dispatch({
        ...message(threadId, "typed", typed),
        dispatchMode: { type: "queue_after_active" },
      });
      yield* sink.write({
        events: [runEvent("held", "run.updated", { ...(yield* runOf("typed")), queueHeld: true })],
      });
    }
    yield* orchestrator.dispatch(occurrence("next"));
    assert.isUndefined((yield* runOf("next")).queueHeld);

    if (factory === "frozen") yield* setDrain("freeze");
    if (factory.startsWith("builds off"))
      yield* sql`UPDATE factory_builds_switches SET enabled = 0 WHERE scope = 'project:project'`;
    if (factory === "builds off")
      yield* sql`INSERT INTO factory_project_memberships (project_id, actor_id, role, updated_at_ms)
        VALUES ('project', 'person', 'owner', 1)`;

    const now = yield* DateTime.now;
    if (path === "a provider failure") {
      yield* sink.write({
        events: [
          turnItemUpdatedEvent("failure", {
            id: TurnItemId.make("failure"),
            threadId,
            runId: first.id,
            nodeId: first.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 99,
            type: "error",
            status: "failed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            failure: {
              class: "provider_error",
              message: "Overloaded",
              code: null,
              retryable: null,
            },
          }),
          runEvent("ended", "run.updated", { ...first, status: "failed", completedAt: now }),
        ],
      });
      // Looks at the queue as the end of the failed run does.
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("look"),
        threadId,
        host: "github.com",
        repository: "t3tools/t3code",
        number: 9,
        watching: false,
      });
    } else {
      yield* sink.write({
        events: [
          runEvent("ended", "run.updated", { ...first, status: "completed", completedAt: now }),
        ],
      });
      yield* orchestrator.resumeQueuedRuns;
    }
    const next = yield* runOf("next");
    assert.deepEqual([next.status, next.queueHeldReason], [status, reason]);
  }).pipe(Effect.provide(bothGates)),
);

it.effect(
  "asks again for a message that waited, whoever sent it: every hold but a drain pauses it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const clients = yield* FactoryStockSendGate.FactoryStockSendGate;
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* openBuild;
      const session = {
        sessionId: AuthSessionId.make("session"),
        subject: "desktop",
        scopes: [AuthOrchestrationOperateScope],
      };
      const lastRun = (chat: string) =>
        Effect.map(store.getThreadRecords(ThreadId.make(chat), ["runs"]), ({ runs }) =>
          runs.toSorted((left, right) => left.ordinal - right.ordinal).at(-1)!,
        );
      const waiting = (chat: string, from: Partial<MessageDispatch>): MessageDispatch => ({
        ...message(ThreadId.make(chat), "waiting", agentMade),
        dispatchMode: { type: "queue_after_active" },
        ...from,
      });
      const step = { made: serverMade, workflow: "review" };
      const outside = { ...step, stock: true };
      // Each answers why the message waits under it, and takes the hold away again.
      type Hold = readonly [
        reason: string | null,
        begin: (chat: string) => Effect.Effect<unknown, SqlError, SqlClient.SqlClient>,
        end: Effect.Effect<unknown, SqlError, SqlClient.SqlClient>,
      ];
      const holds = {
        freeze: ["frozen", () => setDrain("freeze"), setDrain("open")],
        drain: [null, () => setDrain("drain"), setDrain("open")],
        unreadable: ["unchecked", () => loseControls, restoreControls],
        stopped: ["no reason", stopStep, releaseSteps],
        settled: ["settled", (chat) => pauseRequest(chat, "settled_through"), reopenRequests],
        deferred: ["deferred", (chat) => pauseRequest(chat, "deferred_at_ms"), reopenRequests],
        "builds off": ["builds_off", () => switchBuilds(0), switchBuilds(1)],
      } satisfies Record<string, Hold>;
      const senders: Record<string, readonly [Partial<Chat>, (chat: string) => Unpriced]> = {
        answer: [{}, (chat) => answerBy(chat, "user")],
        engine: [
          step,
          (chat) => ({
            ...waiting(chat, serverMade),
            messageId: MessageId.make(`${WORKFLOW_TURN_ID}${chat}`),
          }),
        ],
        agent: [{}, (chat) => waiting(chat, { senderThreadId: ThreadId.make(chat) })],
        schedule: [
          {},
          (chat) =>
            waiting(chat, {
              createdBy: "user",
              creationSource: "web",
              scheduledTaskId: ScheduledTaskId.make("nightly"),
            }),
        ],
        result: [{}, (chat) => waiting(chat, helperResult(chat))],
        // Opened under a drain, where only a freeze holds, and what nobody typed.
        "engine-outside": [
          outside,
          (chat) => ({
            ...waiting(chat, serverMade),
            messageId: MessageId.make(`${WORKFLOW_TURN_ID}${chat}`),
          }),
        ],
        "finished-outside": [
          outside,
          (chat) =>
            waiting(chat, {
              createdBy: "agent",
              creationSource: "server",
              notification: {
                source: { kind: "delegated_task", taskIds: [] },
                outcome: "completed",
                summary: "Done",
              },
            }),
        ],
        "agent-outside": [{ stock: true }, (chat) => waiting(chat, {})],
        // It keeps the step's root, but is a chat of its own.
        "fork-outside": [
          { stock: true, parent: ["engine-outside-freeze", "fork"] },
          (chat) => waiting(chat, { createdBy: "user", creationSource: "web" }),
        ],
        priced: [{}, (chat) => waiting(chat, { ...serverMade, messageId: MessageId.make(STEP) })],
      };
      for (const [sender, [chatOf, make]] of Object.entries(senders))
        for (const [mode, [reason, begin, end]] of Object.entries<Hold>(holds)) {
          // The other holds are a request's, so two senders in a Factory chat stand for all.
          if (
            !["freeze", "drain", "unreadable"].includes(mode) &&
            !["agent", "result"].includes(sender)
          )
            continue;
          // A build has one chat a step, and Factory prices its turns there alone.
          if (sender === "priced" && mode !== "freeze") continue;
          const chat = sender === "priced" ? STEP : `${sender}-${mode}`;
          const threadId = ThreadId.make(chat);
          const pauses = reason !== null && !["fork-outside", "priced"].includes(sender);
          if (sender !== "priced") yield* openChat({ id: chat, ...chatOf, workflowRun: chat });
          yield* orchestrator.dispatch(
            message(threadId, "first", { createdBy: "user", creationSource: "web" }),
          );
          const first = yield* lastRun(chat);
          yield* askQuestion(chat);
          // Factory holds its own priced turns itself, and no person could resume one.
          if (sender === "priced")
            yield* sql`UPDATE factory_dispatch_outbox
              SET thread_id = NULL, turn_id = NULL, status = 'reserved'`;
          yield* orchestrator.dispatch(make(chat));
          const queued = yield* lastRun(chat);
          assert.strictEqual(queued.status, "queued", chat);
          if (sender === "priced")
            yield* sql`UPDATE factory_dispatch_outbox
              SET thread_id = ${chat}, turn_id = ${queued.id}, status = 'dispatched'`;
          yield* begin(chat);

          // Joining the running turn is judged the same way. It has not begun, so the message is
          // marked to join it.
          const joined = yield* orchestrator
            .dispatch({
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make(`join:${chat}`),
              threadId,
              queuedRunId: queued.id,
              targetRunId: first.id,
            })
            .pipe(Effect.exit);
          // An automatic message never joins, and says so itself.
          if (sender !== "finished-outside" && sender !== "result")
            assert.deepEqual(
              [
                (yield* lastRun(chat)).steerWhenReadyRunId,
                Exit.isFailure(joined)
                  ? Cause.pretty(joined.cause).includes(QUEUED_BY_FACTORY)
                  : "",
              ],
              pauses ? [undefined, true] : [first.id, ""],
              chat,
            );

          const state = Effect.map(lastRun(chat), (run) => [
            run.id,
            run.status,
            run.queueHeld === true ? (run.queueHeldReason ?? "no reason") : "not held",
          ]);
          const resume = (key: string) => {
            const command = {
              type: "queue.resume" as const,
              commandId: CommandId.make(`resume:${chat}:${key}`),
              threadId,
            };
            return clients
              .guard(
                command,
                session,
              )(orchestrator.dispatch(command))
              .pipe(Effect.exit, Effect.map(Exit.isSuccess));
          };
          yield* sink.write({
            events: [
              runEvent(`ended:${chat}`, "run.updated", {
                ...first,
                status: "completed",
                completedAt: first.requestedAt,
              }),
            ],
          });
          yield* orchestrator.resumeQueuedRuns;
          const held = [queued.id, "queued", reason];
          const started = [queued.id, "starting", "not held"];
          assert.deepEqual(yield* state, pauses ? held : started, chat);
          if (pauses) {
            // Nothing refuses Resume in a chat outside Factory, but it pauses again.
            assert.strictEqual(yield* resume("held"), chatOf.stock === true, chat);
            assert.deepEqual(yield* state, held, chat);
            yield* end;
            assert.deepEqual(yield* state, held, chat);
            assert.isTrue(yield* resume("over"), chat);
            assert.deepEqual(yield* state, started, chat);
          }
          yield* end;
        }

      // Only Factory starts another turn in a build's own chat, so nobody resumes a queue there.
      yield* sql`INSERT INTO factory_thread_roles (thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at)
        VALUES ('build-step', 'builder', 'request', 'request', 'server/root', 'server', 0)`;
      yield* openChat({ id: "build-step", made: serverMade });
      const id = ThreadId.make("build-step");
      const typed = { createdBy: "user", creationSource: "web" } as const;
      yield* orchestrator.dispatch(message(id, "first", typed));
      yield* orchestrator.dispatch(waiting(id, typed));
      const held = yield* lastRun(id);
      const { runs } = yield* store.getThreadRecords(id, ["runs"]);
      yield* sink.write({
        events: runs
          .filter((run) => run.status !== "cancelled")
          .map((run) =>
            runEvent(`held:${run.id}`, "run.updated", {
              ...run,
              ...(run.id === held.id
                ? { queueHeld: true }
                : { status: "completed" as const, completedAt: run.requestedAt }),
            }),
          ),
      });
      const refused = yield* clients
        .guard(
          { type: "queue.resume", commandId: CommandId.make("resume:step"), threadId: id } as never,
          session,
        )(Effect.void)
        .pipe(Effect.exit);
      assert.include(
        Exit.isFailure(refused) ? Cause.pretty(refused.cause) : "resumed",
        FactoryStockSendGate.STOCK_SEND_REFUSED,
      );
    }).pipe(
      Effect.provide(
        FactoryStockSendGate.layer.pipe(
          Layer.provide(SteeringIdentity.layer),
          Layer.provideMerge(bothGates),
        ),
      ),
    ),
);

// A restart sends an agent's or a schedule's message again when no provider had taken it.
it.effect.each([
  "open",
  "drain",
  "freeze",
  "unreadable",
  "stopped",
  "settled",
  "deferred",
  "builds off",
] as const)(
  "after a restart with Factory %s, holds an unsent message as every other sender's",
  (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      yield* openBuild;
      const person = { createdBy: "user", creationSource: "web" } as const;
      const linked = { made: agentMade, workflow: "review" } as const;
      const scheduled = { ...person, scheduledTaskId: ScheduledTaskId.make("nightly") };
      const chats: Record<string, readonly [Partial<Chat>, Partial<MessageDispatch>]> = {
        agent: [{}, agentMade],
        schedule: [{}, scheduled],
        person: [{}, person],
        "outside-factory": [{ stock: true }, agentMade],
        linked: [linked, agentMade],
        "linked-team": [{ ...linked, workflow: TEAM_REQUEST_WORKFLOW }, agentMade],
        "linked-subagent": [{ made: agentMade, parent: ["linked", "subagent"] }, agentMade],
        "linked-under-a-drain": [{ ...linked, stock: true }, agentMade],
        "linked-without-its-root": [linked, agentMade],
        // A fork is a chat of its own, though it keeps the step's root.
        "linked-fork": [{ made: agentMade, parent: ["linked", "fork"] }, agentMade],
        "before-factory": [{}, agentMade],
        "build-subagent": [{ made: agentMade, parent: [STEP, "subagent"] }, agentMade],
      };
      for (const [id, [chat, from]] of Object.entries(chats)) {
        // Only the first message of all is a person's to send again.
        if (id === "person") yield* createThread(ThreadId.make(id), true);
        else yield* openChat({ id, ...chat });
        yield* orchestrator.dispatch({
          ...message(ThreadId.make(id), "unsent", agentMade),
          ...from,
        });
      }
      yield* sql`DROP TRIGGER factory_thread_roles_no_delete`;
      yield* sql`DELETE FROM factory_thread_roles WHERE thread_id = 'before-factory'`;
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.lineage.rootThreadId', 'gone')
        WHERE thread_id = 'linked-without-its-root'`;
      // Stopped as planned while Factory was open; the hold comes while the server is down.
      yield* recovery.prepareForShutdown;
      yield* recovery.reconcile("shutdown");
      if (mode === "unreadable") yield* loseControls;
      else if (mode === "builds off") yield* switchBuilds(0);
      else if (mode === "stopped")
        yield* Effect.forEach(["agent", "schedule", "linked", "linked-team"], stopStep);
      else if (mode === "settled" || mode === "deferred")
        for (const request of ["agent", "schedule", "workflow:workflow-run"])
          yield* pauseRequest(request, mode === "settled" ? "settled_through" : "deferred_at_ms");
      else yield* setDrain(mode);
      yield* recovery.recover;

      const after = (id: string) =>
        Effect.gen(function* () {
          const { runs, turnItems } = yield* store.getThreadRecords(ThreadId.make(id), [
            "runs",
            "turnItems",
          ]);
          const run = runs.toSorted((left, right) => left.ordinal - right.ordinal).at(-1)!;
          const resends = yield* outbox.listByCommandId(
            CommandId.make(`command:restart-resend:${run.id}`),
          );
          const sent = resends.filter(({ status }) => status === "pending").length;
          // The computer that started the step reads the reason by this id.
          const noticeId = IdAllocator.derive.runSignalTurnItem({
            runId: run.id,
            signal: "server-recovery",
          });
          const notice = turnItems.find((item) => item.id === noticeId);
          return run.status === "queued"
            ? `waits: ${run.queueHeld === true ? (run.queueHeldReason ?? "no reason") : "not held"}`
            : run.status === "cancelled"
              ? `ends: ${notice?.type === "system_notice" ? notice.message : ""}`
              : `sent ${sent}`;
        });
      const result = Object.fromEntries(
        yield* Effect.forEach(Object.keys(chats), (id) =>
          Effect.map(after(id), (state) => [id, state] as const),
        ),
      );
      const [waits, ends] = {
        open: ["sent 1", "sent 1"],
        drain: ["sent 1", "sent 1"],
        freeze: [
          "waits: frozen",
          "ends: Not sent again after a restart, because Factory was frozen.",
        ],
        unreadable: [
          "waits: unchecked",
          "ends: Not sent again after a restart, because Factory's settings couldn't be checked.",
        ],
        "builds off": [
          "waits: builds_off",
          "ends: Not sent again after a restart, because builds were off.",
        ],
        stopped: [
          "waits: no reason",
          "ends: Not sent again after a restart, because someone had stopped this step.",
        ],
        settled: [
          "waits: settled",
          "ends: Not sent again after a restart, because its request was settled.",
        ],
        deferred: [
          "waits: deferred",
          "ends: Not sent again after a restart, because its request was deferred.",
        ],
      }[mode] as [string, string];
      const [outside, outsideWaits] =
        mode === "freeze" || mode === "unreadable" ? [ends, waits] : ["sent 1", "sent 1"];
      assert.deepEqual(result, {
        agent: waits,
        schedule: waits,
        // A planned restart sends a person's own first message, also under a freeze.
        person: "sent 1",
        "outside-factory": outsideWaits,
        linked: ends,
        "linked-team": ends,
        // A Stop holds the step it was made on.
        "linked-subagent": mode === "stopped" ? "sent 1" : ends,
        // Only a freeze holds a chat or a step outside Factory.
        "linked-under-a-drain": outside,
        "linked-without-its-root": mode === "stopped" ? "sent 1" : ends,
        "linked-fork": ["stopped", "settled", "deferred"].includes(mode) ? "sent 1" : waits,
        "before-factory": outsideWaits,
        "build-subagent": "sent 1",
      });
      if (mode !== "freeze") return;

      // The end of the freeze and another restart start nothing; Resume sends it once.
      yield* setDrain("open");
      yield* recovery.recover;
      yield* orchestrator.resumeQueuedRuns;
      assert.strictEqual(yield* after("agent"), "waits: frozen");
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume:agent"),
        threadId: ThreadId.make("agent"),
      });
      const { runs } = yield* store.getThreadRecords(ThreadId.make("agent"), ["runs"]);
      assert.deepEqual(
        runs.map((run) => run.status),
        ["cancelled", "starting"],
      );
    }).pipe(Effect.provide(bothGates)),
);

it.effect(
  "goes on with a step's turn outside Factory after a restart, but not under a freeze",
  () =>
    Effect.gen(function* () {
      yield* openBuild;
      yield* openChat({ id: "step", made: agentMade, workflow: "review", stock: true });
      yield* openChat({ id: "chat", stock: true });
      yield* setDrain("freeze");
      assert.include(yield* send(continuation("step", "frozen")), FACTORY_FROZEN);
      assert.strictEqual(yield* send(continuation("chat")), "started");
      yield* setDrain("drain");
      assert.strictEqual(yield* send(continuation("step", "drain")), "started");
    }).pipe(Effect.provide(bothGates)),
);

it.effect("starts one turn when two answers to a question arrive at once", () =>
  Effect.gen(function* () {
    yield* openBuild;
    yield* openChat({ id: "asked" });
    yield* askQuestion("asked");
    const gate = yield* FactoryAgentSendGate.FactoryAgentSendGate;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const before = yield* runsOf(ThreadId.make("asked"));
    const exits = yield* Effect.forEach(
      ["one", "two"],
      (device) => {
        const command = answerBy("asked", "user", "question", device);
        return gate.guard(command)(orchestrator.dispatch(command)).pipe(Effect.exit);
      },
      { concurrency: "unbounded" },
    );
    assert.strictEqual(exits.filter(Exit.isSuccess).length, 1);
    assert.strictEqual((yield* runsOf(ThreadId.make("asked"))) - before, 1);
  }).pipe(Effect.provide(bothGates)),
);

it.effect(
  "reads a chat's origin and a run's starter by key, since every such send waits for it",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The walks themselves are a few rows; every table is searched by its index.
      const unindexed = (detail: string) => /^SCAN (?!(?:up|chain)\b)|AUTOMATIC/.test(detail);
      const lineage = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN ${lineageQuery(sql, "chat")}`;
      const starter = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN ${runStarterQuery(sql, "chat", "run")}`;
      const work = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN ${workStartersQuery(sql, "chat", "run")}`;
      const everyWork = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN ${workStartersQuery(sql, "chat", null)}`;
      for (const [plan, searches] of [
        [lineage, 7],
        [starter, 3],
        [work, 5],
        [everyWork, 5],
      ] as const) {
        const steps = plan.map(({ detail }) => detail);
        assert.deepStrictEqual(steps.filter(unindexed), [], steps.join("\n"));
        assert.isAtLeast(steps.filter((detail) => detail.startsWith("SEARCH")).length, searches);
      }
    }).pipe(Effect.provide(bothGates)),
);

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
