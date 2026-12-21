// oxlint-disable effecttsgo/node-builtin-import -- Sync marker read called from Git removal and storage cleanup, which run outside Effect file services.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

export const RESTART_LIMIT = "Factory restarted too often and stopped trying to continue";

/** Why a dispatch whose builder thread vanished settles interrupted. */
export const BUILDER_THREAD_DELETED = "Builder thread was deleted";

/** Saved on a builder's question that recovery closes, and shown on its ticket. */
export const BUILDER_QUESTION_LOST =
  "The server went down while the builder waited for an answer, so this build stopped. Start it again to get a new question.";

/** Shown to the client as is when a delete would cut a builder off mid-step. */
export const factoryWorkDeleteRefusal = (requestTitle: string) =>
  `This thread is doing Factory work for "${requestTitle}". Stop the step in Factory first.`;

/**
 * The request a thread is doing an open factory step for: a dispatch still reserved or running in
 * it, or, before the dispatch records its thread, one whose session holds the thread's worktree.
 * Stock threads and servers without the factory tables read none, so they behave as before.
 */
export const openFactoryWorkOf = (threadId: string, worktreePath: string | null) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly requestId: string | null; readonly title: string | null }>`
      SELECT o.request_id AS requestId,
        (SELECT json_extract(t.payload_json, '$.title') FROM orchestration_v2_projection_threads t
          WHERE t.thread_id = o.request_id) AS title
      FROM factory_dispatch_outbox o
      WHERE o.status IN ('reserved', 'dispatched') AND (o.thread_id = ${threadId} OR (
        o.thread_id IS NULL AND ${worktreePath} IS NOT NULL AND EXISTS (
          SELECT 1 FROM factory_execution_correlations c
          WHERE c.correlation_id = o.correlation_id AND c.workspace_path = ${worktreePath})))
      ORDER BY o.created_at_ms DESC
      LIMIT 1
    `,
  ).pipe(
    Effect.map(([row]) =>
      row === undefined
        ? Option.none<string>()
        : Option.some(row.title?.trim() || row.requestId?.trim() || "this request"),
    ),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

/** The reason a removal reports for a checkout a Factory session still holds. */
export const FACTORY_WORKTREE_KEPT =
  "Factory keeps this checkout. Factory removes merged or cancelled checkouts itself when the server owner turns on workspace cleanup; until then, the server owner can remove it with git worktree remove.";

/**
 * Whether a checkout carries a Factory session marker (WorktreeSessionCoordinator's private file in
 * Git's admin directory). Restarted runs keep their old checkout marked as evidence. Anything
 * unreadable is not a Factory checkout, so stock worktrees behave as before.
 */
export const holdsFactorySession = (worktreePath: string): boolean => {
  try {
    const gitdir = /^gitdir: (.+)$/m.exec(
      NodeFS.readFileSync(NodePath.join(worktreePath, ".git"), "utf8"),
    )?.[1];
    return (
      gitdir !== undefined &&
      ["factory-session", "factory-ideation"].some((marker) =>
        NodeFS.existsSync(NodePath.join(NodePath.resolve(worktreePath, gitdir.trim()), marker)),
      )
    );
  } catch {
    return false;
  }
};
