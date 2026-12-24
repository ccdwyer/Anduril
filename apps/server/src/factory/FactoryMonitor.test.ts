import { assert, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  OrchestrationV2CommandOutputError,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import {
  FACTORY_WAIT_THRESHOLDS,
  factoryActivityViewAt,
  factoryProbeCoverage,
} from "@t3tools/shared/factoryActivity";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as FactoryAdmission from "./FactoryAdmission.ts";
import * as FactoryCoordinator from "./FactoryCoordinator.ts";
import { ingestStoredEvent } from "./FactoryIngestor.ts";
import * as FactoryTurnHooks from "./FactoryTurnHooks.ts";
import {
  type FactoryCpuSample,
  type FactoryMonitorSources,
  makeCpuSampler,
  makeLiveSources,
  monitorTick,
} from "./FactoryMonitor.ts";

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

/** Scripted `ps` and helper output, one entry per call, in call order. */
const scriptedSpawner = (outputs: Record<string, Array<string>>) =>
  ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const stdout = outputs[(command as unknown as { command: string }).command]!.shift()!;
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(0),
        } as const),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

it.effect("re-reads once when a process exits between ps and the helper (Fable check 2)", () =>
  Effect.gen(function* () {
    // Harness 10 runs a hung command (20) beside a loop (30) whose short child 31 exits mid-read.
    const ps = "10 1\n20 10\n30 10\n31 30\n";
    const settled = "10 1\n20 10\n30 10\n";
    const reaped = "10 7 0 0\n20 8 0 0\n30 9 0 5\n";
    const spawner = scriptedSpawner({
      "/bin/ps": [ps, settled, settled],
      // 31's 5 ns land in 30's children time once 30 reaps it.
      "/helper": ["10 7 0 0\n20 8 0 0\n30 9 0 0\n31 -\n", reaped, reaped],
    });
    const sessions = {
      harnessProcess: () => Effect.succeed({ pid: 10, sharedAcrossThreads: false }),
    } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"];
    const sample = yield* makeCpuSampler("/helper").pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, sessions),
        ),
      ),
    );
    const target = [{ providerSessionId: "s", threadId: "t" }];
    // The spoiled read is retried, so this tick sets a baseline instead of reading process_changed.
    assert.deepStrictEqual(
      yield* sample(target),
      new Map([["t", { measured: false, cause: "no_baseline", sharedAcrossThreads: false }]]),
    );
    assert.deepStrictEqual(
      yield* sample(target),
      new Map([["t", { measured: true, deltaNs: 0, sharedAcrossThreads: false, sinceMs: 0 }]]),
    );
  }),
);

it.effect("re-reads a spoiled read against an existing baseline and measures the delta", () =>
  Effect.gen(function* () {
    // Tick 1 reads 31 alive (3 ns). On tick 2 it exits mid-read; the re-read finds it reaped into
    // 30's children time (8 ns), so the probe measures 5 ns instead of reading process_changed.
    const ps = "10 1\n20 10\n30 10\n31 30\n";
    const settled = "10 1\n20 10\n30 10\n";
    const spawner = scriptedSpawner({
      "/bin/ps": [ps, ps, settled],
      "/helper": [
        "10 7 0 0\n20 8 0 0\n30 9 0 0\n31 11 3 0\n",
        "10 7 0 0\n20 8 0 0\n30 9 0 0\n31 -\n",
        "10 7 0 0\n20 8 0 0\n30 9 0 8\n",
      ],
    });
    const sessions = {
      harnessProcess: () => Effect.succeed({ pid: 10, sharedAcrossThreads: false }),
    } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"];
    const sample = yield* makeCpuSampler("/helper").pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, sessions),
        ),
      ),
    );
    const target = [{ providerSessionId: "s", threadId: "t" }];
    assert.deepStrictEqual(
      yield* sample(target),
      new Map([["t", { measured: false, cause: "no_baseline", sharedAcrossThreads: false }]]),
    );
    assert.deepStrictEqual(
      yield* sample(target),
      new Map([["t", { measured: true, deltaNs: 5, sharedAcrossThreads: false, sinceMs: 0 }]]),
    );
  }),
);

/** 10 s past `test_run`'s deadline in force, so a wait opened that long ago is probed. */
const PAST_TEST_RUN_DEADLINE_MS = FACTORY_WAIT_THRESHOLDS.test_run.deadlineMs! + 10_000;

it.effect("keeps other requests observable when one runner cannot record its heartbeat", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* startTestRun("broken", 0);
    yield* startTestRun("healthy", 1000);
    const { sources, retained } = scripted({ live: true, progressed: false });
    yield* sql`CREATE TEMP TRIGGER fail_heartbeat BEFORE INSERT ON factory_events
        WHEN NEW.request_id='broken' BEGIN SELECT RAISE(ABORT, 'request unavailable'); END`;
    yield* monitorTick(sources).pipe(
      Effect.ensuring(sql`DROP TRIGGER fail_heartbeat`.pipe(Effect.orDie)),
    );
    assert.deepStrictEqual((yield* labels("healthy")).at(-1), ["Runner checked in", false]);
    assert.include(retained.at(-1) ?? [], "healthy\u0000item:healthy-cmd");
    assert.notInclude(retained.at(-1) ?? [], "broken\u0000item:broken-cmd");
    yield* monitorTick(sources);
    assert.deepStrictEqual((yield* labels("broken")).at(-1), ["Runner checked in", false]);
    assert.include(retained.at(-1) ?? [], "broken\u0000item:broken-cmd");
  }).pipe(Effect.provide(layer)),
);

it.layer(layer)("FactoryMonitor", (it) => {
  it.effect("suspends runner checks only for a quarantined request until release", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* startTestRun("held", 0);
      yield* startTestRun("other", 1_000);
      const { sources, retained } = scripted({ live: true, progressed: false });
      const sampled: string[][] = [];
      const tick = monitorTick({
        ...sources,
        sampleCpu: (targets) =>
          Effect.sync(() => {
            sampled.push(targets.map((t) => t.threadId));
            return new Map();
          }),
      });
      const before = yield* labels("held");
      yield* sql`INSERT INTO factory_ingest_quarantine(failed_sequence,project_id,request_id,since_ms)
        VALUES (42,'alpha','held',1)`;
      yield* tick;
      assert.deepStrictEqual(sampled[0], ["other"]);
      assert.deepStrictEqual(yield* labels("held"), before);
      assert.deepStrictEqual((yield* labels("other")).at(-1), ["Runner checked in", false]);
      assert.deepStrictEqual(retained.at(-1), ["other\u0000item:other-cmd"]);
      yield* sql`UPDATE factory_ingest_quarantine SET released_at_ms=2,released_by='owner'`;
      yield* tick;
      assert.include(sampled[1]!, "held");
      assert.deepStrictEqual((yield* labels("held")).at(-1), ["Runner checked in", false]);
    }),
  );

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
      yield* startTestRun("hang", PAST_TEST_RUN_DEADLINE_MS);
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
      // Register § 12.1, D5: `test_run` warns at 340 s with a 510 s deadline.
      const wait = projection.openWaits["item:hang-cmd"];
      assert.deepStrictEqual([wait?.warnMs, wait?.deadlineMs], [340_000, 510_000]);
      const view = factoryActivityViewAt(projection, yield* coordinator.now);
      assert.strictEqual(view.state, "appears_stuck");
    }),
  );

  it.effect("records an unseen interval as unknown, which breaks a no-progress run", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      yield* startTestRun("unseen", PAST_TEST_RUN_DEADLINE_MS);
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

  it.effect("reads a quiet build that uses CPU as progress and a hang as stuck (B1-4 CPU)", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      yield* startTestRun("quiet", PAST_TEST_RUN_DEADLINE_MS);
      let cpu: FactoryCpuSample = { measured: false, cause: "no_baseline" };
      const { sources } = scripted({ live: true, progressed: false });
      const withCpu: FactoryMonitorSources = {
        ...sources,
        sampleCpu: (targets) =>
          Effect.succeed(new Map(targets.map((target) => [target.threadId, cpu]))),
      };
      // First tick: fresh output watch and no CPU baseline, so unknown.
      yield* monitorTick(withCpu);
      cpu = { measured: true, deltaNs: 9_800_000_000, sharedAcrossThreads: false, sinceMs: 0 };
      yield* monitorTick(withCpu);
      yield* monitorTick(withCpu);
      // The build hangs: an idle sibling still ticks over, below the 0.10 s floor.
      cpu = { measured: true, deltaNs: 20_000_000, sharedAcrossThreads: false, sinceMs: 0 };
      for (let tick = 0; tick < 3; tick++) yield* monitorTick(withCpu);

      const events = yield* coordinator.readEvents({
        requestId: "quiet" as FactoryRequestId,
        afterSeq: 0,
      });
      const probes = events.flatMap((event) =>
        event.payload.type === "probe" ? [[event.label, event.payload] as const] : [],
      );
      assert.deepStrictEqual(
        probes.map(([label, payload]) => [
          label,
          payload.probe,
          payload.measuredSignals,
          payload.grewSignals,
          payload.cpuDeltaMs ?? payload.cpuUnknownCause,
        ]),
        [
          ["Output not visible yet", "unknown", [], [], "no_baseline"],
          ["Still using CPU", "progress", ["output", "cpu"], ["cpu"], 9_800],
          ["Still using CPU", "progress", ["output", "cpu"], ["cpu"], 9_800],
          ["No new output and CPU below threshold", "no_progress", ["output", "cpu"], [], 20],
          ["No new output and CPU below threshold", "no_progress", ["output", "cpu"], [], 20],
          ["No new output and CPU below threshold", "no_progress", ["output", "cpu"], [], 20],
        ],
      );
      const projection = yield* coordinator.readProjection("quiet" as FactoryRequestId);
      assert.strictEqual(
        factoryActivityViewAt(projection, yield* coordinator.now).state,
        "appears_stuck",
      );
      assert.strictEqual(factoryProbeCoverage(projection, "quiet-run"), "with_cpu");
    }),
  );

  it.effect("never reads no progress while the CPU signal applies but is unknown", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      yield* startTestRun("blind", PAST_TEST_RUN_DEADLINE_MS);
      const { sources } = scripted({ live: true, progressed: false });
      const withCpu: FactoryMonitorSources = {
        ...sources,
        sampleCpu: (targets) =>
          Effect.succeed(
            new Map(
              targets.map((target) => [
                target.threadId,
                { measured: false, cause: "cpu_helper_unavailable" } as const,
              ]),
            ),
          ),
      };
      for (let tick = 0; tick < 5; tick++) yield* monitorTick(withCpu);
      const events = yield* coordinator.readEvents({
        requestId: "blind" as FactoryRequestId,
        afterSeq: 0,
      });
      const probes = events.flatMap((event) =>
        event.payload.type === "probe" ? [event.payload] : [],
      );
      assert.deepStrictEqual(
        [
          ...new Set(
            probes.map(
              (payload) => `${payload.probe}:${payload.cpuDeltaMs}:${payload.cpuUnknownCause}`,
            ),
          ),
        ],
        ["unknown:null:cpu_helper_unavailable"],
      );
      const projection = yield* coordinator.readProjection("blind" as FactoryRequestId);
      assert.strictEqual(
        factoryActivityViewAt(projection, yield* coordinator.now).state,
        "longer_than_usual",
      );
    }),
  );

  it.effect("reads CPU as unknown while another thread on a shared harness runs a command", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const sql = yield* SqlClient.SqlClient;
      yield* startTestRun("shared", PAST_TEST_RUN_DEADLINE_MS);
      let cpu: FactoryCpuSample = {
        measured: false,
        cause: "no_baseline",
        sharedAcrossThreads: true,
      };
      const { sources } = scripted({ live: true, progressed: false });
      const withCpu: FactoryMonitorSources = {
        ...sources,
        sampleCpu: (targets) =>
          Effect.succeed(new Map(targets.map((target) => [target.threadId, cpu]))),
      };
      const lastProbe = Effect.gen(function* () {
        const events = yield* coordinator.readEvents({
          requestId: "shared" as FactoryRequestId,
          afterSeq: 0,
        });
        const probe = events
          .flatMap((event) => (event.payload.type === "probe" ? [event.payload] : []))
          .at(-1);
        return [probe?.probe, probe?.cpuDeltaMs, probe?.cpuUnknownCause];
      });
      // A thread that once ran on this session and now runs a command on another one.
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, provider_session_id, status, updated_at,
           payload_json)
        VALUES ('pt-old', 'moved', 'codex', 'shared-session', 'closed', '', '{}'),
          ('pt-new', 'moved', 'codex', 'other-session', 'active', '', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, provider_thread_id, ordinal, type, status, updated_at,
           payload_json)
        VALUES ('moved-cmd', 'moved', 'pt-new', 1, 'command_execution', 'running', '', '{}')
      `;
      yield* monitorTick(withCpu);
      cpu = { measured: true, deltaNs: 0, sharedAcrossThreads: true, sinceMs: 20_000 };
      yield* monitorTick(withCpu);
      assert.deepStrictEqual(yield* lastProbe, ["no_progress", 0, undefined]);
      // A sibling command that finished before the interval does not count; one that finished
      // during it (after the CPU read too) does, since its CPU may be in the delta.
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, provider_session_id, status, updated_at,
           payload_json)
        VALUES ('pt-done', 'done', 'codex', 'shared-session', 'active', '', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, provider_thread_id, ordinal, type, status, updated_at,
           payload_json)
        VALUES ('done-cmd', 'done', 'pt-done', 1, 'command_execution', 'completed',
          '1970-01-01T00:00:15.000Z', '{}')
      `;
      yield* monitorTick(withCpu);
      assert.deepStrictEqual(yield* lastProbe, ["no_progress", 0, undefined]);
      cpu = { measured: true, deltaNs: 9_000_000_000, sharedAcrossThreads: true, sinceMs: 10_000 };
      yield* monitorTick(withCpu);
      assert.deepStrictEqual(yield* lastProbe, ["unknown", null, "shared_harness_busy"]);
      cpu = { ...cpu, sharedAcrossThreads: false };
      yield* monitorTick(withCpu);
      assert.deepStrictEqual(yield* lastProbe, ["progress", 9000, undefined]);
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, provider_session_id, status, updated_at, payload_json)
        VALUES ('pt-same', 'shared', 'codex', 'shared-session', 'active', '', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, provider_thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('shared-cmd', 'shared', 'pt-same', 1, 'command_execution', 'running', '', '{}'),
          ('sibling', 'shared', 'pt-same', 2, 'command_execution', 'completed',
          '1970-01-01T00:00:15.000Z', '{}')`;
      yield* monitorTick(withCpu);
      assert.deepStrictEqual(yield* lastProbe, ["unknown", null, "shared_harness_busy"]);
      cpu = { ...cpu, sinceMs: 20_000 };
      yield* monitorTick(withCpu);
      assert.deepStrictEqual(yield* lastProbe, ["progress", 9000, undefined]);
      cpu = { ...cpu, sharedAcrossThreads: true };
      // Another thread on this session's app-server is running a command, before a baseline too.
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, provider_session_id, status, updated_at,
           payload_json)
        VALUES ('pt-other', 'other', 'codex', 'shared-session', 'active', '', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, provider_thread_id, ordinal, type, status, updated_at,
           payload_json)
        VALUES ('other-cmd', 'other', 'pt-other', 1, 'command_execution', 'running', '', '{}')
      `;
      yield* monitorTick(withCpu);
      assert.deepStrictEqual(yield* lastProbe, ["unknown", null, "shared_harness_busy"]);
      cpu = { measured: false, cause: "no_baseline", sharedAcrossThreads: true };
      yield* monitorTick(withCpu);
      assert.deepStrictEqual(yield* lastProbe, ["unknown", null, "shared_harness_busy"]);
    }),
  );

  it.effect("does not credit a sibling command’s CPU or stale pre-deadline output", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      yield* startTestRun("parallel", 1_000);
      const state = { live: true, progressed: true };
      const { sources } = scripted(state);
      const monitored: FactoryMonitorSources = {
        ...sources,
        takeProgress: () =>
          Effect.sync(() => {
            const grew = state.progressed;
            state.progressed = false;
            return grew;
          }),
        sampleCpu: () =>
          Effect.succeed(
            new Map([
              [
                "parallel",
                {
                  measured: true as const,
                  deltaNs: 2_000_000_000,
                  sharedAcrossThreads: false,
                  sinceMs: 0,
                },
              ],
            ]),
          ),
      };
      yield* monitorTick(monitored);
      yield* monitorTick(monitored);
      assert.isFalse(state.progressed);
      yield* ingestStoredEvent(
        stored("turn-item.updated", "parallel", {
          id: "parallel-other",
          threadId: "parallel",
          providerTurnId: "parallel-p1",
          type: "command_execution",
          status: "running",
          input: "npm run build",
          updatedAt: DateTime.makeUnsafe(yield* coordinator.now),
        }),
        { replayed: false },
      );
      yield* TestClock.adjust(PAST_TEST_RUN_DEADLINE_MS);
      yield* monitorTick(monitored);
      const projection = yield* coordinator.readProjection("parallel" as FactoryRequestId);
      assert.strictEqual(
        projection.openWaits["item:parallel-cmd"]?.probesAfterDeadline.at(-1)?.probe,
        "unknown",
      );
    }),
  );

  it.effect("sends neither check-ins nor probes while the session is not live", () =>
    Effect.gen(function* () {
      yield* startTestRun("gone", PAST_TEST_RUN_DEADLINE_MS);
      const before = (yield* labels("gone")).length;
      const { sources, retained } = scripted({ live: false, progressed: true });
      yield* monitorTick(sources);
      assert.strictEqual((yield* labels("gone")).length, before);
      assert.deepStrictEqual(retained.at(-1), []);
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
      yield* startTestRun("queued", PAST_TEST_RUN_DEADLINE_MS, "pending");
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
            : subscriptions === 3
              ? Stream.never
              : subscriptions === 4
                ? Stream.make(frame("replace", "previous"), frame("replace", "reset")).pipe(
                    Stream.concat(Stream.never),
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
          yield* sources.track("pending", target);
          yield* sources.track("reset", target);
          yield* settle;
          assert.isUndefined(yield* sources.takeProgress("pending"));
          assert.isUndefined(yield* sources.takeProgress("reset"));
          assert.isFalse(yield* sources.takeProgress("reset"));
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
