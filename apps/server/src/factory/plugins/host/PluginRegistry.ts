import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_BUILDER_MODEL_PLUGIN,
  PluginManifest,
  IntegrationContentCheck,
  type PluginKind,
  type PluginProjectBinding,
} from "@t3tools/contracts/factoryPlugins";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { sha256Hex } from "../../authoring/registry/CanonicalSerializer.ts";
import { PluginHostError, PluginHostPort } from "./PluginHostPort.ts";
import { isAllowedToolPath } from "../verifiers/presets/PresetLoader.ts";

const isMergeChecks = Schema.is(Schema.Array(IntegrationContentCheck));
const decodeManifest = Schema.decodeUnknownSync(PluginManifest);
const trimmedArrayJson = Schema.fromJsonString(Schema.Array(TrimmedNonEmptyString));
const encodeTrimmedArray = Schema.encodeSync(trimmedArrayJson);
const decodeTrimmedArray = Schema.decodeSync(trimmedArrayJson);

const jsonRecordSchema = Schema.Record(Schema.String, Schema.Json);
const jsonRecordJson = Schema.fromJsonString(jsonRecordSchema);
const encodeJsonRecord = Schema.encodeSync(jsonRecordJson);
const decodeJsonRecord = Schema.decodeSync(jsonRecordJson);

const secretBindingsJson = Schema.fromJsonString(
  Schema.Record(Schema.String, TrimmedNonEmptyString),
);
const encodeSecretBindings = Schema.encodeSync(secretBindingsJson);
const decodeSecretBindings = Schema.decodeSync(secretBindingsJson);
const isPluginHostError = Schema.is(PluginHostError);

const RAW_SECRET_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  /^sk-[A-Za-z0-9_-]{12,}$/,
  /^gh[pousr]_[A-Za-z0-9_]{12,}$/,
  /^Bearer\s+\S+/i,
  /^-----BEGIN\s+[A-Z ]+PRIVATE KEY-----/,
];

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const canonicalJsonString = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJsonString).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonString(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

const validateJsonSchemaNode = (
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
): string | null => {
  if ("const" in schema && value !== schema["const"]) {
    return `${path} must equal ${JSON.stringify(schema["const"])}`;
  }
  if (Array.isArray(schema["enum"]) && !schema["enum"].includes(value)) {
    return `${path} must be one of ${JSON.stringify(schema["enum"])}`;
  }
  const expectedType = schema["type"];
  if (expectedType === "string") {
    if (typeof value !== "string") return `${path} must be a string`;
    if (typeof schema["minLength"] === "number" && value.length < schema["minLength"]) {
      return `${path} must have length >= ${schema["minLength"]}`;
    }
    if (typeof schema["pattern"] === "string") {
      const regex = new RegExp(schema["pattern"]);
      if (!regex.test(value)) return `${path} must match pattern ${schema["pattern"]}`;
    }
    return null;
  }
  if (expectedType === "boolean") {
    return typeof value === "boolean" ? null : `${path} must be a boolean`;
  }
  if (expectedType === "integer" || expectedType === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${path} must be a number`;
    if (expectedType === "integer" && !Number.isInteger(value)) return `${path} must be an integer`;
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) {
      return `${path} must be >= ${schema["minimum"]}`;
    }
    return null;
  }
  if (expectedType === "array") {
    if (!Array.isArray(value)) return `${path} must be an array`;
    if (isPlainObject(schema["items"])) {
      for (let i = 0; i < value.length; i += 1) {
        const err = validateJsonSchemaNode(value[i], schema["items"], `${path}[${i}]`);
        if (err !== null) return err;
      }
    }
    return null;
  }
  if (
    expectedType === "object" ||
    isPlainObject(schema["properties"]) ||
    "required" in schema ||
    "additionalProperties" in schema
  ) {
    if (!isPlainObject(value)) return `${path} must be an object`;
    const required = Array.isArray(schema["required"]) ? schema["required"] : [];
    for (const reqKey of required) {
      if (typeof reqKey === "string" && !Object.hasOwn(value, reqKey)) {
        return `${path}.${reqKey} is required`;
      }
    }
    const properties = isPlainObject(schema["properties"]) ? schema["properties"] : {};
    const additional = schema["additionalProperties"];
    for (const [key, propValue] of Object.entries(value)) {
      const propSchema = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (isPlainObject(propSchema)) {
        const err = validateJsonSchemaNode(propValue, propSchema, `${path}.${key}`);
        if (err !== null) return err;
      } else if (additional === false) {
        return `${path}.${key} is not allowed by manifest configSchema`;
      } else if (isPlainObject(additional)) {
        const err = validateJsonSchemaNode(propValue, additional, `${path}.${key}`);
        if (err !== null) return err;
      }
    }
  }
  return null;
};

/**
 * S1-11: Validates plugin project binding `config` against `manifest.configSchema` (supporting
 * both standard JSON Schema objects and shorthand `{ field: "string" | "number" | "boolean" }`
 * descriptors) and enforces the `toolPaths` allowlist.
 */
const validateConfigAgainstSchema = (
  config: Readonly<Record<string, unknown>>,
  configSchema: Readonly<Record<string, unknown>>,
): string | null => {
  if (Object.keys(configSchema).length > 0) {
    const isJsonSchema =
      "type" in configSchema ||
      "properties" in configSchema ||
      "required" in configSchema ||
      "additionalProperties" in configSchema;
    if (isJsonSchema) {
      const err = validateJsonSchemaNode(config, configSchema, "config");
      if (err !== null) return err;
    } else {
      for (const [key, expectedType] of Object.entries(configSchema)) {
        if (typeof expectedType !== "string") continue;
        if (!Object.hasOwn(config, key)) {
          return `config.${key} is required (${expectedType})`;
        }
        const actual = config[key];
        if (expectedType === "string" && typeof actual !== "string") {
          return `config.${key} must be a string`;
        }
        if (expectedType === "number" && (typeof actual !== "number" || !Number.isFinite(actual))) {
          return `config.${key} must be a number`;
        }
        if (expectedType === "boolean" && typeof actual !== "boolean") {
          return `config.${key} must be a boolean`;
        }
      }
    }
  }

  const rawToolPaths = config["toolPaths"];
  if (rawToolPaths !== undefined) {
    if (!isPlainObject(rawToolPaths)) {
      return "config.toolPaths must be an object mapping tool names to executable paths";
    }
    for (const [toolName, toolPath] of Object.entries(rawToolPaths)) {
      if (typeof toolPath !== "string" || !isAllowedToolPath(toolName, toolPath)) {
        return `config.toolPaths.${toolName} is not in the allowed executable list`;
      }
    }
  }
  return null;
};

const validatePatterns = (
  schema: Record<string, unknown>,
  path = "configSchema",
): string | null => {
  if ("pattern" in schema) {
    const pattern = schema["pattern"];
    if (typeof pattern !== "string") return `${path}.pattern must be a string.`;
    try {
      void new RegExp(pattern);
    } catch {
      return `Fix the invalid regular expression at ${path}.pattern.`;
    }
  }
  if (isPlainObject(schema["properties"])) {
    for (const [name, child] of Object.entries(schema["properties"])) {
      if (!isPlainObject(child)) return `${path}.properties.${name} must be a schema object.`;
      const issue = validatePatterns(child, `${path}.properties.${name}`);
      if (issue) return issue;
    }
  }
  for (const key of ["items", "additionalProperties"]) {
    const child = schema[key];
    if (isPlainObject(child)) {
      const issue = validatePatterns(child, `${path}.${key}`);
      if (issue) return issue;
    }
  }
  return null;
};

const isSafeSecretReferenceName = (value: string): boolean => {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (/\s/.test(trimmed)) return false;
  return !RAW_SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(trimmed));
};

interface PluginRow {
  readonly name: string;
  readonly version: string;
  readonly kind: PluginKind;
  readonly capabilities_json: string;
  readonly secret_names_json: string;
  readonly config_schema_json: string;
}

interface BindingRow {
  readonly project_id: string;
  readonly plugin_name: string;
  readonly enabled: number;
  readonly config_json: string;
  readonly secret_bindings_json: string;
  readonly updated_at_ms: number;
}

const manifestOfRow = (row: PluginRow): PluginManifest => ({
  name: TrimmedNonEmptyString.make(row.name),
  version: TrimmedNonEmptyString.make(row.version),
  kind: row.kind,
  capabilities: decodeTrimmedArray(row.capabilities_json),
  secretNames: decodeTrimmedArray(row.secret_names_json),
  configSchema: decodeJsonRecord(row.config_schema_json),
});

const bindingOfRow = (row: BindingRow): PluginProjectBinding => ({
  projectId: ProjectId.make(row.project_id),
  pluginName: TrimmedNonEmptyString.make(row.plugin_name),
  enabled: row.enabled === 1,
  config: decodeJsonRecord(row.config_json),
  secretBindings: decodeSecretBindings(row.secret_bindings_json),
  updatedAtMs: row.updated_at_ms,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const storeError = (cause: unknown): PluginHostError =>
    isPluginHostError(cause)
      ? cause
      : new PluginHostError({
          reason: "store",
          message: "Plugin storage failed. Reload the connection and retry.",
        });

  const registerPlugin: PluginHostPort["Service"]["registerPlugin"] = Effect.fn(
    "PluginRegistry.registerPlugin",
  )(function* (rawManifest) {
    const manifest = yield* Effect.try({
      try: () => decodeManifest(rawManifest),
      catch: () =>
        new PluginHostError({
          reason: "invalid_manifest",
          message:
            "Check the plugin name, version, kind, capabilities, secret names and JSON config schema.",
        }),
    });
    for (const key of ["capabilities", "secretNames"] as const) {
      const names = manifest[key];
      if (new Set(names).size !== names.length || names.includes("__proto__")) {
        return yield* new PluginHostError({
          reason: "invalid_manifest",
          message: `Use unique, non-reserved names in manifest.${key}.`,
        });
      }
    }
    const issue = validatePatterns(manifest.configSchema);
    if (issue) return yield* new PluginHostError({ reason: "invalid_manifest", message: issue });
    const nowMs = yield* Clock.currentTimeMillis;

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // S1-17: Refuse overwriting an existing manifest with a different body at the same version.
          const [existing] = yield* sql<PluginRow>`
            SELECT name, version, kind, capabilities_json, secret_names_json, config_schema_json
            FROM factory_plugins
            WHERE name = ${manifest.name}
          `;
          if (existing !== undefined) {
            if (existing.kind !== manifest.kind) {
              return yield* new PluginHostError({
                reason: "invalid_manifest",
                message: "Changing plugin kind requires a new plugin name.",
              });
            }
            const existingManifest = manifestOfRow(existing);
            const sameBody =
              existingManifest.kind === manifest.kind &&
              canonicalJsonString(existingManifest.capabilities) ===
                canonicalJsonString(manifest.capabilities) &&
              canonicalJsonString(existingManifest.secretNames) ===
                canonicalJsonString(manifest.secretNames) &&
              canonicalJsonString(existingManifest.configSchema) ===
                canonicalJsonString(manifest.configSchema);
            if (!sameBody && existing.version === manifest.version) {
              return yield* new PluginHostError({
                reason: "invalid_manifest",
                message: `Refused to overwrite existing plugin "${manifest.name}@${manifest.version}" with a conflicting manifest body.`,
              });
            }
            if (existing.version === manifest.version) return;
            // The builder gained one optional field. Existing choices and their revision stay valid.
            const addsEffort =
              manifest.name === FACTORY_BUILDER_MODEL_PLUGIN &&
              existing.version === "1.0.0" &&
              manifest.version === "1.1.0" &&
              manifest.kind === "harness" &&
              existingManifest.capabilities.length === 0 &&
              manifest.capabilities.length === 0 &&
              existingManifest.secretNames.length === 0 &&
              manifest.secretNames.length === 0 &&
              sha256Hex(canonicalJsonString(existingManifest.configSchema)) ===
                "06ae7f5249291da050d3d4895f20f10fb7018af3d8c7d953b144c4df16bc56d7" &&
              sha256Hex(canonicalJsonString(manifest.configSchema)) ===
                "d2f797cc1491ba4a07cf49736badba7e0451e20292fa641320411aa57bd4fb8b";
            // Invalidate running checks even when only the executable version changed.
            if (!addsEffort)
              yield* sql`UPDATE factory_plugin_project_bindings
              SET enabled = CASE WHEN ${sameBody ? 1 : 0} THEN enabled ELSE 0 END,
                  requires_review = CASE WHEN ${sameBody ? 1 : 0} THEN requires_review ELSE 1 END,
                  updated_at_ms = MAX(updated_at_ms + 1, ${nowMs})
              WHERE plugin_name = ${manifest.name}`;
          }

          yield* sql`
            INSERT INTO factory_plugins (
              name, version, kind, capabilities_json, secret_names_json, config_schema_json,
              registered_at_ms
            ) VALUES (
              ${manifest.name}, ${manifest.version}, ${manifest.kind},
              ${encodeTrimmedArray(manifest.capabilities)},
              ${encodeTrimmedArray(manifest.secretNames)},
              ${encodeJsonRecord(manifest.configSchema)},
              ${nowMs}
            )
            ON CONFLICT (name) DO UPDATE SET
              version = excluded.version,
              kind = excluded.kind,
              capabilities_json = excluded.capabilities_json,
              secret_names_json = excluded.secret_names_json,
              config_schema_json = excluded.config_schema_json,
              registered_at_ms = excluded.registered_at_ms
          `;
        }),
      )
      .pipe(Effect.mapError(storeError));

    return manifest;
  });

  const listPlugins: PluginHostPort["Service"]["listPlugins"] = Effect.fn(
    "PluginRegistry.listPlugins",
  )(function* (opts) {
    const rows =
      opts?.kind === undefined
        ? yield* sql<PluginRow>`
              SELECT name, version, kind, capabilities_json, secret_names_json, config_schema_json
              FROM factory_plugins
              ORDER BY name ASC
            `
        : yield* sql<PluginRow>`
              SELECT name, version, kind, capabilities_json, secret_names_json, config_schema_json
              FROM factory_plugins
              WHERE kind = ${opts.kind}
              ORDER BY name ASC
            `;
    return rows.map(manifestOfRow);
  }, Effect.mapError(storeError));

  const bindProject: PluginHostPort["Service"]["bindProject"] = Effect.fn(
    "PluginRegistry.bindProject",
  )(function* (input) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [pluginRow] = yield* sql<PluginRow>`
            SELECT name, version, kind, capabilities_json, secret_names_json, config_schema_json
            FROM factory_plugins
            WHERE name = ${input.pluginName}
          `;
          if (pluginRow === undefined) {
            return yield* new PluginHostError({
              reason: "not_found",
              message: `Plugin ${input.pluginName} is not registered.`,
            });
          }
          const manifest = manifestOfRow(pluginRow);
          const schemaIssue = validatePatterns(manifest.configSchema);
          if (schemaIssue)
            return yield* new PluginHostError({ reason: "invalid_manifest", message: schemaIssue });
          // Factory consumes these checks across all verifier platforms. Keep each plugin's
          // own manifest and the existing project bindings unchanged.
          const { mergeChecks, ...pluginConfig } = input.config;
          if (
            manifest.kind === "verifier" &&
            mergeChecks !== undefined &&
            !isMergeChecks(mergeChecks)
          )
            return yield* new PluginHostError({
              reason: "invalid_config",
              message: "Check the names, paths and rules for feature merges.",
            });
          const configValidationError = validateConfigAgainstSchema(
            manifest.kind === "verifier" ? pluginConfig : input.config,
            manifest.configSchema,
          );
          if (configValidationError !== null) {
            return yield* new PluginHostError({
              reason: "invalid_config",
              message: `Plugin "${manifest.name}" config rejected: ${configValidationError}.`,
            });
          }
          const declaredSecrets = new Set<string>(manifest.secretNames);
          const normalizedSecrets: Record<string, typeof TrimmedNonEmptyString.Type> = {};
          for (const [secretKey, secretRef] of Object.entries(input.secretBindings ?? {})) {
            if (!declaredSecrets.has(secretKey)) {
              return yield* new PluginHostError({
                reason: "invalid_config",
                message: `Secret binding "${secretKey}" is not declared in ${manifest.name} manifest.secretNames.`,
              });
            }
            if (!isSafeSecretReferenceName(secretRef)) {
              return yield* new PluginHostError({
                reason: "invalid_config",
                message: `Secret binding "${secretKey}" must be a secret reference name, never a raw secret value.`,
              });
            }
            normalizedSecrets[secretKey] = TrimmedNonEmptyString.make(secretRef.trim());
          }

          const [current] = yield* sql<{ readonly updated_at_ms: number }>`
            SELECT updated_at_ms FROM factory_plugin_project_bindings
            WHERE project_id = ${input.projectId} AND plugin_name = ${manifest.name}`;
          const updatedAtMs = Math.max(
            input.updatedAtMs ?? (yield* Clock.currentTimeMillis),
            (current?.updated_at_ms ?? -1) + 1,
          );
          const enabled = input.enabled ?? true;
          const binding: PluginProjectBinding = {
            projectId: input.projectId,
            pluginName: manifest.name,
            enabled,
            config: { ...input.config },
            secretBindings: normalizedSecrets,
            updatedAtMs,
          };

          yield* sql`
            INSERT INTO factory_plugin_project_bindings (
              project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
            ) VALUES (
              ${binding.projectId}, ${binding.pluginName}, ${binding.enabled ? 1 : 0},
              ${encodeJsonRecord(binding.config)},
              ${encodeSecretBindings(binding.secretBindings)},
              ${binding.updatedAtMs}
            )
            ON CONFLICT (project_id, plugin_name) DO UPDATE SET
              enabled = excluded.enabled, requires_review = 0,
              config_json = excluded.config_json,
              secret_bindings_json = excluded.secret_bindings_json,
              updated_at_ms = excluded.updated_at_ms
          `;
          return binding;
        }),
      )
      .pipe(Effect.mapError(storeError));
  });

  const getBinding: PluginHostPort["Service"]["getBinding"] = Effect.fn(
    "PluginRegistry.getBinding",
  )(function* (projectId, pluginName) {
    const [row] = yield* sql<BindingRow>`
      SELECT project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
      FROM factory_plugin_project_bindings
      WHERE project_id = ${projectId} AND plugin_name = ${pluginName}
    `.pipe(Effect.mapError(storeError));
    return row === undefined ? Option.none() : Option.some(bindingOfRow(row));
  });

  const listBindings: PluginHostPort["Service"]["listBindings"] = Effect.fn(
    "PluginRegistry.listBindings",
  )(function* (projectId) {
    const rows =
      projectId === undefined
        ? yield* sql<BindingRow>`
              SELECT project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
              FROM factory_plugin_project_bindings
              ORDER BY project_id ASC, plugin_name ASC
            `
        : yield* sql<BindingRow>`
              SELECT project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
              FROM factory_plugin_project_bindings
              WHERE project_id = ${projectId}
              ORDER BY plugin_name ASC
            `;
    return rows.map(bindingOfRow);
  }, Effect.mapError(storeError));

  const setEnabled: PluginHostPort["Service"]["setEnabled"] = Effect.fn(
    "PluginRegistry.setEnabled",
  )(function* (projectId, pluginName, enabled) {
    const updatedAtMs = yield* Clock.currentTimeMillis;
    const [row] = yield* sql<BindingRow>`
      UPDATE factory_plugin_project_bindings
      SET enabled = ${enabled ? 1 : 0}, updated_at_ms = MAX(updated_at_ms + 1, ${updatedAtMs})
      WHERE project_id = ${projectId} AND plugin_name = ${pluginName}
        AND (requires_review = 0 OR ${enabled ? 1 : 0} = 0)
      RETURNING project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
    `.pipe(Effect.mapError(storeError));
    if (row === undefined) {
      if (enabled && Option.isSome(yield* getBinding(projectId, pluginName))) {
        return yield* new PluginHostError({
          reason: "invalid_config",
          message:
            "The plugin permissions or configuration changed. Review the new manifest and save the connection before enabling it.",
        });
      }
      return yield* new PluginHostError({
        reason: "not_found",
        message: `No binding for plugin ${pluginName} on project ${projectId}.`,
      });
    }
    return bindingOfRow(row);
  });

  const isEnabled: PluginHostPort["Service"]["isEnabled"] = Effect.fn("PluginRegistry.isEnabled")(
    function* (projectId, pluginName) {
      const [row] = yield* sql<{ readonly enabled: number }>`
        SELECT enabled FROM factory_plugin_project_bindings
        WHERE project_id = ${projectId} AND plugin_name = ${pluginName}
      `.pipe(Effect.mapError(storeError));
      return row?.enabled === 1;
    },
  );

  return PluginHostPort.of({
    registerPlugin,
    listPlugins,
    bindProject,
    getBinding,
    listBindings,
    setEnabled,
    isEnabled,
  });
});

export const layer = Layer.effect(PluginHostPort, make);
