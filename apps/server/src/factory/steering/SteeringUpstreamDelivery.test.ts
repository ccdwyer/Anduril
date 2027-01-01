import { afterEach, assert, it, vi, beforeEach } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";

import { FactoryTurnHooks } from "../FactoryTurnHooks.ts";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { continuationText } from "./SteeringDeliveredText.ts";
import { SteeringDeliveryAdapter } from "./SteeringDeliveryAdapter.ts";
import * as SteeringCoordinatorAdapter from "./SteeringCoordinatorAdapter.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";
import {
  factoryContinuationMessageId,
  factorySteerDelivery,
  factorySteerMessageId,
  isFactorySteerMessage,
} from "./SteeringMessageIds.ts";
import { SteeringRouting } from "./SteeringRouting.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringActionScan from "./SteeringActionScan.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as SteeringRoutingModule from "./SteeringRouting.ts";
import * as SteeringRuntime from "./SteeringRuntime.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";
import * as SteeringSignals from "./SteeringSignals.ts";
import * as SteeringUpstreamDelivery from "./SteeringUpstreamDelivery.ts";
import * as SteeringUpstreamTurnControl from "./SteeringUpstreamTurnControl.ts";
import { SteeringTurnControl } from "./SteeringTurnControl.ts";

// These tests are about other gates; builds are on for every project here.
beforeEach(() => void vi.stubEnv("T3CODE_FACTORY_EXECUTION_ENABLED", "1"));
afterEach(() => void vi.unstubAllEnvs());

const target = { threadId: ThreadId.make("thread:child"), runId: RunId.make("run:1") };
const base = {
  requestId: FactoryRequestId.make("request:1"),
  stepId: FactoryStepId.make("step:thread:child"),
  attemptId: FactoryAttemptId.make("attempt:1"),
};

const fakeRouting = (calls: Array<unknown>, onAcknowledge: Effect.Effect<void> = Effect.void) => {
  const unused = () => Effect.die("unused");
  return Layer.succeed(
    SteeringRouting,
    SteeringRouting.of({
      route: unused,
      acknowledge: (input) =>
        Effect.sync(() => calls.push(input)).pipe(
          Effect.andThen(onAcknowledge),
          Effect.as({ recorded: true }),
        ),
      expireToolWaits: unused,
      followUpRevisions: unused,
      rerouteKeptChanging: unused,
      observeLate: (input) =>
        Effect.sync(() => calls.push({ late: input })).pipe(Effect.as({ recorded: true })),
      turnEnded: (input) =>
        Effect.sync(() => calls.push({ turnEnded: input })).pipe(Effect.as({ continued: 0 })),
      resumeContinuations: unused,
      releaseFrozen: unused,
      routeToCurrent: unused,
      turnStarted: () => Effect.void,
      attemptEnded: () => Effect.void,
      attemptRegistered: () => Effect.void,
      settleEndedContinuations: () => Effect.succeed(0),
      carryReleased: () => Effect.succeed(0),
      endDeadSessionTies: () => Effect.succeed(0),
    }),
  );
};

const adapter = (
  driver: string | null,
  steer: "steered" | "refused" = "steered",
  claudeProven = false,
) => {
  const steered: Array<{
    readonly providerTurnId: string;
    readonly deliveryId: string;
    readonly content: string;
  }> = [];
  const continued: Array<{ readonly messageId: string; readonly text: string }> = [];
  return {
    steered,
    continued,
    service: SteeringUpstreamDelivery.make({
      target: () => Effect.succeed(target),
      driverOf: () => Effect.succeed(driver),
      claudeProven: () => Effect.succeed(claudeProven),
      providerTurnOf: (_attemptId, turnEpoch) =>
        Effect.succeed(turnEpoch === 7 ? "provider-turn:7" : null),
      steer: (input) =>
        Effect.sync(() => {
          steered.push({
            providerTurnId: input.providerTurnId,
            deliveryId: input.deliveryId,
            content: input.content,
          });
          return steer;
        }),
      continueAfter: (input) =>
        Effect.sync(() => {
          continued.push({ messageId: input.messageId, text: input.text });
          return steer === "refused"
            ? ("refused" as const)
            : { runId: RunId.make("run:2"), queuedAheadRunIds: [RunId.make("run:queued")] };
        }),
      runEnded: () => Effect.succeed(false),
      commandReceived: (messageId) =>
        Effect.succeed(
          continued.some((sent) => sent.messageId === messageId)
            ? { _tag: "Held", runId: RunId.make("run:2"), queuedAheadRunIds: [] }
            : { _tag: "Absent" },
        ),
    }),
  };
};

const deliver = (turnEpoch: number | null) => ({
  ...base,
  turnEpoch,
  commandId: CommandId.make("command:a"),
  deliveryId: "command:a#1",
  content: "Use the new icon.",
});

it.effect("gives each supported harness its A-2 capabilities, and no other a guess", () =>
  Effect.gen(function* () {
    // Claude can run a queued prompt after the turn ends: offered one only once its session has
    // echoed its own prompts, so the observer can bind it (Fable Q8, 17:48 UTC). Its next turn
    // takes only what its own queue does not hold (B1-14 section 3).
    assert.deepEqual(yield* adapter("claudeAgent").service.capabilities(base), {
      sameTurn: false,
      nextTurn: true,
      waitsForTools: true,
    });
    assert.deepEqual(yield* adapter("claudeAgent", "steered", true).service.capabilities(base), {
      sameTurn: true,
      nextTurn: true,
      waitsForTools: true,
    });
    // B1-14: a Codex next turn is a new run in the same step, after the attempt ends.
    assert.deepEqual(yield* adapter("codex").service.capabilities(base), {
      sameTurn: true,
      nextTurn: true,
      waitsForTools: false,
    });
    assert.isNull(yield* adapter("opencode").service.capabilities(base));
    assert.isNull(yield* adapter(null).service.capabilities(base));
  }),
);

it.effect("hands a steer to the open turn as Pending, and refuses what upstream refuses", () =>
  Effect.gen(function* () {
    const open = adapter("codex");
    assert.deepEqual(yield* open.service.deliver(deliver(7)), { _tag: "Pending" });
    assert.deepEqual(open.steered, [
      {
        providerTurnId: "provider-turn:7",
        deliveryId: "command:a#1",
        content: "Use the new icon.",
      },
    ]);
    // Never handed to a Claude session that has not shown echoes, even with a turn open.
    const claude = adapter("claudeAgent");
    assert.deepEqual(yield* claude.service.deliver(deliver(7)), { _tag: "Refused" });
    assert.deepEqual(claude.steered, []);
    const proven = adapter("claudeAgent", "steered", true);
    assert.deepEqual(yield* proven.service.deliver(deliver(7)), { _tag: "Pending" });
    assert.lengthOf(proven.steered, 1);
    const nextTurn = adapter("codex");
    assert.deepEqual(yield* nextTurn.service.deliver(deliver(null)), { _tag: "Refused" });
    // An epoch with no provider turn behind it is refused, never sent to whatever runs now.
    assert.deepEqual(yield* nextTurn.service.deliver(deliver(8)), { _tag: "Refused" });
    assert.deepEqual(nextTurn.steered, []);
    assert.deepEqual(yield* adapter("codex", "refused").service.deliver(deliver(7)), {
      _tag: "Refused",
    });
  }),
);

it.effect("continues a step as one new run carrying every hand-off, on Codex and Claude", () =>
  Effect.gen(function* () {
    const continueInput = {
      ...base,
      fromTurnEpoch: 3,
      deliveries: [
        { commandId: CommandId.make("command:a"), deliveryId: "command:a#2", content: "First." },
        { commandId: CommandId.make("command:b"), deliveryId: "command:b#1", content: "Second." },
      ],
    };
    const codex = adapter("codex");
    assert.deepEqual(yield* codex.service.continueTurn(continueInput), {
      _tag: "Dispatched",
      runId: RunId.make("run:2"),
      queuedAheadRunIds: [RunId.make("run:queued")],
    });
    // One id per attempt and ended turn, so a repeat replays the first run upstream.
    assert.deepEqual(codex.continued, [
      {
        messageId: "factory-continuation:attempt%3A1/3",
        // The fixed line first: the prompt never opens as a steer the Claude observer would hold.
        text:
          "Your last turn ended before you read these corrections. " +
          "Carry on with the work in progress in this conversation, with them applied.\n\n" +
          "First.\n\nSecond.",
      },
    ]);
    assert.isFalse(isFactorySteerMessage(codex.continued[0]?.messageId ?? ""));
    assert.deepEqual(yield* adapter("codex", "refused").service.continueTurn(continueInput), {
      _tag: "Refused",
    });
    // Section 3: routing gives Claude's continuation only what its own queue does not hold.
    const claude = adapter("claudeAgent");
    assert.equal((yield* claude.service.continueTurn(continueInput))._tag, "Dispatched");
    assert.deepEqual(claude.continued, codex.continued);
    assert.deepEqual(yield* codex.service.continueTurn({ ...continueInput, deliveries: [] }), {
      _tag: "Refused",
    });
  }),
);

it("maps a hand-off and its provider turn to an upstream message and back", () => {
  const messageId = factorySteerMessageId({
    providerTurnId: "turn/a#b",
    deliveryId: "command:a#2",
  });
  assert.deepEqual(factorySteerDelivery(messageId), {
    providerTurnId: "turn/a#b",
    commandId: CommandId.make("command:a"),
    deliveryId: "command:a#2",
  });
  assert.isNull(factorySteerDelivery("message:stock"));
  assert.isNull(
    factorySteerDelivery(factorySteerMessageId({ providerTurnId: "t", deliveryId: "no-sequence" })),
  );
  assert.isNull(factorySteerDelivery("factory-steer:t/a/b"));
});

it.effect("acknowledges only a native receipt, at the level each harness proves", () =>
  Effect.gen(function* () {
    const acknowledged: Array<unknown> = [];
    const bothAcknowledged = yield* Deferred.make<void>();
    const routing = fakeRouting(
      acknowledged,
      Effect.suspend(() =>
        acknowledged.length === 2 ? Deferred.succeed(bothAcknowledged, undefined) : Effect.void,
      ).pipe(Effect.asVoid),
    );
    const messageId = factorySteerMessageId({ providerTurnId: "t", deliveryId: "command:a#1" });
    yield* Effect.gen(function* () {
      const signals = yield* SteeringSignals.FactorySteerSignals;
      const update = (driver: string, status: "pending" | "completed", nativeReceipt?: true) =>
        signals.steerUpdated({
          driver: ProviderDriverKind.make(driver),
          messageId,
          status,
          ...(nativeReceipt === undefined ? {} : { nativeReceipt }),
        });
      // Claude's turn-end completion and Codex's failed-steer completion are expectations.
      yield* update("claudeAgent", "completed");
      yield* update("codex", "completed");
      yield* update("codex", "pending");
      yield* update("opencode", "completed", true);
      yield* signals.steerUpdated({
        driver: ProviderDriverKind.make("codex"),
        messageId: MessageId.make("message:stock"),
        status: "completed",
        nativeReceipt: true,
      });
      yield* update("codex", "completed", true);
      // Claude's result echo: a receipt, though too late to mark where the reply starts.
      yield* update("claudeAgent", "completed", true);
      // The acknowledger takes receipts in queue order, so only these two were queued.
      yield* Deferred.await(bothAcknowledged);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(SteeringSignals.layer, SteeringSignals.layerAcknowledger).pipe(
          Layer.provide(Layer.merge(SteeringSignals.layerReceipts, routing)),
        ),
      ),
    );
    const delivery = { commandId: CommandId.make("command:a"), deliveryId: "command:a#1" };
    // Each carries when it was seen (the test clock stands at 0).
    assert.deepEqual(acknowledged, [
      { ...delivery, level: "recorded", observedAtMs: 0 },
      { ...delivery, level: "accepted", observedAtMs: 0 },
    ]);
  }),
);

const seedCorrection = Effect.gen(function* () {
  yield* runFactorySteeringMigrations();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO factory_steering_commands
    (command_id,payload_json,request_id,author,kind,step_id,seen_attempt_id,
     expected_intent_revision,received_at,delivery_state,target_attempt_id)
    VALUES ('command:a','{}',${base.requestId},'pm','steer',${base.stepId},${base.attemptId},
      0,'now','routed',${base.attemptId})`;
});

it.effect("dispatches into the named turn on the run's own selection", () =>
  Effect.gen(function* () {
    const dispatched: Array<unknown> = [];
    const projectId = ProjectId.make("project:original");
    let threadProject = ProjectId.make("project:moved");
    let archiveDuringLookup = false;
    let archivedAt: DateTime.Utc | null = null;
    let bound = true;
    const roles = Layer.mock(ProjectRolePort, {
      getProjectForRequest: () => (bound ? Effect.succeedSome(projectId) : Effect.succeedNone),
      canAccessRequest: (actor, request, action) =>
        Effect.succeed(actor === "pm" && request === base.requestId && action === "steer"),
    });
    const runSelection = { instanceId: ProviderInstanceId.make("codex"), model: "run-model" };
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed({ projectId: threadProject } as never),
      interruptThread: (input) =>
        Effect.sync(() => void dispatched.push(input)).pipe(Effect.as({} as never)),
      getThreadRecords: () =>
        Effect.succeed({
          thread: { projectId: threadProject, archivedAt },
          runs: [{ id: target.runId, providerInstanceId: "codex", modelSelection: runSelection }],
        } as never),
      dispatch: (command) =>
        Effect.sync(() => void dispatched.push(command)).pipe(Effect.as({} as never)),
    });
    const instances = Layer.mock(ProviderInstanceRegistry)({
      getInstance: () =>
        Effect.sync(() => {
          if (archiveDuringLookup) archivedAt = DateTime.makeUnsafe(1);
          return { driverKind: "codex" } as never;
        }),
    });
    yield* Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const delivery = yield* SteeringDeliveryAdapter;
      yield* coordinator.registerAttempt({
        requestId: base.requestId,
        runId: FactoryRunId.make(target.runId),
        stepId: base.stepId,
        parentStepId: null,
        attemptId: base.attemptId,
        label: "Child",
      });
      const epoch = yield* coordinator.beginTurn(base.attemptId, "provider-turn:live");
      yield* seedCorrection;
      const turns = yield* SteeringTurnControl;
      const interrupted = yield* turns.interrupt({ ...base, turnEpoch: epoch });
      const moved = yield* delivery.deliver(deliver(epoch));
      assert.isEmpty(dispatched, "a moved thread cannot receive a Stop or a correction");
      assert.strictEqual(interrupted, "not_wanted");
      assert.deepEqual(moved, { _tag: "Refused" });
      threadProject = projectId;
      bound = false;
      assert.deepEqual(yield* delivery.deliver(deliver(epoch)), { _tag: "Refused" });
      assert.strictEqual(yield* turns.interrupt({ ...base, turnEpoch: epoch }), "not_wanted");
      assert.isEmpty(dispatched);
      bound = true;
      archiveDuringLookup = true;
      assert.deepEqual(yield* delivery.deliver(deliver(epoch)), { _tag: "Refused" });
      assert.isEmpty(dispatched);
      archiveDuringLookup = false;
      archivedAt = null;
      assert.deepEqual(
        yield* delivery.deliver({ ...deliver(epoch), requestId: FactoryRequestId.make("other") }),
        { _tag: "Refused" },
      );
      assert.deepEqual(
        yield* delivery.deliver({ ...deliver(epoch), stepId: FactoryStepId.make("step:other") }),
        { _tag: "Refused" },
      );
      assert.deepEqual(yield* delivery.deliver(deliver(epoch)), { _tag: "Pending" });
      yield* coordinator.endTurn({
        attemptId: base.attemptId,
        turnEpoch: epoch,
        reason: "completed",
      });
      yield* coordinator.beginTurn(base.attemptId, "provider-turn:new");
      assert.deepEqual(yield* delivery.deliver(deliver(epoch)), { _tag: "Refused" });
    }).pipe(
      Effect.provide(
        Layer.merge(SteeringUpstreamDelivery.layer, SteeringUpstreamTurnControl.layer).pipe(
          Layer.provideMerge(FactoryCoordinator.layer),
          Layer.provideMerge(Sqlite.layerMemory),
          Layer.provide(Layer.mergeAll(threads, instances, roles)),
        ),
      ),
    );
    assert.deepInclude(dispatched[0] as object, {
      threadId: target.threadId,
      messageId: factorySteerMessageId({
        providerTurnId: "provider-turn:live",
        deliveryId: "command:a#1",
      }),
      modelSelection: runSelection,
      dispatchMode: { type: "steer_active", targetRunId: target.runId },
    });
  }),
);

// Sol R4-1 (Fable 00:21 UTC condition): upstream raises a dispatch error after it accepted the
// steer, too; its own receipt says which it was.
it.effect("a steer's dispatch error reads steered when upstream accepted it", () =>
  Effect.gen(function* () {
    const runSelection = { instanceId: ProviderInstanceId.make("codex"), model: "run-model" };
    const deliverWith = (
      status: "accepted" | "rejected" | "replay" | null,
      threadId = target.threadId,
      runId = target.runId,
      text = deliver(1).content,
    ) =>
      Effect.gen(function* () {
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const delivery = yield* SteeringDeliveryAdapter;
        yield* coordinator.registerAttempt({
          requestId: base.requestId,
          runId: FactoryRunId.make(target.runId),
          stepId: base.stepId,
          parentStepId: null,
          attemptId: base.attemptId,
          label: "Child",
        });
        const epoch = yield* coordinator.beginTurn(base.attemptId, "provider-turn:live");
        return yield* delivery.deliver(deliver(epoch));
      }).pipe(
        Effect.provide(
          SteeringUpstreamDelivery.layer.pipe(
            Layer.provideMerge(FactoryCoordinator.layer),
            Layer.provideMerge(Sqlite.layerMemory),
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  getThreadRecords: (_threadId, _fields, filter) =>
                    Effect.succeed({
                      messages: [
                        {
                          id: filter?.messageIds?.[0],
                          runId,
                          threadId,
                          text,
                          role: "user",
                          createdBy: "user",
                          creationSource: "server",
                        },
                      ],
                      runs: [
                        {
                          id: target.runId,
                          providerInstanceId: "codex",
                          modelSelection: runSelection,
                        },
                      ],
                    } as never),
                  dispatch: (command) =>
                    status === "replay"
                      ? Effect.succeed({ replayed: true as const, sequence: 1, storedEvents: [] })
                      : Effect.fail(
                          new OrchestratorDispatchError({
                            commandId: command.commandId,
                            commandType: command.type,
                            cause: "completion delivery offer failed after commit",
                          }),
                        ),
                }),
                Layer.mock(ProviderInstanceRegistry)({
                  getInstance: () => Effect.succeed({ driverKind: "codex" } as never),
                }),
                Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
                  // Steering never commits a receipt itself; only the delivery status is read.
                  prepareCommit: () => {
                    throw new Error("prepareCommit is not used by steering delivery");
                  },
                  getByCommandId: (commandId) =>
                    Effect.succeed(
                      status === null
                        ? Option.none()
                        : Option.some({
                            status: status === "replay" ? "accepted" : status,
                            commandId,
                            threadId,
                            commandType: "message.dispatch",
                          } as never),
                    ),
                }),
              ),
            ),
          ),
        ),
      );
    for (const unknown of [
      deliverWith("accepted", ThreadId.make("wrong")),
      deliverWith("accepted", target.threadId, RunId.make("wrong")),
      deliverWith("accepted", target.threadId, target.runId, "A different instruction"),
      deliverWith("replay", target.threadId, target.runId, "A different instruction"),
      deliverWith(null),
    ]) {
      assert.strictEqual((yield* Effect.flip(unknown))._tag, "SteeringDeliveryError");
    }
    const accepted = yield* deliverWith("accepted");
    assert.notStrictEqual(accepted._tag, "Refused");
    assert.deepStrictEqual(yield* deliverWith("replay"), accepted);
    assert.deepEqual(yield* deliverWith("rejected"), { _tag: "Refused" });
  }),
);

it.effect("keeps a correction pending until its continuation and any restart have ended", () => {
  const projectId = ProjectId.make("project:1");
  const runId = RunId.make("run:continuation");
  const continuation = { attemptId: base.attemptId, runId };
  let state: "absent" | "restarting" | "ended" = "absent";
  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadRecords: () =>
      Effect.succeed({
        thread: { projectId },
        runs: state === "absent" ? [] : [{ id: runId, status: "cancelled" }],
      } as never),
    waitForThread: (input) => {
      assert.strictEqual(input.projectId, projectId);
      assert.strictEqual(input.threadId, target.threadId);
      assert.strictEqual(input.runId, runId);
      return Effect.succeed({
        threadId: target.threadId,
        timedOut: state === "restarting",
        run: state === "absent" ? null : { id: runId, status: "cancelled" },
      } as never);
    },
  });
  return Effect.gen(function* () {
    const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
    const delivery = yield* SteeringDeliveryAdapter;
    const ended = delivery.continuationEnded(continuation);
    const unregistered = yield* ended;
    yield* coordinator.registerAttempt({
      ...base,
      runId: FactoryRunId.make(target.runId),
      parentStepId: null,
      label: "Child",
    });
    const missing = yield* ended;
    state = "restarting";
    const restarting = yield* ended;
    state = "ended";
    assert.deepStrictEqual(
      [unregistered, missing, restarting, yield* ended],
      [false, false, false, true],
    );
  }).pipe(
    Effect.provide(
      SteeringUpstreamDelivery.layer.pipe(
        Layer.provideMerge(FactoryCoordinator.layer),
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provide(Layer.merge(threads, Layer.mock(ProviderInstanceRegistry)({}))),
      ),
    ),
  );
});

// RUN-04: what routing reads when a crash lost a Codex receipt kept only in memory.
it.effect("reads a steer as recorded only from its completed message in that turn", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const delivery = yield* SteeringDeliveryAdapter;
    const item = (deliveryId: string, status: string) => {
      const messageId = factorySteerMessageId({ providerTurnId: "provider-turn:7", deliveryId });
      return sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${derive.userTurnItem({ messageId })}, 'thread:1', 1, 'user_message', ${status},
          '2026-12-12T00:00:00.000Z', '{}')`;
    };
    yield* sql`INSERT INTO factory_turns (attempt_id, native_turn_ref, turn_epoch)
      VALUES (${base.attemptId}, 'provider-turn:7', 7)`;
    yield* item("command:a#1", "completed");
    yield* item("command:a#2", "pending");
    const recorded = (deliveryId: string, turnEpoch = 7) =>
      delivery.steerRecorded!({ attemptId: base.attemptId, turnEpoch, deliveryId });
    assert.deepStrictEqual(
      [
        yield* recorded("command:a#1"),
        yield* recorded("command:a#2"),
        yield* recorded("command:a#3"),
        yield* recorded("command:a#1", 8),
      ],
      [true, false, false, false],
    );
  }).pipe(
    Effect.provide(
      SteeringUpstreamDelivery.layer.pipe(
        Layer.provideMerge(FactoryCoordinator.layer),
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provide(
          Layer.merge(
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
            Layer.mock(ProviderInstanceRegistry)({}),
          ),
        ),
      ),
    ),
  ),
);

it.effect("continues as a queued system run on the run's own selection, naming runs ahead", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    let mismatched = false;
    let replayedText: string | undefined;
    const runSelection = { instanceId: ProviderInstanceId.make("codex"), model: "run-model" };
    const projectId = ProjectId.make("project:1");
    let movedDuringLookup = true;
    let deleteDuringLookup = false;
    let permitted = true;
    let deletedAt: DateTime.Utc | null = null;
    let threadProject = projectId;
    const roles = Layer.mock(ProjectRolePort, {
      getProjectForRequest: () => Effect.succeedSome(projectId),
      canAccessRequest: (actor, request, action) =>
        Effect.succeed(
          permitted && actor === "pm" && request === base.requestId && action === "steer",
        ),
    });
    const runOf = (id: string, ordinal: number, status: string) => ({ id, ordinal, status });
    // What a read with messages sees once sendToThread has queued the continuation.
    let afterSend: unknown;
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadRecords: (_threadId, fields) =>
        Effect.succeed(
          (fields as ReadonlyArray<string>).includes("messages") && afterSend !== undefined
            ? afterSend
            : {
                thread: { projectId: threadProject, deletedAt },
                runs: [
                  {
                    ...runOf(target.runId, 1, "completed"),
                    providerInstanceId: "codex",
                    modelSelection: runSelection,
                  },
                  runOf("run:running", 3, "running"),
                  runOf("run:waiting", 2, "queued"),
                  runOf("run:done", 0, "failed"),
                ],
              },
        ) as never,
      sendToThread: (input) =>
        Effect.sync(() => {
          sent.push(input);
          const run = {
            ...runOf("run:continuation", 4, "queued"),
            threadId: input.threadId,
            userMessageId: mismatched ? "another-message" : input.messageId,
          };
          afterSend = {
            messages: [
              {
                id: input.messageId,
                runId: run.id,
                threadId: input.threadId,
                role: "user",
                createdBy: input.createdBy,
                creationSource: input.creationSource,
                text: replayedText ?? input.text,
              },
            ],
            runs: [
              runOf(target.runId, 1, "completed"),
              runOf("run:waiting", 2, "queued"),
              runOf("run:running", 3, "running"),
              run,
              runOf("run:after", 5, "queued"),
            ],
          };
          return { run } as never;
        }),
    });
    const instances = Layer.mock(ProviderInstanceRegistry)({
      getInstance: () =>
        Effect.sync(() => {
          if (movedDuringLookup) threadProject = ProjectId.make("project:moved");
          if (deleteDuringLookup) deletedAt = DateTime.makeUnsafe(1);
          return { driverKind: "codex" } as never;
        }),
    });
    const result = yield* Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const delivery = yield* SteeringDeliveryAdapter;
      yield* coordinator.registerAttempt({
        requestId: base.requestId,
        runId: FactoryRunId.make(target.runId),
        stepId: base.stepId,
        parentStepId: null,
        attemptId: base.attemptId,
        label: "Child",
      });
      yield* seedCorrection;
      const send = delivery.continueTurn({
        ...base,
        fromTurnEpoch: 1,
        deliveries: [
          { commandId: CommandId.make("command:a"), deliveryId: "command:a#2", content: "Go." },
        ],
      });
      assert.deepEqual(yield* send, { _tag: "Refused" });
      assert.isEmpty(sent);
      movedDuringLookup = false;
      threadProject = projectId;
      deleteDuringLookup = true;
      assert.deepEqual(yield* send, { _tag: "Refused" });
      assert.isEmpty(sent);
      deleteDuringLookup = false;
      deletedAt = null;
      permitted = false;
      assert.deepEqual(yield* send, { _tag: "Refused" });
      assert.isEmpty(sent, "a queued correction must still have steering access");
      permitted = true;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_attempts
        (attempt_id,request_id,run_id,step_id,lease_fence,active,label,updated_at)
        VALUES ('earlier',${base.requestId},${target.runId},${base.stepId},1,0,'Earlier',1)`;
      yield* sql`UPDATE factory_steering_commands SET target_attempt_id='earlier'`;
      assert.deepEqual(yield* send, { _tag: "Refused" });
      assert.isEmpty(sent, "another attempt on this run does not authorize the correction");
      yield* sql`UPDATE factory_steering_commands SET target_attempt_id=${base.attemptId},
        author='revoked',confirmed_by='pm'`;
      yield* sql`INSERT INTO factory_steering_commands
        (command_id,payload_json,request_id,author,kind,step_id,seen_attempt_id,
         expected_intent_revision,received_at,delivery_state,target_attempt_id)
        VALUES ('command:b','{}',${base.requestId},'revoked','queue',${base.stepId},${base.attemptId},
          0,'now','routed',${base.attemptId})`;
      const group = yield* delivery.continueTurn({
        ...base,
        fromTurnEpoch: 1,
        deliveries: [
          { commandId: CommandId.make("command:a"), deliveryId: "command:a#2", content: "Go." },
          { commandId: CommandId.make("command:b"), deliveryId: "command:b#2", content: "Also." },
        ],
      });
      assert.deepEqual(group, { _tag: "Refused" });
      assert.isEmpty(sent);
      // Builds switched off: nothing is sent, and the refusal says why so it is never retried.
      const buildsOff = yield* send.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" }),
        ),
      );
      assert.deepEqual(buildsOff, { _tag: "Refused", reason: "builds_disabled" });
      assert.isEmpty(sent);
      const queued = yield* send;
      replayedText = continuationText(["Previous correction."]);
      assert.isTrue(yield* Effect.isFailure(send));
      replayedText = undefined;
      mismatched = true;
      assert.isTrue(yield* Effect.isFailure(send));
      return queued;
    }).pipe(
      Effect.provide(
        SteeringUpstreamDelivery.layer.pipe(
          Layer.provideMerge(FactoryCoordinator.layer),
          Layer.provideMerge(Sqlite.layerMemory),
          Layer.provide(Layer.mergeAll(threads, instances, roles)),
        ),
      ),
    );
    // Change B: the unended runs on the thread as it was queued, in their order.
    assert.deepEqual(result, {
      _tag: "Dispatched",
      runId: RunId.make("run:continuation"),
      queuedAheadRunIds: [RunId.make("run:waiting"), RunId.make("run:running")],
    });
    const messageId = factoryContinuationMessageId({ attemptId: base.attemptId, fromTurnEpoch: 1 });
    assert.deepInclude(sent[0] as object, {
      projectId,
      threadId: target.threadId,
      commandId: messageId,
      messageId,
      modelSelection: runSelection,
      mode: "queue",
      createdBy: "system",
      creationSource: "server",
    });
  }),
);

it.effect(
  "records a continuation cancelled before upstream read it back, naming only runs before it",
  () =>
    Effect.gen(function* () {
      const runSelection = { instanceId: ProviderInstanceId.make("codex"), model: "run-model" };
      const runOf = (id: string, ordinal: number, status: string) => ({ id, ordinal, status });
      const messageId = factoryContinuationMessageId({
        attemptId: base.attemptId,
        fromTurnEpoch: 1,
      });
      const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadRecords: (_threadId, fields) =>
          Effect.succeed(
            (fields as ReadonlyArray<string>).includes("messages")
              ? {
                  messages: [
                    {
                      id: messageId,
                      runId: "run:continuation",
                      text: continuationText(["Go."]),
                      threadId: target.threadId,
                      role: "user",
                      createdBy: "system",
                      creationSource: "server",
                    },
                  ],
                  runs: [
                    {
                      ...runOf("run:continuation", 4, "cancelled"),
                      threadId: target.threadId,
                      userMessageId: messageId,
                    },
                  ],
                }
              : {
                  thread: { projectId: ProjectId.make("project:1") },
                  runs: [
                    {
                      ...runOf(target.runId, 1, "completed"),
                      providerInstanceId: "codex",
                      modelSelection: runSelection,
                    },
                    runOf("run:waiting", 2, "queued"),
                    // A replay: queued behind the continuation since it was first sent.
                    runOf("run:after", 5, "queued"),
                  ],
                },
          ) as never,
        sendToThread: () =>
          Effect.fail(
            new ThreadManagement.ThreadManagementDurableRunProjectionError({
              threadId: target.threadId,
              messageId,
            }),
          ),
      });
      const instances = Layer.mock(ProviderInstanceRegistry)({
        getInstance: () => Effect.succeed({ driverKind: "codex" } as never),
      });
      const result = yield* Effect.gen(function* () {
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const delivery = yield* SteeringDeliveryAdapter;
        yield* coordinator.registerAttempt({
          requestId: base.requestId,
          runId: FactoryRunId.make(target.runId),
          stepId: base.stepId,
          parentStepId: null,
          attemptId: base.attemptId,
          label: "Child",
        });
        return yield* delivery.continueTurn({
          ...base,
          fromTurnEpoch: 1,
          deliveries: [
            { commandId: CommandId.make("command:a"), deliveryId: "command:a#2", content: "Go." },
          ],
        });
      }).pipe(
        Effect.provide(
          SteeringUpstreamDelivery.layer.pipe(
            Layer.provideMerge(FactoryCoordinator.layer),
            Layer.provideMerge(Sqlite.layerMemory),
            Layer.provide(Layer.merge(threads, instances)),
          ),
        ),
      );
      assert.deepEqual(result, {
        _tag: "Dispatched",
        runId: RunId.make("run:continuation"),
        queuedAheadRunIds: [RunId.make("run:waiting")],
      });
    }),
);

// Sol R4-1: upstream failed the dispatch, maybe with no receipt: an error, never a refusal.
it.effect("reports a continuation's dispatch error as an error, not a refusal", () =>
  Effect.gen(function* () {
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadRecords: () =>
        Effect.succeed({
          thread: { projectId: ProjectId.make("project:1") },
          runs: [
            {
              id: target.runId,
              ordinal: 1,
              status: "completed",
              providerInstanceId: "codex",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "m" },
            },
          ],
        }) as never,
      sendToThread: (input) =>
        Effect.fail(
          new OrchestratorDispatchError({
            commandId: input.commandId,
            commandType: "message.dispatch",
            cause: "projection state missing",
          }),
        ),
    });
    const instances = Layer.mock(ProviderInstanceRegistry)({
      getInstance: () => Effect.succeed({ driverKind: "codex" } as never),
    });
    const result = yield* Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const delivery = yield* SteeringDeliveryAdapter;
      yield* coordinator.registerAttempt({
        requestId: base.requestId,
        runId: FactoryRunId.make(target.runId),
        stepId: base.stepId,
        parentStepId: null,
        attemptId: base.attemptId,
        label: "Child",
      });
      return yield* delivery.continueTurn({
        ...base,
        fromTurnEpoch: 1,
        deliveries: [
          { commandId: CommandId.make("command:a"), deliveryId: "command:a#2", content: "Go." },
        ],
      });
    }).pipe(
      Effect.result,
      Effect.provide(
        SteeringUpstreamDelivery.layer.pipe(
          Layer.provideMerge(FactoryCoordinator.layer),
          Layer.provideMerge(Sqlite.layerMemory),
          Layer.provide(Layer.merge(threads, instances)),
        ),
      ),
    );
    assert.isTrue(Result.isFailure(result));
  }),
);

// The turn-end hook on a real factory_turns row, with signals, receipts and a fake routing.
const withTurnHook = <A, E>(
  routing: Layer.Layer<SteeringRouting>,
  body: (input: {
    readonly receipt: (providerTurnId: string, deliveryId: string) => Effect.Effect<void>;
    readonly endTurn: (providerTurnId: string) => Effect.Effect<FactoryTurnEpoch>;
  }) => Effect.Effect<A, E, never>,
  acknowledger = false,
  closes: Array<unknown> = [],
) =>
  Effect.gen(function* () {
    const signals = yield* SteeringSignals.FactorySteerSignals;
    const hooks = yield* FactoryTurnHooks;
    const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
    yield* coordinator.registerAttempt({
      requestId: base.requestId,
      runId: FactoryRunId.make(target.runId),
      stepId: base.stepId,
      parentStepId: null,
      attemptId: base.attemptId,
      label: "Child",
    });
    return yield* body({
      receipt: (providerTurnId, deliveryId) =>
        signals.steerUpdated({
          driver: ProviderDriverKind.make("codex"),
          messageId: factorySteerMessageId({ providerTurnId, deliveryId }),
          status: "completed",
          nativeReceipt: true,
        }),
      endTurn: (providerTurnId) =>
        Effect.gen(function* () {
          const turnEpoch = yield* coordinator.beginTurn(base.attemptId, providerTurnId);
          const ended = { attemptId: base.attemptId, turnEpoch, reason: "completed" } as const;
          yield* coordinator.endTurn(ended);
          yield* hooks.turnEnded(ended);
          return turnEpoch;
        }).pipe(Effect.orDie),
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SteeringSignals.layer,
        SteeringRuntime.layerTurnHooksOnRouting,
        acknowledger ? SteeringSignals.layerAcknowledger : Layer.empty,
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            SteeringSignals.layerReceipts,
            routing,
            Layer.succeed(SteeringActionScan.SteeringActionScan, {
              scan: Effect.void,
              requestClose: (input) => Effect.sync(() => closes.push({ close: input })),
            }),
          ),
        ),
        Layer.provideMerge(FactoryCoordinator.layer),
        Layer.provideMerge(Sqlite.layerMemory),
      ),
    ),
  );

it.effect("applies the turn's receipt seen just before it ends ahead of that turn end", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const epoch = yield* withTurnHook(
      fakeRouting(calls),
      ({ receipt, endTurn }) =>
        Effect.gen(function* () {
          yield* receipt("provider-turn:live", "command:a#1");
          yield* receipt("provider-turn:live", "command:a#1");
          return yield* endTurn("provider-turn:live");
        }),
      false,
      calls,
    );
    // Q4: the turn's Applied window closes after its receipts and before any continuation.
    assert.deepEqual(calls, [
      {
        commandId: CommandId.make("command:a"),
        deliveryId: "command:a#1",
        level: "recorded",
        observedAtMs: 0,
        closingTurn: { attemptId: base.attemptId, turnEpoch: epoch },
      },
      {
        close: { attemptId: base.attemptId, turnEpoch: epoch, nativeTurnRef: "provider-turn:live" },
      },
      { turnEnded: { attemptId: base.attemptId, turnEpoch: epoch } },
    ]);
  }),
);

it.effect("leaves another turn's failing receipt to the worker, never this turn's end", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const unused = () => Effect.die("unused");
    const routing = Layer.succeed(
      SteeringRouting,
      SteeringRouting.of({
        route: unused,
        acknowledge: (input) =>
          input.deliveryId === "command:other#1"
            ? Effect.die("write failed")
            : Effect.sync(() => calls.push(input.deliveryId)).pipe(Effect.as({ recorded: true })),
        expireToolWaits: unused,
        followUpRevisions: unused,
        rerouteKeptChanging: unused,
        observeLate: (input) =>
          Effect.sync(() => calls.push({ late: input })).pipe(Effect.as({ recorded: true })),
        turnEnded: (input) =>
          Effect.sync(() => calls.push(`ended:${input.turnEpoch}`)).pipe(
            Effect.as({ continued: 0 }),
          ),
        resumeContinuations: unused,
        releaseFrozen: unused,
        routeToCurrent: unused,
        turnStarted: () => Effect.void,
        attemptEnded: () => Effect.void,
        attemptRegistered: () => Effect.void,
        settleEndedContinuations: () => Effect.succeed(0),
        carryReleased: () => Effect.succeed(0),
        endDeadSessionTies: () => Effect.succeed(0),
      }),
    );
    const epoch = yield* withTurnHook(routing, ({ receipt, endTurn }) =>
      Effect.gen(function* () {
        yield* receipt("provider-turn:other", "command:other#1");
        yield* receipt("provider-turn:live", "command:a#1");
        return yield* endTurn("provider-turn:live");
      }),
    );
    assert.deepEqual(calls, ["command:a#1", `ended:${epoch}`]);
  }),
);

it.effect("keeps a receipt whose write failed, so its turn end applies it", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const failedOnce = yield* Deferred.make<void>();
    const secondHandedOver = yield* Deferred.make<void>();
    const unused = () => Effect.die("unused");
    const routing = Layer.succeed(
      SteeringRouting,
      SteeringRouting.of({
        route: unused,
        acknowledge: (input) =>
          Effect.gen(function* () {
            calls.push(input.deliveryId);
            if (calls.length === 1) {
              yield* Deferred.succeed(failedOnce, undefined);
              return yield* Effect.die("write failed");
            }
            if (input.deliveryId === "command:b#1") {
              yield* Deferred.succeed(secondHandedOver, undefined);
            }
            return { recorded: true };
          }),
        expireToolWaits: unused,
        followUpRevisions: unused,
        rerouteKeptChanging: unused,
        observeLate: (input) =>
          Effect.sync(() => calls.push({ late: input })).pipe(Effect.as({ recorded: true })),
        turnEnded: (input) =>
          Effect.sync(() => calls.push(`ended:${input.turnEpoch}`)).pipe(
            Effect.as({ continued: 0 }),
          ),
        resumeContinuations: unused,
        releaseFrozen: unused,
        routeToCurrent: unused,
        turnStarted: () => Effect.void,
        attemptEnded: () => Effect.void,
        attemptRegistered: () => Effect.void,
        settleEndedContinuations: () => Effect.succeed(0),
        carryReleased: () => Effect.succeed(0),
        endDeadSessionTies: () => Effect.succeed(0),
      }),
    );
    const epoch = yield* withTurnHook(
      routing,
      ({ receipt, endTurn }) =>
        Effect.gen(function* () {
          yield* receipt("provider-turn:live", "command:a#1");
          yield* Deferred.await(failedOnce);
          // A later wake runs after the failed hand-over finished.
          yield* receipt("provider-turn:live", "command:b#1");
          yield* Deferred.await(secondHandedOver);
          return yield* endTurn("provider-turn:live");
        }),
      true,
    );
    // a#1 failed in the worker, then the worker or the turn end retried it before the end.
    const ended = calls.indexOf(`ended:${epoch}`);
    assert.equal(ended, calls.length - 1);
    assert.isAtLeast(calls.slice(1, ended).filter((call) => call === "command:a#1").length, 1);
  }),
);

// Real routing on the real adapter: what each harness is offered when a turn is open.
const routeThroughAdapter = (
  driver: string,
  turnEpoch: number | null = 7,
  kind: "steer" | "queue" = "steer",
) => {
  const upstream = adapter(driver);
  const send = {
    commandId: CommandId.make("command:a"),
    author: SteeringAuthorId.make("pm:alice"),
    requestId: base.requestId,
    target: { stepId: base.stepId, seenAttemptId: base.attemptId },
    expectedIntentRevision: FactoryIntentRevision.make(0),
    kind,
    content: "Use the new icon.",
  };
  return Effect.gen(function* () {
    const receipts = yield* SteeringReceipts.SteeringReceipts;
    const routing = yield* SteeringRouting;
    yield* receipts.receive(send);
    return { outcome: yield* routing.route(send.commandId), steered: upstream.steered };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SteeringRoutingModule.layerWith({
          toolWaitBoundMs: SteeringRoutingModule.DEFAULT_TOOL_WAIT_BOUND_MS,
        }),
        SteeringReceipts.layer,
      ).pipe(
        Layer.provideMerge(Layer.succeed(SteeringDeliveryAdapter, upstream.service)),
        Layer.provideMerge(FactoryDrainControl.layer),
        Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
        Layer.provideMerge(
          FakeSteeringCoordinator.layer({
            step: { _tag: "Active", currentAttemptId: base.attemptId },
            turnEpoch,
          }),
        ),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );
};

it.effect("never steers an unproven Claude session, which takes it next turn; Codex gets it", () =>
  Effect.gen(function* () {
    // B1-14: it waits for the turn's continuation instead (Change A).
    const claude = yield* routeThroughAdapter("claudeAgent");
    assert.deepEqual(claude.outcome, { _tag: "Offered", nextTurn: true });
    assert.deepEqual(claude.steered, []);
    const codex = yield* routeThroughAdapter("codex");
    assert.equal(codex.outcome._tag, "Offered");
    assert.equal(codex.steered.length, 1);
    // Codex can take one in a run; with no turn open it is not sent, for that reason (Sol S12).
    const between = yield* routeThroughAdapter("codex", null);
    assert.deepEqual(between.outcome, { _tag: "Blocked", reason: "no_open_turn" });
    assert.deepEqual(between.steered, []);
    // A queued Send needs the next turn, even with a Codex turn open (Sol S13): it waits for that
    // turn's continuation (B1-14), never steered into the open one.
    const queued = yield* routeThroughAdapter("codex", 7, "queue");
    assert.deepEqual(queued.outcome, { _tag: "Offered", nextTurn: true });
    assert.deepEqual(queued.steered, []);
    const unknown = yield* routeThroughAdapter("opencode");
    assert.deepEqual(unknown.outcome, { _tag: "Blocked", reason: "adapter_cannot_deliver" });
  }),
);

// Fable 23:13 UTC (option B) and 23:40 UTC (R3-1): read only, by the continuation's own message
// id, never a send, so an archived thread still answers.
it.effect("asks upstream's command receipts what it holds of a continuation", () =>
  Effect.gen(function* () {
    const asked: Array<string> = [];
    const messageOf = (fromTurnEpoch: number) =>
      factoryContinuationMessageId({ attemptId: base.attemptId, fromTurnEpoch });
    // Epoch 1 accepted into run:continuation; 2 never received; 3 rejected; 4 accepted, its run
    // not readable yet.
    const receipts = (answer: "read" | "error") =>
      Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
        // Steering never commits a receipt itself; only the delivery status is read.
        prepareCommit: () => {
          throw new Error("prepareCommit is not used by steering delivery");
        },
        getByCommandId: (commandId) =>
          Effect.suspend(() => {
            asked.push(commandId);
            if (answer === "error") {
              return Effect.fail(
                new CommandReceiptStore.CommandReceiptStoreReadError({ commandId }),
              );
            }
            const status =
              commandId === CommandId.make(messageOf(3))
                ? "rejected"
                : commandId === CommandId.make(messageOf(2))
                  ? undefined
                  : "accepted";
            return Effect.succeed(
              status === undefined
                ? Option.none()
                : Option.some({
                    status,
                    commandId,
                    commandType: "message.dispatch",
                    threadId:
                      commandId === CommandId.make(messageOf(5))
                        ? ThreadId.make("other")
                        : target.threadId,
                  } as never),
            );
          }),
      });
    const runOf = (id: string, ordinal: number, status: string) => ({ id, ordinal, status });
    const upstream = Layer.merge(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadRecords: (threadId, _fields, filter) =>
          Effect.sync(() => {
            assert.strictEqual(threadId, target.threadId);
            return {
              messages:
                filter?.messageIds?.[0] === messageOf(1) || filter?.messageIds?.[0] === messageOf(6)
                  ? [
                      {
                        id: filter.messageIds[0],
                        runId: "run:continuation",
                        text: continuationText(["Go."]),
                        threadId,
                        role: "user",
                        createdBy: "system",
                        creationSource: "server",
                      },
                    ]
                  : [],
              runs: [
                runOf("run:done", 1, "completed"),
                runOf("run:waiting", 2, "queued"),
                {
                  ...runOf("run:continuation", 3, "queued"),
                  threadId,
                  userMessageId: messageOf(1),
                },
                runOf("run:after", 4, "queued"),
              ],
            };
          }) as never,
        sendToThread: () => Effect.die("never sends"),
      }),
      Layer.mock(ProviderInstanceRegistry)({}),
    );
    const sentOn = (
      layer: Layer.Layer<CommandReceiptStore.CommandReceiptStoreV2> | Layer.Layer<never>,
      fromTurnEpoch: number,
      content?: string,
    ) =>
      Effect.gen(function* () {
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        yield* coordinator.registerAttempt({
          ...base,
          runId: FactoryRunId.make(target.runId),
          parentStepId: null,
          label: "Child",
        });
        const delivery = yield* SteeringDeliveryAdapter;
        return yield* delivery.continuationSent({
          attemptId: base.attemptId,
          fromTurnEpoch,
          ...(content ? { textSha256: sha256Hex(continuationText([content])) } : {}),
        });
      }).pipe(
        Effect.result,
        Effect.provide(
          SteeringUpstreamDelivery.layer.pipe(
            Layer.provideMerge(FactoryCoordinator.layer),
            Layer.provideMerge(Sqlite.layerMemory),
            Layer.provide(Layer.merge(upstream, layer)),
          ),
        ),
      );
    const answers = [
      yield* sentOn(receipts("read"), 1),
      yield* sentOn(receipts("read"), 2),
      yield* sentOn(receipts("read"), 3),
      yield* sentOn(receipts("read"), 4),
      yield* sentOn(receipts("read"), 5),
      // A matching message points to a run started by another continuation.
      yield* sentOn(receipts("read"), 6),
      yield* sentOn(receipts("error"), 1),
      // No receipt store: it cannot say, so it never guesses.
      yield* sentOn(Layer.empty, 1),
    ];
    assert.deepStrictEqual(
      answers.map((answer) => (Result.isSuccess(answer) ? answer.success : "cannot answer")),
      [
        {
          _tag: "Held",
          runId: RunId.make("run:continuation"),
          queuedAheadRunIds: [RunId.make("run:waiting")],
        },
        { _tag: "Absent" },
        { _tag: "Rejected" },
        "cannot answer",
        "cannot answer",
        "cannot answer",
        "cannot answer",
        "cannot answer",
      ],
    );
    assert.deepStrictEqual(yield* sentOn(receipts("read"), 1, "Go."), answers[0]);
    assert.isTrue(Result.isFailure(yield* sentOn(receipts("read"), 1, "Previous correction.")));
    assert.deepStrictEqual(asked, [1, 2, 3, 4, 5, 6, 1, 1, 1].map(messageOf));
  }),
);

it.effect(
  "Sol R3 (real FactoryCoordinator): turn-end hook settles pending #r<rev> receipt after coordinator.endTurn while still rejecting post-turn and superseded receipts",
  () => {
    const runScenario = (
      scenario:
        | "normal_turn_end_codex"
        | "normal_turn_end_claude"
        | "late_after_turn_end"
        | "superseded_before_turn_end",
    ) => {
      const capabilities =
        scenario === "normal_turn_end_claude"
          ? { sameTurn: true, nextTurn: true, waitsForTools: true }
          : { sameTurn: true, nextTurn: true, waitsForTools: false };
      const deliveryLevel =
        scenario === "normal_turn_end_claude" ? ("accepted" as const) : ("recorded" as const);
      const baseLayer = Layer.mergeAll(
        SteeringRoutingModule.layerWith({
          toolWaitBoundMs: SteeringRoutingModule.DEFAULT_TOOL_WAIT_BOUND_MS,
        }),
        SteeringReceipts.layer,
      ).pipe(
        Layer.provideMerge(
          Layer.succeed(
            SteeringDeliveryAdapter,
            SteeringDeliveryAdapter.of({
              capabilities: () => Effect.succeed(capabilities),
              deliver: () => Effect.succeed({ _tag: "Pending" } as const),
              continueTurn: () => Effect.die("unused"),
              continuationEnded: () => Effect.die("unused"),
              continuationSent: () => Effect.die("unused"),
            }),
          ),
        ),
        Layer.provideMerge(FactoryDrainControl.layer),
        Layer.provideMerge(SteeringCoordinatorAdapter.layer),
        Layer.provideMerge(SteeringIdentity.layer),
        Layer.provideMerge(FactoryCoordinator.layer),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const fullLayer = Layer.mergeAll(
        SteeringSignals.layer,
        SteeringRuntime.layerTurnHooksOnRouting,
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            SteeringSignals.layerReceipts,
            Layer.succeed(SteeringActionScan.SteeringActionScan, {
              scan: Effect.void,
              requestClose: () => Effect.void,
            }),
          ),
        ),
        Layer.provideMerge(baseLayer),
      );

      return Effect.gen(function* () {
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const routing = yield* SteeringRouting;
        const receiptsService = yield* SteeringReceipts.SteeringReceipts;
        const signals = yield* SteeringSignals.FactorySteerSignals;
        const hooks = yield* FactoryTurnHooks;
        const sql = yield* SqlClient.SqlClient;

        const commandId = CommandId.make(`cmd:sol-r3:${scenario}`);
        const providerTurnId = `provider-turn:sol-r3:${scenario}`;
        yield* coordinator.registerAttempt({
          requestId: base.requestId,
          runId: FactoryRunId.make("run:1"),
          stepId: base.stepId,
          parentStepId: null,
          attemptId: base.attemptId,
          label: "Build",
        });
        const turnEpoch = yield* coordinator.beginTurn(base.attemptId, providerTurnId);
        yield* receiptsService.receive({
          commandId,
          author: SteeringAuthorId.make("pm:alice"),
          requestId: base.requestId,
          target: { stepId: base.stepId, seenAttemptId: base.attemptId },
          expectedIntentRevision: FactoryIntentRevision.make(0),
          kind: "steer",
          content: "Apply correction once.",
        });
        assert.strictEqual((yield* routing.route(commandId))._tag, "Offered", scenario);
        const deliveryId = `${commandId}#1`;
        assert.strictEqual(
          (yield* routing.acknowledge({
            commandId,
            deliveryId,
            level: deliveryLevel,
            observedAtMs: 1_000,
          })).recorded,
          true,
          scenario,
        );
        // Bind revision 1 and dispatch #r1 into the live open turn.
        yield* sql`
          INSERT INTO factory_steering_revisions (
            request_id, intent_revision, command_id, affected_step_ids_json, constraints_json,
            created_at
          ) VALUES (${base.requestId}, 1, ${commandId}, '[]', '[]', '2026-12-08T14:20:00.000Z')
        `;
        assert.strictEqual(yield* routing.followUpRevisions(), 1, scenario);
        const followUpDeliveryId = `${commandId}#r1`;

        const driver =
          scenario === "normal_turn_end_claude"
            ? ProviderDriverKind.make("claudeAgent")
            : ProviderDriverKind.make("codex");
        if (scenario === "normal_turn_end_codex" || scenario === "normal_turn_end_claude") {
          // Receipt was observed before turn completion, still queued in SteerReceipts.pending
          // because the background acknowledger has not drained it yet.
          yield* signals.steerUpdated({
            driver,
            messageId: factorySteerMessageId({
              providerTurnId,
              deliveryId: followUpDeliveryId,
            }),
            status: "completed",
            nativeReceipt: true,
          });
          // Exact FactoryIngestor ordering: coordinator.endTurn closes turn_open=0 BEFORE
          // turnHooks.turnEnded drains pending receipts and calls routing.turnEnded.
          const ended = {
            attemptId: base.attemptId,
            turnEpoch,
            reason: "completed",
          } as const;
          yield* coordinator.endTurn(ended);
          yield* hooks.turnEnded(ended);

          const [fu] = yield* sql<{
            readonly state: string;
            readonly failure: string | null;
          }>`
            SELECT state, failure FROM factory_steering_revision_followups
            WHERE command_id = ${commandId} AND delivery_id = ${followUpDeliveryId}
          `;
          assert.deepStrictEqual(fu, { state: "delivered", failure: null }, scenario);
          const [rev] = yield* sql<{ readonly revision_delivered: number | null }>`
            SELECT revision_delivered FROM factory_steering_commands
            WHERE command_id = ${commandId}
          `;
          assert.deepStrictEqual(rev, { revision_delivered: 1 }, scenario);
        } else if (scenario === "late_after_turn_end") {
          // Turn closes with no pending receipt, then a late background receipt arrives.
          const ended = {
            attemptId: base.attemptId,
            turnEpoch,
            reason: "completed",
          } as const;
          yield* coordinator.endTurn(ended);
          yield* hooks.turnEnded(ended);
          assert.strictEqual(
            (yield* routing.acknowledge({
              commandId,
              deliveryId: followUpDeliveryId,
              level: deliveryLevel,
              observedAtMs: 2_000,
            })).recorded,
            false,
            scenario,
          );
          const [fu] = yield* sql<{ readonly state: string; readonly failure: string | null }>`
            SELECT state, failure FROM factory_steering_revision_followups
            WHERE command_id = ${commandId} AND delivery_id = ${followUpDeliveryId}
          `;
          assert.strictEqual(fu?.state, "failed", scenario);
          const [rev] = yield* sql<{ readonly revision_delivered: number | null }>`
            SELECT revision_delivered FROM factory_steering_commands
            WHERE command_id = ${commandId}
          `;
          assert.deepStrictEqual(rev, { revision_delivered: null }, scenario);
        } else {
          // Attempt is superseded before turn-end drain: even if closingTurn is passed,
          // attempt_superseded rejects the follow-up receipt.
          yield* signals.steerUpdated({
            driver,
            messageId: factorySteerMessageId({
              providerTurnId,
              deliveryId: followUpDeliveryId,
            }),
            status: "completed",
            nativeReceipt: true,
          });
          yield* coordinator.registerAttempt({
            requestId: base.requestId,
            runId: FactoryRunId.make("run:superseded"),
            stepId: base.stepId,
            parentStepId: null,
            attemptId: FactoryAttemptId.make("attempt:superseded"),
            label: "Build retry",
          });
          yield* hooks.turnEnded({ attemptId: base.attemptId, turnEpoch, reason: "completed" });
          const [fu] = yield* sql<{ readonly state: string; readonly failure: string | null }>`
            SELECT state, failure FROM factory_steering_revision_followups
            WHERE command_id = ${commandId} AND delivery_id = ${followUpDeliveryId}
          `;
          assert.deepStrictEqual(fu, { state: "failed", failure: "attempt_superseded" }, scenario);
          const [rev] = yield* sql<{ readonly revision_delivered: number | null }>`
            SELECT revision_delivered FROM factory_steering_commands
            WHERE command_id = ${commandId}
          `;
          assert.deepStrictEqual(rev, { revision_delivered: null }, scenario);
        }
      }).pipe(Effect.provide(fullLayer));
    };

    return Effect.gen(function* () {
      yield* runScenario("normal_turn_end_codex");
      yield* runScenario("normal_turn_end_claude");
      yield* runScenario("late_after_turn_end");
      yield* runScenario("superseded_before_turn_end");
    });
  },
);
