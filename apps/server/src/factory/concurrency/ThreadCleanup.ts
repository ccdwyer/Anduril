/**
 * Archives finished factory build threads (M5-4). Propose is read-only; apply re-checks each thread
 * and archives through the orchestrator. Nothing here deletes, and nothing runs on its own: a person
 * or a tool calls it. Every archive is logged so it can be listed and undone.
 */
import { CommandId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { RELEASED_STATUSES } from "./ConcurrencyGate.ts";

export class ThreadCleanupError extends Schema.TaggedError<ThreadCleanupError>()(
  "ThreadCleanupError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export const THREAD_CLEANUP_GRACE_MS = 24 * 60 * 60 * 1000;

const ACTIVE_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"] as const;
const UNSETTLED_DISPATCH_STATUSES = ["reserved", "dispatched"] as const;
const SETTLED_REVERT_STATUSES = ["verified_restored", "failed"] as const;

export interface ArchiveCandidate {
  readonly threadId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly title: string;
}

export interface KeptThread {
  readonly threadId: string;
  readonly requestId: string | null;
  readonly reason: string;
}

export interface CleanupProposal {
  readonly archive: ReadonlyArray<ArchiveCandidate>;
  readonly kept: ReadonlyArray<KeptThread>;
}

export type ApplyOutcome =
  | { readonly threadId: string; readonly outcome: "archived" }
  | { readonly threadId: string; readonly outcome: "kept"; readonly reason: string };

export type UndoOutcome =
  | { readonly threadId: string; readonly outcome: "restored" }
  | { readonly threadId: string; readonly outcome: "not-archived-by-cleanup" };

export interface CleanupLogEntry {
  readonly threadId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly archivedAtMs: number;
  readonly undoneAtMs: number | null;
}

export class ThreadArchiver extends Context.Service<
  ThreadArchiver,
  {
    readonly archive: (threadId: string) => Effect.Effect<void, ThreadCleanupError>;
    readonly unarchive: (threadId: string) => Effect.Effect<void, ThreadCleanupError>;
  }
>()("t3/factory/concurrency/ThreadCleanup/ThreadArchiver") {}

export interface ThreadCleanupShape {
  readonly propose: (input: {
    readonly projectId?: string;
    readonly nowMs?: number;
  }) => Effect.Effect<CleanupProposal, ThreadCleanupError>;
  readonly apply: (input: {
    readonly threadIds: ReadonlyArray<string>;
    readonly nowMs?: number;
  }) => Effect.Effect<ReadonlyArray<ApplyOutcome>, ThreadCleanupError>;
  readonly list: (input: {
    readonly projectId?: string;
  }) => Effect.Effect<ReadonlyArray<CleanupLogEntry>, ThreadCleanupError>;
  readonly undo: (input: {
    readonly threadIds: ReadonlyArray<string>;
    readonly nowMs?: number;
  }) => Effect.Effect<ReadonlyArray<UndoOutcome>, ThreadCleanupError>;
}

export class ThreadCleanup extends Context.Service<ThreadCleanup, ThreadCleanupShape>()(
  "t3/factory/concurrency/ThreadCleanup",
) {}

type Assessment =
  | { readonly _tag: "Skip"; readonly reason: string }
  | { readonly _tag: "Keep"; readonly requestId: string | null; readonly reason: string }
  | { readonly _tag: "Archive"; readonly candidate: ArchiveCandidate };

const toCleanupError = (message: string) => (cause: unknown) =>
  new ThreadCleanupError({ message, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const archiver = yield* ThreadArchiver;

  const now = (nowMs: number | undefined) =>
    nowMs === undefined ? Clock.currentTimeMillis : Effect.succeed(nowMs);

  const isArchived = (alias: "t") =>
    sql`(${sql(alias)}.archived_at IS NOT NULL OR json_extract(${sql(alias)}.payload_json, '$.archivedAt') IS NOT NULL)`;

  const assessRequest = Effect.fn("ThreadCleanup.assessRequest")(function* (
    requestId: string | null,
    nowMs: number,
  ) {
    if (requestId === null) return "Its request's state is unclear, so it is kept.";
    const [correlation] = yield* sql<{
      readonly correlationId: string;
      readonly status: string;
      readonly mergeCommitSha: string | null;
      readonly pendingDelivery: string | null;
      readonly updatedAtMs: number;
    }>`
      SELECT correlation_id AS "correlationId", status, merge_commit_sha AS "mergeCommitSha",
        pending_delivery AS "pendingDelivery", updated_at_ms AS "updatedAtMs"
      FROM factory_execution_correlations WHERE request_id = ${requestId}
    `;
    if (correlation === undefined) return "Its request's state is unclear, so it is kept.";
    if (correlation.status === "pr_closed") {
      return "Its pull request was closed and can still be reopened.";
    }
    if (!(RELEASED_STATUSES as ReadonlyArray<string>).includes(correlation.status)) {
      return `Its request is not finished (${correlation.status}).`;
    }
    const decisions = yield* sql`
      SELECT 1 FROM factory_steering_decisions
      WHERE state = 'open' AND superseded_by IS NULL
        AND (request_id = ${requestId}
          OR (request_id IS NULL AND json_valid(card_json)
            AND json_extract(card_json, '$.requestId') = ${requestId}))
      LIMIT 1
    `;
    if (decisions.length > 0) return "Its request has a decision waiting.";
    if (correlation.pendingDelivery !== null) return "Its request is still delivering its change.";
    if (correlation.status === "merged" && correlation.mergeCommitSha === null) {
      return "Its merge is not confirmed yet.";
    }
    const reverts = yield* sql`
      SELECT 1 FROM factory_revert_operations
      WHERE source_correlation_id = ${correlation.correlationId}
        AND status NOT IN ${sql.in(SETTLED_REVERT_STATUSES)}
      LIMIT 1
    `;
    if (reverts.length > 0) return "A revert of its change is still open.";
    if (correlation.updatedAtMs > nowMs - THREAD_CLEANUP_GRACE_MS) {
      return "Its request finished less than 24 hours ago.";
    }
    return null;
  });

  const assess = Effect.fn("ThreadCleanup.assess")(function* (threadId: string, nowMs: number) {
    const [thread] = yield* sql<{
      readonly projectId: string;
      readonly title: string;
      readonly archived: number;
      readonly deleted: number;
    }>`
      SELECT t.project_id AS "projectId", t.title, ${isArchived("t")} AS archived,
        (t.deleted_at IS NOT NULL) AS deleted
      FROM orchestration_v2_projection_threads t WHERE t.thread_id = ${threadId}
    `;
    if (thread === undefined || thread.deleted) {
      return { _tag: "Skip", reason: "The thread no longer exists." } satisfies Assessment;
    }
    if (thread.archived) {
      return { _tag: "Skip", reason: "It is already archived." } satisfies Assessment;
    }
    const pm = yield* sql`
      SELECT 1 FROM factory_thread_roles WHERE thread_id = ${threadId} AND role = 'pm'
      UNION ALL
      SELECT 1 FROM factory_execution_correlations WHERE pm_thread_id = ${threadId}
      LIMIT 1
    `;
    if (pm.length > 0) {
      return {
        _tag: "Skip",
        reason: "It is a request's PM thread, so it is kept.",
      } satisfies Assessment;
    }
    const links = yield* sql<{ readonly requestId: string | null }>`
      SELECT DISTINCT COALESCE(o.request_id, c.request_id) AS "requestId"
      FROM factory_dispatch_outbox o
      LEFT JOIN factory_execution_correlations c ON c.correlation_id = o.correlation_id
      WHERE o.thread_id = ${threadId}
      ORDER BY 1
    `;
    if (links.length === 0) {
      return { _tag: "Skip", reason: "It is not a factory build thread." } satisfies Assessment;
    }
    const firstRequest = links[0]?.requestId ?? null;
    const keep = (reason: string, requestId = firstRequest) =>
      ({ _tag: "Keep", requestId, reason }) satisfies Assessment;

    const restored = yield* sql`
      SELECT 1 FROM factory_thread_cleanup_log WHERE thread_id = ${threadId} LIMIT 1
    `;
    if (restored.length > 0) {
      return keep("It was archived before and brought back, so it is kept.");
    }
    const runs = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND status IN ${sql.in(ACTIVE_RUN_STATUSES)} LIMIT 1
    `;
    if (runs.length > 0) return keep("A turn is still running in this thread.");
    const dispatches = yield* sql`
      SELECT 1 FROM factory_dispatch_outbox
      WHERE thread_id = ${threadId} AND status IN ${sql.in(UNSETTLED_DISPATCH_STATUSES)} LIMIT 1
    `;
    if (dispatches.length > 0) return keep("A dispatch in this thread has not settled.");
    for (const { requestId } of links) {
      const reason = yield* assessRequest(requestId, nowMs);
      if (reason !== null) return keep(reason, requestId);
    }
    return {
      _tag: "Archive",
      candidate: {
        threadId,
        projectId: thread.projectId,
        requestId: firstRequest ?? "",
        title: thread.title,
      },
    } satisfies Assessment;
  });

  const propose: ThreadCleanupShape["propose"] = Effect.fn("ThreadCleanup.propose")(
    function* (input) {
      const nowMs = yield* now(input.nowMs);
      const threads = yield* sql<{ readonly threadId: string }>`
        SELECT DISTINCT o.thread_id AS "threadId"
        FROM factory_dispatch_outbox o
        JOIN orchestration_v2_projection_threads t ON t.thread_id = o.thread_id
        WHERE t.deleted_at IS NULL AND NOT ${isArchived("t")}
          ${input.projectId === undefined ? sql`` : sql`AND t.project_id = ${input.projectId}`}
        ORDER BY 1
      `;
      const archive: Array<ArchiveCandidate> = [];
      const kept: Array<KeptThread> = [];
      for (const { threadId } of threads) {
        const assessment = yield* assess(threadId, nowMs);
        if (assessment._tag === "Archive") archive.push(assessment.candidate);
        if (assessment._tag === "Keep") {
          kept.push({ threadId, requestId: assessment.requestId, reason: assessment.reason });
        }
      }
      return { archive, kept };
    },
    Effect.mapError(toCleanupError("Could not read which factory threads can be archived.")),
  );

  const archiveOne = Effect.fn("ThreadCleanup.archiveOne")(function* (
    threadId: string,
    nowMs: number,
  ) {
    const assessment = yield* assess(threadId, nowMs).pipe(
      Effect.mapError(toCleanupError(`Could not check thread ${threadId}.`)),
    );
    if (assessment._tag !== "Archive") {
      return { threadId, outcome: "kept", reason: assessment.reason } satisfies ApplyOutcome;
    }
    const refused = yield* archiver
      .archive(threadId)
      .pipe(
        Effect.as(null),
        Effect.catchTags({ ThreadCleanupError: (error) => Effect.succeed(error.message) }),
      );
    if (refused !== null) {
      return {
        threadId,
        outcome: "kept",
        reason: `The archive was refused: ${refused}`,
      } satisfies ApplyOutcome;
    }
    const { candidate } = assessment;
    yield* sql`INSERT INTO factory_thread_cleanup_log ${sql.insert({
      thread_id: threadId,
      project_id: candidate.projectId,
      request_id: candidate.requestId,
      archived_at_ms: nowMs,
    })}`.pipe(
      Effect.mapError(
        toCleanupError(`Thread ${threadId} was archived but its cleanup record was not written.`),
      ),
    );
    return { threadId, outcome: "archived" } satisfies ApplyOutcome;
  });

  const apply: ThreadCleanupShape["apply"] = Effect.fn("ThreadCleanup.apply")(function* (input) {
    const nowMs = yield* now(input.nowMs);
    const outcomes: Array<ApplyOutcome> = [];
    for (const threadId of new Set(input.threadIds)) {
      outcomes.push(yield* archiveOne(threadId, nowMs));
    }
    return outcomes;
  });

  const list: ThreadCleanupShape["list"] = Effect.fn("ThreadCleanup.list")(
    function* (input) {
      return yield* sql<CleanupLogEntry>`
        SELECT thread_id AS "threadId", project_id AS "projectId", request_id AS "requestId",
          archived_at_ms AS "archivedAtMs", undone_at_ms AS "undoneAtMs"
        FROM factory_thread_cleanup_log
        ${input.projectId === undefined ? sql`` : sql`WHERE project_id = ${input.projectId}`}
        ORDER BY log_id
      `;
    },
    Effect.mapError(toCleanupError("Could not read the thread cleanup log.")),
  );

  const undoOne = Effect.fn("ThreadCleanup.undoOne")(function* (threadId: string, nowMs: number) {
    const [entry] = yield* sql<{ readonly logId: number; readonly archived: number | null }>`
      SELECT l.log_id AS "logId", ${isArchived("t")} AS archived
      FROM factory_thread_cleanup_log l
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = l.thread_id
      WHERE l.thread_id = ${threadId} AND l.undone_at_ms IS NULL
      ORDER BY l.log_id DESC LIMIT 1
    `.pipe(Effect.mapError(toCleanupError(`Could not read the cleanup record for ${threadId}.`)));
    if (entry === undefined) {
      return { threadId, outcome: "not-archived-by-cleanup" } satisfies UndoOutcome;
    }
    if (entry.archived) yield* archiver.unarchive(threadId);
    yield* sql`
      UPDATE factory_thread_cleanup_log SET undone_at_ms = ${nowMs} WHERE log_id = ${entry.logId}
    `.pipe(Effect.mapError(toCleanupError(`Thread ${threadId} was restored but not recorded.`)));
    return { threadId, outcome: "restored" } satisfies UndoOutcome;
  });

  const undo: ThreadCleanupShape["undo"] = Effect.fn("ThreadCleanup.undo")(function* (input) {
    const nowMs = yield* now(input.nowMs);
    const outcomes: Array<UndoOutcome> = [];
    for (const threadId of new Set(input.threadIds)) {
      outcomes.push(yield* undoOne(threadId, nowMs));
    }
    return outcomes;
  });

  return ThreadCleanup.of({ propose, apply, list, undo });
});

export const layer = Layer.effect(ThreadCleanup, make);

/** Archives through the orchestrator, so its own guards and projections apply. */
export const layerOrchestrationArchiver = Layer.effect(
  ThreadArchiver,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService;
    const send = (type: "thread.archive" | "thread.unarchive") =>
      Effect.fn("ThreadArchiver.send")(function* (threadId: string) {
        const nowMs = yield* Clock.currentTimeMillis;
        yield* threads
          .dispatch({
            type,
            commandId: CommandId.make(`cmd:factory-thread-cleanup:${type}:${threadId}:${nowMs}`),
            threadId: ThreadId.make(threadId),
          })
          .pipe(
            Effect.mapError(
              (error) => new ThreadCleanupError({ message: error.message, cause: error }),
            ),
          );
      });
    return ThreadArchiver.of({
      archive: send("thread.archive"),
      unarchive: send("thread.unarchive"),
    });
  }),
);
