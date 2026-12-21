// oxlint-disable effecttsgo/node-builtin-import -- Isolated Git fixtures with no network or host configuration.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { FactoryRunId, WorkflowNodeId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { runAuthoringMigrations } from "../authoring/registry/AuthoringMigrations.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import {
  StepFailed,
  StepPaused,
  type TrustedActionHandler,
} from "../interpreter/ControlFlowExecutor.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { makeInProcessWorkflowStarterLayer } from "../workflows/InProcessWorkflowStarter.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import {
  makeWorkflowExecutionBridgeLayer,
  WorkflowStarterPort,
} from "../workflows/WorkflowStarterPort.ts";
import { holdPausedCheck, pauseWhenNotRun, rerunCheck, sweepPausedChecks } from "./CheckRerun.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import * as JobStore from "./JobStore.ts";
import { distributedMigration } from "./Migration.ts";
import {
  MAX_CHECK_RERUNS,
  pausedChecksMigration,
  readOpenChecks,
  readPausedCheck,
} from "./PausedChecks.ts";
import type { CheckNotRunReason } from "./Protocol.ts";
import { checkNotRunMigration, distributedReasonMigration } from "./ReasonMigration.ts";
import { CheckDidNotRun, makeRemoteCheckHandler } from "./RemoteCheck.ts";
import { reviewMigration } from "./ReviewMigration.ts";

const script = "#!/bin/sh\nexit 0\n";
const action = {
  actionId: "test",
  version: 1,
  contentSha256: NodeCrypto.createHash("sha256").update(script).digest("hex"),
};
const offer = {
  workerId: "runner",
  slots: 1,
  actions: [{ ...action, projectId: "project", capabilities: ["lint"] }],
};
const node = { nodeId: "check", kind: "trusted_action", trustedAction: action };
const runId = FactoryRunId.make("run");
const nodeId = WorkflowNodeId.make("check");
const exec = NodeUtil.promisify(NodeChildProcess.execFile);

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
const ledgerLayer = ExecutionLedgerStore.layerWith({ checkBuilds: false });
const layer = makeInProcessWorkflowStarterLayer().pipe(
  Layer.provideMerge(ledgerLayer),
  Layer.provideMerge(makeWorkflowExecutionBridgeLayer()),
  Layer.provideMerge(sqlite),
);

const fixture = Effect.gen(function* () {
  yield* distributedMigration;
  yield* reviewMigration;
  yield* distributedEventsMigration;
  yield* distributedReasonMigration;
  yield* checkNotRunMigration;
  yield* runAuthoringMigrations();
  yield* runFactoryExecutionMigrations();
  yield* runInterpreterMigrations();
  yield* runWorkflowCompositionMigrations();
  yield* runFleetMigrations();
  yield* runFactorySteeringMigrations();
  yield* pausedChecksMigration;
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
  const workspacePath = yield* Effect.acquireRelease(
    Effect.promise(async () =>
      NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "check-rerun-"))),
    ),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const git = (...args: string[]) =>
    exec("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
      cwd: workspacePath,
      env: { PATH: process.env.PATH, HOME: workspacePath, GIT_CONFIG_NOSYSTEM: "1" },
    });
  const commit = async () => {
    await git("add", "-A");
    await git("commit", "-qm", "test", "--allow-empty");
    return (await git("rev-parse", "HEAD")).stdout.trim();
  };
  const baseSha = yield* Effect.promise(async () => {
    await git("init", "-q");
    await NodeFSP.writeFile(NodePath.join(workspacePath, "check"), script);
    return commit();
  });
  yield* sql`INSERT INTO factory_trusted_actions (action_id, content_sha256, version,
      script_rel_path, display_label, description, registered_at_ms, workspace_dir)
    VALUES (${action.actionId}, ${action.contentSha256}, 1, 'check', 'Check', '', 1, ${workspacePath})`;
  yield* sql`INSERT INTO factory_workflow_starter_runs
      (run_id, workflow_name, version, idempotency_key, project_id, status, started_at_ms)
    VALUES ('outer', 'build', 1, 'first', 'project', 'running', 1)`;
  yield* sql`INSERT INTO factory_interpreter_runs (run_id, project_id, workflow_id, version,
      canonical_sha256, template_pins_json, node_ids_json, definition_snapshot_json, input_json,
      idempotency_key, status, current_node_id, completed_node_ids_json, execution_context_json,
      pinned_at_ms, started_at_ms, updated_at_ms)
    VALUES ('run', 'project', 'build', 1, ${"a".repeat(64)}, '[]', '["check"]',
      ${JSON.stringify({ nodes: [node] })}, '{}', 'first', 'running', 'check', '[]', '{}', 1, 1, 1)`;
  yield* ledger.createCorrelation({
    correlationId: "corr",
    projectId: "project",
    requestId: "request",
    outerRunId: "outer",
    interpretedRunId: "run",
    status: "running",
    intentRevision: 1,
  });
  yield* sql`UPDATE factory_execution_correlations
    SET workspace_path=${workspacePath},base_sha=${baseSha}`;

  /** The server's settings: whether builds are on, and whether the check goes to workers. */
  const as =
    ({ builds = "1", routed = true } = {}) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            T3CODE_FACTORY_EXECUTION_ENABLED: builds,
            T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ project: workspacePath }),
            ...(routed
              ? {
                  T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify([
                    { ...action, projectId: "project", capability: "lint" },
                  ]),
                }
              : {}),
          }),
        ),
      );
  let ranHere = 0;
  const step = pauseWhenNotRun(
    { sql, stateSql: sql },
    makeRemoteCheckHandler({
      sql,
      stateSql: sql,
      local: () => Effect.sync(() => ({ output: ++ranHere })),
      resolveWorkspace: () => Effect.succeed({ workspacePath, baseSha, requestId: "request" }),
    }),
  )({
    runId,
    node: { ...node, budget: { maxDurationMs: 30_000 } },
    definition: { projectId: "project" },
    descriptor: { ...action, scriptRelPath: "check" },
  } as unknown as Parameters<TrustedActionHandler>[0]);
  const enqueue = JobStore.enqueue;
  const queued = yield* Queue.unbounded<void>();
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      vi
        .spyOn(JobStore, "enqueue")
        .mockImplementation((job) =>
          enqueue(job).pipe(Effect.tap(() => Queue.offer(queued, undefined))),
        ),
    ),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );
  /** The step, waiting for a job that no worker has taken. */
  const waiting = step.pipe(
    as(),
    Effect.result,
    Effect.forkChild,
    Effect.tap(() => Queue.take(queued)),
  );
  /** One try of the check, up to what the worker says about it. */
  const attempt = (
    answer:
      | { readonly notRun: CheckNotRunReason; readonly program?: string }
      | { exitCode: number },
  ) =>
    Effect.gen(function* () {
      const waiter = yield* waiting;
      const { job, leaseToken } = (yield* JobStore.claim(offer))!;
      if ("notRun" in answer)
        yield* JobStore.reportNotRun(
          "runner",
          job.jobId,
          leaseToken,
          answer.notRun,
          answer.program,
        );
      else
        yield* JobStore.finish("runner", job.jobId, leaseToken, {
          exitCode: answer.exitCode,
          ok: answer.exitCode === 0,
          outputSha256: "f".repeat(64),
        });
      return yield* Fiber.join(waiter);
    });
  const stores = { sql, queue: sql, ledger };
  const press = (presses: number, settings: Parameters<typeof as>[0] = {}) =>
    row.pipe(
      Effect.flatMap((seen) => rerunCheck(stores, seen, presses)),
      Effect.map((result) => result.refused ?? "started"),
      as(settings),
    );
  const row = readPausedCheck(sql, "run", "check").pipe(
    Effect.flatMap((found) => Effect.fromNullishOr(found)),
  );
  return {
    sql,
    ledger,
    workspacePath,
    commit,
    as,
    step,
    waiting,
    attempt,
    press,
    row,
    ranHere: () => ranHere,
    hold: holdPausedCheck(sql)({ runId, projectId: "project", nodeId }),
    sweep: sweepPausedChecks(stores),
    jobs: sql<{ state: string; step_id: string; revision: string }>`SELECT state,step_id,revision
      FROM factory_distributed_jobs ORDER BY created_at_ms,step_id`,
    wakeups: sql<{ decision_id: string; status: string }>`SELECT decision_id,status
      FROM factory_approval_wakeups ORDER BY created_at_ms`,
    control: (mode: string) => sql`INSERT INTO factory_steering_control_changes
      (mode,previous_mode,set_by,role,set_at,reason) VALUES (${mode},'open','owner','owner','now','')`,
  };
});
type Fixture = Effect.Success<typeof fixture>;
const missing = { notRun: "check_tool_missing", program: "pnpm" } as const;
const run = <A, E, R>(test: (state: Fixture) => Effect.Effect<A, E, R>) =>
  fixture.pipe(Effect.flatMap(test), Effect.scoped, Effect.provide(layer));
// These errors share one tag on the wire, so only the class tells them apart.
const isPaused = Schema.is(StepPaused);
const isDidNotRun = Schema.is(CheckDidNotRun);
const isFailed = Schema.is(StepFailed);
const kind = (error: unknown) =>
  isPaused(error)
    ? "paused"
    : isDidNotRun(error)
      ? "did not run"
      : isFailed(error)
        ? "failed"
        : error;
const failure = (result: Effect.Success<ReturnType<Fixture["attempt"]>>) =>
  result._tag === "Failure" ? result.failure : assert.fail("The step must not pass.");

it.live("pauses, runs again on the same build and passes only when a worker ran it", () =>
  run(({ attempt, press, row, jobs, wakeups, as, hold, sql }) =>
    Effect.gen(function* () {
      assert.strictEqual(kind(failure(yield* attempt(missing))), "paused");
      const first = yield* row;
      assert.deepInclude(first, {
        attempt: 1,
        presses: 0,
        reason: "check_tool_missing",
        program: "pnpm",
      });
      assert.strictEqual((yield* readOpenChecks(sql, ["run"])).get("run")?.node_id, "check");
      // Two people press the same offer: one try, one wake-up.
      assert.deepStrictEqual(yield* Effect.all([press(0), press(0)]), ["started", "started"]);
      assert.deepInclude(yield* row, { attempt: 2, presses: 1, paused_at_ms: null });
      assert.deepStrictEqual(yield* wakeups, [
        { decision_id: "check:run:check:1", status: "pending" },
      ]);
      yield* hold.pipe(as());

      assert.strictEqual(kind(failure(yield* attempt(missing))), "paused");
      const again = yield* row;
      assert.strictEqual(again.ends_at_ms, first.ends_at_ms);
      assert.strictEqual(yield* press(1), "started");
      const passed = yield* attempt({ exitCode: 0 });
      assert.strictEqual(passed._tag, "Success");
      const all = yield* jobs;
      assert.deepStrictEqual(
        all.map((job) => [job.state, job.step_id]),
        [
          ["indeterminate", "check"],
          ["indeterminate", "check#2"],
          ["passed", "check#3"],
        ],
      );
      assert.lengthOf(new Set(all.map((job) => job.revision)), 1);
    }),
  ),
);

it.live("a rerun that fails is a failure, and a project no worker can run ends at once", () =>
  Effect.gen(function* () {
    yield* run(({ attempt, press }) =>
      Effect.gen(function* () {
        yield* attempt(missing);
        yield* press(0);
        const failed = failure(yield* attempt({ exitCode: 3 }));
        assert.strictEqual(kind(failed), "failed");
        assert.include(failed.message, "with exit code 3");
      }),
    );
    yield* run(({ attempt, row }) =>
      Effect.gen(function* () {
        const refused = failure(yield* attempt({ notRun: "source_refused" }));
        assert.strictEqual(kind(refused), "did not run");
        assert.strictEqual((yield* Effect.exit(row))._tag, "Failure");
      }),
    );
  }),
);

it.live.each([
  ["a feature's ticket", "UPDATE factory_execution_correlations SET request_id='freq:a:b'"],
  ["a workflow inside another", "UPDATE factory_workflow_starter_runs SET parent_run_id='parent'"],
  ["a server without the new table", "DROP TABLE factory_paused_checks"],
] as const)("%s ends as before", ([, change]) =>
  run(({ attempt, sql }) =>
    Effect.gen(function* () {
      yield* sql.unsafe(change);
      const ended = failure(yield* attempt(missing));
      assert.strictEqual(kind(ended), "did not run");
      assert.include(ended.message, "The code was not judged.");
    }),
  ),
);

it.live("a try no computer took, or that could not be queued, pauses again and says why", () =>
  run(({ attempt, press, row, step, waiting, as, sql, jobs, workspacePath, ranHere }) =>
    Effect.gen(function* () {
      yield* attempt(missing);
      yield* press(0);
      const waiter = yield* waiting;
      yield* sql`UPDATE factory_distributed_jobs SET state='cancelled' WHERE state='queued'`;
      assert.strictEqual(kind(failure(yield* Fiber.join(waiter))), "paused");
      const untaken = yield* row;
      assert.strictEqual(untaken.reason, "check_tool_missing");
      assert.include(untaken.note, "Check “test” was not picked up in time");

      // Without a route the check must never run on this server instead.
      yield* press(1);
      assert.strictEqual(
        kind(failure(yield* step.pipe(as({ routed: false }), Effect.result))),
        "paused",
      );
      assert.strictEqual(ranHere(), 0);

      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(workspacePath, "new"), ""));
      yield* sql`UPDATE factory_paused_checks SET paused_at_ms=NULL`;
      assert.strictEqual(kind(failure(yield* step.pipe(as(), Effect.result))), "paused");
      assert.lengthOf(yield* jobs, 2);
    }),
  ),
);

const changeCheck = (state: Fixture) =>
  state.sql`UPDATE factory_trusted_actions SET workspace_dir='/elsewhere'`;
const refusals: ReadonlyArray<
  readonly [string, string, (state: Fixture) => Effect.Effect<unknown, SqlError>, object?]
> = [
  ["Factory is frozen", "frozen", (state) => state.control("freeze")],
  ["builds are off", "builds_off", () => Effect.void, { builds: "0" }],
  [
    "the check was pressed ten times",
    "limit",
    (state) => state.sql`UPDATE factory_paused_checks SET presses=${MAX_CHECK_RERUNS}`,
  ],
  [
    "seven days are over",
    "expired",
    (state) => state.sql`UPDATE factory_paused_checks SET ends_at_ms=1`,
  ],
  ["the check was registered anew", "check_changed", changeCheck],
  ["the check has no worker route", "check_changed", () => Effect.void, { routed: false }],
  ["the branch moved", "build_changed", (state) => Effect.promise(() => state.commit())],
  [
    "the files changed",
    "build_changed",
    (state) =>
      Effect.promise(() => NodeFSP.writeFile(NodePath.join(state.workspacePath, "new"), "")),
  ],
  [
    "the build ended",
    "ended",
    (state) => state.sql`UPDATE factory_interpreter_runs SET status='cancelled'`,
  ],
];
it.live.each(refusals)("refuses to run again when %s", ([, refused, change, settings]) =>
  run((state) =>
    Effect.gen(function* () {
      yield* state.attempt(missing);
      yield* change(state);
      const before = yield* state.row;
      assert.strictEqual(yield* state.press(before.presses, settings), refused);
      assert.deepStrictEqual(yield* state.row, before);
      assert.isEmpty(yield* state.wakeups);
      assert.lengthOf(yield* state.jobs, 1);
    }),
  ),
);

it.live(
  "the pause ends with its reason after seven days or when builds go off, not in a freeze",
  () =>
    run(({ attempt, hold, as, sweep, sql, wakeups, control }) =>
      Effect.gen(function* () {
        yield* attempt(missing);
        assert.strictEqual(kind(yield* Effect.flip(hold.pipe(as()))), "paused");
        assert.strictEqual((yield* sweep.pipe(as())).wake.size, 0);
        const off = yield* Effect.flip(hold.pipe(as({ builds: "0" })));
        assert.deepStrictEqual([kind(off), off.reason], ["failed", "builds_disabled"]);

        yield* sql`UPDATE factory_paused_checks SET ends_at_ms=1`;
        const over = yield* Effect.flip(hold.pipe(as()));
        assert.strictEqual(kind(over), "failed");
        assert.match(over.message, /did not run on runner: .*Nobody ran it again within 7 days\.$/);

        yield* control("freeze");
        assert.strictEqual((yield* sweep.pipe(as({ builds: "0" }))).wake.size, 0);
        yield* control("open");
        assert.deepStrictEqual([...(yield* sweep.pipe(as())).wake], ["project"]);
        assert.strictEqual((yield* sweep.pipe(as())).wake.size, 0);
        assert.lengthOf(yield* wakeups, 1);
      }),
    ),
);

it.live("gives the button back when the server could not carry out a press", () =>
  run(({ attempt, press, row, sql, sweep, as }) =>
    Effect.gen(function* () {
      yield* attempt(missing);
      yield* press(0);
      yield* sql`UPDATE factory_approval_wakeups SET status='failed',attempt_count=3`;
      assert.deepStrictEqual([...(yield* sweep.pipe(as())).changed], ["project"]);
      const back = yield* row;
      assert.isNotNull(back.paused_at_ms);
      assert.include(back.note, "could not start the check");
      // The try has no job yet, so the next press uses it instead of skipping one.
      assert.strictEqual(yield* press(1), "started");
      assert.deepInclude(yield* row, { attempt: 2, presses: 2 });
    }),
  ),
);

it.live("stopping the build ends the pause and leaves no queued check", () =>
  run(({ attempt, press, waiting, as, jobs, sql, wakeups, sweep }) =>
    Effect.gen(function* () {
      yield* attempt(missing);
      yield* press(0);
      const waiter = yield* waiting;
      yield* Fiber.interrupt(waiter);
      const starter = yield* WorkflowStarterPort;
      yield* starter.cancelRun(FactoryRunId.make("outer"), "Stopped by a person.");
      assert.deepStrictEqual(
        (yield* jobs).map((job) => job.state),
        ["indeterminate", "cancelled"],
      );
      assert.deepStrictEqual(
        (yield* wakeups).map((wakeup) => wakeup.status),
        ["cancelled"],
      );
      assert.strictEqual((yield* readOpenChecks(sql, ["run"])).size, 0);
      assert.strictEqual(yield* press(1), "ended");
      const swept = yield* sweep.pipe(as());
      assert.strictEqual(swept.wake.size + swept.changed.size, 0);
    }),
  ),
);
