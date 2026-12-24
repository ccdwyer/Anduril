import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2DomainEventJson,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { factorySteerMessageId } from "../factory/steering/SteeringMessageIds.ts";
import { FactorySteerSignals } from "../factory/steering/SteeringSignals.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

/** `failIngestorWrites` fail the ingestor's next sink writes in order; the test's own writes go through. */
const makeLayer = (
  signals: Layer.Layer<never> = Layer.empty,
  failIngestorWrites: ReadonlyArray<EventSink.EventSinkWriteError> = [],
) => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const eventSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database)));
  const ingestorEventSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const pending = [...failIngestorWrites];
      const failNext = <A, R>(write: Effect.Effect<A, EventSink.EventSinkV2Error, R>) =>
        Effect.suspend(() => pending.shift() ?? write);
      return EventSink.EventSinkV2.of({
        ...sink,
        write: (input) => failNext(sink.write(input)),
        writeIfRunCurrent: (input) => failNext(sink.writeIfRunCurrent(input)),
        writeIfProviderThreadOwner: (input) => failNext(sink.writeIfProviderThreadOwner(input)),
      });
    }),
  ).pipe(Layer.provide(eventSink));
  return ProviderEventIngestor.layer.pipe(
    Layer.provide(Layer.mergeAll(ingestorEventSink, signals)),
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        stores,
        eventSink,
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
};

const layer = makeLayer();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor Factory steer receipts", () => {
  it.effect(
    "only reports native Factory receipts for the committed steer and its provider run",
    () => {
      const receipts: MessageId[] = [];
      const signals = Layer.succeed(FactorySteerSignals, {
        steerUpdated: (update) =>
          Effect.sync(() => {
            receipts.push(update.messageId);
          }),
      });
      return Effect.gen(function* () {
        yield* createThread;
        const now = yield* DateTime.now;
        const eventSink = yield* EventSink.EventSinkV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const driver = ProviderDriverKind.make("codex");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId,
          threadId,
        });
        const runId = RunId.make("run:steer");
        const nodeId = NodeId.make("node:steer");
        const attemptId = RunAttemptId.make("attempt:steer");
        const providerThreadId = ProviderThreadId.make("thread:steer");
        const providerTurnId = ProviderTurnId.make("turn:steer");
        const messageId = factorySteerMessageId({ providerTurnId, deliveryId: "command:steer#1" });
        const envelope = { threadId, runId, providerInstanceId, providerSessionId };
        const event = {
          type: "steer.updated",
          threadId,
          runId,
          messageId,
          driver,
          status: "completed",
          nativeReceipt: true,
        } as const;
        const receipt = { ...envelope, event };
        const id = () => ids.allocate.event({ threadId });
        const common = { threadId, occurredAt: now };
        const author = {
          threadId,
          runId,
          nodeId,
          createdBy: "user",
          creationSource: "server",
          text: "Use the new icon.",
          attachments: [],
          updatedAt: now,
        } as const;
        const steer = {
          ...author,
          type: "user_message",
          id: ids.derive.userTurnItem({ messageId }),
          messageId,
          inputIntent: "steer",
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "pending",
          title: null,
          startedAt: now,
          completedAt: null,
        } as const;
        const writeItem = Effect.fnUntraced(function* (payload: OrchestrationV2TurnItem) {
          yield* eventSink.write({
            events: [{ ...common, id: yield* id(), type: "turn-item.updated", payload }],
          });
        });
        const runEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            ...common,
            id: yield* id(),
            type: "run.created",
            payload: {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
              providerThreadId,
              userMessageId: MessageId.make("message:start"),
              rootNodeId: nodeId,
              activeAttemptId: attemptId,
              status: "running",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            ...common,
            id: yield* id(),
            type: "run-attempt.created",
            payload: {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: nodeId,
              providerInstanceId,
              providerThreadId,
              providerTurnId,
              reason: "initial",
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
          {
            ...common,
            id: yield* id(),
            type: "provider-turn.updated",
            payload: {
              id: providerTurnId,
              providerThreadId,
              nodeId,
              runAttemptId: attemptId,
              nativeTurnRef: { driver, nativeId: "native", strength: "strong" },
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ];
        yield* eventSink.write({ events: runEvents });
        yield* ingestor.ingestNormalized(receipt);
        yield* writeItem({ ...steer, status: "completed", completedAt: now });
        yield* ingestor.ingestNormalized(receipt);
        yield* eventSink.write({
          events: [
            {
              ...common,
              id: yield* id(),
              type: "message.updated",
              payload: {
                ...author,
                id: messageId,
                role: "user",
                streaming: false,
                createdAt: now,
              },
            },
          ],
        });
        yield* ingestor.ingestNormalized({ ...receipt, runId: RunId.make("wrong") });
        yield* ingestor.ingestNormalized({
          ...receipt,
          event: { ...event, runId: RunId.make("wrong") },
        });
        yield* ingestor.ingestNormalized({
          ...receipt,
          providerInstanceId: ProviderInstanceId.make("wrong"),
        });
        yield* ingestor.ingestNormalized({
          ...receipt,
          event: { ...event, driver: ProviderDriverKind.make("claudeAgent") },
        });
        for (const changed of [
          { providerTurnId: ProviderTurnId.make("wrong") },
          { inputIntent: "turn_start" },
          { creationSource: "web" },
          { status: "cancelled" },
          { messageId: MessageId.make("wrong") },
        ] as const) {
          yield* writeItem({ ...steer, status: "completed", completedAt: now, ...changed });
          yield* ingestor.ingestNormalized(receipt);
        }
        yield* writeItem(steer);
        yield* ingestor.normalize(receipt);
        yield* Effect.flip(ingestor.ingestNormalized(receipt));
        assert.deepEqual(receipts, []);
        assert.lengthOf(yield* ingestor.ingestNormalized(receipt), 1);
        assert.deepEqual(receipts, [messageId]);
        // A replay can recover a missed signal without writing another completion.
        assert.lengthOf(yield* ingestor.ingestNormalized(receipt), 0);
        assert.deepEqual(receipts, [messageId, messageId]);
      }).pipe(
        Effect.provide(
          makeLayer(signals, [
            new EventSink.EventSinkWriteError({ eventCount: 1, cause: "test write failure" }),
          ]),
        ),
      );
    },
  );
});

describe("ProviderEventIngestor progress writes", () => {
  it.effect(
    "stores tool nodes, command items and messages exactly as the JSON event codec encodes them",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const driver = ProviderDriverKind.make("acp");
        const startedAt = DateTime.makeUnsafe("2026-03-01T10:00:00.123Z");
        const nativeItemRef = { driver, nativeId: "  call-1  ", strength: "strong" as const };
        const node: OrchestrationV2ExecutionNode = {
          id: NodeId.make("node:ingest-tool"),
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: NodeId.make("node:ingest-root"),
          kind: "tool_call",
          status: "running",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          type: "command_execution",
          id: TurnItemId.make("item:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal: 4,
          status: "completed",
          title: null,
          toolSource: { key: " shell ", name: "Shell", kind: "integration" },
          input: "ls",
          output: "a\nb",
          exitCode: 0,
          startedAt,
          completedAt: DateTime.makeUnsafe("2026-03-01T10:00:01Z"),
          updatedAt: startedAt,
        };
        const message: OrchestrationV2ConversationMessage = {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("message:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          role: "assistant",
          text: "  partial  ",
          attachments: [],
          streaming: true,
          createdAt: startedAt,
          updatedAt: startedAt,
        };
        // Its notification source encodes to a legacy shape, so it cannot be stringified as decoded.
        const notice: OrchestrationV2ConversationMessage = {
          ...message,
          id: MessageId.make("message:ingest-notice"),
          notification: { source: { kind: "subagent" }, outcome: "completed", summary: "Done" },
        };
        const extraNode = { ...node, extra: "dropped" };
        const ingest = (event: ProviderEventIngestor.ProviderEventIngestInput["event"]) =>
          ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-tool"),
            providerInstanceId: instanceId,
            threadId,
            event,
          });
        const stored = [
          ...(yield* ingest({ type: "node.updated", driver, node: extraNode })),
          ...(yield* ingest({ type: "turn_item.updated", driver, turnItem: item })),
          ...(yield* ingest({ type: "message.updated", driver, message })),
          ...(yield* ingest({ type: "message.updated", driver, message: notice })),
        ];
        assert.deepEqual(yield* ingest({ type: "node.updated", driver, node: extraNode }), []);
        assert.equal(stored.length, 4);
        const encode = Schema.encodeEffect(OrchestrationV2DomainEventJson);
        for (const { event, sequence } of stored) {
          const [row] = yield* sql<{
            readonly event_type: string;
            readonly occurred_at: string;
            readonly payload_json: string;
          }>`SELECT event_type, occurred_at, payload_json FROM orchestration_events WHERE sequence = ${sequence}`;
          const encoded = yield* encode(event);
          assert.deepEqual(row, {
            event_type: encoded.type,
            occurred_at: encoded.occurredAt,
            payload_json: JSON.stringify(encoded.payload),
          });
        }
        const replayed = yield* eventStore
          .read({ threadId, afterSequence: stored[0]!.sequence - 1 })
          .pipe(Stream.runCollect);
        assert.deepEqual(replayed, stored);
      }).pipe(Effect.provide(layer)),
  );
});
