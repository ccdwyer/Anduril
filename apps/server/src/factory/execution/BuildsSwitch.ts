import { FACTORY_BUILDS_PLUGIN, type PluginManifest } from "@t3tools/contracts";
import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

export const buildsManifest: PluginManifest = {
  name: FACTORY_BUILDS_PLUGIN,
  version: "1.0.0",
  kind: "harness",
  capabilities: [],
  secretNames: [],
  configSchema: { type: "object", additionalProperties: false, properties: {} },
};

/** The server setting pins builds for every project: "1" on, any other value off. Unset leaves it to each project. */
export const readBuildsOverride = Config.option(
  Config.String("T3CODE_FACTORY_EXECUTION_ENABLED"),
).pipe(
  Effect.map(Option.getOrUndefined),
  Effect.orElseSucceed(() => undefined),
  Effect.map((value) => (value === undefined || value === "" ? null : value === "1")),
);

/** The owner's saved switch, or null when none was saved. */
export const readBuildsSwitch = Effect.fn("BuildsSwitch.read")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  const [table] = yield* sql`SELECT 1 AS present FROM sqlite_master
    WHERE type = 'table' AND name = 'factory_plugin_project_bindings'`;
  if (!table) return null;
  const [row] = yield* sql<{
    readonly enabled: number;
    readonly requires_review: number;
    readonly updated_at_ms: number;
  }>`SELECT enabled, requires_review, updated_at_ms FROM factory_plugin_project_bindings
    WHERE project_id = ${projectId} AND plugin_name = ${FACTORY_BUILDS_PLUGIN}`;
  if (!row) return null;
  return { enabled: !!row.enabled && !row.requires_review, updatedAtMs: Number(row.updated_at_ms) };
});

/** Whether this project may run builds now. A failed read counts as off. */
export const buildsEnabled = Effect.fn("BuildsSwitch.enabled")(function* (
  sql: SqlClient.SqlClient | undefined,
  projectId: string,
) {
  const override = yield* readBuildsOverride;
  if (override !== null) return override;
  if (!sql) return false;
  const saved = yield* readBuildsSwitch(sql, projectId).pipe(Effect.orElseSucceed(() => null));
  return saved?.enabled === true;
});

export const buildsOffMessage = (pinned: boolean) =>
  pinned
    ? `Builds are switched off for this server (${APP_ENV_PREFIX}FACTORY_EXECUTION_ENABLED), so nothing was run.`
    : "Builds are switched off for this project, so nothing was run. A project owner can switch them on under Board → Project setup → Builds switched on.";
