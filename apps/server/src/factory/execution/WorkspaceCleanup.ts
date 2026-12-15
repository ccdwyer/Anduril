// oxlint-disable effecttsgo/node-builtin-import -- The sweep checks whether bound workspace directories still exist.
import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import * as NodeFS from "node:fs";

import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import * as WorktreeSessionCoordinator from "./WorktreeSessionCoordinator.ts";

export type CleanupOutcome =
  | { readonly correlationId: string; readonly outcome: "removed" | "unbound" }
  | {
      readonly correlationId: string;
      readonly outcome: "kept";
      readonly reason: WorktreeSessionCoordinator.WorktreeSessionError["reason"];
      readonly message: string;
    }
  | {
      readonly correlationId: string;
      readonly outcome: "skipped";
      readonly why:
        | "changed"
        | "pending_delivery"
        | "revert_open"
        | "unconfirmed_merge"
        | "root_missing";
    };

const finished = ["merged", "cancelled"];
const settledReverts = new Set(["verified_restored", "failed"]);
const defaultPageSize = 50;
const defaultGraceHours = 24;

const readSetting = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

/** Off unless the server owner sets T3CODE_FACTORY_WORKSPACE_CLEANUP=1: the sweep deletes directories. */
export const settings = Effect.gen(function* () {
  if ((yield* readSetting("T3CODE_FACTORY_WORKSPACE_CLEANUP")) !== "1") return Option.none();
  const raw = yield* readSetting("T3CODE_FACTORY_WORKSPACE_CLEANUP_GRACE_HOURS");
  const hours = raw === undefined ? defaultGraceHours : Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) {
    yield* Effect.logWarning("factory.execution.workspace-cleanup-disabled", {
      action: `Set ${APP_ENV_PREFIX}FACTORY_WORKSPACE_CLEANUP_GRACE_HOURS to a positive number of hours.`,
    });
    return Option.none();
  }
  return Option.some({ graceMs: Duration.toMillis(Duration.hours(hours)) });
});

const exists = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** One pass over finished sessions whose workspace has been idle for the grace period. */
export const sweep = Effect.fn("WorkspaceCleanup.sweep")(function* (input: {
  readonly graceMs: number;
  readonly pageSize?: number;
}) {
  const pageSize = input.pageSize ?? defaultPageSize;
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
  const sessions = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
  const now = yield* Clock.currentTimeMillis;
  type Row = {
    readonly correlation_id: string;
    readonly status: string;
    readonly workspace_path: string;
    readonly updated_at_ms: number;
  };
  const page = (after: Row | undefined) =>
    sql<Row>`SELECT correlation_id, status, workspace_path, updated_at_ms
      FROM factory_execution_correlations
      WHERE workspace_path IS NOT NULL AND status IN ${sql.in(finished)}
        AND updated_at_ms <= ${now - input.graceMs}
        ${
          after
            ? sql`AND (updated_at_ms > ${after.updated_at_ms} OR (updated_at_ms = ${after.updated_at_ms} AND correlation_id > ${after.correlation_id}))`
            : sql``
        }
      ORDER BY updated_at_ms, correlation_id LIMIT ${pageSize}`;

  const clean = Effect.fnUntraced(function* (row: Row) {
    const correlationId = row.correlation_id;
    const skipped = (why: Extract<CleanupOutcome, { outcome: "skipped" }>["why"]) =>
      ({ correlationId, outcome: "skipped", why }) as const;
    const current = Option.getOrUndefined(yield* ledger.getCorrelationById(correlationId));
    if (
      !current ||
      current.status !== row.status ||
      current.workspacePath !== row.workspace_path ||
      current.updatedAtMs !== row.updated_at_ms
    )
      return skipped("changed");
    // A cancelled run can still be confirming a squash merge from this workspace.
    if (current.pendingDelivery) return skipped("pending_delivery");
    if (current.status === "merged" && !current.mergeCommitSha) return skipped("unconfirmed_merge");
    const revert = Option.getOrUndefined(
      yield* ledger.findRevertBySourceCorrelation(correlationId),
    );
    if (revert && !settledReverts.has(revert.status)) return skipped("revert_open");
    // An absent root is more likely an unmounted volume than a deleted workspace.
    if (!current.repoPath || !current.worktreeRoot || !exists(current.worktreeRoot))
      return skipped("root_missing");
    if (!exists(row.workspace_path)) {
      const cleared = yield* sql`UPDATE factory_execution_correlations
        SET workspace_path = NULL, updated_at_ms = ${now}
        WHERE correlation_id = ${correlationId} AND workspace_path = ${row.workspace_path}
          AND status = ${row.status} AND updated_at_ms = ${row.updated_at_ms}
        RETURNING correlation_id`;
      return cleared.length > 0
        ? ({ correlationId, outcome: "unbound" } as const)
        : skipped("changed");
    }
    return yield* sessions
      .cleanupSession({
        repoPath: current.repoPath,
        worktreeRoot: current.worktreeRoot,
        workspacePath: row.workspace_path,
      })
      .pipe(
        Effect.map(({ removed }): CleanupOutcome =>
          removed ? { correlationId, outcome: "removed" } : skipped("changed"),
        ),
        Effect.catchTags({
          WorktreeSessionError: (error) =>
            Effect.succeed<CleanupOutcome>({
              correlationId,
              outcome: "kept",
              reason: error.reason,
              message: error.message,
            }),
        }),
      );
  });

  const unreadable = (correlationId: string) =>
    Effect.succeed<CleanupOutcome>({
      correlationId,
      outcome: "kept",
      reason: "ledger_error",
      message: "Workspace kept. Factory could not read this session. The sweep retries it.",
    });
  const outcomes: Array<CleanupOutcome> = [];
  let after: Row | undefined;
  while (true) {
    const rows = yield* page(after);
    for (const row of rows) {
      outcomes.push(
        yield* clean(row).pipe(
          Effect.catchTags({
            ExecutionLedgerError: () => unreadable(row.correlation_id),
            SqlError: () => unreadable(row.correlation_id),
          }),
        ),
      );
    }
    if (rows.length < pageSize) return outcomes;
    after = rows[rows.length - 1];
  }
});

const describe = (outcome: CleanupOutcome) =>
  outcome.outcome === "kept"
    ? `${outcome.reason}:${outcome.message}`
    : outcome.outcome === "skipped"
      ? outcome.why
      : outcome.outcome;

/** Runs the sweep every 15 minutes when enabled; does not run at all otherwise. */
export const run = Effect.gen(function* () {
  if ((yield* readSetting("T3CODE_FACTORY")) !== "1") return;
  const enabled = yield* settings;
  if (Option.isNone(enabled)) return;
  const reported = new Set<string>();
  const report = (outcome: CleanupOutcome) => {
    const key = `${outcome.correlationId}:${describe(outcome)}`;
    if (reported.has(key) || (outcome.outcome === "skipped" && outcome.why === "changed"))
      return Effect.void;
    reported.add(key);
    return outcome.outcome === "kept"
      ? Effect.logWarning("factory.execution.workspace-kept", outcome)
      : Effect.logInfo("factory.execution.workspace-cleanup", outcome);
  };
  yield* Effect.logInfo("factory.execution.workspace-cleanup-enabled", {
    graceHours: enabled.value.graceMs / Duration.toMillis(Duration.hours(1)),
  });
  yield* sweep(enabled.value).pipe(
    Effect.flatMap((outcomes) => Effect.forEach(outcomes, report, { discard: true })),
    Effect.catchCause((cause) =>
      Effect.logWarning("factory.execution.workspace-cleanup-failed", {
        action:
          "Check execution ledger availability. Workspaces stay in place until a pass succeeds.",
        cause,
      }),
    ),
    Effect.repeat(Schedule.spaced(Duration.minutes(15))),
  );
});

export const layer = Layer.effectDiscard(Effect.forkScoped(run));
