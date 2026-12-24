import {
  PROJECT_CHECKS,
  FACTORY_PRODUCTS_PLUGIN,
  projectScripts,
  type PluginManifest,
  type FactoryCheckScript,
} from "@t3tools/contracts/factoryPlugins";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { resolveServerProjectWorkspaceBinding } from "./ProjectWorkspaceBinding.ts";
import { resolveWorktreeBase, runGitChecked } from "./WorktreeSessionCoordinator.ts";

export const projectCheckManifest: PluginManifest = {
  name: PROJECT_CHECKS,
  version: "1.0.0",
  kind: "harness",
  capabilities: [],
  secretNames: [],
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(projectScripts.map((name) => [name, { type: "boolean" }])),
  },
};

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
  ),
);
export const scriptsAt = Effect.fn("ProjectChecks.scriptsAt")(function* (
  repo: string,
  rev: string,
) {
  const raw = yield* runGitChecked(
    repo,
    ["cat-file", "blob", rev + ":package.json"],
    "read package scripts",
  );
  return Option.getOrUndefined(decode(raw))?.scripts ?? {};
});
export function present(scripts: Readonly<Record<string, string>>, script: FactoryCheckScript) {
  const value = scripts[script]?.trim();
  return !!value && !(script === "test" && /no test specified/i.test(value));
}
const none = { projectScripts: [] as FactoryCheckScript[] };
export const offeredScripts = Effect.fn("ProjectChecks.offered")(
  function* (sql: SqlClient.SqlClient, project: string) {
    const binding = yield* resolveServerProjectWorkspaceBinding(project, Option.some(sql));
    if (!binding?.repoPath || !binding.baseBranch || binding.requiresConfirmation) return none;
    const base = yield* resolveWorktreeBase(binding.repoPath, "refs/heads/" + binding.baseBranch);
    const scripts = yield* scriptsAt(binding.repoPath, base);
    const [other] =
      yield* sql`SELECT 1 FROM factory_plugin_project_bindings WHERE project_id=${project}
      AND plugin_name=${FACTORY_PRODUCTS_PLUGIN} AND enabled=1 AND requires_review=0 AND config_json->>'choice'='other'`;
    const names = projectScripts.filter(
      (name) => (other || (name !== "check" && name !== "build")) && present(scripts, name),
    );
    if (!names.length) return none;
    const entry = yield* runGitChecked(
      binding.repoPath,
      ["ls-tree", base, "--", "package-lock.json"],
      "inspect committed npm lock",
    );
    return /^100(?:644|755) blob /.test(entry)
      ? { projectScripts: names }
      : { ...none, projectChecksNeedLock: true };
  },
  Effect.orElseSucceed(() => none),
);
