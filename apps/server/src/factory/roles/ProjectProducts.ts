import { FACTORY_PRODUCTS_PLUGIN, FactoryProducts, type PluginManifest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { ANDROID_VERIFIER_PLUGIN_NAME } from "../plugins/verifiers/android/manifest.ts";
import { IOS_VERIFIER_PLUGIN_NAME } from "../plugins/verifiers/ios/manifest.ts";

export const productsManifest: PluginManifest = {
  name: FACTORY_PRODUCTS_PLUGIN,
  version: "1.0.0",
  kind: "harness",
  capabilities: [],
  secretNames: [],
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: ["choice"],
    properties: {
      acknowledgeNoAppCheck: { type: "boolean" },
      choice: { type: "string", enum: [...FactoryProducts.literals] },
    },
  },
};

const isProducts = Schema.is(FactoryProducts);

export const readProjectProducts = Effect.fn("ProjectProducts.read")(function* (
  projectId: string,
  sql: SqlClient.SqlClient,
) {
  const [installed] =
    yield* sql`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='factory_plugin_project_bindings'`;
  if (!installed) return;
  const [row] = yield* sql<{ choice: string; updated_at_ms: number; ios: number; android: number }>`
    SELECT json_extract(config_json,'$.choice') AS choice, updated_at_ms,
      EXISTS(SELECT 1 FROM factory_plugin_project_bindings WHERE project_id=${projectId} AND enabled=1 AND plugin_name=${IOS_VERIFIER_PLUGIN_NAME}) AS ios,
      EXISTS(SELECT 1 FROM factory_plugin_project_bindings WHERE project_id=${projectId} AND enabled=1 AND plugin_name=${ANDROID_VERIFIER_PLUGIN_NAME}) AS android
    FROM factory_plugin_project_bindings WHERE project_id=${projectId} AND plugin_name=${FACTORY_PRODUCTS_PLUGIN} AND enabled=1`;
  if (!row || !isProducts(row.choice)) return;
  return {
    choice: row.choice,
    updatedAtMs: row.updated_at_ms,
    phones: (["ios", "android"] as const).filter((p) => row[p]),
  };
});

const dependencies = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
);

export const suggestProducts = Effect.fn("ProjectProducts.suggest")(
  function* (fs: FileSystem.FileSystem, path: Path.Path, repo: string, hasPhoneCheck: boolean) {
    const root = yield* fs.realPath(repo);
    const entry = (name: string) => fs.lstat(path.join(root, name)).pipe(Effect.option);
    const manifest = yield* entry("package.json");
    const parsed =
      Option.isSome(manifest) && manifest.value.type === "File" && manifest.value.size <= 512 * 1024
        ? dependencies(yield* fs.readFileString(path.join(root, "package.json")))
        : Option.none();
    const deps = Option.getOrUndefined(parsed)?.dependencies ?? {};
    const has = (name: string, type: "Directory" | "File") =>
      entry(name).pipe(Effect.map((info) => Option.isSome(info) && info.value.type === type));
    const phone =
      hasPhoneCheck ||
      !!deps["react-native"] ||
      !!deps.expo ||
      (yield* has("ios", "Directory")) ||
      (yield* has("android", "Directory"));
    const web =
      !!deps.next || !!deps["@angular/core"] || !!deps.nuxt || (yield* has("index.html", "File"));
    return phone
      ? web
        ? ("both" as const)
        : ("phone" as const)
      : web
        ? ("web" as const)
        : ("other" as const);
  },
  Effect.orElseSucceed(() => null),
);
