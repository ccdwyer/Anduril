// oxlint-disable effecttsgo/node-builtin-import -- Exercise discovery against the committed base of a disposable Git project.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it, vi } from "@effect/vitest";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Schema from "effect/Schema";
import type { AppendAuditEventInput } from "../../ops/audit/AuditLogPort.ts";
import { AuditLogPort, AuditLogPortError } from "../../ops/audit/AuditLogPort.ts";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { PluginHostPort } from "./PluginHostPort.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { formatProjectIntakeSecretEnvPrefix } from "../../intake/core/IntakePollerScheduler.ts";
import { WEB_VERIFIER_MANIFEST } from "../verifiers/web/manifest.ts";
import { productsManifest, readProjectProducts } from "../../roles/ProjectProducts.ts";
import { projectCheckManifest } from "../../execution/ProjectCheckSettings.ts";
import { runFleetMigrations } from "../../fleet/registry/FleetMigrations.ts";
import { reviewMigration } from "../../distributed/ReviewMigration.ts";
import { distributedEventsMigration } from "../../distributed/EventsMigration.ts";
import { builderModelManifest } from "../../execution/BuilderModel.ts";
import * as JobStore from "../../distributed/JobStore.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { distributedMigration } from "../../distributed/Migration.ts";
import { QueueClient } from "../../distributed/QueueClient.ts";
import {
  buildsDecision,
  readBuildsState,
  writeBuildsSwitch,
} from "../../execution/BuildsSwitch.ts";
import { readModelPrices, modelPricing } from "../../execution/ProviderMeteredDispatcher.ts";
import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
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

it.effect(
  "offers locked npm checks on phone-only projects and lets only the owner stop them",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const projectId = ProjectId.make("proj:check");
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
      yield* runFactoryExecutionMigrations();
      yield* host.registerPlugin(projectCheckManifest);
      const pluginName = projectCheckManifest.name;
      const repo = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-offer-"))),
        ),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          [
            "-c",
            "user.name=Shop",
            "-c",
            "user.email=fixture",
            "-c",
            "core.hooksPath=/dev/null",
            ...args,
          ],
          { cwd: repo },
        );
      const bindRepo = Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({
            [projectId]: { repoPath: repo, baseBranch: "main" },
          }),
        }),
      );
      yield* host.registerPlugin(productsManifest);
      const { binding: phone } = yield* rpc.bindPluginProject(
        {
          projectId,
          pluginName: productsManifest.name,
          config: { choice: "phone" },
          enabled: true,
          expectedUpdatedAtMs: null,
        },
        session("user:alice"),
      );
      assert.strictEqual((yield* readProjectProducts(projectId, sql))?.choice, "phone");
      const offer = rpc.listPlugins({ projectId, kind: "harness" }, session("user:alice")).pipe(
        bindRepo,
        Effect.map(({ projectScripts, projectChecksNeedLock }) => ({
          projectScripts,
          projectChecksNeedLock,
        })),
      );
      const enable = rpc
        .bindPluginProject(
          {
            projectId,
            pluginName,
            enabled: true,
            expectedUpdatedAtMs: null,
            config: { test: true, lint: true },
          },
          session("user:alice"),
        )
        .pipe(bindRepo);
      git("init", "-q", "-b", "main");
      NodeFS.writeFileSync(
        NodePath.join(repo, "package.json"),
        '{"scripts":{"test":"exit 0","lint":"exit 0","check":"exit 0","build":"exit 0"}}',
      );
      git("add", ".");
      git("commit", "-qm", "scripts");
      const lock = NodePath.join(repo, "package-lock.json");
      NodeFS.writeFileSync(lock, "{}");
      assert.deepEqual(yield* offer, { projectScripts: [], projectChecksNeedLock: true });
      assert.equal((yield* Effect.flip(enable)).reason, "invalid_config");
      NodeFS.unlinkSync(lock);
      NodeFS.symlinkSync("package.json", lock);
      git("add", ".");
      git("commit", "-qm", "linked lock");
      assert.deepEqual(yield* offer, { projectScripts: [], projectChecksNeedLock: true });
      NodeFS.unlinkSync(lock);
      NodeFS.writeFileSync(lock, "{}");
      git("add", ".");
      git("commit", "-qm", "regular lock");
      assert.deepEqual(yield* offer, {
        projectScripts: ["test", "lint"],
        projectChecksNeedLock: undefined,
      });
      yield* rpc.bindPluginProject(
        {
          projectId,
          pluginName: productsManifest.name,
          config: { choice: "other", acknowledgeNoAppCheck: true },
          enabled: true,
          expectedUpdatedAtMs: phone.updatedAtMs,
        },
        session("user:alice"),
      );
      assert.deepEqual(yield* offer, {
        projectScripts: ["test", "check", "lint", "build"],
        projectChecksNeedLock: undefined,
      });
      const { binding: current } = yield* enable;
      git("rm", "-q", "package-lock.json");
      git("commit", "-qm", "remove lock");
      const stop = (subject: string) =>
        rpc
          .bindPluginProject(
            {
              projectId,
              pluginName,
              enabled: true,
              config: { test: false, lint: true },
              expectedUpdatedAtMs: current.updatedAtMs,
            },
            session(subject),
          )
          .pipe(bindRepo);
      assert.equal((yield* Effect.flip(stop("user:oscar"))).reason, "not_permitted");
      yield* sql`INSERT INTO factory_candidate_manifests(candidate_id,correlation_id,project_id,request_id,run_id,step_id,attempt_id,worker_id,lease_id,lease_fence,base_sha,head_sha,branch_name,workspace_path,build_id,build_digest,changed_paths_json,status,created_at_ms)
    SELECT value,'c',${projectId},'r','r','s','a','w','l',1,'base','head','branch','folder','build','digest','[]','committed',1 FROM json_each('["pending","running","passed"]')`;
      yield* sql`INSERT INTO factory_project_checks(candidate_id,script,status,command,head) SELECT candidate_id,'test',candidate_id,'npm test','head' FROM factory_candidate_manifests`;
      yield* stop("user:alice");
      assert.deepEqual(yield* sql`SELECT status FROM factory_project_checks ORDER BY status`, [
        { status: "cancelled" },
        { status: "passed" },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("only a project owner chooses the default model and what the project makes", () => {
  const roleStore = makeFakeProjectRoleStore();
  const projectId = ProjectId.make("proj:model");
  const owner = SteeringAuthorId.make("owner:alice");
  const operator = SteeringAuthorId.make("op:oscar");
  const session = (subject: string) => ({
    subject,
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  });
  const recorded: string[] = [];
  const layer = PluginRpc.layer.pipe(
    Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
    Layer.provideMerge(
      Layer.mock(AuditLogPort, {
        append: (event) =>
          Effect.sync(() => {
            recorded.push(event.summary);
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
    roleStore.registerPrincipal({ subject: "user:oscar", actorId: operator, displayName: "Oscar" });
    yield* roleStore.service.setRole({ projectId, actorId: owner, role: "owner" });
    yield* roleStore.service.setRole({ projectId, actorId: operator, role: "operator" });
    const host = yield* PluginHostPort;
    const rpc = yield* PluginRpc.PluginRpc;
    const sql = yield* SqlClient.SqlClient;
    yield* host.registerPlugin(productsManifest);
    const saveProducts = (
      subject: string,
      choice: string,
      expectedUpdatedAtMs: number | null = null,
    ) =>
      rpc.bindPluginProject(
        {
          projectId,
          pluginName: productsManifest.name,
          config: { choice },
          enabled: true,
          expectedUpdatedAtMs,
        },
        session(subject),
      );
    assert.strictEqual(
      (yield* Effect.flip(saveProducts("user:oscar", "phone"))).reason,
      "not_permitted",
    );
    assert.isUndefined(yield* readProjectProducts(projectId, sql));
    const phone = yield* saveProducts("user:alice", "phone");
    assert.strictEqual((yield* readProjectProducts(projectId, sql))?.choice, "phone");
    assert.strictEqual(
      (yield* Effect.flip(saveProducts("user:alice", "web"))).reason,
      "invalid_config",
    );
    yield* saveProducts("user:alice", "both", phone.binding.updatedAtMs);
    assert.strictEqual((yield* readProjectProducts(projectId, sql))?.choice, "both");
    assert.strictEqual(
      (yield* Effect.flip(
        rpc.setPluginEnabled(
          { projectId, pluginName: productsManifest.name, enabled: false },
          session("user:oscar"),
        ),
      )).reason,
      "invalid_config",
    );
    assert.lengthOf(recorded, 2);
    assert.include(recorded[1]!, 'choice "phone" → "both"');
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

    // A build waiting for a computer set up for the old model stops with the change that outdates it.
    yield* runFactoryExecutionMigrations();
    yield* runFleetMigrations();
    yield* distributedMigration;
    yield* reviewMigration;
    yield* distributedEventsMigration;
    const pin = { projectId, contentSha256: "a".repeat(64), capability: "node.build" };
    const builder = { workerId: "workshop", model: "gpt-5-codex" };
    yield* sql`INSERT INTO factory_builder_choices VALUES(${projectId},'workshop','Workshop',${JSON.stringify({ ...pin, ...builder })})`;
    yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
      provider_family,model,status,created_at_ms,updated_at_ms)
      VALUES('waiting','corr','build','build','attempt','codex','gpt-5-codex','dispatched',1,1)`;
    yield* JobStore.enqueueReview(
      {
        ...pin,
        jobId: "waiting",
        stepId: "waiting",
        requestId: "request",
        runId: "corr",
        actionId: "build.codex",
        version: 1,
        revision: "b".repeat(40),
        timeoutMs: 60_000,
      },
      { ...builder, prompt: "Build it." },
    );
    yield* rpc.bindPluginProject(
      {
        projectId,
        pluginName,
        expectedUpdatedAtMs: saved.binding.updatedAtMs,
        config: { providerFamily: "codex", model: "gpt-5.3-codex" },
      },
      session("user:alice"),
    );
    assert.strictEqual((yield* JobStore.status("waiting"))?.state, "cancelled");
    assert.deepStrictEqual(yield* sql`SELECT error_message FROM factory_dispatch_outbox`, [
      {
        error_message:
          "The project's default model changed before this build started. Nothing was charged.",
      },
    ]);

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
  "builds need a server administrator's permission and the owner's switch, and a server setting wins",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const projectId = ProjectId.make("proj:builds");
    const owner = SteeringAuthorId.make("owner:alice");
    const operator = SteeringAuthorId.make("op:oscar");
    const audited: Array<AppendAuditEventInput> = [];
    let auditFails = false;
    const operate = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const session = (subject: string, admin = false) => ({
      subject,
      scopes: admin ? [...operate, AuthEnvironmentMaintainScope] : operate,
    });
    const layer = PluginRpc.layer.pipe(
      Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
      Layer.provideMerge(
        Layer.mock(AuditLogPort, {
          append: (event) =>
            auditFails
              ? Effect.fail(new AuditLogPortError({ reason: "store", message: "audit down" }))
              : Effect.sync(() => void audited.push(event)).pipe(Effect.as({} as never)),
        }),
      ),
      Layer.provideMerge(PluginRegistry.layer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryExecutionMigrations())),
      // Remote jobs live in their own database here, as with a Postgres queue.
      Layer.provideMerge(
        Layer.effect(QueueClient, Effect.andThen(distributedMigration, SqlClient.SqlClient)).pipe(
          Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    const server = (settings: Record<string, string>) =>
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings));
    const unreadable = Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.make(() => Effect.fail(new ConfigProvider.SourceError({ message: "broken" }))),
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
      const rpc = yield* PluginRpc.PluginRpc;
      const sql = yield* SqlClient.SqlClient;
      const state = () => readBuildsState(sql, projectId);
      const flip = (subject: string, enabled: boolean, admin = false, allowServer = false) =>
        Effect.gen(function* () {
          const saved = yield* state();
          return yield* rpc.setBuilds(
            {
              scope: "project",
              projectId,
              enabled,
              expectedUpdatedAtMs: saved.project?.updatedAtMs ?? null,
              ...(allowServer
                ? {
                    allowServer: true as const,
                    expectedServerUpdatedAtMs: saved.server?.updatedAtMs ?? null,
                  }
                : {}),
            },
            session(subject, admin),
          );
        });
      const allow = (allowed: boolean, admin = true) =>
        Effect.gen(function* () {
          const saved = yield* state();
          return yield* rpc.setBuilds(
            {
              scope: "server",
              projectId,
              allowed,
              expectedUpdatedAtMs: saved.server?.updatedAtMs ?? null,
            },
            session("user:alice", admin),
          );
        });
      const why = () => buildsDecision(sql, projectId);

      // Builds start off, and only an owner may switch them; only an administrator may allow them.
      assert.strictEqual(yield* why(), "server_not_allowed");
      for (const refused of [
        flip("user:oscar", true),
        flip("user:alice", true, false, true),
        allow(true, false),
      ])
        assert.strictEqual((yield* Effect.flip(refused)).reason, "not_permitted");
      // An owner's saved switch does nothing until the server allows builds.
      yield* flip("user:alice", true);
      assert.strictEqual(yield* why(), "server_not_allowed");
      yield* flip("user:alice", false);

      // Someone who is both does it in one click, for this project only, and both are audited.
      const both = yield* flip("user:alice", true, true, true);
      assert.deepStrictEqual(both, { serverAllowed: true, enabled: true });
      assert.isNull(yield* why());
      assert.strictEqual(yield* buildsDecision(sql, "proj:other"), "project_off");
      assert.deepStrictEqual(
        audited.slice(-2).map((event) => [event.summary, event.projectId]),
        [
          // The server permission is audited under the server, not the project the caller named.
          ["Builds allowed on this server", null],
          ["Builds for proj:builds: turned on", projectId],
        ],
      );

      // Two saves made from the same version: only the first lands.
      const current = (yield* state()).project!.updatedAtMs;
      const race = (enabled: boolean) =>
        writeBuildsSwitch(sql, {
          scope: { projectId },
          enabled,
          expectedUpdatedAtMs: current,
          actorId: owner,
          nowMs: current,
        });
      assert.isNotNull(yield* race(true));
      assert.isNull(yield* race(false));
      assert.isTrue((yield* state()).project?.enabled);

      // Switching off cancels this project's waiting remote work at once, so switching back on
      // before a worker reconnects revives none of it. Other projects and running work are untouched.
      const queue = yield* QueueClient;
      const job = (jobId: string, project: string, running = false) =>
        queue`INSERT INTO factory_distributed_jobs (job_id, project_id, request_id, run_id, step_id,
          action_id, content_sha256, revision, capability, version, timeout_ms, state, worker_id,
          lease_digest, lease_until_ms, deadline_ms, created_at_ms, updated_at_ms)
          VALUES (${jobId}, ${project}, ${jobId}, 'run', 'step', 'check', 'sha', 'rev', 'check', 1,
          1000, ${running ? "running" : "queued"}, ${running ? "worker" : null},
          ${running ? "lease" : null}, ${running ? 9e15 : null}, 9e15, 1, 1)`;
      yield* job("waiting", projectId);
      yield* job("elsewhere", "proj:other");
      yield* job("running", projectId, true);
      const jobs = () =>
        queue<{ job_id: string; state: string }>`SELECT job_id, state FROM factory_distributed_jobs
          ORDER BY job_id`;
      // A save that fails, here at its audit record, rolls back and cancels nothing.
      auditFails = true;
      assert.strictEqual((yield* Effect.flip(flip("user:alice", false))).reason, "store");
      auditFails = false;
      assert.isTrue((yield* state()).project?.enabled);
      assert.deepStrictEqual(
        (yield* jobs()).map((row) => row.state),
        ["queued", "running", "queued"],
      );
      yield* flip("user:alice", false);
      yield* flip("user:alice", true);
      assert.deepStrictEqual(yield* jobs(), [
        { job_id: "elsewhere", state: "queued" },
        { job_id: "running", state: "running" },
        { job_id: "waiting", state: "cancelled" },
      ]);
      // The waiting check remembers why it was cancelled.
      assert.deepStrictEqual(yield* sql`SELECT job_id, reason FROM factory_builds_cancelled_jobs`, [
        { job_id: "waiting", reason: "project_off" },
      ]);

      // A stale page can't undo someone else's change.
      const stale = yield* Effect.flip(
        rpc.setBuilds(
          { scope: "project", projectId, enabled: false, expectedUpdatedAtMs: null },
          session("user:alice"),
        ),
      );
      assert.strictEqual(stale.reason, "invalid_config");

      // Withdrawing the server's permission stops builds and cancels every project's waiting work;
      // allowing it again restores the saved switch.
      yield* allow(false);
      assert.strictEqual(yield* why(), "server_not_allowed");
      assert.deepStrictEqual(yield* jobs(), [
        { job_id: "elsewhere", state: "cancelled" },
        { job_id: "running", state: "running" },
        { job_id: "waiting", state: "cancelled" },
      ]);
      yield* allow(true);
      assert.isNull(yield* why());

      // Pause the first post-commit cancellation. Re-enabling must drain the
      // recorded work even if the original process never reaches the queue.
      yield* job("interrupted", projectId);
      const cancel = JobStore.cancelQueuedBuilds;
      const delayed = vi.spyOn(JobStore, "cancelQueuedBuilds").mockImplementationOnce((ids) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(
            yield* sql`SELECT reason FROM factory_builds_cancelled_jobs WHERE job_id='interrupted'`,
            [{ reason: "project_off" }],
          );
          assert.strictEqual(
            (yield* jobs()).find((row) => row.job_id === "interrupted")?.state,
            "queued",
          );
          yield* flip("user:alice", true).pipe(Effect.orDie);
          assert.strictEqual(
            (yield* jobs()).find((row) => row.job_id === "interrupted")?.state,
            "cancelled",
          );
          yield* job("fresh", projectId);
          yield* cancel(ids);
        }),
      );
      try {
        yield* flip("user:alice", false);
        assert.isNull(yield* why());
        assert.strictEqual((yield* jobs()).find((row) => row.job_id === "fresh")?.state, "queued");
      } finally {
        delayed.mockRestore();
      }

      yield* job("unseen", projectId);
      const stalled = vi.spyOn(JobStore, "queuedBuildIds").mockReturnValueOnce(Effect.never);
      try {
        assert.isFalse((yield* flip("user:alice", false)).enabled);
        assert.strictEqual(yield* why(), "project_off");
        assert.strictEqual(stalled.mock.calls.length, 1);
        yield* TestClock.adjust("2 seconds");
      } finally {
        stalled.mockRestore();
      }
      // Rebuild the RPC service over the same stores, losing any in-memory cleanup state.
      const restartAndEnable = Effect.gen(function* () {
        const restarted = yield* PluginRpc.PluginRpc;
        return yield* restarted.setBuilds(
          {
            scope: "project",
            projectId,
            enabled: true,
            expectedUpdatedAtMs: (yield* state()).project!.updatedAtMs,
          },
          session("user:alice"),
        );
      }).pipe(Effect.provide(PluginRpc.layer));
      const offline = vi.spyOn(JobStore, "queuedBuildIds").mockReturnValueOnce(Effect.never);
      try {
        const pending = yield* Effect.flip(restartAndEnable).pipe(Effect.forkChild);
        yield* TestClock.adjust("2 seconds");
        const failure = yield* Fiber.join(pending);
        assert.strictEqual(failure.reason, "store");
        assert.include(failure.message, "try again");
        assert.strictEqual(yield* why(), "project_off");
      } finally {
        offline.mockRestore();
      }
      yield* restartAndEnable;
      assert.strictEqual(
        (yield* jobs()).find((row) => row.job_id === "unseen")?.state,
        "cancelled",
      );
      assert.deepStrictEqual(
        yield* sql`SELECT reason FROM factory_builds_cancelled_jobs WHERE job_id='unseen'`,
        [{ reason: "project_off" }],
      );

      yield* job("other-unseen", "proj:other");
      const down = vi.spyOn(JobStore, "queuedBuildIds").mockReturnValueOnce(Effect.never);
      try {
        assert.isFalse((yield* allow(false)).serverAllowed);
        yield* allow(true);
        assert.strictEqual(
          (yield* jobs()).find((row) => row.job_id === "other-unseen")?.state,
          "cancelled",
        );
        yield* TestClock.adjust("2 seconds");
      } finally {
        down.mockRestore();
      }

      // The server setting decides for every project and the switches can't be saved under it.
      assert.isNull(
        yield* buildsDecision(sql, "proj:other").pipe(
          server({ T3CODE_FACTORY_EXECUTION_ENABLED: "1" }),
        ),
      );
      for (const value of ["0", "true"])
        assert.strictEqual(
          yield* why().pipe(server({ T3CODE_FACTORY_EXECUTION_ENABLED: value })),
          "pinned_off",
        );
      // Config reads an empty value as missing, so the setting left empty is checked in the environment.
      const empty = yield* Effect.acquireUseRelease(
        Effect.sync(() => vi.stubEnv("T3CODE_FACTORY_EXECUTION_ENABLED", "")),
        () => why(),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      assert.strictEqual(empty, "pinned_off");
      const pinned = yield* Effect.flip(
        flip("user:alice", false).pipe(server({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" })),
      );
      assert.strictEqual(pinned.reason, "not_permitted");
      assert.isNull(yield* why());

      // A setting that can't be read is off, and refuses saves.
      assert.strictEqual(yield* why().pipe(unreadable), "unreadable");
      assert.strictEqual(
        (yield* Effect.flip(flip("user:alice", false).pipe(unreadable))).reason,
        "not_permitted",
      );
      assert.isTrue((yield* state()).project?.enabled);
    }).pipe(Effect.provide(layer), server({}));
  },
);

it.effect(
  "only administrators can set exact prices, deliberately override, or restore them with an audit record",
  () => {
    const events: AppendAuditEventInput[] = [];
    let reject = false;
    const layer = PluginRpc.layer.pipe(
      Layer.provideMerge(
        Layer.mock(AuditLogPort, {
          append: (event) =>
            reject
              ? Effect.fail(new AuditLogPortError({ reason: "store", message: "offline" }))
              : Effect.sync(() => void events.push(event)).pipe(Effect.as({} as never)),
        }),
      ),
      Layer.provideMerge(PluginRegistry.layer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryExecutionMigrations())),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    return Effect.gen(function* () {
      const rpc = yield* PluginRpc.PluginRpc;
      const sql = yield* SqlClient.SqlClient;
      const admin = { subject: "user:admin", scopes: [AuthEnvironmentMaintainScope] };
      const price = { inputUsdPer1M: 2, cachedInputUsdPer1M: 0.2, outputUsdPer1M: 6 };
      const input = {
        providerFamily: "codex" as const,
        model: "new-model",
        price,
        overrideBuiltIn: false,
        expectedUpdatedAtMs: null,
      };
      assert.strictEqual(
        (yield* Effect.flip(
          rpc.setModelPrice(input, {
            subject: "user:owner",
            scopes: [AuthOrchestrationOperateScope],
          }),
        )).reason,
        "not_permitted",
      );
      for (const cached of [0, Number.MIN_VALUE, -1, NaN, Infinity, 3])
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.setModelPrice(
              { ...input, price: { ...price, cachedInputUsdPer1M: cached } },
              admin,
            ),
          )).reason,
          "invalid_config",
        );
      const emptyRegistry = Effect.provide(
        Layer.mock(ProviderRegistry, { getProviders: Effect.succeed([]) }),
      );
      assert.strictEqual(
        (yield* Effect.flip(rpc.setModelPrice(input, admin).pipe(emptyRegistry))).reason,
        "invalid_config",
      );
      reject = true;
      assert.strictEqual((yield* Effect.flip(rpc.setModelPrice(input, admin))).reason, "store");
      assert.deepStrictEqual(yield* readModelPrices(sql), []);
      reject = false;
      yield* rpc.setModelPrice(input, admin);
      assert.strictEqual(
        (yield* Effect.flip(rpc.setModelPrice(input, admin))).reason,
        "invalid_config",
      );
      const known = { ...input, model: "gpt-6.3-astra" };
      assert.strictEqual(
        (yield* Effect.flip(rpc.setModelPrice(known, admin))).reason,
        "invalid_config",
      );
      yield* rpc.setModelPrice({ ...known, overrideBuiltIn: true }, admin);
      const result = modelPricing("codex", known.model, yield* readModelPrices(sql));
      assert.strictEqual(result.tariff?.inputUsdPer1M, 2);
      assert.match(result.version, /^administrator-/);
      const edit = {
        ...known,
        overrideBuiltIn: true,
        expectedUpdatedAtMs: result.supplied!.updatedAtMs,
      };
      assert.strictEqual(
        (yield* Effect.flip(rpc.setModelPrice(edit, admin).pipe(emptyRegistry))).reason,
        "invalid_config",
      );
      yield* rpc.setModelPrice({ ...edit, price: null }, admin).pipe(emptyRegistry);
      assert.strictEqual(
        modelPricing("codex", known.model, yield* readModelPrices(sql)).tariff?.inputUsdPer1M,
        8,
      );
      assert.lengthOf(events, 3);
      assert.include(events[1]!.summary, "Overrode");
    }).pipe(Effect.provide(layer));
  },
);
