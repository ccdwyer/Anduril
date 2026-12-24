import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginKind,
  PluginManifest,
  PluginProjectBinding,
} from "@t3tools/contracts/factoryPlugins";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class PluginHostError extends Schema.TaggedError<PluginHostError>()("PluginHostError", {
  reason: Schema.Literals(["not_found", "invalid_manifest", "invalid_config", "store"]),
  message: Schema.String,
}) {}

export interface BindPluginProjectInput {
  readonly projectId: ProjectId;
  readonly pluginName: string;
  readonly enabled?: boolean;
  readonly config: Readonly<Record<string, Schema.Json>>;
  readonly secretBindings?: Readonly<Record<string, string>>;
  readonly updatedAtMs?: number;
}

/** § 3.7 plugin host registry and per-project enablement/configuration bindings. */
export class PluginHostPort extends Context.Service<
  PluginHostPort,
  {
    readonly registerPlugin: (
      manifest: PluginManifest,
    ) => Effect.Effect<PluginManifest, PluginHostError>;
    readonly listPlugins: (options?: {
      readonly kind?: PluginKind;
    }) => Effect.Effect<ReadonlyArray<PluginManifest>, PluginHostError>;
    readonly bindProject: (
      binding: BindPluginProjectInput,
    ) => Effect.Effect<PluginProjectBinding, PluginHostError>;
    readonly getBinding: (
      projectId: ProjectId,
      pluginName: string,
    ) => Effect.Effect<Option.Option<PluginProjectBinding>, PluginHostError>;
    readonly listBindings: (
      projectId?: ProjectId,
    ) => Effect.Effect<ReadonlyArray<PluginProjectBinding>, PluginHostError>;
    readonly setEnabled: (
      projectId: ProjectId,
      pluginName: string,
      enabled: boolean,
    ) => Effect.Effect<PluginProjectBinding, PluginHostError>;
    readonly isEnabled: (
      projectId: ProjectId,
      pluginName: string,
    ) => Effect.Effect<boolean, PluginHostError>;
  }
>()("t3/factory/plugins/host/PluginHostPort") {}
