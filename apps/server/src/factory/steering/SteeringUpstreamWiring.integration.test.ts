import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { deliveredSteerText } from "./SteeringDeliveredText.ts";
import { factorySteerMessageId, isFactorySteerMessage } from "./SteeringMessageIds.ts";
import { FactorySteerSignals } from "./SteeringSignals.ts";

// The upstream wiring lines B1 Steering adds: a factory steer goes into the run it names or is
// refused (which also stops the unread-steer requeue), the declined-steer follow-up skips it, and
// native receipts reach the signals.
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const selection = { instanceId, model: "test-model" };

const harness = Effect.fn("harness")(function* (
  name: string,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterSteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError> = () => Effect.void,
) {
  // What the provider says a selection change needs; a test may change it between steps.
  const transition = { type: "apply_on_next_turn" as "apply_on_next_turn" | "restart_session" };
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
  const steered: string[] = [];
  const steerSelections: Array<ProviderAdapter.ProviderAdapterSteerInput["modelSelection"]> = [];
  const signals = yield* Queue.unbounded<{
    readonly messageId: string;
    readonly nativeReceipt?: true | undefined;
  }>();
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: transition.type }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const startTurn = (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: { driver, nativeId: `native:${turn.attemptId}`, strength: "strong" },
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            });
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: selection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
              steerSelections.push(turn.modelSelection);
            }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { runEffectWorker: false },
  ).pipe(
    Layer.provide(
      Layer.succeed(FactorySteerSignals, {
        steerUpdated: (update) => Queue.offer(signals, update).pipe(Effect.asVoid),
      }),
    ),
  );
  const threadId = ThreadId.make(`thread:${name}`);
  const startFirstTurn = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Factory steering wiring",
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text: "first",
      attachments: [],
      modelSelection: selection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
    return (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
  });
  // The provider finishes the first turn and the run settles.
  const completeFirstTurn = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = projection.runs[0]!;
    const turn = projection.providerTurns[0]!;
    const settled = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === run.id &&
          event.payload.status === "completed",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* Queue.offer(events, {
      type: "provider_turn.updated",
      driver,
      providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
    });
    yield* Queue.offer(events, {
      type: "turn.terminal",
      driver,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.id,
      runOrdinal: run.ordinal,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    });
    yield* Fiber.join(settled);
    yield* worker.drain();
    yield* orchestrator.resumeQueuedRuns;
    yield* worker.drain();
  });
  const steer = (messageId: MessageId, targetRunId: RunId) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.id === targetRunId,
      );
      return yield* orchestrator.dispatch({
        // As the delivery adapter sends it: a factory steer carries its run's own selection.
        ...(isFactorySteerMessage(messageId) && run !== undefined
          ? { modelSelection: run.modelSelection }
          : {}),
        type: "message.dispatch",
        commandId: CommandId.make(messageId),
        threadId,
        messageId,
        text: steerText(messageId),
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId },
        deliveryIntent: "steer",
        createdBy: "user",
        creationSource: "server",
      });
    });
  const runsFor = (messageId: MessageId) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* orchestrator.getThreadProjection(threadId);
      return projection.runs.filter((run) => run.userMessageId === messageId);
    });
  // The provider turn a factory hand-off names: the run's running turn, unless told otherwise.
  const factoryMessage = (
    run: { readonly activeAttemptId: string | null },
    providerTurnId?: string,
  ) =>
    factorySteerMessageId({
      providerTurnId: providerTurnId ?? `provider-turn:${run.activeAttemptId}`,
      deliveryId: "steer-command#1",
    });
  return {
    events,
    started,
    steered,
    steerSelections,
    transition,
    factoryMessage,
    signals,
    layer,
    threadId,
    startFirstTurn,
    completeFirstTurn,
    steer,
    runsFor,
  };
});

const stockMessage = MessageId.make("message:stock-steer");

/** As routing sends it: a factory steer starts with its header (17:50 UTC); the receipt ignores it. */
const steerText = (messageId: MessageId) =>
  isFactorySteerMessage(messageId)
    ? deliveredSteerText("steer-command", { kind: "pending" }, `steer ${messageId}`)
    : `steer ${messageId}`;

it.effect("puts a factory steer into the running turn and reports the native receipt", () =>
  Effect.gen(function* () {
    const h = yield* harness("factory-steer-running");
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const run = yield* h.startFirstTurn;
      const factoryMessage = h.factoryMessage(run);
      yield* h.steer(factoryMessage, run.id);
      yield* worker.drain();
      assert.deepEqual(h.steered, [steerText(factoryMessage)]);
      // Completion commits before receipt delivery. Wait for both independently.
      const written = yield* (yield* Orchestrator.OrchestratorV2).streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.messageId === factoryMessage &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      for (const status of ["pending", "completed"] as const) {
        yield* Queue.offer(h.events, {
          type: "steer.updated",
          driver,
          threadId: h.threadId,
          runId: run.id,
          messageId: factoryMessage,
          status,
          ...(status === "completed"
            ? { atPromptStart: true as const, nativeReceipt: true as const }
            : {}),
        });
      }
      yield* Fiber.join(written);
      const signal = yield* Queue.take(h.signals);
      assert.strictEqual(signal.messageId, factoryMessage);
      assert.isTrue(signal.nativeReceipt);
      // RUN-04: the receipt is also on record upstream, under the id routing derives, so a
      // crash that loses the signal above still finds it (SteeringUpstreamDelivery.steerRecorded).
      const item = (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
        h.threadId,
      )).turnItems.find((entry) => entry.id === derive.userTurnItem({ messageId: factoryMessage }));
      assert.strictEqual(item?.status, "completed");
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("refuses a factory steer whose turn has ended; a stock one becomes a new turn", () =>
  Effect.gen(function* () {
    const h = yield* harness("factory-steer-late");
    yield* Effect.gen(function* () {
      const run = yield* h.startFirstTurn;
      const factoryMessage = h.factoryMessage(run);
      yield* h.completeFirstTurn;
      const refused = yield* Effect.exit(h.steer(factoryMessage, run.id));
      assert.isTrue(Exit.isFailure(refused));
      assert.deepEqual(yield* h.runsFor(factoryMessage), []);
      yield* h.steer(stockMessage, run.id);
      assert.equal((yield* h.runsFor(stockMessage)).length, 1);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("steers into the turn on the run's selection, never restarting it for the picker", () =>
  Effect.gen(function* () {
    const h = yield* harness("factory-steer-picker");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const run = yield* h.startFirstTurn;
      const picked = { instanceId, model: "picked-model" };
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("pick"),
        threadId: h.threadId,
        modelSelection: picked,
      });
      // Now the new selection would need a restart to apply, which a steer must never cause.
      h.transition.type = "restart_session";
      const factoryMessage = h.factoryMessage(run);
      yield* h.steer(factoryMessage, run.id);
      yield* worker.drain();
      assert.deepEqual(h.steered, [steerText(factoryMessage)]);
      assert.deepEqual(h.steerSelections, [undefined]);
      const projection = yield* orchestrator.getThreadProjection(h.threadId);
      assert.equal(projection.attempts.length, 1);
      assert.deepEqual(projection.thread.modelSelection, picked);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("refuses a factory steer that names a provider turn the run no longer runs", () =>
  Effect.gen(function* () {
    const h = yield* harness("factory-steer-replaced");
    yield* Effect.gen(function* () {
      const run = yield* h.startFirstTurn;
      const replaced = h.factoryMessage(run, "provider-turn:replaced");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(h.steer(replaced, run.id))));
      assert.deepEqual(h.steered, []);
      assert.deepEqual(yield* h.runsFor(replaced), []);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("sends no stock follow-up for a factory steer the provider declined", () =>
  Effect.gen(function* () {
    const h = yield* harness("factory-steer-declined", (turn) =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterSteerDeclinedError({
          driver,
          providerThreadId: turn.providerThread.id,
          providerTurnId: turn.providerTurnId,
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const run = yield* h.startFirstTurn;
      const factoryMessage = h.factoryMessage(run);
      yield* h.steer(factoryMessage, run.id);
      yield* h.steer(stockMessage, run.id);
      yield* worker.drain();
      assert.deepEqual(
        (yield* h.runsFor(factoryMessage)).filter((candidate) => candidate.id !== run.id),
        [],
      );
      assert.equal(
        (yield* h.runsFor(stockMessage)).filter((candidate) => candidate.id !== run.id).length,
        1,
      );
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect(
  "marks an unread factory steer not read once its run ends, so it never waits forever",
  () =>
    Effect.gen(function* () {
      const h = yield* harness("factory-steer-unread-ended");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const run = yield* h.startFirstTurn;
        const factoryMessage = h.factoryMessage(run);
        for (const messageId of [factoryMessage, stockMessage]) {
          yield* h.steer(messageId, run.id);
          yield* worker.drain();
          yield* Queue.offer(h.events, {
            type: "steer.updated",
            driver,
            threadId: h.threadId,
            runId: run.id,
            messageId,
            status: "pending",
          });
        }
        // The stock steer's requeue ends the same pass that settles the factory steer.
        const requeued = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              (event.type === "run.created" || event.type === "run.updated") &&
              event.payload.userMessageId === stockMessage,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.timeout("10 seconds"),
          Effect.forkScoped,
        );
        yield* h.completeFirstTurn;
        yield* Fiber.join(requeued);
        const item = (yield* orchestrator.getThreadProjection(h.threadId)).turnItems.find(
          (candidate) =>
            candidate.type === "user_message" &&
            candidate.messageId === factoryMessage &&
            candidate.runId === run.id,
        );
        assert.equal(item?.status, "cancelled");
        assert.deepEqual(
          (yield* h.runsFor(factoryMessage)).filter((candidate) => candidate.id !== run.id),
          [],
        );
      }).pipe(Effect.provide(h.layer));
    }),
);

it.effect("leaves an unread factory steer to routing when its run ends", () =>
  Effect.gen(function* () {
    const h = yield* harness("factory-steer-unread");
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const run = yield* h.startFirstTurn;
      const factoryMessage = h.factoryMessage(run);
      for (const messageId of [factoryMessage, stockMessage]) {
        yield* h.steer(messageId, run.id);
        yield* worker.drain();
        // The provider holds both unread.
        yield* Queue.offer(h.events, {
          type: "steer.updated",
          driver,
          threadId: h.threadId,
          runId: run.id,
          messageId,
          status: "pending",
        });
      }
      // Upstream requeues unread steers in one pass, from an async reaction to the run's end.
      const requeued = yield* (yield* Orchestrator.OrchestratorV2).streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            (event.type === "run.created" || event.type === "run.updated") &&
            event.payload.userMessageId === stockMessage,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.timeout("10 seconds"),
        Effect.forkScoped,
      );
      yield* h.completeFirstTurn;
      yield* Fiber.join(requeued);
      assert.deepEqual(
        (yield* h.runsFor(factoryMessage)).filter((candidate) => candidate.id !== run.id),
        [],
      );
      assert.equal(
        (yield* h.runsFor(stockMessage)).filter((candidate) => candidate.id !== run.id).length,
        1,
      );
    }).pipe(Effect.provide(h.layer));
  }),
);

// Stop settles a steer whose send the provider never answered. Routing owns a factory steer's
// fallback, so its item only ends: no "not confirmed" notice with a resend prompt.
it.effect("ends a factory steer the provider never answered at Stop without a resend notice", () =>
  Effect.gen(function* () {
    const sending = yield* Deferred.make<void>();
    const h = yield* harness("factory-steer-unanswered-stop", () =>
      Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never)),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const run = yield* h.startFirstTurn;
      const factoryMessage = h.factoryMessage(run);
      yield* h.steer(factoryMessage, run.id);
      yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(sending);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId: h.threadId,
      });
      const interrupted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === run.id &&
            event.payload.status === "interrupted",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      // The provider never confirms the interrupt either, so Stop's deadline settles the run.
      yield* worker.drain().pipe(Effect.forkScoped);
      while (interrupted.pollUnsafe() === undefined) yield* TestClock.adjust("1 second");
      yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(h.threadId, Effect.void);
      const { turnItems } = yield* orchestrator.getThreadProjection(h.threadId);
      assert.equal(
        turnItems.find((item) => item.type === "user_message" && item.messageId === factoryMessage)
          ?.status,
        "cancelled",
      );
      assert.deepEqual(
        turnItems.filter(
          (item) => item.type === "system_notice" && item.title === "Steer delivery not confirmed",
        ),
        [],
      );
    }).pipe(Effect.provide(h.layer));
  }),
);
