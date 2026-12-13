import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Whether a project owner settled this request: every send gate asks this one question, and a
 * reopen answers no again. Takes steering's request id (the request's root thread).
 */
export const isRequestSettled = Effect.fn("Collaboration.isRequestSettled")(function* (
  sql: SqlClient.SqlClient,
  requestId: string,
) {
  // Steering runs without the collaboration tables in some hosts; nothing there was settled.
  const [table] = yield* sql`SELECT 1 FROM sqlite_schema
    WHERE type='table' AND name='factory_collab_shared'`;
  if (table === undefined) return false;
  const [row] = yield* sql`SELECT 1 FROM factory_collab_shared
    WHERE request=${requestId} AND settled_through IS NOT NULL LIMIT 1`;
  return row !== undefined;
});

const deferralColumns = (sql: SqlClient.SqlClient) =>
  sql<{ shared: number; deferral: number }>`SELECT
    (SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name='factory_collab_shared') AS shared,
    (SELECT COUNT(*) FROM pragma_table_info('factory_collab_shared')
      WHERE name='deferred_at_ms') AS deferral`.pipe(Effect.map(([row]) => row));

/** A deferral is in force from defer until resume, or until its time passes. One predicate for all. */
const inForce = (sql: SqlClient.SqlClient, nowMs: number) =>
  sql`(ds.deferred_at_ms IS NOT NULL AND COALESCE(ds.deferred_until_ms > ${nowMs}, 1))`;

/**
 * Why a request starts no new turn: settled (closed until reopened) or deferred (held until it
 * is resumed or its time arrives). A deferral whose time has passed is no longer in force.
 */
export const requestPause = Effect.fn("Collaboration.requestPause")(function* (
  sql: SqlClient.SqlClient,
  requestId: string,
) {
  const has = yield* deferralColumns(sql);
  if (!has?.shared) return null;
  const nowMs = yield* Clock.currentTimeMillis;
  const deferred = has.deferral ? inForce(sql, nowMs) : sql`0`;
  const [row] = yield* sql<{ settled: number }>`SELECT ds.settled_through IS NOT NULL AS settled
    FROM factory_collab_shared ds WHERE ds.request=${requestId}
      AND (ds.settled_through IS NOT NULL OR ${deferred})
    ORDER BY settled DESC LIMIT 1`;
  return row === undefined ? null : row.settled ? ("settled" as const) : ("deferred" as const);
});

/**
 * Settle closes the request outright, so it drops the deferral; a reopen does not bring it back.
 * Answers with the deferral it ended while in force, for the settle's own record.
 */
export const endDeferralOnceSettled = Effect.fn("Collaboration.endDeferralOnceSettled")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  requestId: string,
) {
  if (!(yield* deferralColumns(sql))?.deferral) return null;
  const nowMs = yield* Clock.currentTimeMillis;
  const [ended] = yield* sql<{ untilMs: number | null; reason: string; byActorId: string }>`
    SELECT ds.deferred_until_ms AS "untilMs", ds.deferred_reason AS reason,
      ds.deferred_by AS "byActorId"
    FROM factory_collab_shared ds WHERE ds.project=${projectId} AND ds.request=${requestId}
      AND ds.settled_through IS NOT NULL AND ${inForce(sql, nowMs)}`;
  yield* sql`UPDATE factory_collab_shared SET deferred_reason=NULL, deferred_until_ms=NULL,
      deferred_by=NULL, deferred_at_ms=NULL
    WHERE project=${projectId} AND request=${requestId} AND settled_through IS NOT NULL`;
  return ended ?? null;
});

/**
 * Holds a queued build (a factory_intake_outbox row) while its request is deferred. The build keeps
 * its place and is claimed at the first drain after the deferral's time, or once it is resumed.
 */
export const deferredBuildHeld = Effect.fn("Collaboration.deferredBuildHeld")(function* (
  sql: SqlClient.SqlClient,
  nowMs: number,
) {
  const has = yield* deferralColumns(sql);
  return has?.deferral
    ? sql`EXISTS (SELECT 1 FROM factory_work_items dw
        JOIN factory_collab_shared ds ON ds.project=dw.project_id AND ds.request=dw.request_id
        WHERE dw.work_item_id=factory_intake_outbox.work_item_id
          AND dw.project_id=factory_intake_outbox.project_id
          AND ${inForce(sql, nowMs)})`
    : sql`0`;
});

/**
 * A request's deferral while it is in force, for a board row: `held` and the time it resumes by
 * itself (`untilMs`, NULL when it waits for someone to resume it).
 */
export const deferralShown = Effect.fn("Collaboration.deferralShown")(function* (
  sql: SqlClient.SqlClient,
) {
  const has = yield* deferralColumns(sql);
  const nowMs = yield* Clock.currentTimeMillis;
  return (project: unknown, request: unknown) => {
    if (!has?.deferral) return { held: sql`0`, untilMs: sql`NULL` };
    const row = sql`FROM factory_collab_shared ds
      WHERE ds.project=${project} AND ds.request=${request} AND ${inForce(sql, nowMs)}`;
    return {
      held: sql`EXISTS (SELECT 1 ${row})`,
      untilMs: sql`(SELECT ds.deferred_until_ms ${row})`,
    };
  };
});
