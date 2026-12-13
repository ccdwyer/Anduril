import type { IntakePluginDefinition } from "@t3tools/factory-intake-sdk";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class IntakePluginRegistryError extends Schema.TaggedError<IntakePluginRegistryError>()(
  "IntakePluginRegistryError",
  {
    reason: Schema.Literals(["invalid_adapter", "duplicate_adapter", "not_found", "store"]),
    message: Schema.String,
  },
) {}

/**
 * Runtime intake plugin adapter registered in `IntakePluginRegistryPort`.
 * Matches `@t3tools/factory-intake-sdk` `IntakePluginDefinition` directly so out-of-tree plugins
 * register without server-internal wrapper code.
 */
export type IntakePluginAdapter = IntakePluginDefinition;

/**
 * C2-1 / C2-4 / C2-5 registry port for intake plugin adapters (manual push, Bugsnag, Sentry,
 * and external SDK connectors), paired with B2's `PluginHostPort` (`kind: "intake"`).
 */
export class IntakePluginRegistryPort extends Context.Service<
  IntakePluginRegistryPort,
  {
    readonly registerAdapter: (
      adapter: IntakePluginAdapter,
    ) => Effect.Effect<IntakePluginAdapter, IntakePluginRegistryError>;
    readonly getAdapter: (
      pluginName: string,
    ) => Effect.Effect<Option.Option<IntakePluginAdapter>, IntakePluginRegistryError>;
    readonly listAdapters: () => Effect.Effect<
      ReadonlyArray<IntakePluginAdapter>,
      IntakePluginRegistryError
    >;
  }
>()("t3/factory/intake/core/IntakePluginRegistryPort") {}
