import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  FactoryRequestId,
  FactoryRunId,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../../config.ts";
import { SnapshotStorePort } from "../../b2/ports/SnapshotStorePort.ts";
import { makeFakeProjectRoleStore } from "../../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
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

    // R2-S1-20: If a run contains a snapshot from another project (row 1+), access to EVERY
    // distinct projectId is checked rather than only row 0!
    yield* store.recordFrame({
      requestId: FactoryRequestId.make("req:snap-b"),
      runId,
      projectId: projectB,
      trigger: "interaction",
      sourceIdentity: "window:app",
      mimeType: "image/png",
      bytes: new TextEncoder().encode("frame-b-in-same-run"),
    });
    const mixedDenied = yield* Effect.flip(rpc.listSnapshotsByRun({ runId }, aliceSession));
    assert.strictEqual(mixedDenied.reason, "not_permitted");
  }).pipe(Effect.provide(isolatedLayer));
});
