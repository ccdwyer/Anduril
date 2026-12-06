import { assert, it } from "@effect/vitest";
import {
  type FactoryRequestId,
  OrchestrationV2CommandOutputError,
  type OrchestrationV2StoredEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { factoryActivityViewAt } from "@t3tools/shared/factoryActivity";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as FactoryAdmission from "./FactoryAdmission.ts";
import * as FactoryCoordinator from "./FactoryCoordinator.ts";
import { ingestStoredEvent } from "./FactoryIngestor.ts";
import * as FactoryTurnHooks from "./FactoryTurnHooks.ts";
import { type FactoryMonitorSources, makeLiveSources, monitorTick } from "./FactoryMonitor.ts";

let sequence = 0;
const stored = (type: string, threadId: string, payload: unknown) =>
  ({
    sequence: ++sequence,
    commandId: null,
    event: { type, threadId, occurredAt: DateTime.makeUnsafe(0), payload },
  }) as unknown as OrchestrationV2StoredEvent;

/** A thread with an open turn running `vp test run`, then `ageMs` of test-clock time passes. */
const startTestRun = (threadId: string, ageMs: number, status = "running") =>
  Effect.gen(function* () {
    const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
    const openedAt = yield* coordinator.now;
    const events = [
      stored("thread.created", threadId, {
        id: threadId,
        title: threadId,
        lineage: { parentThreadId: null, rootThreadId: threadId, relationshipToParent: null },
      }),
      stored("run-attempt.created", threadId, {
        id: `${threadId}-a1`,
        runId: `${threadId}-run`,
        status: "running",
      }),
      stored("provider-session.attached", threadId, { id: `${threadId}-session` }),
      stored("provider-turn.updated", threadId, {
        id: `${threadId}-p1`,
        runAttemptId: `${threadId}-a1`,
        status: "running",
        startedAt: DateTime.makeUnsafe(openedAt),
        completedAt: null,
      }),
      stored("turn-item.updated", threadId, {
        id: `${threadId}-cmd`,
        threadId,
        providerTurnId: `${threadId}-p1`,
        type: "command_execution",
        status,
        input: "vp test run",
        updatedAt: DateTime.makeUnsafe(openedAt),
      }),
    ];
    for (const event of events) yield* ingestStoredEvent(event, { replayed: false });
    yield* TestClock.adjust(ageMs);
  });

/** Scripted sources: liveness and per-tick output progress are set by the test. */
const scripted = (state: { live: boolean; progressed: boolean | undefined }) => {
  const tracked: string[][] = [];
  const retained: string[][] = [];
  const sources: FactoryMonitorSources = {
    isLive: () => Effect.succeed(state.live),
    track: (key, target) =>
      Effect.sync(() => {
        const fresh = !tracked.some(([known]) => known === key);
        if (fresh) tracked.push([key, target.itemId]);
        return fresh;
      }),
    takeProgress: () => Effect.sync(() => state.progressed),
    retain: (keep) => Effect.sync(() => void retained.push([...keep])),
  };
  return { sources, tracked, retained };
};

const labels = (requestId: string) =>
  Effect.gen(function* () {
    const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
    const events = yield* coordinator.readEvents({
      requestId: requestId as FactoryRequestId,
      afterSeq: 0,
    });
    return events.map((event): readonly [string, boolean] => [event.label, event.late]);
  });

const layer = Layer.mergeAll(
  FactoryCoordinator.layer,
  FactoryTurnHooks.layerNoop,
  FactoryAdmission.layerAdmitAll,
).pipe(Layer.provideMerge(Sqlite.layerMemory));

it.layer(layer)("FactoryMonitor", (it) => {
  it.effect("checks in on a live runner without moving the last useful action", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      yield* startTestRun("live", 1_000);
      const before = (yield* coordinator.readProjection("live" as FactoryRequestId)).lastUseful;
      const { sources } = scripted({ live: true, progressed: false });
      for (let tick = 0; tick < 3; tick++) yield* monitorTick(sources);

      assert.deepStrictEqual((yield* labels("live")).slice(-3), [
        ["Runner checked in", false],
        ["Runner checked in", false],
        ["Runner checked in", false],
      ]);
      const projection = yield* coordinator.readProjection("live" as FactoryRequestId);
      assert.deepStrictEqual(projection.lastUseful, before);
      // Before the deadline there is nothing to probe.
      assert.deepStrictEqual(projection.openWaits["item:live-cmd"]?.probesAfterDeadline, []);
    }),
  );

  it.effect("probes a breached wait from output growth and flags three no-progress probes", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      // test_run's deadline is 60 s.
      yield* startTestRun("hang", 70_000);
      const state: { live: boolean; progressed: boolean | undefined } = {
        live: true,
        progressed: true,
      };
      const { sources, tracked } = scripted(state);
      // The first tick starts counting output, so it has no interval to judge yet.
      yield* monitorTick(sources);
      yield* monitorTick(sources);
      state.progressed = false;
      for (let tick = 0; tick < 3; tick++) yield* monitorTick(sources);

      const probes = (yield* labels("hang")).filter(([label]) => label !== "Runner checked in");
      assert.deepStrictEqual(probes.slice(3), [
        ["Output not visible yet", false],
        ["Output is still growing", false],
        ["No new output", false],
        ["No new output", false],
        ["No new output", false],
      ]);
      assert.deepStrictEqual(tracked[0], ["hang\u0000item:hang-cmd", "hang-cmd"]);
      const projection = yield* coordinator.readProjection("hang" as FactoryRequestId);
      const view = factoryActivityViewAt(projection, yield* coordinator.now);
      assert.strictEqual(view.state, "appears_stuck");
    }),
  );

  it.effect("records an unseen interval as unknown, which breaks a no-progress run", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      yield* startTestRun("unseen", 70_000);
      const state: { live: boolean; progressed: boolean | undefined } = {
        live: true,
        progressed: false,
      };
      const { sources } = scripted(state);
      // Fresh watch (unknown), two no-progress probes, an ended watch (unknown), one more.
      for (let tick = 0; tick < 3; tick++) yield* monitorTick(sources);
      state.progressed = undefined;
      yield* monitorTick(sources);
      state.progressed = false;
      yield* monitorTick(sources);

      const events = yield* coordinator.readEvents({
        requestId: "unseen" as FactoryRequestId,
        afterSeq: 0,
      });
      const probes = events.flatMap((event) =>
        event.payload.type === "probe" ? [event.payload] : [],
      );
      assert.deepStrictEqual(
        probes.map((payload) => [payload.probe, payload.measuredSignals, payload.grewSignals]),
        [
          ["unknown", [], []],
          ["no_progress", ["output"], []],
          ["no_progress", ["output"], []],
          ["unknown", [], []],
          ["no_progress", ["output"], []],
        ],
      );
      const projection = yield* coordinator.readProjection("unseen" as FactoryRequestId);
      const view = factoryActivityViewAt(projection, yield* coordinator.now);
      assert.strictEqual(view.state, "longer_than_usual");
    }),
  );

  it.effect("sends neither check-ins nor probes while the session is not live", () =>
    Effect.gen(function* () {
      yield* startTestRun("gone", 70_000);
      const before = (yield* labels("gone")).length;
      const { sources } = scripted({ live: false, progressed: true });
      yield* monitorTick(sources);
      assert.strictEqual((yield* labels("gone")).length, before);
    }),
  );

  it.effect("stops counting output once the wait closes", () =>
    Effect.gen(function* () {
      const now = yield* (yield* FactoryCoordinator.FactoryCoordinator).now;
      yield* startTestRun("done", 1_000);
      const { sources, retained } = scripted({ live: true, progressed: false });
      yield* monitorTick(sources);
      const own = () => (retained.at(-1) ?? []).filter((key) => key.startsWith("done\u0000"));
      assert.deepStrictEqual(own(), ["done\u0000item:done-cmd"]);
      yield* ingestStoredEvent(
        stored("turn-item.updated", "done", {
          id: "done-cmd",
          threadId: "done",
          providerTurnId: "done-p1",
          type: "command_execution",
          status: "completed",
          input: "vp test run",
          exitCode: 0,
          updatedAt: DateTime.makeUnsafe(now),
        }),
        { replayed: false },
      );
      yield* monitorTick(sources);
      assert.deepStrictEqual(own(), []);
    }),
  );

  it.effect("does not probe a command that has not started", () =>
    Effect.gen(function* () {
      yield* startTestRun("queued", 70_000, "pending");
      const { sources } = scripted({ live: true, progressed: false });
      for (let tick = 0; tick < 4; tick++) yield* monitorTick(sources);
      // Check-ins continue; no probe can make a pending command look stuck.
      assert.deepStrictEqual(
        [...new Set((yield* labels("queued")).slice(3).map(([label]) => label))],
        ["Runner checked in"],
      );
    }),
  );

  it.effect("drops a watch whose subscription fails and watches again on the next tick", () =>
    Effect.gen(function* () {
      let subscriptions = 0;
      const frame = (kind: "replace" | "append", text: string) =>
        ({ kind, text, truncated: false, running: true }) as const;
      const hub = {
        subscribe: () =>
          ++subscriptions === 1
            ? Stream.fail(
                new OrchestrationV2CommandOutputError({
                  threadId: "w" as ThreadId,
                  message: "Lost the thread's event stream.",
                }),
              )
            : Stream.make(frame("replace", "tail"), frame("append", "more")).pipe(
                Stream.concat(Stream.never),
              ),
      } as unknown as CommandOutputHub.CommandOutputHubShape;
      const sessions = {
        isLive: () => Effect.succeed(true),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"];
      const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, {
        discard: true,
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const sources = yield* makeLiveSources();
          const target = { threadId: "w", itemId: "w-cmd" };
          assert.isTrue(yield* sources.track("w", target));
          yield* settle;
          // An ended watch has nothing to sample, so it can't become a no-progress probe.
          assert.isUndefined(yield* sources.takeProgress("w"));
          // The failed subscription ended, so the next tick starts a fresh watch.
          assert.isTrue(yield* sources.track("w", target));
          yield* settle;
          assert.isFalse(yield* sources.track("w", target));
          assert.isTrue(yield* sources.takeProgress("w"));
          assert.isFalse(yield* sources.takeProgress("w"));
          assert.strictEqual(subscriptions, 2);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(CommandOutputHub.CommandOutputHub, hub),
            Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, sessions),
          ),
        ),
      );
    }),
  );
});
