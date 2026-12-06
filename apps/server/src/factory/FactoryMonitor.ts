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
  ProviderSessionId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { FACTORY_COORDINATOR_EMITTER_PREFIX } from "@t3tools/shared/factoryActivity";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { forkParked } from "../serverActivation.ts";
import * as FactoryCoordinator from "./FactoryCoordinator.ts";

/**
 * B1-3/B1-4: every 10 s, a check-in per open turn whose provider session is live, and a probe per
 * command wait past its deadline (progress = output grew; unknown when unseen). A session that is
 * not live gets neither, so the panel shows Contact lost rather than a hang.
 */
const FACTORY_MONITOR_INTERVAL = "10 seconds";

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
}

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
  `;
  const tracked = new Set<string>();
  for (const runner of runners) {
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
    if (live) {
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
    for (const [waitId, wait] of Object.entries(projection.openWaits)) {
      if (wait.deadlineMs === null || wait.attemptId !== runner.attempt_id) continue;
      if (!waitId.startsWith(COMMAND_WAIT_PREFIX)) continue;
      const key = `${requestId}\u0000${waitId}`;
      tracked.add(key);
      const fresh = yield* sources.track(key, {
        threadId: runner.thread_id,
        itemId: waitId.slice(COMMAND_WAIT_PREFIX.length),
      });
      const now = yield* coordinator.now;
      if (!live || now - wait.openedAt < wait.deadlineMs) continue;
      // Only a started command can hang; a pending one may be waiting on you.
      const [item] = yield* sql<{ readonly status: string }>`
        SELECT status FROM factory_item_state
        WHERE item_key = ${waitId.slice(COMMAND_WAIT_PREFIX.length)}
      `;
      if (item?.status !== "running") continue;
      // A watch that starts now (e.g. after a restart) has seen no interval, and one that ended
      // since `track` has nothing to judge: both are unknown, never no progress.
      const grew = fresh ? undefined : yield* sources.takeProgress(key);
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
        label:
          grew === undefined
            ? "Output not visible yet"
            : grew
              ? "Output is still growing"
              : "No new output",
        // Output only: the server has no handle on provider-run processes, so no CPU time.
        payload: {
          type: "probe",
          waitId: waitId as never,
          probe: grew === undefined ? "unknown" : grew ? "progress" : "no_progress",
          measuredSignals: grew === undefined ? [] : ["output"],
          grewSignals: grew ? ["output"] : [],
        },
      });
    }
  }
  yield* sources.retain(tracked);
});

/** Watches the command output hub. The first frame is the existing tail, not progress. */
export const makeLiveSources = Effect.fn("FactoryMonitor.makeLiveSources")(function* () {
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const hub = yield* CommandOutputHub.CommandOutputHub;
  const subscriptions = yield* FiberMap.make<string>();
  const watches = new Map<string, { progressed: boolean }>();
  const sources: FactoryMonitorSources = {
    isLive: (providerSessionId) => sessions.isLive(providerSessionId as ProviderSessionId),
    track: (key, target) =>
      watches.has(key)
        ? Effect.succeed(false)
        : Effect.suspend(() => {
            const watch = { progressed: false };
            watches.set(key, watch);
            let lastReplace: string | undefined;
            const frames = hub.subscribe({
              threadId: target.threadId as ThreadId,
              itemId: target.itemId as TurnItemId,
            });
            return FiberMap.run(
              subscriptions,
              key,
              Stream.runForEach(frames, (frame) =>
                Effect.sync(() => {
                  if (
                    frame.kind === "append" ||
                    (lastReplace !== undefined && frame.text !== lastReplace)
                  ) {
                    watch.progressed = true;
                  }
                  if (frame.kind === "replace") lastReplace = frame.text;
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
        if (watch === undefined) return undefined;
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

/** Off unless T3CODE_FACTORY=1, like the ingestor. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    if (!enabled) return;
    const sources = yield* makeLiveSources();
    yield* forkParked(
      monitorTick(sources).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Factory monitor tick failed", { cause })),
        Effect.repeat(Schedule.spaced(FACTORY_MONITOR_INTERVAL)),
      ),
    );
  }),
);
