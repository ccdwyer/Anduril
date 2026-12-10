import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import { makeFakeProjectRoleStore } from "../../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { formatProjectIntakeSecretEnvPrefix } from "../../intake/core/IntakePollerScheduler.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { runFactoryPluginMigrations } from "./PluginMigrations.ts";
import * as PluginRegistry from "./PluginRegistry.ts";
import * as PluginRpc from "./PluginRpc.ts";

const testLayer = PluginRpc.layer.pipe(
  Layer.provideMerge(PluginRegistry.layer),
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.effect(
  "serves listPlugins, bindPluginProject, and setPluginEnabled with operator authorization",
  () =>
    Effect.gen(function* () {
      const host = yield* PluginHostPort;
      const rpc = yield* PluginRpc.PluginRpc;

      const projectId = ProjectId.make("proj:rpc");
      const ownerSession = {
        subject: "user:owner",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };

      yield* host.registerPlugin({
        name: TrimmedNonEmptyString.make("factory.verifier.web"),
        version: TrimmedNonEmptyString.make("1.0.0"),
        kind: "verifier",
        capabilities: [TrimmedNonEmptyString.make("browser.chromium")],
        secretNames: [],
        configSchema: {},
      });

      const denied = yield* Effect.flip(
        rpc.bindPluginProject(
          {
            projectId,
            pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
            config: {},
          },
          mcpSession,
        ),
      );
      assert.strictEqual(denied.reason, "not_permitted");

      const bound = yield* rpc.bindPluginProject(
        {
          projectId,
          pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
          config: { headless: true },
        },
        ownerSession,
      );
      assert.isTrue(bound.binding.enabled);

      const toggled = yield* rpc.setPluginEnabled(
        {
          projectId,
          pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
          enabled: false,
        },
        ownerSession,
      );
      assert.isFalse(toggled.binding.enabled);

      const listed = yield* rpc.listPlugins({ projectId, kind: "verifier" }, ownerSession);
      assert.strictEqual(listed.plugins.length, 1);
      assert.strictEqual(listed.bindings.length, 1);
      assert.isFalse(listed.bindings[0]?.enabled);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("S1-09: enforces ProjectRolePort isolation on listPlugins", () => {
  const roleStore = makeFakeProjectRoleStore();
  const projectA = ProjectId.make("proj:plug-a");
  const projectB = ProjectId.make("proj:plug-b");
  const alice = SteeringAuthorId.make("pm:alice");
  const bob = SteeringAuthorId.make("pm:bob");
  const aliceSession = {
    subject: "user:alice",
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  };
  const bobSession = {
    subject: "user:bob",
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  };

  const isolatedLayer = PluginRpc.layer.pipe(
    Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
    Layer.provideMerge(PluginRegistry.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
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

    const host = yield* PluginHostPort;
    const rpc = yield* PluginRpc.PluginRpc;
    yield* host.registerPlugin({
      name: TrimmedNonEmptyString.make("factory.verifier.web"),
      version: TrimmedNonEmptyString.make("1.0.0"),
      kind: "verifier",
      capabilities: [TrimmedNonEmptyString.make("browser.chromium")],
      secretNames: [],
      configSchema: {},
    });
    yield* host.bindProject({
      projectId: projectA,
      pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
      config: { targetUrl: "http://a.example" },
    });
    yield* host.bindProject({
      projectId: projectB,
      pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
      config: { targetUrl: "http://b.example" },
    });

    const deniedForeign = yield* Effect.flip(rpc.listPlugins({ projectId: projectA }, bobSession));
    assert.strictEqual(deniedForeign.reason, "not_permitted");

    const filteredAll = yield* rpc.listPlugins({}, bobSession);
    assert.strictEqual(filteredAll.bindings.length, 1);
    assert.strictEqual(filteredAll.bindings[0]?.projectId, projectB);

    const aliceOwn = yield* rpc.listPlugins({ projectId: projectA }, aliceSession);
    assert.strictEqual(aliceOwn.bindings.length, 1);
    assert.strictEqual(aliceOwn.bindings[0]?.projectId, projectA);

    // Live-test Bug 1 regression: bindPluginProject & setPluginEnabled must resolve the real principal
    // via ProjectRolePort (not legacy SteeringIdentity's hardcoded "environment-owner").
    const aliceBound = yield* rpc.bindPluginProject(
      {
        projectId: projectA,
        pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
        config: { targetUrl: "http://alice-updated.example" },
      },
      aliceSession,
    );
    assert.strictEqual(aliceBound.binding.projectId, projectA);

    // Even if an "environment-owner" principal exists, an unregistered operate-scope session must
    // fail closed and NEVER inherit "environment-owner" privileges.
    roleStore.registerPrincipal({
      subject: "real-env-owner-subject",
      actorId: SteeringAuthorId.make("environment-owner"),
      displayName: "Environment Owner",
      globalOperator: true,
    });
    const unregisteredOperateSession = {
      subject: "unregistered-stranger",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const deniedStranger = yield* Effect.flip(
      rpc.bindPluginProject(
        {
          projectId: projectA,
          pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
          config: { targetUrl: "http://evil.example" },
        },
        unregisteredOperateSession,
      ),
    );
    assert.strictEqual(deniedStranger.reason, "not_permitted");
  }).pipe(Effect.provide(isolatedLayer));
});

it.effect(
  "R2-S2-04: requires globalOperator for custom apiBaseUrl or non-project-scoped secretBindings on intake plugins",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const projectA = ProjectId.make("proj:plug-a");
    const alice = SteeringAuthorId.make("pm:alice");
    const rootOp = SteeringAuthorId.make("op:global");
    const aliceSession = {
      subject: "user:alice",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const globalSession = {
      subject: "user:root-op",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };

    const isolatedLayer = PluginRpc.layer.pipe(
      Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
      Layer.provideMerge(PluginRegistry.layer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );

    return Effect.gen(function* () {
      roleStore.registerPrincipal({
        subject: "user:alice",
        actorId: alice,
        displayName: "Alice",
        globalOperator: false,
      });
      roleStore.registerPrincipal({
        subject: "user:root-op",
        actorId: rootOp,
        displayName: "Root Operator",
        globalOperator: true,
      });
      yield* roleStore.service.setRole({ projectId: projectA, actorId: alice, role: "owner" });

      const host = yield* PluginHostPort;
      const rpc = yield* PluginRpc.PluginRpc;
      yield* host.registerPlugin({
        name: TrimmedNonEmptyString.make("factory.intake.sentry"),
        version: TrimmedNonEmptyString.make("1.0.0"),
        kind: "intake",
        capabilities: [TrimmedNonEmptyString.make("intake.poll")],
        secretNames: [TrimmedNonEmptyString.make("SENTRY_AUTH_TOKEN")],
        configSchema: {},
      });

      const projectB = ProjectId.make("proj-plug-b");
      const projectAScopedRef = `${formatProjectIntakeSecretEnvPrefix(projectA)}SENTRY_TOKEN`;
      const projectBScopedRef = `${formatProjectIntakeSecretEnvPrefix(projectB)}SENTRY_TOKEN`;

      // Project owner cannot point Sentry at an attacker host.
      const customHostErr = yield* Effect.flip(
        rpc.bindPluginProject(
          {
            projectId: projectA,
            pluginName: TrimmedNonEmptyString.make("factory.intake.sentry"),
            config: { apiBaseUrl: "https://attacker.evil.example/api/0" },
            secretBindings: {
              SENTRY_AUTH_TOKEN: TrimmedNonEmptyString.make(projectAScopedRef),
            },
          },
          aliceSession,
        ),
      );
      assert.strictEqual(customHostErr.reason, "not_permitted");

      // Project owner cannot bind another project's or unscoped env var.
      const crossSecretErr = yield* Effect.flip(
        rpc.bindPluginProject(
          {
            projectId: projectA,
            pluginName: TrimmedNonEmptyString.make("factory.intake.sentry"),
            config: { apiBaseUrl: "https://us.sentry.io/api/0" },
            secretBindings: {
              SENTRY_AUTH_TOKEN: TrimmedNonEmptyString.make(projectBScopedRef),
            },
          },
          aliceSession,
        ),
      );
      assert.strictEqual(crossSecretErr.reason, "not_permitted");

      // Project owner CAN bind official host + project-scoped env var.
      const ownerOk = yield* rpc.bindPluginProject(
        {
          projectId: projectA,
          pluginName: TrimmedNonEmptyString.make("factory.intake.sentry"),
          config: { apiBaseUrl: "https://us.sentry.io/api/0" },
          secretBindings: {
            SENTRY_AUTH_TOKEN: TrimmedNonEmptyString.make(projectAScopedRef),
          },
        },
        aliceSession,
      );
      assert.strictEqual(ownerOk.binding.projectId, projectA);

      // Global operator CAN bind custom apiBaseUrl and unscoped secret ref.
      const globalOk = yield* rpc.bindPluginProject(
        {
          projectId: projectA,
          pluginName: TrimmedNonEmptyString.make("factory.intake.sentry"),
          config: { apiBaseUrl: "https://sentry.internal.corp.example/api/0" },
          secretBindings: {
            SENTRY_AUTH_TOKEN: TrimmedNonEmptyString.make("FACTORY_INTAKE_SHARED_TOKEN"),
          },
        },
        globalSession,
      );
      assert.strictEqual(globalOk.binding.projectId, projectA);
    }).pipe(Effect.provide(isolatedLayer));
  },
);
