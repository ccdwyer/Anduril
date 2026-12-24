import { assert, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { PluginManifest } from "@t3tools/contracts/factoryPlugins";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { builderModelManifest } from "../../execution/BuilderModel.ts";
import { PluginHostPort } from "./PluginHostPort.ts";
import { runFactoryPluginMigrations } from "./PluginMigrations.ts";
import * as PluginRegistry from "./PluginRegistry.ts";

const PROJECT_ID = ProjectId.make("proj:plugin-test");

const webManifest: PluginManifest = {
  name: TrimmedNonEmptyString.make("factory.verifier.web"),
  version: TrimmedNonEmptyString.make("1.0.0"),
  kind: "verifier",
  capabilities: [TrimmedNonEmptyString.make("browser.chromium")],
  secretNames: [TrimmedNonEmptyString.make("TEST_USER_PASSWORD")],
  configSchema: { targetUrl: "string" },
};

const testLayer = PluginRegistry.layer.pipe(
  Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.effect(
  "validates manifests, binds project config & secret names only, and toggles enablement",
  () =>
    Effect.gen(function* () {
      const host = yield* PluginHostPort;

      // Invalid manifest rejected.
      const invalid = yield* Effect.flip(
        host.registerPlugin({
          ...webManifest,
          name: "" as typeof TrimmedNonEmptyString.Type,
        }),
      );
      assert.strictEqual(invalid.reason, "invalid_manifest");

      yield* host.registerPlugin(webManifest);
      assert.strictEqual((yield* host.listPlugins({ kind: "verifier" })).length, 1);
      assert.strictEqual((yield* host.listPlugins({ kind: "preview" })).length, 0);

      // Binding undeclared secret name or raw secret value is rejected.
      const undeclared = yield* Effect.flip(
        host.bindProject({
          projectId: PROJECT_ID,
          pluginName: webManifest.name,
          config: { targetUrl: "http://127.0.0.1:4173" },
          secretBindings: { UNDECLARED_SECRET: "VAULT_REF" },
        }),
      );
      assert.strictEqual(undeclared.reason, "invalid_config");

      const rawSecret = yield* Effect.flip(
        host.bindProject({
          projectId: PROJECT_ID,
          pluginName: webManifest.name,
          config: { targetUrl: "http://127.0.0.1:4173" },
          secretBindings: { TEST_USER_PASSWORD: "sk-live1234567890abcdef" },
        }),
      );
      assert.strictEqual(rawSecret.reason, "invalid_config");

      // Valid secret reference name binds cleanly.
      const bound = yield* host.bindProject({
        projectId: PROJECT_ID,
        pluginName: webManifest.name,
        config: { targetUrl: "http://127.0.0.1:4173" },
        secretBindings: { TEST_USER_PASSWORD: "FACTORY_SECRET_DEMO_PW" },
      });
      assert.isTrue(bound.enabled);
      assert.strictEqual(bound.secretBindings["TEST_USER_PASSWORD"], "FACTORY_SECRET_DEMO_PW");
      assert.isTrue(yield* host.isEnabled(PROJECT_ID, webManifest.name));

      // Toggle enablement off and back on.
      const disabled = yield* host.setEnabled(PROJECT_ID, webManifest.name, false);
      assert.isFalse(disabled.enabled);
      assert.isFalse(yield* host.isEnabled(PROJECT_ID, webManifest.name));

      const fetched = Option.getOrThrow(yield* host.getBinding(PROJECT_ID, webManifest.name));
      assert.isFalse(fetched.enabled);

      // S1-17: Re-registering identical manifest at same version is idempotent, but conflicting body is refused.
      yield* host.registerPlugin(webManifest);
      const conflictManifest = yield* Effect.flip(
        host.registerPlugin({
          ...webManifest,
          configSchema: { targetUrl: "number" },
        }),
      );
      assert.strictEqual(conflictManifest.reason, "invalid_manifest");

      // S1-11: bindProject validates config against configSchema and rejects disallowed toolPaths.
      const invalidConfig = yield* Effect.flip(
        host.bindProject({
          projectId: PROJECT_ID,
          pluginName: webManifest.name,
          config: { targetUrl: 12345 },
        }),
      );
      assert.strictEqual(invalidConfig.reason, "invalid_config");

      const badToolPath = yield* Effect.flip(
        host.bindProject({
          projectId: PROJECT_ID,
          pluginName: webManifest.name,
          config: {
            targetUrl: "http://127.0.0.1:4173",
            toolPaths: { xcrun: "/tmp/x" },
          },
        }),
      );
      assert.strictEqual(badToolPath.reason, "invalid_config");
    }).pipe(Effect.provide(testLayer)),
);

const previousBuilder = {
  ...builderModelManifest,
  version: "1.0.0",
  configSchema: {
    ...builderModelManifest.configSchema,
    properties: {
      providerFamily: { type: "string", enum: ["claude", "codex", "grok", "gemini"] },
      model: { type: "string", minLength: 1 },
    },
  },
};
it.effect.each(["name", "version", "old schema", "new schema", "permission"])(
  "keeps the review requirement when the effort upgrade differs by %s",
  (change) =>
    Effect.gen(function* () {
      const host = yield* PluginHostPort;
      const name =
        change === "name"
          ? TrimmedNonEmptyString.make("another.builder")
          : builderModelManifest.name;
      yield* host.registerPlugin({
        ...previousBuilder,
        name,
        ...(change === "old schema"
          ? { configSchema: { ...previousBuilder.configSchema, title: "Other" } }
          : {}),
      });
      yield* host.bindProject({
        projectId: PROJECT_ID,
        pluginName: name,
        config: { providerFamily: "codex", model: "gpt-5-codex" },
      });
      yield* host.registerPlugin({
        ...builderModelManifest,
        name,
        ...(change === "version" ? { version: "1.2.0" } : {}),
        ...(change === "new schema"
          ? { configSchema: { ...builderModelManifest.configSchema, title: "Other" } }
          : {}),
        ...(change === "permission"
          ? { capabilities: [TrimmedNonEmptyString.make("evidence.write")] }
          : {}),
      });
      assert.isFalse(yield* host.isEnabled(PROJECT_ID, name));
      assert.match((yield* Effect.flip(host.setEnabled(PROJECT_ID, name, true))).message, /save/i);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("adding optional effort preserves the original builder binding and its revision", () =>
  Effect.gen(function* () {
    const host = yield* PluginHostPort;
    yield* host.registerPlugin(previousBuilder);
    const binding = yield* host.bindProject({
      projectId: PROJECT_ID,
      pluginName: previousBuilder.name,
      config: { providerFamily: "codex", model: "gpt-5-codex" },
    });
    yield* host.registerPlugin(builderModelManifest);
    assert.deepStrictEqual(
      Option.getOrThrow(yield* host.getBinding(PROJECT_ID, previousBuilder.name)),
      binding,
    );
    yield* host.bindProject({
      projectId: PROJECT_ID,
      pluginName: previousBuilder.name,
      config: { ...binding.config, effort: "high" },
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "requires a fresh project binding after a permission change, even after repeat registration",
  () =>
    Effect.gen(function* () {
      const host = yield* PluginHostPort;
      yield* host.registerPlugin(webManifest);
      const original = yield* host.bindProject({
        projectId: PROJECT_ID,
        pluginName: webManifest.name,
        config: { targetUrl: "local" },
        updatedAtMs: 4_000_000_000_000,
      });
      const upgraded = {
        ...webManifest,
        version: TrimmedNonEmptyString.make("2"),
        capabilities: [...webManifest.capabilities, TrimmedNonEmptyString.make("evidence.write")],
      };
      yield* host.registerPlugin(upgraded);
      yield* host.registerPlugin(upgraded);
      assert.isFalse(yield* host.isEnabled(PROJECT_ID, webManifest.name));
      const stale = Option.getOrThrow(yield* host.getBinding(PROJECT_ID, webManifest.name));
      assert.isAbove(stale.updatedAtMs, original.updatedAtMs);
      assert.match(
        (yield* Effect.flip(host.setEnabled(PROJECT_ID, webManifest.name, true))).message,
        /save/i,
      );
      yield* host.bindProject({
        projectId: PROJECT_ID,
        pluginName: webManifest.name,
        config: original.config,
      });
      assert.isTrue(yield* host.isEnabled(PROJECT_ID, webManifest.name));
    }).pipe(Effect.provide(testLayer)),
);

it.effect("rejects ambiguous grants and malformed nested patterns before storing a manifest", () =>
  Effect.gen(function* () {
    const host = yield* PluginHostPort;
    for (const manifest of [
      { ...webManifest, capabilities: [...webManifest.capabilities, ...webManifest.capabilities] },
      {
        ...webManifest,
        configSchema: { type: "object", properties: { url: { type: "string", pattern: "[" } } },
      },
    ]) {
      assert.strictEqual(
        (yield* Effect.flip(host.registerPlugin(manifest))).reason,
        "invalid_manifest",
      );
    }
    assert.isEmpty(yield* host.listPlugins());
  }).pipe(Effect.provide(testLayer)),
);
