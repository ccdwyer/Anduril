import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  FactoryRequestId,
  FactoryRunId,
  ProjectId,
  SnapshotId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../../config.ts";
import { SnapshotStorePort } from "../../b2/ports/SnapshotStorePort.ts";
import * as SnapshotHttpHandler from "./SnapshotHttpHandler.ts";
import { runFactorySnapshotMigrations } from "./SnapshotMigrations.ts";
import * as SnapshotStore from "./SnapshotStore.ts";

const testLayer = SnapshotHttpHandler.layer.pipe(
  Layer.provideMerge(SnapshotStore.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactorySnapshotMigrations())),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-snap-http-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "serves ambient snapshots with X-Factory-Evidence-Store: ambient, 403 without read scope, 404 on unknown",
  () =>
    Effect.gen(function* () {
      const store = yield* SnapshotStorePort;
      const handler = yield* SnapshotHttpHandler.SnapshotHttpHandler;

      const bytes = new TextEncoder().encode("ambient-png-bytes");
      const recorded = yield* store.recordFrame({
        requestId: FactoryRequestId.make("req:snap-http"),
        runId: FactoryRunId.make("run:1"),
        projectId: ProjectId.make("proj:1"),
        trigger: "interaction",
        sourceIdentity: "window:app",
        mimeType: "image/png",
        bytes,
      });
      if (recorded._tag !== "Recorded") {
        assert.fail(`Expected Recorded outcome, got ${recorded._tag}`);
      }

      const readSession = { subject: "user:pm", scopes: [AuthOrchestrationReadScope] };
      const noScopeSession = { subject: "user:guest", scopes: [] };

      const ok = yield* handler.handleHttpRequest(recorded.snapshot.snapshotId, readSession);
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.headers["X-Factory-Evidence-Store"], "ambient");
      assert.strictEqual(ok.headers["Cache-Control"], "private, no-store");
      assert.strictEqual(ok.headers["X-Content-Type-Options"], "nosniff");
      assert.deepStrictEqual(ok.body, bytes);

      const forbidden = yield* handler.handleHttpRequest(
        recorded.snapshot.snapshotId,
        noScopeSession,
      );
      assert.strictEqual(forbidden.status, 403);
      assert.strictEqual(forbidden.headers["X-Factory-Evidence-Store"], "ambient");

      const missing = yield* handler.handleHttpRequest(
        SnapshotId.make("snap:missing"),
        readSession,
      );
      assert.strictEqual(missing.status, 404);
      assert.strictEqual(missing.headers["X-Factory-Evidence-Store"], "ambient");

      // S1-02: factoryMediaResponseHeaders allows only safe inline types and sandboxes all others.
      assert.strictEqual(ok.headers["Content-Disposition"], undefined);
      assert.strictEqual(ok.headers["Content-Security-Policy"], undefined);

      const jsonHeaders = SnapshotHttpHandler.factoryMediaResponseHeaders("application/json");
      assert.strictEqual(jsonHeaders["Content-Disposition"], undefined);
      assert.strictEqual(jsonHeaders["Content-Security-Policy"], undefined);

      const htmlHeaders = SnapshotHttpHandler.factoryMediaResponseHeaders(
        "text/html; charset=utf-8",
      );
      assert.strictEqual(htmlHeaders["Content-Disposition"], "attachment");
      assert.strictEqual(htmlHeaders["Content-Security-Policy"], "default-src 'none'; sandbox");

      const svgHeaders = SnapshotHttpHandler.factoryMediaResponseHeaders("image/svg+xml");
      assert.strictEqual(svgHeaders["Content-Disposition"], "attachment");
      assert.strictEqual(svgHeaders["Content-Security-Policy"], "default-src 'none'; sandbox");
    }).pipe(Effect.provide(testLayer)),
);
