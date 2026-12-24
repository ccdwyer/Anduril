import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../../config.ts";
import { SnapshotStorePort } from "./SnapshotStorePort.ts";
import { runFactorySnapshotMigrations } from "./SnapshotMigrations.ts";
import * as SnapshotSampler from "./SnapshotSampler.ts";
import * as SnapshotStore from "./SnapshotStore.ts";

const REQUEST_ID = FactoryRequestId.make("req:sampler");
const STEP_ID = FactoryStepId.make("step:1");
const PROJECT_ID = ProjectId.make("proj:sampler");

const makeTestLayer = (events: Array<SnapshotSampler.AmbientEvidenceEvent>) =>
  SnapshotSampler.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(
        SnapshotSampler.SnapshotEvidenceEventSink,
        SnapshotSampler.SnapshotEvidenceEventSink.of({
          emit: (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
        }),
      ),
    ),
    Layer.provideMerge(SnapshotStore.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactorySnapshotMigrations())),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-snap-sampler-" })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeServices.layer),
  );

it.effect(
  "samples changed frames every 30s, pauses/resumes on sensitive surfaces, and tags ambient events",
  () => {
    const events: Array<SnapshotSampler.AmbientEvidenceEvent> = [];
    return Effect.gen(function* () {
      const sampler = yield* SnapshotSampler.SnapshotSampler;
      const store = yield* SnapshotStorePort;
      const runId = FactoryRunId.make("run:periodic");

      const samples: Array<SnapshotSampler.TargetWindowSample> = [
        { sourceIdentity: "win:target-1", bytes: new TextEncoder().encode("frame-a") },
        { sourceIdentity: "win:target-1", bytes: new TextEncoder().encode("frame-a") }, // duplicate
        {
          sourceIdentity: "win:target-1",
          surfaceLabel: "1Password Vault Unlock",
          bytes: new TextEncoder().encode("secret-frame"),
        }, // sensitive surface -> pause without throwing
        { sourceIdentity: "win:target-1", bytes: new TextEncoder().encode("frame-b") }, // resumed!
      ];
      let idx = 0;

      const completedTicks = yield* Queue.unbounded<number>();
      const fiber = yield* Effect.forkChild(
        sampler.runPeriodicSampler({
          requestId: REQUEST_ID,
          runId,
          stepId: STEP_ID,
          projectId: PROJECT_ID,
          expectedSourceIdentity: "win:target-1",
          maxTicks: 4,
          captureFrame: () => Effect.sync(() => samples[idx++] ?? null),
          onTickComplete: (tick) => Queue.offer(completedTicks, tick).pipe(Effect.asVoid),
        }),
      );

      // Wait for each tick to finish its I/O and park on the 30s sleep, then advance TestClock.
      assert.strictEqual(yield* Queue.take(completedTicks), 1);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(30));

      assert.strictEqual(yield* Queue.take(completedTicks), 2);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(30));

      assert.strictEqual(yield* Queue.take(completedTicks), 3);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(30));

      assert.strictEqual(yield* Queue.take(completedTicks), 4);
      const result = yield* Fiber.join(fiber);
      assert.strictEqual(result.ticks, 4);
      assert.isNull(result.stopReason);

      const listed = yield* store.listByRun(runId);
      assert.strictEqual(listed.snapshots.length, 2);
      assert.isNull(listed.usage.pausedReason);

      // Every emitted evidence event is tagged store: "ambient" with snapshotId.
      assert.strictEqual(events.length, 2);
      for (const event of events) {
        assert.strictEqual(event.payload.type, "evidence");
        assert.strictEqual(event.payload.store, "ambient");
        assert.strictEqual(event.payload.snapshotId, event.snapshot.snapshotId);
      }
    }).pipe(Effect.provide(makeTestLayer(events)));
  },
);

it.effect(
  "fails closed immediately on unknown/mismatched source identity and honors per-project off-switch",
  () => {
    const events: Array<SnapshotSampler.AmbientEvidenceEvent> = [];
    return Effect.gen(function* () {
      const sampler = yield* SnapshotSampler.SnapshotSampler;
      const store = yield* SnapshotStorePort;

      // 1. Unknown/mismatched source identity stops immediately.
      const runMismatch = FactoryRunId.make("run:mismatch");
      const stopped = yield* sampler.captureOnInteraction({
        requestId: REQUEST_ID,
        runId: runMismatch,
        projectId: PROJECT_ID,
        expectedSourceIdentity: "win:target-app",
        captureFrame: () =>
          Effect.succeed({
            sourceIdentity: "win:different-app",
            bytes: new TextEncoder().encode("wrong-window"),
          }),
      });
      assert.deepStrictEqual(stopped, { _tag: "Stopped", reason: "unknown_source" });
      const status = yield* store.getStatus(runMismatch, PROJECT_ID);
      assert.strictEqual(status.usage.pausedReason, "unknown_source");
      assert.isFalse(status.active);
      assert.strictEqual((yield* store.listByRun(runMismatch)).snapshots.length, 0);

      // Once stopped for unknown_source, subsequent samples remain stopped even if source matches.
      const stillStopped = yield* sampler.captureOnInteraction({
        requestId: REQUEST_ID,
        runId: runMismatch,
        projectId: PROJECT_ID,
        expectedSourceIdentity: "win:target-app",
        captureFrame: () =>
          Effect.succeed({
            sourceIdentity: "win:target-app",
            bytes: new TextEncoder().encode("late-frame"),
          }),
      });
      assert.deepStrictEqual(stillStopped, { _tag: "Stopped", reason: "unknown_source" });

      // 2. Per-project off-switch writes zero frames and does not invoke captureFrame.
      const offProject = ProjectId.make("proj:off");
      yield* store.setProjectCaptureEnabled({ projectId: offProject, enabled: false });
      const runOff = FactoryRunId.make("run:off");
      let captureCalls = 0;
      const offOutcome = yield* sampler.captureOnInteraction({
        requestId: REQUEST_ID,
        runId: runOff,
        projectId: offProject,
        expectedSourceIdentity: "win:target-app",
        captureFrame: () =>
          Effect.sync(() => {
            captureCalls += 1;
            return { sourceIdentity: "win:target-app", bytes: new TextEncoder().encode("never") };
          }),
      });
      assert.deepStrictEqual(offOutcome, { _tag: "Stopped", reason: "capture_disabled" });
      assert.strictEqual(captureCalls, 0);
      assert.strictEqual((yield* store.listByRun(runOff)).snapshots.length, 0);
      assert.strictEqual(events.length, 0);
    }).pipe(Effect.provide(makeTestLayer(events)));
  },
);
