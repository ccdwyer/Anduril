import type { ProviderSessionId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryEventInput,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { FACTORY_COORDINATOR_EMITTER_PREFIX } from "@t3tools/shared/factoryActivity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import * as FactoryCoordinator from "./FactoryCoordinator.ts";
import {
  FACTORY_CPU_FLOOR_NS,
  type FactoryCpuUnknownCause,
  type SubtreeTotals,
  commandSubtrees,
  cpuDeltaNs,
  parseHelperOutput,
  parseProcessTable,
  subtreeTotals,
  subtreesReadable,
} from "./FactoryCpuProbe.ts";

/**
 * B1-3/B1-4: every 10 s, a check-in per open turn on a live session, and a probe per command wait
 * past its deadline: progress is output growth or CPU at the floor; no progress needs every signal
 * measured, else unknown. A session that is not live gets neither, so the panel shows Contact lost.
 */
const FACTORY_MONITOR_INTERVAL = "10 seconds";
const FACTORY_MONITOR_INTERVAL_MS = 10_000;

const COMMAND_WAIT_PREFIX = "item:";

export interface FactoryMonitorSources {
  readonly isLive: (providerSessionId: string) => Effect.Effect<boolean>;
  /**
   * Starts watching a command's output; true when watching starts now. A watch whose
   * subscription ends is dropped, so the next tick starts it again.
   */
  readonly track: (
    key: string,
    target: { readonly threadId: string; readonly itemId: string },
  ) => Effect.Effect<boolean>;
  /** Whether output grew since the last take, resetting it; undefined when nothing watches it. */
  readonly takeProgress: (key: string) => Effect.Effect<boolean | undefined>;
  /** Stops counting every command whose key is not kept. */
  readonly retain: (keep: ReadonlySet<string>) => Effect.Effect<void>;
  /**
   * CPU used under each thread's harness since that thread's previous sample, from one shared
   * process snapshot, keyed by thread id. Absent where the CPU signal does not apply (off macOS).
   */
  readonly sampleCpu?: (
    targets: ReadonlyArray<{ readonly providerSessionId: string; readonly threadId: string }>,
  ) => Effect.Effect<ReadonlyMap<string, FactoryCpuSample>>;
}

/** `sharedAcrossThreads` is known whenever the harness is; `sinceMs` starts the measured interval. */
export type FactoryCpuSample =
  | {
      readonly measured: true;
      readonly deltaNs: number;
      readonly sharedAcrossThreads: boolean;
      readonly sinceMs: number;
    }
  | {
      readonly measured: false;
      readonly cause: FactoryCpuUnknownCause;
      readonly sharedAcrossThreads?: boolean;
    };

const probeLabel = (
  probe: "progress" | "no_progress" | "unknown",
  outputGrew: boolean | undefined,
  cpuApplies: boolean,
) => {
  if (probe === "progress") return outputGrew ? "Output is still growing" : "Still using CPU";
  if (probe === "no_progress")
    return cpuApplies ? "No new output and CPU below threshold" : "No new output";
  return outputGrew === undefined ? "Output not visible yet" : "CPU use not visible";
};

export const monitorTick = Effect.fn("FactoryMonitor.tick")(function* (
  sources: FactoryMonitorSources,
) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
  const runners = yield* sql<{
    readonly request_id: string;
    readonly run_id: string;
    readonly step_id: string;
    readonly attempt_id: string;
    readonly lease_fence: number;
    readonly emitter_id: string;
    readonly epoch: number;
    readonly thread_id: string;
    readonly provider_session_id: string;
  }>`
    SELECT a.request_id, a.run_id, a.step_id, a.attempt_id, a.lease_fence, a.emitter_id, e.epoch,
      t.thread_id, t.provider_session_id
    FROM factory_attempts a
    JOIN factory_emitters e ON e.emitter_id = a.emitter_id
    JOIN factory_threads t ON t.emitter_id = a.emitter_id
    WHERE a.active = 1 AND a.turn_open = 1 AND t.provider_session_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM factory_ingest_quarantine q
        WHERE q.request_id=a.request_id AND q.released_at_ms IS NULL)
  `;
  const tracked = new Set<string>();
  const cpuSamples =
    sources.sampleCpu === undefined
      ? undefined
      : yield* sources.sampleCpu(
          runners.map((runner) => ({
            providerSessionId: runner.provider_session_id,
            threadId: runner.thread_id,
          })),
        );
  const checkRunner = Effect.fn("FactoryMonitor.checkRunner")(function* (
    runner: (typeof runners)[number],
  ) {
    const requestId = runner.request_id as FactoryRequestId;
    const attribution = {
      requestId,
      runId: runner.run_id as FactoryRunId,
      stepId: runner.step_id as FactoryStepId,
      attemptId: runner.attempt_id as FactoryAttemptId,
      turnEpoch: null,
      replayed: false,
      kind: "liveness",
    } as const;
    const live = yield* sources.isLive(runner.provider_session_id);
    if (!live) return;
    {
      const emitterId = runner.emitter_id as FactoryEmitterId;
      const emitterEpoch = runner.epoch as FactoryEmitterEpoch;
      const sourceSeq = yield* coordinator.allocateSourceSeq(emitterId, emitterEpoch);
      yield* coordinator.appendEvent({
        ...attribution,
        eventId: `monitor:${emitterId}:${emitterEpoch}:${sourceSeq}` as FactoryEventId,
        leaseFence: runner.lease_fence as FactoryLeaseFence,
        emitterId,
        emitterEpoch,
        sourceSeq: sourceSeq as FactoryEventInput["sourceSeq"],
        observedAt: yield* coordinator.now,
        label: "Runner checked in",
        // The server hosts the provider process, so it shares the coordinator's clock.
        payload: { type: "check_in", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      });
    }
    const projection = yield* coordinator.readProjection(requestId);
    const commands = Object.entries(projection.openWaits).filter(
      ([id, wait]) => wait.attemptId === runner.attempt_id && id.startsWith(COMMAND_WAIT_PREFIX),
    );
    for (const [waitId, wait] of commands) {
      if (wait.deadlineMs === null) continue;
      const key = `${requestId}\u0000${waitId}`;
      tracked.add(key);
      const fresh = yield* sources.track(key, {
        threadId: runner.thread_id,
        itemId: waitId.slice(COMMAND_WAIT_PREFIX.length),
      });
      const now = yield* coordinator.now;
      // Drain each interval, even before the deadline. Old output cannot prove current progress.
      const grew = fresh ? undefined : yield* sources.takeProgress(key);
      if (now - wait.openedAt < wait.deadlineMs) continue;
      // Only a started command can hang; a pending one may be waiting on you.
      const [item] = yield* sql<{ readonly status: string }>`
        SELECT status FROM factory_item_state
        WHERE item_key = ${waitId.slice(COMMAND_WAIT_PREFIX.length)}
      `;
      if (item?.status !== "running") continue;
      let cpu = cpuSamples?.get(runner.thread_id) ?? cpuUnknown("harness_pid_unknown");
      // A sibling can finish between samples while its CPU is still in the delta.
      if (commands.length > 1) cpu = cpuUnknown("shared_harness_busy");
      if (cpu.measured || cpu.sharedAcrossThreads === true) {
        const since = cpu.measured ? DateTime.formatIso(DateTime.makeUnsafe(cpu.sinceMs)) : null;
        const [busy] = yield* sql<{ readonly one: number }>`
          SELECT 1 AS one FROM orchestration_v2_projection_turn_items item
          JOIN orchestration_v2_projection_provider_threads provider
            ON provider.provider_thread_id = item.provider_thread_id
          WHERE provider.provider_session_id = ${runner.provider_session_id}
            AND item.turn_item_id <> ${waitId.slice(COMMAND_WAIT_PREFIX.length)}
            AND (${Number(cpu.sharedAcrossThreads === true)}=1 OR item.thread_id=${runner.thread_id})
            AND item.type = 'command_execution'
            AND (item.status = 'running' OR (${since} IS NOT NULL AND item.updated_at >= ${since}))
          LIMIT 1
        `;
        if (busy !== undefined) cpu = cpuUnknown("shared_harness_busy");
      }
      const cpuApplies = cpuSamples !== undefined;
      const cpuGrew = cpu.measured && cpu.deltaNs >= FACTORY_CPU_FLOOR_NS;
      const measuredSignals = [
        ...(grew === undefined ? [] : (["output"] as const)),
        ...(cpu.measured && cpuApplies ? (["cpu"] as const) : []),
      ];
      const grewSignals = [
        ...(grew ? (["output"] as const) : []),
        ...(cpuGrew && cpuApplies ? (["cpu"] as const) : []),
      ];
      const probe =
        grewSignals.length > 0
          ? "progress"
          : grew === undefined || (cpuApplies && !cpu.measured)
            ? "unknown"
            : "no_progress";
      const emitterId =
        `${FACTORY_COORDINATOR_EMITTER_PREFIX}monitor:${requestId}` as FactoryEmitterId;
      const emitterEpoch = 1 as FactoryEmitterEpoch;
      const sourceSeq = yield* coordinator.allocateSourceSeq(emitterId, emitterEpoch);
      yield* coordinator.appendEvent({
        ...attribution,
        eventId: `monitor:${emitterId}:${emitterEpoch}:${sourceSeq}` as FactoryEventId,
        leaseFence: null,
        emitterId,
        emitterEpoch,
        sourceSeq: sourceSeq as FactoryEventInput["sourceSeq"],
        observedAt: now,
        label: probeLabel(probe, grew, cpuApplies),
        payload: {
          type: "probe",
          waitId: waitId as never,
          probe,
          measuredSignals,
          grewSignals,
          // Recorded on every probe so the pilot shows whether the floor is right.
          ...(!cpuApplies
            ? {}
            : cpu.measured
              ? { cpuDeltaMs: Math.round(cpu.deltaNs / 1_000_000) }
              : { cpuDeltaMs: null, cpuUnknownCause: cpu.cause }),
        },
      });
    }
  });
  for (const runner of runners) {
    yield* checkRunner(runner).pipe(
      Effect.catchIf(
        (error) =>
          error._tag !== "FactoryCoordinatorError" ||
          !error.operation.endsWith(":read_only_recovery"),
        (error) =>
          Effect.logWarning("Factory runner check failed", {
            requestId: runner.request_id,
            attemptId: runner.attempt_id,
            reason: error._tag,
          }),
      ),
    );
  }
  yield* sources.retain(tracked);
});

const cpuUnknown = (
  cause: FactoryCpuUnknownCause,
  sharedAcrossThreads?: boolean,
): FactoryCpuSample =>
  sharedAcrossThreads === undefined
    ? { measured: false, cause }
    : { measured: false, cause, sharedAcrossThreads };

/**
 * The live CPU sampler (macOS). One `ps` for the tree, one helper run for every pid it needs, each
 * by absolute path with no shell and a timeout. A sample counts only against the same thread's
 * previous one, taken within one and a half intervals under the same harness process.
 */
export const makeCpuSampler = Effect.fn("FactoryMonitor.makeCpuSampler")(function* (
  helperPath: string | undefined,
) {
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const runner = yield* ProcessRunner.make();
  const baselines = new Map<string, { harness: string; totals: SubtreeTotals; at: number }>();
  const run = (command: string, args: ReadonlyArray<string>) =>
    runner
      .run({ command, args, env: { LC_ALL: "C" }, timeout: "5 seconds", maxOutputBytes: 4_000_000 })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout : undefined)),
        Effect.orElseSucceed(() => undefined),
      );
  return (
    targets: ReadonlyArray<{ readonly providerSessionId: string; readonly threadId: string }>,
  ) =>
    Effect.gen(function* () {
      const samples = new Map<string, FactoryCpuSample>();
      const all = (cause: FactoryCpuUnknownCause) => {
        for (const target of targets) samples.set(target.threadId, cpuUnknown(cause));
        return samples;
      };
      if (targets.length === 0) return samples;
      if (helperPath === undefined) return all("cpu_helper_unavailable");
      let plans: Array<{
        readonly threadId: string;
        readonly harnessPid: number;
        readonly subtrees: ReadonlyMap<number, ReadonlyArray<number>>;
        readonly sharedAcrossThreads: boolean;
      }> = [];
      let readings: ReturnType<typeof parseHelperOutput>;
      // A process that exits between `ps` and the helper spoils the read (about 1 in 20 reads beside
      // a loop that forks every second); one immediate re-read makes a spoiled probe rare.
      for (let attempt = 0; attempt < 2; attempt++) {
        const table = yield* run("/bin/ps", ["-A", "-o", "pid=,ppid="]);
        const rows = table === undefined ? undefined : parseProcessTable(table);
        if (rows === undefined) return all("process_table_failed");
        plans = [];
        const pids = new Set<number>();
        for (const target of targets) {
          const harness =
            sessions.harnessProcess === undefined
              ? undefined
              : yield* sessions.harnessProcess(
                  target.providerSessionId as ProviderSessionId,
                  target.threadId as ThreadId,
                );
          if (harness === undefined) {
            samples.set(target.threadId, cpuUnknown("harness_pid_unknown"));
            continue;
          }
          const subtrees = commandSubtrees(rows, harness.pid);
          plans.push({
            threadId: target.threadId,
            harnessPid: harness.pid,
            subtrees,
            sharedAcrossThreads: harness.sharedAcrossThreads,
          });
          pids.add(harness.pid);
          for (const members of subtrees.values()) for (const pid of members) pids.add(pid);
        }
        if (plans.length === 0) return samples;
        const asked = [...pids];
        const output = yield* run(helperPath, asked.map(String));
        readings = output === undefined ? undefined : parseHelperOutput(output, asked);
        if (readings === undefined) {
          for (const plan of plans) {
            samples.set(
              plan.threadId,
              cpuUnknown("cpu_helper_unavailable", plan.sharedAcrossThreads),
            );
          }
          return samples;
        }
        const read = readings;
        if (plans.every((plan) => subtreesReadable(plan.subtrees, read))) break;
      }
      if (readings === undefined) return samples;
      const at = yield* Clock.currentTimeMillis;
      for (const plan of plans) {
        const head = readings.get(plan.harnessPid);
        if (head == null) {
          samples.set(plan.threadId, cpuUnknown("harness_pid_unknown"));
          continue;
        }
        // A process that exited between `ps` and the helper leaves its CPU uncounted until the
        // reap lands on its parent; keep that sample out of the delta and of the baseline.
        if (!subtreesReadable(plan.subtrees, readings)) {
          samples.set(plan.threadId, cpuUnknown("process_changed", plan.sharedAcrossThreads));
          continue;
        }
        const harness = `${plan.harnessPid}:${head.start}`;
        const totals = subtreeTotals(plan.subtrees, readings);
        const previous = baselines.get(plan.threadId);
        baselines.set(plan.threadId, { harness, totals, at });
        samples.set(
          plan.threadId,
          previous !== undefined &&
            previous.harness === harness &&
            at - previous.at <= FACTORY_MONITOR_INTERVAL_MS * 1.5
            ? {
                measured: true,
                deltaNs: cpuDeltaNs(previous.totals, totals),
                sharedAcrossThreads: plan.sharedAcrossThreads,
                sinceMs: previous.at,
              }
            : cpuUnknown("no_baseline", plan.sharedAcrossThreads),
        );
      }
      for (const threadId of baselines.keys()) {
        if (!targets.some((target) => target.threadId === threadId)) baselines.delete(threadId);
      }
      return samples;
    });
});

/** Watches the command output hub. The first frame is the existing tail, not progress. */
export const makeLiveSources = Effect.fn("FactoryMonitor.makeLiveSources")(function* () {
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const hub = yield* CommandOutputHub.CommandOutputHub;
  const subscriptions = yield* FiberMap.make<string>();
  type Watch = { length: number | undefined; progressed: boolean | undefined };
  const watches = new Map<string, Watch>();
  const sources: FactoryMonitorSources = {
    isLive: (providerSessionId) => sessions.isLive(providerSessionId as ProviderSessionId),
    track: (key, target) =>
      watches.has(key)
        ? Effect.succeed(false)
        : Effect.suspend(() => {
            const watch: Watch = { length: undefined, progressed: false };
            watches.set(key, watch);
            const frames = hub.subscribe({
              threadId: target.threadId as ThreadId,
              itemId: target.itemId as TurnItemId,
            });
            return FiberMap.run(
              subscriptions,
              key,
              Stream.runForEach(frames, (frame) =>
                Effect.sync(() => {
                  if (frame.kind === "append") {
                    if (watch.length === undefined || frame.text.length === 0) return;
                    watch.length += frame.text.length;
                    watch.progressed = true;
                    return;
                  }
                  if (watch.length !== undefined && watch.progressed !== true) {
                    // A rewritten or truncated tail cannot establish silence or growth.
                    watch.progressed = frame.text.length > watch.length ? true : undefined;
                  }
                  watch.length = frame.text.length;
                }),
              ).pipe(
                Effect.ignore,
                Effect.ensuring(
                  Effect.sync(() => {
                    if (watches.get(key) === watch) watches.delete(key);
                  }),
                ),
              ),
            ).pipe(Effect.as(true));
          }),
    takeProgress: (key) =>
      Effect.sync(() => {
        const watch = watches.get(key);
        if (watch?.length === undefined) return undefined;
        const progressed = watch.progressed;
        watch.progressed = false;
        return progressed;
      }),
    retain: (keep) =>
      Effect.forEach(
        [...watches.keys()].filter((key) => !keep.has(key)),
        (key) =>
          Effect.suspend(() => {
            watches.delete(key);
            return FiberMap.remove(subscriptions, key);
          }),
        { discard: true },
      ),
  };
  return sources;
});

/**
 * T3CODE_FACTORY_CPU_HELPER, an absolute path. Its sha256 is logged at start for the run record;
 * a missing or unreadable helper leaves CPU unknown (`cpu_helper_unavailable`).
 */
const cpuHelperPath = Effect.gen(function* () {
  const configured = Option.getOrUndefined(
    yield* Config.String("T3CODE_FACTORY_CPU_HELPER").pipe(
      Config.option,
      Effect.orElseSucceed(() => Option.none<string>()),
    ),
  );
  if (configured === undefined || !configured.startsWith("/")) {
    yield* Effect.logWarning("Factory CPU helper not configured; CPU probes stay unknown");
    return undefined;
  }
  const runner = yield* ProcessRunner.make();
  const digest = yield* runner
    .run({ command: "/usr/bin/shasum", args: ["-a", "256", configured], timeout: "5 seconds" })
    .pipe(
      Effect.map((result) =>
        result.code === 0 ? /^[0-9a-f]{64}(?= )/.exec(result.stdout)?.[0] : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );
  if (digest === undefined) {
    yield* Effect.logWarning("Factory CPU helper unreadable; CPU probes stay unknown", {
      path: configured,
    });
    return undefined;
  }
  yield* Effect.logInfo("Factory CPU helper", { path: configured, sha256: digest });
  return configured;
});

/** Off unless T3CODE_FACTORY=1, like the ingestor. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    if (!enabled) return;
    const sources = yield* makeLiveSources();
    // B1-4 CPU signal: macOS only, from the helper built by scripts/factory-cpu-helper/build.sh.
    const sampleCpu =
      (yield* HostProcess.Platform) === "darwin"
        ? yield* makeCpuSampler(yield* cpuHelperPath)
        : undefined;
    yield* forkParked(
      monitorTick(sampleCpu === undefined ? sources : { ...sources, sampleCpu }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Factory monitor tick failed", { cause })),
        Effect.repeat(Schedule.spaced(FACTORY_MONITOR_INTERVAL)),
      ),
    );
  }),
);
