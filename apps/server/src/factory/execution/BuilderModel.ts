import {
  FACTORY_BUILDER_MODEL_PLUGIN,
  FactoryBuilderModelConfig,
  type PluginManifest,
} from "@t3tools/contracts/factoryPlugins";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { executionDefaults } from "./MemberProviders.ts";

export const builderModelManifest: PluginManifest = {
  name: FACTORY_BUILDER_MODEL_PLUGIN,
  version: "1.1.0",
  kind: "harness",
  capabilities: [],
  secretNames: [],
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: ["providerFamily", "model"],
    properties: {
      providerFamily: { type: "string", enum: ["claude", "codex", "grok", "gemini"] },
      model: { type: "string", minLength: 1 },
      effort: { type: "string", minLength: 1 },
    },
  },
};

const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(FactoryBuilderModelConfig));

/** The model a project owner chose on the Board. A failed read fails, so a build never falls back to another model. */
export const readSavedBuilderModel = Effect.fn("BuilderModel.readSaved")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  const [table] = yield* sql`SELECT 1 AS present FROM sqlite_master
    WHERE type = 'table' AND name = 'factory_plugin_project_bindings'`;
  if (!table) return null;
  const [row] = yield* sql<{
    readonly config_json: string;
    readonly enabled: number;
    readonly requires_review: number;
    readonly updated_at_ms: number;
  }>`SELECT config_json, enabled, requires_review, updated_at_ms FROM factory_plugin_project_bindings
    WHERE project_id = ${projectId} AND plugin_name = ${FACTORY_BUILDER_MODEL_PLUGIN}`;
  if (!row || !row.enabled || row.requires_review) return null;
  const config = Option.getOrUndefined(decodeConfig(row.config_json));
  return config ? { ...config, updatedAtMs: Number(row.updated_at_ms) } : null;
});

/** A project's choice wins over the server's ANDURIL_FACTORY_DEFAULT_PROVIDER/MODEL. */
export const builderDefaults = (
  saved: {
    readonly providerFamily: FactoryBuilderModelConfig["providerFamily"];
    readonly model: string;
  } | null,
  provider: string | undefined,
  model: string | undefined,
) =>
  saved
    ? { providerFamily: saved.providerFamily, model: saved.model, source: "project" as const }
    : { ...executionDefaults(provider, model), source: "server" as const };
