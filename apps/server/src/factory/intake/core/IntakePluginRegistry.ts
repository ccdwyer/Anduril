import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { PluginManifest } from "@t3tools/contracts/factoryPlugins";
import {
  runIntakeConformanceChecks,
  type IntakeSdkPluginManifest,
} from "@t3tools/factory-intake-sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import { PluginHostPort } from "../../plugins/host/PluginHostPort.ts";
import {
  IntakePluginRegistryError,
  IntakePluginRegistryPort,
  type IntakePluginAdapter,
} from "./IntakePluginRegistryPort.ts";

export interface IntakePluginRegistryOptions {
  /** Optional built-in or pre-registered adapters loaded when the layer initializes. */
  readonly initialAdapters?: ReadonlyArray<IntakePluginAdapter>;
}

const toContractManifest = (manifest: IntakeSdkPluginManifest): PluginManifest => ({
  name: TrimmedNonEmptyString.make(manifest.name.trim()),
  version: TrimmedNonEmptyString.make(manifest.version.trim()),
  kind: "intake",
  capabilities: manifest.capabilities.map((cap) => TrimmedNonEmptyString.make(cap.trim())),
  secretNames: manifest.secretNames.map((secret) => TrimmedNonEmptyString.make(secret.trim())),
  configSchema: manifest.configSchema as Readonly<Record<string, Schema.Json>>,
});

const make = Effect.fn("IntakePluginRegistry.make")(function* (
  options: IntakePluginRegistryOptions = {},
) {
  const constructedPluginHost = yield* Effect.serviceOption(PluginHostPort);
  const adapters = new Map<string, IntakePluginAdapter>();

  const resolvePluginHost = () =>
    Effect.serviceOption(PluginHostPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedPluginHost)),
    );

  const registerAdapter: IntakePluginRegistryPort["Service"]["registerAdapter"] = Effect.fn(
    "IntakePluginRegistry.registerAdapter",
  )(function* (adapter) {
    const conformance = runIntakeConformanceChecks(adapter);
    if (!conformance.passed) {
      return yield* new IntakePluginRegistryError({
        reason: "invalid_adapter",
        message: conformance.issues.map((issue) => `${issue.code}: ${issue.message}`).join("; "),
      });
    }

    const name = adapter.manifest.name.trim();
    if (adapters.has(name)) {
      return yield* new IntakePluginRegistryError({
        reason: "duplicate_adapter",
        message: `Intake adapter "${name}" is already registered.`,
      });
    }

    const pluginHostOpt = yield* resolvePluginHost();
    if (Option.isSome(pluginHostOpt)) {
      yield* pluginHostOpt.value.registerPlugin(toContractManifest(adapter.manifest)).pipe(
        Effect.mapError(
          (error) =>
            new IntakePluginRegistryError({
              reason: error.reason === "invalid_manifest" ? "invalid_adapter" : "store",
              message: `Failed to register intake plugin "${name}" in PluginHostPort: ${error.message}`,
            }),
        ),
      );
    }

    adapters.set(name, adapter);
    return adapter;
  });

  const getAdapter: IntakePluginRegistryPort["Service"]["getAdapter"] = Effect.fn(
    "IntakePluginRegistry.getAdapter",
  )((pluginName) =>
    Effect.sync(() => {
      const found = adapters.get(pluginName.trim());
      return found === undefined ? Option.none() : Option.some(found);
    }),
  );

  const listAdapters: IntakePluginRegistryPort["Service"]["listAdapters"] = Effect.fn(
    "IntakePluginRegistry.listAdapters",
  )(() =>
    Effect.sync(() =>
      [...adapters.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([, adapter]) => adapter),
    ),
  );

  if (options.initialAdapters !== undefined) {
    for (const adapter of options.initialAdapters) {
      yield* registerAdapter(adapter);
    }
  }

  return IntakePluginRegistryPort.of({
    registerAdapter,
    getAdapter,
    listAdapters,
  });
});

export const layerWith = (
  options?: IntakePluginRegistryOptions,
): Layer.Layer<IntakePluginRegistryPort, IntakePluginRegistryError> =>
  Layer.effect(IntakePluginRegistryPort, make(options));

export const layer: Layer.Layer<IntakePluginRegistryPort, IntakePluginRegistryError> = layerWith();
