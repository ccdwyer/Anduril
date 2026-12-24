import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as FactoryAgentSendGate from "./FactoryAgentSendGate.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for record controls"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "agent-secret-answer" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const layerWithGate = Layer.mergeAll(
  layerTest,
  FactoryAgentSendGate.layer.pipe(
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FactoryCoordinator.layer),
    Layer.provide(layerDatabase),
    Layer.provide(
      Layer.succeed(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ T3CODE_FACTORY: true }),
      ),
    ),
  ),
);

const projectId = ProjectId.make("project:agent-secret-answer");
const threadId = ThreadId.make("thread:agent-secret-answer");
const sessionId = ProviderSessionId.make("session:agent-secret-answer");
const providerThreadId = ProviderThreadId.make("provider-thread:agent-secret-answer");
const runId = RunId.make("run:agent-secret-answer");
const firstAttemptId = RunAttemptId.make("attempt:agent-secret-answer:1");
const originalRoot = NodeId.make("node:agent-secret-answer:original");
const originalTurnId = ProviderTurnId.make("provider-turn:agent-secret-answer:original");
const messageId = MessageId.make("message:agent-secret-answer");
const cardId = TurnItemId.make("turn-item:secret-request:agent-secret-answer");
const now = DateTime.makeUnsafe("2026-11-11T20:00:00.000Z");

/** The thread's own agent, calling through MCP. */
const agentScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "test",
  thread: { threadId, providerSessionId: "session", providerInstanceId: instanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** A thread with a running run whose first attempt reached the provider. */
const runningThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-agent-secret-answer"),
    threadId,
    projectId,
    title: "Agent secret answer",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* projections.apply({
    id: EventId.make("agent-secret-answer:session"),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: {
      id: sessionId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("agent-secret-answer:provider-thread"),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      providerSessionId: sessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver: adapter.driver, nativeId: "native-thread", strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* projections.apply({
    id: EventId.make("agent-secret-answer:run"),
    type: "run.created",
    threadId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: messageId,
      rootNodeId: originalRoot,
      activeAttemptId: firstAttemptId,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("agent-secret-answer:attempt-1"),
    type: "run-attempt.created",
    threadId,
    occurredAt: now,
    payload: {
      id: firstAttemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: originalRoot,
      providerInstanceId: instanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });

  yield* projections.apply({
    id: EventId.make("agent-secret-answer:turn"),
    type: "provider-turn.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: originalTurnId,
      providerThreadId,
      nodeId: originalRoot,
      runAttemptId: firstAttemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });
  return { orchestrator, projections };
});

/**
 * Fable 16:25: an agent's runtime answer cannot reach a secret card. A card is a turn item
 * recorded by its own command, not a runtime request, so the answer path never finds it.
 */
it.effect("an agent cannot answer a secret card through the runtime-request path", () =>
  Effect.gen(function* () {
    const { orchestrator, projections } = yield* runningThread;
    yield* orchestrator.dispatch({
      type: "secret_request.record",
      commandId: CommandId.make("agent-secret-answer:open"),
      threadId,
      runId,
      nodeId: originalRoot,
      turnItemId: cardId,
      label: "Booking details",
      reason: "To check the passenger in.",
      secretStatus: "pending" as const,
    });
    for (const answer of [{ decision: "accept" as const }, { answers: { value: "fabricated" } }]) {
      const error = yield* Effect.flip(
        orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`agent-secret-answer:${Object.keys(answer)[0]}`),
          threadId,
          requestId: RuntimeRequestId.make(cardId),
          ...answer,
        }),
      );
      assert.include(String(error.cause), `Runtime request ${cardId} was not found.`);
    }
    const card = yield* projections
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.map((records) => records.turnItems.find((item) => item.id === cardId)));
    assert.equal(card?.type === "secret_request" ? card.secretStatus : undefined, "pending");
  }).pipe(Effect.provide(layerTest)),
);

/**
 * Fable 16:25: an outbound effect leaves only through the dispatcher's claim, which never reads
 * runtime answers, so an approval through the gate and the real handler leaves it untouched.
 */
it.effect("an agent's approval neither claims nor releases an outbound effect", () =>
  Effect.gen(function* () {
    const { orchestrator, projections } = yield* runningThread;
    const sql = yield* SqlClient.SqlClient;
    for (const [key, state, claim] of [
      ["effect:waiting", "pending", 0],
      ["effect:claimed", "claimed", 1],
    ] as const) {
      yield* sql`
        INSERT INTO factory_steering_effects (
          effect_key, effect_type, request_id, step_id, attempt_id, intent_revision, fence_json,
          payload_json, state, claim, claimed_at
        ) VALUES (
          ${key}, 'pr.open', ${threadId}, 'step', 'attempt', 0, '{}', '{}', ${state}, ${claim},
          '2026-12-06T00:00:00.000Z'
        )
      `;
    }
    const requestId = RuntimeRequestId.make("permission:agent-approval");
    yield* projections.apply({
      id: EventId.make("agent-approval:request"),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: requestId,
        nodeId: originalRoot,
        providerTurnId: originalTurnId,
        nativeRequestRef: null,
        kind: "command",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: sessionId, supportsFeedback: false },
        createdAt: now,
        resolvedAt: null,
      },
    });
    const effects = sql`SELECT * FROM factory_steering_effects ORDER BY effect_key`;
    const before = yield* effects;
    const approval = {
      type: "runtime-request.respond" as const,
      commandId: CommandId.make("agent-approval:accept"),
      threadId,
      requestId,
      decision: "accept" as const,
    };
    const gate = yield* FactoryAgentSendGate.FactoryAgentSendGate;
    yield* gate
      .guard(approval)(orchestrator.dispatch(approval))
      .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, agentScope));
    const [record] = yield* sql<{ readonly outcome: string; readonly answer_kind: string }>`
      SELECT outcome, answer_kind FROM factory_steering_agent_sends
      WHERE command_id = ${approval.commandId}
    `;
    assert.deepEqual(record, { outcome: "allowed", answer_kind: "approval" });
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runtimeRequests.find((request) => request.id === requestId)?.status,
      "resolved",
    );
    assert.deepEqual(yield* effects, before);
  }).pipe(Effect.provide(layerWithGate)),
);
