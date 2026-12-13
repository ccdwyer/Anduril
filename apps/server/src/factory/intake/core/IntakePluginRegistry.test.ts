import { assert, describe, it } from "@effect/vitest";
import { defineIntakePlugin } from "@t3tools/factory-intake-sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { makeFakePluginHost } from "../../verification/fakes/FakeVerificationPorts.ts";
import { PluginHostPort } from "../../plugins/host/PluginHostPort.ts";
import { IntakePluginRegistryPort } from "./IntakePluginRegistryPort.ts";
import { layer, layerWith } from "./IntakePluginRegistry.ts";

const makeValidAdapter = (name: string) =>
  defineIntakePlugin({
    manifest: {
      name,
      version: "1.0.0",
      kind: "intake",
      capabilities: ["intake.poll"],
      secretNames: ["VENDOR_TOKEN"],
      configSchema: { org: "string" },
    },
    keyDerivation: {
      incidentKeyField: "id",
      incidentKeyRule: "Vendor issue ID.",
      occurrenceKeyRule: "initial:<firstSeen>",
      triggerRules: {
        first_seen: "First seen.",
        reopened: "Reopened.",
        manual: "N/A",
      },
    },
    signatureScheme: { kind: "none", reason: "Poll only." },
    poll: (ctx) => ({
      events: [],
      nextCursorToken: ctx.cursorToken,
      hasMore: false,
    }),
  });

describe("C2-3 IntakePluginRegistry", () => {
  it.effect(
    "validates SDK conformance, rejects duplicates, and mirrors manifests into B2 PluginHostPort when present",
    () =>
      Effect.gen(function* () {
        const pluginHost = makeFakePluginHost();
        const pluginHostLayer = Layer.succeed(PluginHostPort, PluginHostPort.of(pluginHost));
        const alpha = makeValidAdapter("factory.intake.alpha");
        const beta = makeValidAdapter("factory.intake.beta");

        const testLayer = layerWith({ initialAdapters: [beta] }).pipe(
          Layer.provideMerge(pluginHostLayer),
        );

        yield* Effect.gen(function* () {
          const registry = yield* IntakePluginRegistryPort;
          const host = yield* PluginHostPort;

          // Pre-registered initial adapter is present in both IntakePluginRegistry and PluginHostPort.
          const preloaded = yield* registry.getAdapter("factory.intake.beta");
          assert.isTrue(Option.isSome(preloaded));
          assert.strictEqual((yield* host.listPlugins({ kind: "intake" })).length, 1);

          // Registering a valid adapter mirrors its manifest to PluginHostPort.
          yield* registry.registerAdapter(alpha);
          const listed = yield* registry.listAdapters();
          assert.deepStrictEqual(
            listed.map((adapter) => adapter.manifest.name),
            ["factory.intake.alpha", "factory.intake.beta"],
          );
          const hostPlugins = yield* host.listPlugins({ kind: "intake" });
          assert.strictEqual(hostPlugins.length, 2);

          // Duplicate registration fails with duplicate_adapter.
          const dupErr = yield* registry.registerAdapter(alpha).pipe(Effect.flip);
          assert.strictEqual(dupErr.reason, "duplicate_adapter");

          // Non-conformant webhook adapter (unsigned webhook) is rejected with invalid_adapter.
          const unsignedWebhook = defineIntakePlugin({
            manifest: {
              name: "factory.intake.bad",
              version: "1.0.0",
              kind: "intake",
              capabilities: ["intake.webhook"],
              secretNames: [],
              configSchema: {},
            },
            keyDerivation: {
              incidentKeyField: "id",
              incidentKeyRule: "ID",
              occurrenceKeyRule: "v1",
              triggerRules: { first_seen: "a", reopened: "b", manual: "c" },
            },
            signatureScheme: { kind: "none", reason: "Insecure" },
            parseWebhook: () => [],
          });
          const invalidErr = yield* registry.registerAdapter(unsignedWebhook).pipe(Effect.flip);
          assert.strictEqual(invalidErr.reason, "invalid_adapter");
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("operates cleanly without B2 PluginHostPort in context using default layer", () =>
    Effect.gen(function* () {
      const registry = yield* IntakePluginRegistryPort;
      const adapter = makeValidAdapter("factory.intake.standalone");
      yield* registry.registerAdapter(adapter);
      const loaded = yield* registry.getAdapter("factory.intake.standalone");
      assert.isTrue(Option.isSome(loaded));
      assert.strictEqual(Option.getOrThrow(loaded).manifest.name, "factory.intake.standalone");
    }).pipe(Effect.provide(layer)),
  );
});
