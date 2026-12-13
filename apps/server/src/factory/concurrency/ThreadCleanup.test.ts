import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import {
  ThreadArchiver,
  ThreadCleanup,
  ThreadCleanupError,
  layer as cleanupLayer,
  THREAD_CLEANUP_GRACE_MS,
} from "./ThreadCleanup.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const FINISHED_AT = NOW - THREAD_CLEANUP_GRACE_MS - 1;

/** Archives the way the orchestrator does: the projection's archive stamp moves. */
const fakeArchiver = (calls: Array<string>, options: { failOn?: string } = {}) =>
  Layer.effect(
    ThreadArchiver,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const stamp = (threadId: string, archived: boolean) =>
        sql`UPDATE orchestration_v2_projection_threads
          SET archived_at = ${archived ? "2026-12-12T00:00:00.000Z" : null},
              payload_json = ${archived ? sql`json_set(payload_json, '$.archivedAt', '2026-12-12T00:00:00.000Z')` : sql`json_remove(payload_json, '$.archivedAt')`}
          WHERE thread_id = ${threadId}`.pipe(Effect.orDie, Effect.asVoid);
      return ThreadArchiver.of({
        archive: (threadId) =>
          threadId === options.failOn
            ? Effect.fail(new ThreadCleanupError({ message: "orchestrator refused" }))
            : Effect.sync(() => calls.push(`archive:${threadId}`)).pipe(
                Effect.andThen(stamp(threadId, true)),
              ),
        unarchive: (threadId) =>
          Effect.sync(() => calls.push(`unarchive:${threadId}`)).pipe(
            Effect.andThen(stamp(threadId, false)),
          ),
      });
    }),
  );

const withCleanup = <A, E>(
  body: Effect.Effect<A, E, ThreadCleanup | SqlClient.SqlClient>,
  calls: Array<string> = [],
  options: { failOn?: string } = {},
) => {
  const disk = NodeSqliteClient.layer({ filename: ":memory:" });
  return Effect.gen(function* () {
    yield* runMigrations();
    return yield* body;
  }).pipe(
    Effect.provide(
      Layer.merge(
        cleanupLayer.pipe(
          Layer.provide(Layer.merge(disk, fakeArchiver(calls, options).pipe(Layer.provide(disk)))),
        ),
        disk,
      ),
    ),
  );
};

const seed = Effect.fn("test.seed")(function* (input: {
  readonly requestId: string;
  readonly status?: string;
  readonly updatedAtMs?: number;
  readonly mergeSha?: string | null;
  readonly pendingDelivery?: string | null;
  readonly dispatchStatus?: string;
  readonly threadId?: string;
  readonly projectId?: string;
  readonly withCorrelation?: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const threadId = input.threadId ?? `factory:${input.requestId}`;
  const projectId = input.projectId ?? "project-a";
  const status = input.status ?? "merged";
  if (input.withCorrelation !== false) {
    yield* sql`INSERT INTO factory_execution_correlations ${sql.insert({
      correlation_id: `corr-${input.requestId}`,
      project_id: projectId,
      request_id: input.requestId,
      status,
      merge_commit_sha:
        input.mergeSha === undefined
          ? status === "merged"
            ? "d".repeat(40)
            : null
          : input.mergeSha,
      pending_delivery: input.pendingDelivery ?? null,
      created_at_ms: 1,
      updated_at_ms: input.updatedAtMs ?? FINISHED_AT,
    })}`;
  }
  yield* sql`INSERT INTO factory_dispatch_outbox ${sql.insert({
    dispatch_id: `dispatch-${threadId}`,
    correlation_id: `corr-${input.requestId}`,
    node_id: "build",
    step_id: "build",
    attempt_id: `attempt-${threadId}`,
    provider_family: "claude",
    model: "claude-haiku-5-5",
    thread_id: threadId,
    status: input.dispatchStatus ?? "completed",
    created_at_ms: 1,
    updated_at_ms: 1,
    project_id: projectId,
    request_id: input.requestId,
    input_digest: "e".repeat(64),
  })}`;
  yield* addThread(threadId, projectId);
  return threadId;
});

const addThread = Effect.fn("test.addThread")(function* (
  threadId: string,
  projectId = "project-a",
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
    thread_id: threadId,
    project_id: projectId,
    title: `Factory build ${threadId}`,
    default_provider: "claude",
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_at: "2026-12-12T00:00:00.000Z",
    updated_at: "2026-12-12T00:00:00.000Z",
    payload_json: "{}",
  })}`;
});

const propose = (projectId?: string) =>
  Effect.flatMap(ThreadCleanup, (cleanup) =>
    cleanup.propose({ ...(projectId === undefined ? {} : { projectId }), nowMs: NOW }),
  );

const keptReasons = Effect.map(propose(), (proposal) =>
  Object.fromEntries(proposal.kept.map((kept) => [kept.threadId, kept.reason])),
);

it.effect(
  "archives finished builder threads only, records each, and never touches a PM thread",
  () => {
    const calls: Array<string> = [];
    return withCleanup(
      Effect.gen(function* () {
        const merged = yield* seed({ requestId: "r-merged" });
        const cancelled = yield* seed({ requestId: "r-cancelled", status: "cancelled" });
        const sql = yield* SqlClient.SqlClient;
        yield* addThread("pm-root");
        yield* sql`INSERT INTO factory_thread_roles ${sql.insert({
          thread_id: "pm-root",
          role: "pm",
          request_key: "r-merged",
          root_thread_id: "pm-root",
          creation_path: "test",
          written_by: "test",
          written_at: 1,
        })}`;
        yield* sql`UPDATE factory_dispatch_outbox SET thread_id = 'pm-root' WHERE dispatch_id = ${`dispatch-${cancelled}`}`;
        yield* sql`INSERT INTO factory_dispatch_outbox ${sql.insert({
          dispatch_id: "dispatch-cancelled-builder",
          correlation_id: "corr-r-cancelled",
          node_id: "build",
          step_id: "build",
          attempt_id: "attempt-cancelled-builder",
          provider_family: "claude",
          model: "claude-haiku-5-5",
          thread_id: cancelled,
          status: "completed",
          created_at_ms: 1,
          updated_at_ms: 1,
          project_id: "project-a",
          request_id: "r-cancelled",
          input_digest: "e".repeat(64),
        })}`;

        const proposal = yield* propose();
        assert.deepStrictEqual(
          proposal.archive.map((entry) => entry.threadId).toSorted(),
          [cancelled, merged].toSorted(),
        );
        const cleanup = yield* ThreadCleanup;
        const applied = yield* cleanup.apply({
          threadIds: [merged, cancelled, "pm-root"],
          nowMs: NOW,
        });
        assert.deepStrictEqual(
          applied.map((outcome) => [outcome.threadId, outcome.outcome]).toSorted(),
          [
            [cancelled, "archived"],
            [merged, "archived"],
            ["pm-root", "kept"],
          ].toSorted(),
        );
        assert.notInclude(calls, "archive:pm-root");
        const log = yield* cleanup.list({ projectId: "project-a" });
        assert.deepStrictEqual(
          log.map((entry) => [entry.threadId, entry.requestId, entry.undoneAtMs]).toSorted(),
          [
            [cancelled, "r-cancelled", null],
            [merged, "r-merged", null],
          ].toSorted(),
        );
        assert.deepStrictEqual((yield* propose()).archive, []);
      }),
      calls,
    );
  },
);

it.effect(
  "keeps every thread that still has work, a decision, an unsettled dispatch or unfinished business, and says why",
  () =>
    withCleanup(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const running = yield* seed({ requestId: "r-running" });
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-1', ${running}, 1, 'claude', 'running', '2026-12-12', '{}')`;
        const decision = yield* seed({ requestId: "r-decision" });
        yield* sql`INSERT INTO factory_steering_decisions ${sql.insert({
          decision_id: "decision-1",
          card_json: "{}",
          state: "open",
          opened_at: "2026-12-12T00:00:00.000Z",
          request_id: "r-decision",
        })}`;
        const dispatching = yield* seed({ requestId: "r-dispatch", dispatchStatus: "dispatched" });
        const unfinished = yield* seed({ requestId: "r-pr", status: "pr_opened" });
        const closed = yield* seed({ requestId: "r-closed", status: "pr_closed" });
        const delivering = yield* seed({ requestId: "r-delivery", pendingDelivery: "merge" });
        const unconfirmed = yield* seed({ requestId: "r-unconfirmed", mergeSha: null });
        const reverting = yield* seed({ requestId: "r-revert" });
        yield* sql`INSERT INTO factory_revert_operations ${sql.insert({
          revert_id: "revert-1",
          source_correlation_id: "corr-r-revert",
          source_merge_sha: "d".repeat(40),
          source_merge_method: "squash",
          revert_branch: "revert/r",
          status: "pr_opened",
          actor_id: "pm-1",
          reason: "regression",
          created_at_ms: 1,
        })}`;
        const recent = yield* seed({ requestId: "r-recent", updatedAtMs: NOW - HOUR });
        const unclear = yield* seed({ requestId: "r-unclear", withCorrelation: false });

        const proposal = yield* propose();
        assert.deepStrictEqual(proposal.archive, []);
        assert.deepStrictEqual(yield* keptReasons, {
          [running]: "A turn is still running in this thread.",
          [decision]: "Its request has a decision waiting.",
          [dispatching]: "A dispatch in this thread has not settled.",
          [unfinished]: "Its request is not finished (pr_opened).",
          [closed]: "Its pull request was closed and can still be reopened.",
          [delivering]: "Its request is still delivering its change.",
          [unconfirmed]: "Its merge is not confirmed yet.",
          [reverting]: "A revert of its change is still open.",
          [recent]: "Its request finished less than 24 hours ago.",
          [unclear]: "Its request's state is unclear, so it is kept.",
        });
      }),
    ),
);

it.effect(
  "re-checks each thread when applying, so work that started since the proposal keeps it",
  () => {
    const calls: Array<string> = [];
    return withCleanup(
      Effect.gen(function* () {
        const thread = yield* seed({ requestId: "r1" });
        assert.lengthOf((yield* propose()).archive, 1);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE factory_dispatch_outbox SET status = 'reserved' WHERE thread_id = ${thread}`;
        const cleanup = yield* ThreadCleanup;
        assert.deepStrictEqual(yield* cleanup.apply({ threadIds: [thread], nowMs: NOW }), [
          {
            threadId: thread,
            outcome: "kept",
            reason: "A dispatch in this thread has not settled.",
          },
        ]);
        assert.deepStrictEqual(calls, []);
      }),
      calls,
    );
  },
);

it.effect(
  "undo brings a thread back, and a thread anyone brought back is never archived again",
  () => {
    const calls: Array<string> = [];
    return withCleanup(
      Effect.gen(function* () {
        const undone = yield* seed({ requestId: "r1" });
        const byHand = yield* seed({ requestId: "r2" });
        const cleanup = yield* ThreadCleanup;
        yield* cleanup.apply({ threadIds: [undone, byHand], nowMs: NOW });

        assert.deepStrictEqual(yield* cleanup.undo({ threadIds: [undone], nowMs: NOW + 1 }), [
          { threadId: undone, outcome: "restored" },
        ]);
        // A person unarchives the other one directly in the client.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_threads
        SET archived_at = NULL, payload_json = json_remove(payload_json, '$.archivedAt')
        WHERE thread_id = ${byHand}`;

        const proposal = yield* propose();
        assert.deepStrictEqual(proposal.archive, []);
        assert.deepStrictEqual(yield* keptReasons, {
          [undone]: "It was archived before and brought back, so it is kept.",
          [byHand]: "It was archived before and brought back, so it is kept.",
        });
        const log = yield* cleanup.list({});
        assert.strictEqual(log.find((entry) => entry.threadId === undone)?.undoneAtMs, NOW + 1);
        assert.deepStrictEqual(calls, [
          `archive:${undone}`,
          `archive:${byHand}`,
          `unarchive:${undone}`,
        ]);
      }),
      calls,
    );
  },
);

it.effect("reports a refused archive and records nothing for it", () =>
  withCleanup(
    Effect.gen(function* () {
      const thread = yield* seed({ requestId: "r1" });
      const cleanup = yield* ThreadCleanup;
      assert.deepStrictEqual(yield* cleanup.apply({ threadIds: [thread], nowMs: NOW }), [
        {
          threadId: thread,
          outcome: "kept",
          reason: "The archive was refused: orchestrator refused",
        },
      ]);
      assert.deepStrictEqual(yield* cleanup.list({}), []);
      assert.lengthOf((yield* propose()).archive, 1);
    }),
    [],
    { failOn: "factory:r1" },
  ),
);

it.effect("limits a proposal to one project", () =>
  withCleanup(
    Effect.gen(function* () {
      yield* seed({ requestId: "a1", projectId: "project-a" });
      const b = yield* seed({ requestId: "b1", projectId: "project-b" });
      assert.deepStrictEqual(
        (yield* propose("project-b")).archive.map((entry) => entry.threadId),
        [b],
      );
    }),
  ),
);
