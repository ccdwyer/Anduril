import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Sends one project's registered check to added workers. Stored here so no restart is needed. */
export interface CheckRoute {
  readonly projectId: string;
  readonly actionId: string;
  readonly version: number;
  readonly contentSha256: string;
  readonly capability: string;
  readonly syncFromCoordinator: boolean;
}

interface Row {
  readonly project_id: string;
  readonly action_id: string;
  readonly version: number;
  readonly content_sha256: string;
  readonly capability: string;
  readonly sync_from_coordinator: number;
}

/** Empty before the Fleet migration has run. A failed read fails, so callers never guess. */
export const listRoutes = Effect.fn("CheckRoutes.list")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [table] = yield* sql`SELECT 1 AS present FROM sqlite_master
    WHERE type = 'table' AND name = 'factory_remote_check_routes'`;
  if (!table) return [];
  const rows = yield* sql<Row>`SELECT project_id, action_id, version, content_sha256, capability,
    sync_from_coordinator FROM factory_remote_check_routes ORDER BY project_id, action_id`;
  return rows.map((row): CheckRoute => ({
    projectId: row.project_id,
    actionId: row.action_id,
    version: Number(row.version),
    contentSha256: row.content_sha256,
    capability: row.capability,
    syncFromCoordinator: row.sync_from_coordinator === 1,
  }));
});

export const putRoute = Effect.fn("CheckRoutes.put")(function* (route: CheckRoute) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  yield* sql`INSERT INTO factory_remote_check_routes
    (project_id, action_id, version, content_sha256, capability, sync_from_coordinator,
     created_at_ms, updated_at_ms)
    VALUES (${route.projectId}, ${route.actionId}, ${route.version}, ${route.contentSha256},
      ${route.capability}, ${route.syncFromCoordinator ? 1 : 0}, ${now}, ${now})
    ON CONFLICT (project_id, action_id) DO UPDATE SET version = excluded.version,
      content_sha256 = excluded.content_sha256, capability = excluded.capability,
      sync_from_coordinator = excluded.sync_from_coordinator, updated_at_ms = excluded.updated_at_ms`;
});

export const removeRoute = Effect.fn("CheckRoutes.remove")(function* (
  projectId: string,
  actionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const removed = yield* sql`DELETE FROM factory_remote_check_routes
    WHERE project_id = ${projectId} AND action_id = ${actionId} RETURNING project_id`;
  return removed.length > 0;
});

/** Withdraws every project's route to a check that is no longer registered. */
export const removeRoutesForCheck = Effect.fn("CheckRoutes.removeForCheck")(function* (
  actionId: string,
  contentSha256: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const removed = yield* sql<{ readonly project_id: string }>`
    DELETE FROM factory_remote_check_routes
    WHERE action_id = ${actionId} AND content_sha256 = ${contentSha256} RETURNING project_id`;
  return removed.map((row) => row.project_id);
});
