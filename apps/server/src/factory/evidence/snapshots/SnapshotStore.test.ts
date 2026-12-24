import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { DEFAULT_SNAPSHOT_BOUNDS } from "@t3tools/contracts/factorySnapshots";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../../config.ts";
import { SnapshotStorePort } from "./SnapshotStorePort.ts";
import { runFactorySnapshotMigrations } from "./SnapshotMigrations.ts";
import * as SnapshotStore from "./SnapshotStore.ts";

const REQUEST_ID = FactoryRequestId.make("req:snap-store");
const PROJECT_ID = ProjectId.make("proj:snap");

const testLayer = SnapshotStore.layer.pipe(
  Layer.provideMerge(Layer.effectDiscard(runFactorySnapshotMigrations())),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-snap-store-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "enforces 200-frame default cap, 50 MiB byte cap, consecutive-frame dedup, and 7-day disk+DB sweep",
  () =>
    Effect.gen(function* () {
      const store = yield* SnapshotStorePort;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const run200 = FactoryRunId.make("run:200");
      // Default config enforces 200 frames & 50 MiB.
      const status0 = yield* store.getStatus(run200, PROJECT_ID);
      assert.strictEqual(status0.config.bounds.maxFrames, DEFAULT_SNAPSHOT_BOUNDS.maxFrames);
      assert.strictEqual(status0.config.bounds.maxBytes, DEFAULT_SNAPSHOT_BOUNDS.maxBytes);
      assert.strictEqual(status0.config.bounds.retentionDays, 7);

      // Record 200 distinct frames; the 201st frame is atomically refused with bounds_reached.
      const t0 = 1_700_000_000_000;
      for (let i = 0; i < 200; i += 1) {
        const outcome = yield* store.recordFrame({
          requestId: REQUEST_ID,
          runId: run200,
          projectId: PROJECT_ID,
          trigger: "sampler_30s",
          sourceIdentity: "window:vite-preview",
          mimeType: "image/png",
          bytes: new TextEncoder().encode(`frame-${i}`),
          capturedAtMs: t0 + i * 1_000,
        });
        assert.strictEqual(outcome._tag, "Recorded");
      }

      // Consecutive duplicate of frame-199 is deduplicated before bounds check.
      const dup = yield* store.recordFrame({
        requestId: REQUEST_ID,
        runId: run200,
        projectId: PROJECT_ID,
        trigger: "sampler_30s",
        sourceIdentity: "window:vite-preview",
        mimeType: "image/png",
        bytes: new TextEncoder().encode("frame-199"),
        capturedAtMs: t0 + 201_000,
      });
      assert.strictEqual(dup._tag, "Duplicate");

      // Distinct 201st frame hits bounds_reached atomically.
      const overflow = yield* store.recordFrame({
        requestId: REQUEST_ID,
        runId: run200,
        projectId: PROJECT_ID,
        trigger: "sampler_30s",
        sourceIdentity: "window:vite-preview",
        mimeType: "image/png",
        bytes: new TextEncoder().encode("frame-200"),
        capturedAtMs: t0 + 202_000,
      });
      assert.deepStrictEqual(overflow, { _tag: "Skipped", reason: "bounds_reached" });

      const listed = yield* store.listByRun(run200);
      assert.strictEqual(listed.snapshots.length, 200);
      assert.strictEqual(listed.usage.frames, 200);
      assert.strictEqual(listed.usage.pausedReason, "bounds_reached");

      // Check file exists on disk under <stateDir>/factory/snapshots/<runDir>/<sha>.png.
      const firstSnap = listed.snapshots[0]!;
      const firstFilePath = path.join(
        config.stateDir,
        "factory",
        "snapshots",
        "run_200",
        `${firstSnap.frameSha256}.png`,
      );
      assert.isTrue(yield* fs.exists(firstFilePath));

      // Read bytes back through SnapshotStore.
      const read = yield* store.readBytes(firstSnap.snapshotId);
      assert.deepStrictEqual(read.bytes, new TextEncoder().encode("frame-0"));

      yield* fs.writeFile(firstFilePath, new TextEncoder().encode("frame-X"));
      const altered = yield* Effect.flip(store.readBytes(firstSnap.snapshotId));
      assert.strictEqual(altered.reason, "not_found");

      // Byte bound enforcement on a separate run.
      const byteProject = ProjectId.make("proj:bytes");
      yield* store.setProjectCaptureEnabled({
        projectId: byteProject,
        enabled: true,
        maxFrames: 200,
        maxBytes: 20,
      });
      const runBytes = FactoryRunId.make("run:bytes");
      const okByte = yield* store.recordFrame({
        requestId: REQUEST_ID,
        runId: runBytes,
        projectId: byteProject,
        trigger: "interaction",
        sourceIdentity: "window:vite-preview",
        mimeType: "image/png",
        bytes: new Uint8Array(15).fill(1),
        capturedAtMs: t0,
      });
      assert.strictEqual(okByte._tag, "Recorded");
      const tooBig = yield* store.recordFrame({
        requestId: REQUEST_ID,
        runId: runBytes,
        projectId: byteProject,
        trigger: "interaction",
        sourceIdentity: "window:vite-preview",
        mimeType: "image/png",
        bytes: new Uint8Array(10).fill(2),
        capturedAtMs: t0 + 1_000,
      });
      assert.deepStrictEqual(tooBig, { _tag: "Skipped", reason: "bounds_reached" });

      // 7-day retention sweep deletes both DB rows and underlying files on disk, and decrements usage.
      const swept = yield* store.sweepExpired(t0 + 8 * 86_400_000);
      assert.strictEqual(swept.deletedSnapshots, 201);
      assert.isAbove(swept.freedBytes, 0);
      assert.isFalse(yield* fs.exists(firstFilePath));
      const afterSweep = yield* store.listByRun(run200);
      assert.strictEqual(afterSweep.snapshots.length, 0);
      assert.strictEqual(afterSweep.usage.frames, 0);
      assert.strictEqual(afterSweep.usage.bytes, 0);
      assert.strictEqual(afterSweep.usage.pausedReason, null);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "S1-16: hides expired frames before sweep and tolerates corrupt rel_path during sweepExpired",
  () =>
    Effect.gen(function* () {
      const store = yield* SnapshotStorePort;
      const sql = yield* SqlClient.SqlClient;
      const runExp = FactoryRunId.make("run:expiry-check");

      const rec = yield* store.recordFrame({
        requestId: REQUEST_ID,
        runId: runExp,
        projectId: PROJECT_ID,
        trigger: "interaction",
        sourceIdentity: "window:app",
        mimeType: "image/png",
        bytes: new TextEncoder().encode("expiring-frame"),
        capturedAtMs: 1_000,
      });
      if (rec._tag !== "Recorded") {
        assert.fail(`Expected Recorded, got ${rec._tag}`);
      }

      // Advance clock past 7-day expiry WITHOUT calling sweepExpired.
      yield* TestClock.setTime(1_000 + 8 * 86_400_000);
      const listed = yield* store.listByRun(runExp);
      assert.strictEqual(listed.snapshots.length, 0);
      const readErr = yield* Effect.flip(store.readBytes(rec.snapshot.snapshotId));
      assert.strictEqual(readErr.reason, "not_found");

      const fresh = yield* store.recordFrame({
        requestId: REQUEST_ID,
        runId: runExp,
        projectId: PROJECT_ID,
        trigger: "interaction",
        sourceIdentity: "window:app",
        mimeType: "image/png",
        bytes: new TextEncoder().encode("expiring-frame"),
      });
      if (fresh._tag !== "Recorded") assert.fail("Expired frames must not suppress a new capture");

      // Corrupt rel_path row must not throw an uncaught defect during sweepExpired.
      yield* sql`
        INSERT INTO factory_snapshots (
          snapshot_id, request_id, run_id, project_id, captured_at_ms, trigger,
          source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
        ) VALUES (
          'snap:corrupt-path', ${REQUEST_ID}, ${runExp}, ${PROJECT_ID}, 1000,
          'interaction', 'window:app', ${"a".repeat(64)}, 10, 'image/png',
          '../../etc/passwd', 2000
        )
      `;
      const swept = yield* store.sweepExpired(1_000 + 8 * 86_400_000);
      assert.strictEqual(swept.deletedSnapshots, 2);
      const usageAfter = (yield* store.listByRun(runExp)).usage;
      assert.strictEqual(usageAfter.frames, 1);
      assert.strictEqual(usageAfter.bytes, fresh.snapshot.bytes);
      assert.deepStrictEqual(
        (yield* store.readBytes(fresh.snapshot.snapshotId)).bytes,
        new TextEncoder().encode("expiring-frame"),
      );
    }).pipe(Effect.provide(testLayer)),
);
