import * as SqlClient from "effect/sql/SqlClient";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../../config.ts";
import { SnapshotStorePort } from "./SnapshotStorePort.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import * as ExecutionLedgerStore from "../../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import { runFactorySnapshotMigrations } from "./SnapshotMigrations.ts";
import * as SnapshotRpc from "./SnapshotRpc.ts";
import * as SnapshotStore from "./SnapshotStore.ts";

const testLayer = SnapshotRpc.layer.pipe(
  Layer.provideMerge(SnapshotStore.layer),
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactorySnapshotMigrations())),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-snap-rpc-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect("serves listSnapshotsByRun and owner-gated setSnapshotProjectConfig", () =>
  Effect.gen(function* () {
    const store = yield* SnapshotStorePort;
    const rpc = yield* SnapshotRpc.SnapshotRpc;

    const projectId = ProjectId.make("proj:rpc");
    const runId = FactoryRunId.make("run:rpc");
    const ownerSession = {
      subject: "user:owner",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const mcpSession = {
      subject: MCP_CLIENT_SUBJECT,
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };

    const denied = yield* Effect.flip(
      rpc.setSnapshotProjectConfig({ projectId, enabled: false }, mcpSession),
    );
    assert.strictEqual(denied.reason, "not_permitted");

    const updated = yield* rpc.setSnapshotProjectConfig(
      {
        projectId,
        enabled: true,
        maxFrames: 50,
        sensitivePatterns: [TrimmedNonEmptyString.make("SecretWindow")],
      },
      ownerSession,
    );
    assert.strictEqual(updated.config.bounds.maxFrames, 50);

    yield* store.recordFrame({
      requestId: FactoryRequestId.make("req:snap-rpc"),
      runId,
      projectId,
      trigger: "interaction",
      sourceIdentity: "window:app",
      mimeType: "image/png",
      bytes: new TextEncoder().encode("frame-rpc"),
    });

    const listed = yield* rpc.listSnapshotsByRun({ runId }, ownerSession);
    assert.strictEqual(listed.snapshots.length, 1);
    assert.strictEqual(listed.usage.frames, 1);
    assert.strictEqual(listed.config.bounds.maxFrames, 50);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("S1-09: enforces ProjectRolePort read isolation on listSnapshotsByRun", () => {
  const roleStore = makeFakeProjectRoleStore();
  const projectA = ProjectId.make("proj:snap-a");
  const projectB = ProjectId.make("proj:snap-b");
  const alice = SteeringAuthorId.make("pm:alice");
  const bob = SteeringAuthorId.make("pm:bob");
  const aliceSession = {
    subject: "user:alice",
    scopes: [AuthOrchestrationReadScope],
  };
  const bobSession = {
    subject: "user:bob",
    scopes: [AuthOrchestrationReadScope],
  };
  const isolatedLayer = SnapshotRpc.layer.pipe(
    Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
    Layer.provideMerge(SnapshotStore.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactorySnapshotMigrations())),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-snap-rpc-iso-" })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeServices.layer),
  );

  return Effect.gen(function* () {
    roleStore.registerPrincipal({
      subject: "user:alice",
      actorId: alice,
      displayName: "Alice",
    });
    roleStore.registerPrincipal({
      subject: "user:bob",
      actorId: bob,
      displayName: "Bob",
    });
    yield* roleStore.service.setRole({ projectId: projectA, actorId: alice, role: "owner" });
    yield* roleStore.service.setRole({ projectId: projectB, actorId: bob, role: "owner" });

    const store = yield* SnapshotStorePort;
    const rpc = yield* SnapshotRpc.SnapshotRpc;
    const runId = FactoryRunId.make("run:snap-a");
    yield* store.recordFrame({
      requestId: FactoryRequestId.make("req:snap-a"),
      runId,
      projectId: projectA,
      trigger: "interaction",
      sourceIdentity: "window:app",
      mimeType: "image/png",
      bytes: new TextEncoder().encode("frame-a"),
    });

    const denied = yield* Effect.flip(rpc.listSnapshotsByRun({ runId }, bobSession));
    assert.strictEqual(denied.reason, "not_permitted");

    const ok = yield* rpc.listSnapshotsByRun({ runId }, aliceSession);
    assert.strictEqual(ok.snapshots.length, 1);

    const conflict = yield* Effect.flip(
      store.recordFrame({
        requestId: FactoryRequestId.make("req:snap-b"),
        runId,
        projectId: projectB,
        trigger: "interaction",
        sourceIdentity: "window:app",
        mimeType: "image/png",
        bytes: new TextEncoder().encode("frame-b-in-same-run"),
      }),
    );
    assert.strictEqual(conflict.reason, "invalid_config");

    // Simulate a legacy row hidden by the page limit, with the latest frame still owned by Alice.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_snapshots
      SELECT 'snap:legacy', request_id, run_id, ${projectB}, captured_at_ms, trigger,
             source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
      FROM factory_snapshots WHERE run_id = ${runId}`;
    yield* sql`UPDATE factory_snapshots SET captured_at_ms = 1 WHERE snapshot_id <> 'snap:legacy'`;
    const pageDenied = yield* Effect.flip(
      rpc.listSnapshotsByRun({ runId, limit: 1 }, aliceSession),
    );
    assert.strictEqual(pageDenied.reason, "not_permitted");
    const mixedDenied = yield* Effect.flip(rpc.listSnapshotsByRun({ runId }, aliceSession));
    assert.strictEqual(mixedDenied.reason, "not_permitted");
  }).pipe(Effect.provide(isolatedLayer));
});

it.effect("lets a project's PM read a run that has no snapshots yet", () => {
  const roleStore = makeFakeProjectRoleStore();
  const projectA = ProjectId.make("proj:snap-a");
  const projectB = ProjectId.make("proj:snap-b");
  const session = (name: string) => ({
    subject: `user:${name}`,
    scopes: [AuthOrchestrationReadScope],
  });
  const layer = SnapshotRpc.layer.pipe(
    Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
    Layer.provideMerge(SnapshotStore.layer),
    Layer.provideMerge(ExecutionLedgerStore.layerWith({ checkBuilds: false })),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactorySnapshotMigrations())),
    Layer.provideMerge(Layer.effectDiscard(runFactoryExecutionMigrations())),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-snap-rpc-empty-" })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeServices.layer),
  );
  return Effect.gen(function* () {
    for (const [name, projectId] of [
      ["alice", projectA],
      ["bob", projectB],
    ] as const) {
      const actorId = SteeringAuthorId.make(`pm:${name}`);
      roleStore.registerPrincipal({ subject: `user:${name}`, actorId, displayName: name });
      yield* roleStore.service.setRole({ projectId, actorId, role: "pm" });
    }
    const store = yield* SnapshotStorePort;
    const rpc = yield* SnapshotRpc.SnapshotRpc;
    const empty = FactoryRunId.make("run:snap-empty");

    const listed = yield* rpc.listSnapshotsByRun(
      { runId: empty, projectId: projectA },
      session("alice"),
    );
    assert.strictEqual(listed.snapshots.length, 0);
    assert.strictEqual(listed.config.projectId, projectA);
    const outsider = yield* Effect.flip(
      rpc.listSnapshotsByRun({ runId: empty, projectId: projectA }, session("bob")),
    );
    assert.strictEqual(outsider.reason, "not_permitted");

    // A run with recorded frames keeps its own project; the requested one cannot replace it.
    const recorded = FactoryRunId.make("run:snap-recorded");
    yield* store.recordFrame({
      requestId: FactoryRequestId.make("req:snap-a"),
      runId: recorded,
      projectId: projectA,
      trigger: "interaction",
      sourceIdentity: "window:app",
      mimeType: "image/png",
      bytes: new TextEncoder().encode("frame-a"),
    });
    const borrowed = yield* Effect.flip(
      rpc.listSnapshotsByRun({ runId: recorded, projectId: projectB }, session("bob")),
    );
    assert.strictEqual(borrowed.reason, "not_permitted");

    // The server knows an executing run's project, so naming another one reveals nothing.
    const owned = FactoryRunId.make("run:snap-b-owned");
    const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    yield* ledger.createCorrelation({
      projectId: projectB,
      requestId: "req:snap-b",
      pmThreadId: "req:snap-b",
      interpretedRunId: owned,
      workflowId: "factory.intake.triage",
      intentRevision: 0,
    });
    const named = yield* Effect.flip(
      rpc.listSnapshotsByRun({ runId: owned, projectId: projectA }, session("alice")),
    );
    const unnamed = yield* Effect.flip(rpc.listSnapshotsByRun({ runId: owned }, session("alice")));
    assert.deepStrictEqual([named.reason, named.message], [unnamed.reason, unnamed.message]);
    assert.strictEqual(named.reason, "not_permitted");
    const member = yield* rpc.listSnapshotsByRun({ runId: owned }, session("bob"));
    assert.strictEqual(member.config.projectId, projectB);
  }).pipe(Effect.provide(layer));
});
