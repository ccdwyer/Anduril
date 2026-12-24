import { assert, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { SnapshotId } from "@t3tools/contracts/factorySnapshots";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../../config.ts";
import { SnapshotStorePort } from "./SnapshotStorePort.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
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
      assert.strictEqual(ok.headers["Cross-Origin-Resource-Policy"], "same-origin");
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

it.effect(
  "R2-S1-08: enforces ProjectRolePort authorization on ambient snapshot HTTP reads (fail closed -> 403)",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const projectA = ProjectId.make("proj:http-a");
    const projectB = ProjectId.make("proj:http-b");
    const alice = SteeringAuthorId.make("pm:alice");
    const bob = SteeringAuthorId.make("pm:bob");

    const isolatedLayer = SnapshotHttpHandler.layer.pipe(
      Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
      Layer.provideMerge(SnapshotStore.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactorySnapshotMigrations())),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-snap-http-iso-" })),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      roleStore.registerPrincipal({ subject: "user:alice", actorId: alice, displayName: "Alice" });
      roleStore.registerPrincipal({ subject: "user:bob", actorId: bob, displayName: "Bob" });
      yield* roleStore.service.setRole({ projectId: projectA, actorId: alice, role: "pm" });
      yield* roleStore.service.setRole({ projectId: projectB, actorId: bob, role: "pm" });

      const store = yield* SnapshotStorePort;
      const handler = yield* SnapshotHttpHandler.SnapshotHttpHandler;
      const bytes = new TextEncoder().encode("project-a-frame");
      const recorded = yield* store.recordFrame({
        requestId: FactoryRequestId.make("req:snap-a"),
        runId: FactoryRunId.make("run:snap-a"),
        projectId: projectA,
        trigger: "interaction",
        sourceIdentity: "window:app",
        mimeType: "image/png",
        bytes,
      });
      if (recorded._tag !== "Recorded") {
        assert.fail(`Expected Recorded outcome, got ${recorded._tag}`);
      }

      // Unmapped session -> 403.
      const unmapped = yield* handler.handleHttpRequest(recorded.snapshot.snapshotId, {
        subject: "user:stranger",
        scopes: [AuthOrchestrationReadScope],
      });
      assert.strictEqual(unmapped.status, 403);

      // Cross-project member -> 403 (never returns bytes).
      const crossProject = yield* handler.handleHttpRequest(recorded.snapshot.snapshotId, {
        subject: "user:bob",
        scopes: [AuthOrchestrationReadScope],
      });
      assert.strictEqual(crossProject.status, 403);
      assert.strictEqual(crossProject.body, "Snapshot access denied.");

      // Authorized project-a member -> 200 with bytes.
      const authorized = yield* handler.handleHttpRequest(recorded.snapshot.snapshotId, {
        subject: "user:alice",
        scopes: [AuthOrchestrationReadScope],
      });
      assert.strictEqual(authorized.status, 200);
      assert.deepStrictEqual(authorized.body, bytes);
    }).pipe(Effect.provide(isolatedLayer));
  },
);
