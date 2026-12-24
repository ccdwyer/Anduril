// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 digest of a thread's scope text.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import type { SourceSnapshot } from "./SourceEvents.ts";
import { SourceClosures } from "./SourceClosures.ts";
import { SourceIntakeStore, type SourceThread } from "./SourceIntakeStore.ts";
import { SourceRequestPort } from "./SourceRequestPort.ts";

export class SourceRequestSyncError extends Schema.TaggedError<SourceRequestSyncError>()(
  "SourceRequestSyncError",
  { message: Schema.String },
) {}

export type SourceRequestSyncResult =
  | { readonly _tag: "NoThread" }
  | { readonly _tag: "Opened"; readonly requestId: string; readonly intentRevision: number }
  | { readonly _tag: "Revised"; readonly fromRevision: number; readonly toRevision: number }
  | { readonly _tag: "Unchanged" }
  /** The source is closed. Nothing is revised or cancelled; the owner decides. */
  | { readonly _tag: "SourceClosed" }
  /** Request intake refused for good (e.g. the member may no longer submit). Not retried. */
  | { readonly _tag: "Refused"; readonly message: string };

/** Title and body only: labels, state and comments are not the request's scope. */
const scopeDigest = (snapshot: SourceSnapshot): string =>
  NodeCrypto.createHash("sha256")
    .update(`${snapshot.title ?? ""}\u0000${snapshot.body}`, "utf8")
    .digest("hex");

const intentOf = (snapshot: SourceSnapshot, sourceUrl: string | null) => ({
  title: snapshot.title,
  body: snapshot.body,
  sourceUrl,
});

export class SourceRequestSync extends Context.Service<
  SourceRequestSync,
  {
    /**
     * Brings the thread's factory request up to the thread's current scope: opens it once from
     * the opening snapshot, then makes a new intent revision when the title or body changed.
     * Safe to repeat at any time; calls are serialized so concurrent deliveries cannot interleave.
     */
    readonly syncThread: (
      projectId: ProjectId,
      threadKey: string,
    ) => Effect.Effect<SourceRequestSyncResult, SourceRequestSyncError>;
    /** Open threads whose request is missing or behind the thread's current scope event. */
    readonly listUnsynced: () => Effect.Effect<
      ReadonlyArray<{ readonly projectId: ProjectId; readonly threadKey: string }>,
      SourceRequestSyncError
    >;
  }
>()("t3/factory/sources/SourceRequestSync") {}

const syncError = (message: string) => () => new SourceRequestSyncError({ message });

interface Link {
  readonly intentRevision: number;
  readonly intentEventKey: string;
  readonly intentScopeSha256: string;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* SourceIntakeStore;
  const requests = yield* SourceRequestPort;
  const closures = yield* SourceClosures;
  // One server process owns the database; serializing here keeps an older scope from landing
  // on top of a newer one when two deliveries for a thread are synced at once.
  const lock = yield* Semaphore.make(1);

  const readLink = (projectId: ProjectId, threadKey: string) =>
    sql<Link>`SELECT intent_revision AS intentRevision, intent_event_key AS intentEventKey,
                     intent_scope_sha256 AS intentScopeSha256
              FROM factory_source_request_links
              WHERE project_id = ${projectId} AND thread_key = ${threadKey}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(syncError("The request link could not be read.")),
    );

  const movePointer = (
    projectId: ProjectId,
    thread: SourceThread,
    link: Link,
    nowMs: number,
    scope: string,
  ) =>
    sql`UPDATE factory_source_request_links
      SET intent_event_key = ${thread.currentEventKey}, intent_scope_sha256 = ${scope},
          updated_at_ms = ${nowMs}
      WHERE project_id = ${projectId} AND thread_key = ${thread.threadKey}
        AND intent_event_key = ${link.intentEventKey}`.pipe(
      Effect.mapError(syncError("The request link could not be saved.")),
    );

  const catchUp = Effect.fnUntraced(function* (
    projectId: ProjectId,
    thread: SourceThread,
    link: Link,
    nowMs: number,
  ) {
    if (thread.snapshot.state === "closed") {
      yield* closures
        .askOwner({
          projectId,
          threadKey: thread.threadKey,
          requestId: thread.sourceRequestId,
          closedEventKey: thread.currentEventKey,
        })
        .pipe(Effect.mapError(syncError("The closed source could not be recorded.")));
      return { _tag: "SourceClosed" } as const;
    }
    yield* closures
      .endClosing({ projectId, threadKey: thread.threadKey })
      .pipe(Effect.mapError(syncError("The reopened source could not be recorded.")));
    if (link.intentEventKey === thread.currentEventKey) return { _tag: "Unchanged" } as const;
    const scope = scopeDigest(thread.snapshot);
    if (link.intentScopeSha256 === scope) {
      yield* movePointer(projectId, thread, link, nowMs, link.intentScopeSha256);
      return { _tag: "Unchanged" } as const;
    }
    const revise = (expectedIntentRevision: number) =>
      requests.reviseIntent({
        projectId,
        requestId: thread.sourceRequestId,
        actorId: thread.currentSenderActorId,
        expectedIntentRevision,
        intent: intentOf(thread.snapshot, thread.sourceUrl),
        reason: "The source issue's title or description changed.",
        commandId: `source-revise:${thread.sourceRequestId}:${thread.currentEventKey}`,
      });
    // A revision made in the chat meanwhile is kept; the source's change lands on top of it.
    const outcome = yield* revise(link.intentRevision).pipe(
      Effect.map((r) => ({ fromRevision: link.intentRevision, toRevision: r.intentRevision })),
      Effect.catchTags({
        SourceRequestStale: (stale) =>
          revise(stale.current).pipe(
            Effect.map((r) => ({ fromRevision: stale.current, toRevision: r.intentRevision })),
          ),
      }),
      Effect.catchTags({
        SourceRequestPortError: (error) =>
          error.reason === "not_permitted"
            ? Effect.succeed({ refused: error.message })
            : Effect.fail(
                new SourceRequestSyncError({
                  message: "The factory request could not be revised; retry later.",
                }),
              ),
        SourceRequestStale: () =>
          Effect.fail(
            new SourceRequestSyncError({
              message: "The factory request changed again while revising; retry later.",
            }),
          ),
      }),
    );
    if ("refused" in outcome) {
      // Settled without a revision: the pointer moves so the same event is not asked again.
      yield* movePointer(projectId, thread, link, nowMs, link.intentScopeSha256);
      yield* Effect.logWarning("factory.sources.revision-refused", {
        requestId: thread.sourceRequestId,
        eventKey: thread.currentEventKey,
        message: outcome.refused,
      });
      return { _tag: "Refused", message: outcome.refused } as const;
    }
    const { fromRevision, toRevision } = outcome;
    if (toRevision <= fromRevision) {
      // Request intake stored nothing new, so the current scope already stands.
      yield* movePointer(projectId, thread, link, nowMs, scope);
      return { _tag: "Unchanged" } as const;
    }
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO factory_source_revisions (project_id, event_key, thread_key,
              request_id, actor_id, from_revision, to_revision, scope_sha256, recorded_at_ms)
            VALUES (${projectId}, ${thread.currentEventKey}, ${thread.threadKey},
              ${thread.sourceRequestId}, ${thread.currentSenderActorId}, ${fromRevision},
              ${toRevision}, ${scope}, ${nowMs})
            ON CONFLICT (project_id, event_key) DO NOTHING`;
          yield* sql`UPDATE factory_source_request_links
            SET intent_revision = ${toRevision}, intent_event_key = ${thread.currentEventKey},
                intent_scope_sha256 = ${scope}, updated_at_ms = ${nowMs}
            WHERE project_id = ${projectId} AND thread_key = ${thread.threadKey}
              AND intent_event_key = ${link.intentEventKey}`;
        }),
      )
      .pipe(Effect.mapError(syncError("The revision could not be saved.")));
    return { _tag: "Revised", fromRevision, toRevision } as const;
  });

  // An open whose reply was lost may have created the request; a later close must still ask.
  const openWasAttempted = (projectId: ProjectId, threadKey: string) =>
    sql`SELECT 1 FROM factory_source_open_attempts
      WHERE project_id = ${projectId} AND thread_key = ${threadKey}`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(syncError("The request link could not be read.")),
    );

  const syncUnlocked = Effect.fnUntraced(function* (projectId: ProjectId, threadKey: string) {
    const nowMs = yield* Clock.currentTimeMillis;
    const thread = yield* store
      .getThread(projectId, threadKey)
      .pipe(Effect.mapError(syncError("The source thread could not be read.")));
    if (thread === null) return { _tag: "NoThread" } as const;
    const existing = yield* readLink(projectId, threadKey);
    if (existing !== undefined) return yield* catchUp(projectId, thread, existing, nowMs);
    if (thread.snapshot.state === "closed" && !(yield* openWasAttempted(projectId, threadKey)))
      return { _tag: "SourceClosed" } as const;

    yield* sql`INSERT INTO factory_source_open_attempts (project_id, thread_key, request_id,
        attempted_at_ms)
      VALUES (${projectId}, ${threadKey}, ${thread.sourceRequestId}, ${nowMs})
      ON CONFLICT (project_id, thread_key) DO NOTHING`.pipe(
      Effect.mapError(syncError("The request link could not be saved.")),
    );

    // Open from the opening snapshot, so a lost reply here can never hide a later edit:
    // whatever came after the opening is applied below as its own revision.
    const opened = yield* requests
      .openRequest({
        projectId,
        requestId: thread.sourceRequestId,
        actorId: thread.openedByActorId,
        intent: intentOf(thread.opening.snapshot, thread.opening.sourceUrl),
      })
      .pipe(
        Effect.map((r) => ({ intentRevision: r.intentRevision })),
        Effect.catchTags({
          SourceRequestPortError: (error) =>
            error.reason === "not_permitted"
              ? Effect.succeed({ refused: error.message })
              : Effect.fail(
                  new SourceRequestSyncError({
                    message: "The factory request could not be opened; retry later.",
                  }),
                ),
        }),
      );
    if ("refused" in opened) return { _tag: "Refused", message: opened.refused } as const;
    yield* sql`INSERT INTO factory_source_request_links (project_id, thread_key, request_id,
        intent_revision, intent_event_key, intent_scope_sha256, created_at_ms, updated_at_ms)
      VALUES (${projectId}, ${threadKey}, ${thread.sourceRequestId}, ${opened.intentRevision},
        ${thread.opening.eventKey}, ${scopeDigest(thread.opening.snapshot)}, ${nowMs}, ${nowMs})
      ON CONFLICT (project_id, thread_key) DO NOTHING`.pipe(
      Effect.mapError(syncError("The request link could not be saved.")),
    );
    const link = yield* readLink(projectId, threadKey);
    const after = link === undefined ? undefined : yield* catchUp(projectId, thread, link, nowMs);
    // Opened behind a lost reply and closed since: the owner is asked, nothing else is done.
    if (after?._tag === "SourceClosed") return after;
    const intentRevision = after?._tag === "Revised" ? after.toRevision : opened.intentRevision;
    return { _tag: "Opened", requestId: thread.sourceRequestId, intentRevision } as const;
  });

  const syncThread: SourceRequestSync["Service"]["syncThread"] = Effect.fn(
    "SourceRequestSync.syncThread",
  )(function* (projectId, threadKey) {
    return yield* lock.withPermits(1)(syncUnlocked(projectId, threadKey));
  });

  const listUnsynced: SourceRequestSync["Service"]["listUnsynced"] = Effect.fn(
    "SourceRequestSync.listUnsynced",
  )(
    function* () {
      return yield* sql<{ readonly projectId: ProjectId; readonly threadKey: string }>`
      SELECT t.project_id AS projectId, t.thread_key AS threadKey
      FROM factory_source_threads t
      JOIN factory_source_events e
        ON e.project_id = t.project_id AND e.event_key = t.current_event_key
      LEFT JOIN factory_source_request_links l
        ON l.project_id = t.project_id AND l.thread_key = t.thread_key
      WHERE (json_extract(e.snapshot_json, '$.state') = 'open'
          AND (l.thread_key IS NULL OR l.intent_event_key <> t.current_event_key))
        OR (json_extract(e.snapshot_json, '$.state') = 'closed'
          AND (l.thread_key IS NOT NULL OR EXISTS (SELECT 1 FROM factory_source_open_attempts a
            WHERE a.project_id = t.project_id AND a.thread_key = t.thread_key))
          AND NOT EXISTS (SELECT 1 FROM factory_source_closures c
            WHERE c.project_id = t.project_id AND c.thread_key = t.thread_key
              AND c.ended_at_ms IS NULL))
      ORDER BY t.project_id, t.thread_key`;
    },
    Effect.mapError(syncError("Unsynced source threads could not be listed.")),
  );

  return SourceRequestSync.of({ syncThread, listUnsynced });
});

export const layer: Layer.Layer<
  SourceRequestSync,
  never,
  SqlClient.SqlClient | SourceIntakeStore | SourceRequestPort | SourceClosures
> = Layer.effect(SourceRequestSync, make);
