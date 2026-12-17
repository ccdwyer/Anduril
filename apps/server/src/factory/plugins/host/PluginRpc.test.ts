import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Schema from "effect/Schema";
import type { AppendAuditEventInput } from "../../ops/audit/AuditLogPort.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { PluginHostPort } from "./PluginHostPort.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { formatProjectIntakeSecretEnvPrefix } from "../../intake/core/IntakePollerScheduler.ts";
import { WEB_VERIFIER_MANIFEST } from "../verifiers/web/manifest.ts";
import { builderModelManifest } from "../../execution/BuilderModel.ts";
import { buildsEnabled, buildsManifest } from "../../execution/BuildsSwitch.ts";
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

      const alias = TrimmedNonEmptyString.make("local.sample");
      yield* host.registerPlugin({
        name: alias,
        version: TrimmedNonEmptyString.make("1"),
        kind: "intake",
        capabilities: [TrimmedNonEmptyString.make("intake.poll")],
        secretNames: [TrimmedNonEmptyString.make("TOKEN")],
        configSchema: {},
      });
      const aliasDenied = yield* Effect.flip(
        rpc.bindPluginProject(
          {
            projectId: projectA,
            pluginName: alias,
            config: {},
            secretBindings: { TOKEN: TrimmedNonEmptyString.make(projectBScopedRef) },
          },
          aliceSession,
        ),
      );
      assert.strictEqual(aliasDenied.reason, "not_permitted");
      assert.strictEqual((yield* host.getBinding(projectA, alias))._tag, "None");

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

it.effect(
  "only a project owner changes or turns off a verifier, and each change is audited",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const projectId = ProjectId.make("proj:verifier");
    const owner = SteeringAuthorId.make("owner:alice");
    const operator = SteeringAuthorId.make("op:oscar");
    const session = (subject: string) => ({
      subject,
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });
    const audited: Array<AppendAuditEventInput> = [];
    const layer = PluginRpc.layer.pipe(
      Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
      Layer.provideMerge(
        Layer.mock(AuditLogPort, {
          append: (event) =>
            Effect.sync(() => {
              audited.push(event);
              return {} as never;
            }),
        }),
      ),
      Layer.provideMerge(PluginRegistry.layer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    return Effect.gen(function* () {
      roleStore.registerPrincipal({ subject: "user:alice", actorId: owner, displayName: "Alice" });
      roleStore.registerPrincipal({
        subject: "user:oscar",
        actorId: operator,
        displayName: "Oscar",
      });
      yield* roleStore.service.setRole({ projectId, actorId: owner, role: "owner" });
      yield* roleStore.service.setRole({ projectId, actorId: operator, role: "operator" });
      const host = yield* PluginHostPort;
      const rpc = yield* PluginRpc.PluginRpc;
      const pluginName = WEB_VERIFIER_MANIFEST.name;
      yield* host.registerPlugin(WEB_VERIFIER_MANIFEST);
      const save = (subject: string, config: typeof before, enabled = true) =>
        rpc.bindPluginProject({ projectId, pluginName, enabled, config }, session(subject));
      const before: Record<string, Schema.Json> = {
        schemaVersion: 1,
        platform: "web",
        presetId: "web",
        buildCommand: "npm run build",
        previewCommand: "vite preview --host 127.0.0.1 --port 4173 --strictPort",
        targetUrl: "http://127.0.0.1:4173/",
        accountProvider: { mode: "none" },
        login: { mode: "none" },
      };

      yield* save("user:alice", before);
      audited.length = 0;
      const refused = "Only a project owner can change or turn off verifier settings.";
      const edit = { ...before, buildCommand: "node build.mjs", buildOutputDir: "out" };
      assert.strictEqual((yield* Effect.flip(save("user:oscar", edit))).message, refused);
      assert.strictEqual((yield* Effect.flip(save("user:oscar", before, false))).message, refused);
      assert.strictEqual(
        (yield* Effect.flip(
          rpc.setPluginEnabled({ projectId, pluginName, enabled: false }, session("user:oscar")),
        )).message,
        refused,
      );
      assert.deepStrictEqual(audited, []);

      yield* save("user:alice", before);
      assert.deepStrictEqual(audited, []);
      yield* save("user:alice", edit);
      yield* save("user:alice", edit, false);
      yield* rpc.setPluginEnabled({ projectId, pluginName, enabled: true }, session("user:alice"));
      assert.deepStrictEqual(
        audited.map(({ actorId, projectId, category, entityId, summary }) => ({
          actorId,
          projectId,
          category,
          entityId,
          summary,
        })),
        [
          `buildCommand "npm run build" → "node build.mjs"; buildOutputDir none → "out"`,
          "turned off",
          "turned on",
        ].map((change) => ({
          actorId: owner,
          projectId,
          category: "command" as const,
          entityId: `${projectId}:${pluginName}`,
          summary: `factory.verifier.web for proj:verifier: ${change}`,
        })),
      );
      assert.isTrue(audited.every((event) => typeof event.createdAtMs === "number"));
      assert.strictEqual(new Set(audited.map((event) => event.payloadSha256)).size, 3);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("only a project owner sets up a verifier; operators still bind other plugins", () => {
  const roleStore = makeFakeProjectRoleStore();
  const projectId = ProjectId.make("proj:new-verifier");
  const owner = SteeringAuthorId.make("owner:alice");
  const operator = SteeringAuthorId.make("op:oscar");
  const session = (subject: string) => ({
    subject,
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  });
  const layer = PluginRpc.layer.pipe(
    Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
    Layer.provideMerge(Layer.mock(AuditLogPort, { append: () => Effect.succeed({} as never) })),
    Layer.provideMerge(PluginRegistry.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
  return Effect.gen(function* () {
    roleStore.registerPrincipal({ subject: "user:alice", actorId: owner, displayName: "Alice" });
    roleStore.registerPrincipal({ subject: "user:oscar", actorId: operator, displayName: "Oscar" });
    yield* roleStore.service.setRole({ projectId, actorId: owner, role: "owner" });
    yield* roleStore.service.setRole({ projectId, actorId: operator, role: "operator" });
    const host = yield* PluginHostPort;
    const rpc = yield* PluginRpc.PluginRpc;
    const pluginName = WEB_VERIFIER_MANIFEST.name;
    yield* host.registerPlugin(WEB_VERIFIER_MANIFEST);
    const config: Record<string, Schema.Json> = {
      schemaVersion: 1,
      platform: "web",
      presetId: "web",
      buildCommand: "npm run build",
      previewCommand: "vite preview --host 127.0.0.1 --port 4173 --strictPort",
      targetUrl: "http://127.0.0.1:4173/",
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    };
    const create = (subject: string) =>
      rpc.bindPluginProject(
        { projectId, pluginName, enabled: true, expectedUpdatedAtMs: null, config },
        session(subject),
      );

    const refused = yield* Effect.flip(create("user:oscar"));
    assert.strictEqual(refused.reason, "not_permitted");
    assert.strictEqual((yield* host.getBinding(projectId, pluginName))._tag, "None");

    const intake = TrimmedNonEmptyString.make("local.sample");
    yield* host.registerPlugin({
      name: intake,
      version: TrimmedNonEmptyString.make("1"),
      kind: "intake",
      capabilities: [TrimmedNonEmptyString.make("intake.poll")],
      secretNames: [],
      configSchema: {},
    });
    const other = yield* rpc.bindPluginProject(
      { projectId, pluginName: intake, config: {} },
      session("user:oscar"),
    );
    assert.strictEqual(other.binding.pluginName, intake);

    assert.isTrue((yield* create("user:alice")).binding.enabled);
  }).pipe(Effect.provide(layer));
});

it.effect("only a project owner chooses the default model, and only by saving a new choice", () => {
  const roleStore = makeFakeProjectRoleStore();
  const projectId = ProjectId.make("proj:model");
  const owner = SteeringAuthorId.make("owner:alice");
  const operator = SteeringAuthorId.make("op:oscar");
  const session = (subject: string) => ({
    subject,
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  });
  const layer = PluginRpc.layer.pipe(
    Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
    Layer.provideMerge(Layer.mock(AuditLogPort, { append: () => Effect.succeed({} as never) })),
    Layer.provideMerge(PluginRegistry.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
  return Effect.gen(function* () {
    roleStore.registerPrincipal({ subject: "user:alice", actorId: owner, displayName: "Alice" });
    roleStore.registerPrincipal({ subject: "user:oscar", actorId: operator, displayName: "Oscar" });
    yield* roleStore.service.setRole({ projectId, actorId: owner, role: "owner" });
    yield* roleStore.service.setRole({ projectId, actorId: operator, role: "operator" });
    const host = yield* PluginHostPort;
    const rpc = yield* PluginRpc.PluginRpc;
    const pluginName = builderModelManifest.name;
    yield* host.registerPlugin(builderModelManifest);
    const choose = (
      subject: string,
      { enabled = true, model = "gpt-5-codex", unversioned = false } = {},
    ) =>
      rpc.bindPluginProject(
        {
          projectId,
          pluginName,
          enabled,
          ...(unversioned ? {} : { expectedUpdatedAtMs: null }),
          config: { providerFamily: "codex", model },
        },
        session(subject),
      );

    for (const refused of [
      choose("user:oscar"),
      choose("user:alice", { unversioned: true }),
      choose("user:alice", { enabled: false }),
    ])
      assert.strictEqual((yield* Effect.flip(refused)).reason, "not_permitted");
    assert.strictEqual((yield* host.getBinding(projectId, pluginName))._tag, "None");
    // A model with no price would be refused by every build, so it can't be saved.
    for (const model of [" ", "unpriced-model"])
      assert.strictEqual(
        (yield* Effect.flip(choose("user:alice", { model }))).reason,
        "invalid_config",
      );

    const saved = yield* choose("user:alice");
    assert.deepStrictEqual(saved.binding.config, { providerFamily: "codex", model: "gpt-5-codex" });
    const off = yield* Effect.flip(
      rpc.setPluginEnabled({ projectId, pluginName, enabled: false }, session("user:alice")),
    );
    assert.strictEqual(off.reason, "invalid_config");
    assert.isTrue((yield* host.getBinding(projectId, pluginName)).pipe(Option.getOrThrow).enabled);

    const listed = (subject: string) =>
      rpc
        .listPlugins({ projectId }, session(subject))
        .pipe(Effect.map(({ bindings }) => bindings.map((binding) => binding.pluginName)));
    assert.include(yield* listed("user:alice"), pluginName);
    assert.notInclude(yield* listed("user:oscar"), pluginName);
    assert.notInclude(
      yield* rpc
        .listPlugins({}, session("user:oscar"))
        .pipe(Effect.map(({ bindings }) => bindings.map((binding) => binding.pluginName))),
      pluginName,
    );
  }).pipe(Effect.provide(layer));
});

it.effect(
  "only a project owner switches builds, the change applies at once, and a server setting wins",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const projectId = ProjectId.make("proj:builds");
    const owner = SteeringAuthorId.make("owner:alice");
    const operator = SteeringAuthorId.make("op:oscar");
    const audited: Array<AppendAuditEventInput> = [];
    const session = (subject: string) => ({
      subject,
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });
    const layer = PluginRpc.layer.pipe(
      Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
      Layer.provideMerge(
        Layer.mock(AuditLogPort, {
          append: (event) =>
            Effect.sync(() => void audited.push(event)).pipe(Effect.as({} as never)),
        }),
      ),
      Layer.provideMerge(PluginRegistry.layer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    const server = (settings: Record<string, string>) =>
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings));
    return Effect.gen(function* () {
      roleStore.registerPrincipal({ subject: "user:alice", actorId: owner, displayName: "Alice" });
      roleStore.registerPrincipal({
        subject: "user:oscar",
        actorId: operator,
        displayName: "Oscar",
      });
      yield* roleStore.service.setRole({ projectId, actorId: owner, role: "owner" });
      yield* roleStore.service.setRole({ projectId, actorId: operator, role: "operator" });
      const host = yield* PluginHostPort;
      const rpc = yield* PluginRpc.PluginRpc;
      const sql = yield* SqlClient.SqlClient;
      const pluginName = buildsManifest.name;
      yield* host.registerPlugin(buildsManifest);
      const flip = (
        subject: string,
        enabled: boolean,
        {
          expected = null as number | null | "omit",
          config = {} as Record<string, Schema.Json>,
        } = {},
      ) =>
        rpc.bindPluginProject(
          {
            projectId,
            pluginName,
            enabled,
            ...(expected === "omit" ? {} : { expectedUpdatedAtMs: expected }),
            config,
          },
          session(subject),
        );
      const on = () => buildsEnabled(sql, projectId);

      for (const refused of [
        flip("user:oscar", true),
        flip("user:alice", true, { expected: "omit" }),
      ])
        assert.strictEqual((yield* Effect.flip(refused)).reason, "not_permitted");
      assert.strictEqual(
        (yield* Effect.flip(flip("user:alice", true, { config: { anything: true } }))).reason,
        "invalid_config",
      );
      assert.isFalse(yield* on());

      const saved = yield* flip("user:alice", true);
      assert.isTrue(saved.binding.enabled);
      assert.isTrue(yield* on());
      assert.isFalse(yield* buildsEnabled(sql, "proj:other"));
      assert.include(audited.at(-1)?.summary, "turned on");

      // A stale page can't undo someone else's change.
      assert.strictEqual((yield* Effect.flip(flip("user:alice", false))).reason, "invalid_config");
      yield* flip("user:alice", false, { expected: saved.binding.updatedAtMs });
      assert.isFalse(yield* on());
      const off = yield* Effect.flip(
        rpc.setPluginEnabled({ projectId, pluginName, enabled: true }, session("user:alice")),
      );
      assert.strictEqual(off.reason, "invalid_config");
      assert.isFalse(yield* on());

      // The server setting decides for every project, and the switch can't be saved under it.
      assert.isTrue(yield* on().pipe(server({ T3CODE_FACTORY_EXECUTION_ENABLED: "1" })));
      assert.isFalse(yield* buildsEnabled(undefined, projectId).pipe(server({})));
      const current = (yield* host.getBinding(projectId, pluginName)).pipe(Option.getOrThrow);
      yield* flip("user:alice", true, { expected: current.updatedAtMs });
      assert.isFalse(yield* on().pipe(server({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" })));
      const pinned = yield* Effect.flip(
        flip("user:alice", false, {
          expected: (yield* host.getBinding(projectId, pluginName)).pipe(Option.getOrThrow)
            .updatedAtMs,
        }).pipe(server({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" })),
      );
      assert.strictEqual(pinned.reason, "not_permitted");
    }).pipe(Effect.provide(layer), server({}));
  },
);
