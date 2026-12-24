// oxlint-disable effecttsgo/node-builtin-import -- Isolated Git fixtures with no network or host configuration.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  TrustedActionId,
  type WorkflowDefinitionV1,
  WorkflowDefId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  makeFakeTrustedActionRegistry,
  makeFakeWorkflowDefinitionStore,
} from "../authoring/fakes/FakeAuthoringPorts.ts";
import { runAuthoringMigrations } from "../authoring/registry/AuthoringMigrations.ts";
import * as Approval from "../execution/DurableApprovalResumeService.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import {
  StepFailed,
  StepPaused,
  type TrustedActionHandler,
} from "../interpreter/ControlFlowExecutor.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import * as FactoryWorkflowInterpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";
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
  RERUN_WAIT_MS,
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

const buildsSetting = "T3CODE_FACTORY_EXECUTION_ENABLED";
interface Settings {
  /** "switch" leaves it to the switches in the database. */
  readonly builds?: "1" | "0" | "switch" | "unreadable";
  readonly route?: string | null;
}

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

  /** The server's settings: whether builds are on, and where the check goes. */
  const as =
    ({ builds = "1", route = "lint" }: Settings = {}) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      const settings = ConfigProvider.fromUnknown({
        ...(builds === "switch" ? {} : { [buildsSetting]: builds }),
        T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ project: workspacePath }),
        ...(route === null
          ? {}
          : {
              T3CODE_FACTORY_REMOTE_CHECKS:
                route === "unreadable"
                  ? "{"
                  : JSON.stringify([{ ...action, projectId: "project", capability: route }]),
            }),
      });
      return effect.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          builds === "unreadable"
            ? ConfigProvider.make((path) =>
                path[0] === buildsSetting
                  ? Effect.fail(new ConfigProvider.SourceError({ message: "broken" }))
                  : settings.load(path),
              )
            : settings,
        ),
      );
    };
  let ranHere = 0;
  const handler = pauseWhenNotRun(
    { sql, stateSql: sql },
    makeRemoteCheckHandler({
      sql,
      stateSql: sql,
      local: () => Effect.sync(() => ({ output: ++ranHere })),
      resolveWorkspace: () => Effect.succeed({ workspacePath, baseSha, requestId: "request" }),
    }),
  );
  const step = handler({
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
  const press = (presses: number, settings: Settings = {}) =>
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
    git,
    commit,
    as,
    handler,
    queued,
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
        kind(failure(yield* step.pipe(as({ route: null }), Effect.result))),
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
  readonly [
    string,
    string,
    (state: Fixture) => Effect.Effect<unknown, SqlError.SqlError>,
    Settings?,
  ]
> = [
  ["Factory is frozen", "frozen", (state) => state.control("freeze")],
  ["builds are off", "builds_off", () => Effect.void, { builds: "0" }],
  ["the builds setting can't be read", "unavailable", () => Effect.void, { builds: "unreadable" }],
  [
    "every try is used up",
    "expired",
    (state) => state.sql`UPDATE factory_paused_checks SET presses=${MAX_CHECK_RERUNS}`,
  ],
  [
    "seven days are over",
    "expired",
    (state) => state.sql`UPDATE factory_paused_checks SET ends_at_ms=1`,
  ],
  ["the check was registered anew", "check_changed", changeCheck],
  ["the check has no worker route", "check_changed", () => Effect.void, { route: null }],
  ["the routes can't be read", "unavailable", () => Effect.void, { route: "unreadable" }],
  ["the branch moved", "build_changed", (state) => Effect.promise(() => state.commit())],
  [
    "the branch has another history",
    "build_changed",
    (state) =>
      Effect.promise(async () => {
        await state.git("checkout", "-q", "--orphan", "other");
        // Its own file: the same content in the same second would be the same commit.
        await NodeFSP.writeFile(NodePath.join(state.workspacePath, "other"), "");
        await state.commit();
      }),
  ],
  [
    "Git can't be read",
    "unavailable",
    (state) =>
      Effect.promise(() =>
        NodeFSP.rm(NodePath.join(state.workspacePath, ".git"), { recursive: true }),
      ),
  ],
  [
    "the build's folder is gone",
    "build_changed",
    (state) =>
      state.sql`UPDATE factory_execution_correlations
        SET workspace_path=${NodePath.join(state.workspacePath, "gone")}`,
  ],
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

const late: ReadonlyArray<
  readonly [string, string, (state: Fixture) => Effect.Effect<unknown, SqlError.SqlError>, number?]
> = [
  ["Factory is frozen", "frozen", (state) => state.control("freeze")],
  [
    "builds go off",
    "builds_off",
    ({ sql }) => sql`UPDATE factory_builds_switches SET enabled=0 WHERE scope='server'`,
  ],
  ["the seven days end", "expired", () => Effect.void, RERUN_WAIT_MS],
];
it.live.each(late)(
  "starts nothing when %s while the press reads Git",
  ([, refused, change, passed = 0]) =>
    run((state) =>
      Effect.gen(function* () {
        yield* state.attempt(missing);
        yield* state.sql`INSERT INTO factory_builds_switches (scope,enabled,updated_by,updated_at_ms)
          VALUES ('server',1,'owner',1),('project:project',1,'owner',1)`;
        const clock = yield* Clock.Clock;
        let later = 0;
        const status = JobStore.status;
        // The press reads the last job after its own first look and before it writes.
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(JobStore, "status").mockImplementationOnce((id) =>
              status(id).pipe(
                Effect.tap(() => Effect.orDie(change(state))),
                Effect.tap(() => Effect.sync(() => (later = passed))),
              ),
            ),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const answer = yield* state.press(0, { builds: "switch" }).pipe(
          Effect.provideService(
            Clock.Clock,
            Object.assign(Object.create(clock), {
              currentTimeMillis: Effect.map(clock.currentTimeMillis, (now) => now + later),
            }),
          ),
        );
        assert.strictEqual(answer, refused);
        const kept = yield* state.row;
        assert.deepInclude(kept, { attempt: 1, presses: 0 });
        assert.isNotNull(kept.paused_at_ms);
        assert.isEmpty(yield* state.wakeups);
      }),
    ),
);

it.live("a press is taken by its count, and may move the check to other workers", () =>
  run(({ attempt, press, row, wakeups, sql }) =>
    Effect.gen(function* () {
      yield* attempt(missing);
      assert.strictEqual(yield* press(1), "stale");
      assert.strictEqual(yield* press(0, { route: "gpu" }), "started");
      // The same press again, for example after the connection dropped.
      assert.strictEqual(yield* press(0), "started");
      assert.strictEqual(yield* press(1), "stale");
      assert.deepInclude(yield* row, { attempt: 2, presses: 1 });
      assert.lengthOf(yield* wakeups, 1);
      yield* sql`UPDATE factory_interpreter_runs SET status='failed'`;
      assert.strictEqual(yield* press(0), "ended");
    }),
  ),
);

it.live("a result that arrives late leaves a newer press alone", () =>
  run(({ attempt, press, row, waiting, sql, jobs }) =>
    Effect.gen(function* () {
      yield* attempt(missing);
      yield* press(0);
      const waiter = yield* waiting;
      yield* sql`UPDATE factory_paused_checks SET paused_at_ms=1`;
      assert.strictEqual(yield* press(1), "started");
      const { job, leaseToken } = (yield* JobStore.claim(offer))!;
      yield* JobStore.reportNotRun("runner", job.jobId, leaseToken, "check_tool_missing", "git");
      assert.strictEqual(kind(failure(yield* Fiber.join(waiter))), "paused");
      assert.deepInclude(yield* row, {
        attempt: 2,
        presses: 2,
        program: "pnpm",
        paused_at_ms: null,
      });
      assert.lengthOf(yield* jobs, 2);
    }),
  ),
);

it.live("ends the build with the last reason once ten more tries did not run", () =>
  run(({ attempt, press, row, hold, as, sweep, jobs, sql }) =>
    Effect.gen(function* () {
      yield* attempt(missing);
      for (let presses = 0; presses < MAX_CHECK_RERUNS; presses++) {
        assert.strictEqual(kind(yield* Effect.flip(hold.pipe(as()))), "paused");
        assert.strictEqual((yield* sweep.pipe(as())).wake.size, 0);
        assert.strictEqual(yield* press(presses), "started");
        const last = presses === MAX_CHECK_RERUNS - 1;
        const tried = yield* attempt(
          last ? { notRun: "check_tool_missing", program: "bwrap" } : missing,
        );
        assert.strictEqual(kind(failure(tried)), "paused");
      }
      assert.lengthOf(yield* jobs, 1 + MAX_CHECK_RERUNS);
      assert.strictEqual(yield* press(MAX_CHECK_RERUNS), "expired");
      yield* sql`DELETE FROM factory_approval_wakeups`;
      assert.deepStrictEqual([...(yield* sweep.pipe(as())).wake], ["project"]);
      const over = yield* Effect.flip(hold.pipe(as()));
      assert.strictEqual(kind(over), "failed");
      assert.match(
        over.message,
        /did not run on runner: .*“bwrap”.*It was tried again 10 times\.$/,
      );
      // The mark that the check never ran stays for the Board.
      assert.isNotNull((yield* row).paused_at_ms);
    }),
  ),
);

it.live.each([
  ["no worker offers it", null, "no worker for this project offers"],
  ["its worker is paused", "draining", "Studio is paused"],
  ["its worker did not take it", "active", "Studio did not take it"],
] as const)("tells the person to run the check again when %s", ([, status, why]) =>
  run(({ attempt, press, row, waiting, sql }) =>
    Effect.gen(function* () {
      yield* attempt(missing);
      yield* press(0);
      if (status)
        yield* sql`INSERT INTO factory_fleet_workers (worker_id,host_name,os,labels_json,
            allowed_project_ids_json,capabilities_json,interactive_slots_total,headless_slots_total,
            status,isolation_mode,enrolled_at_ms)
          VALUES ('worker','Studio','macos','{"dispatch":"distributed"}','["project"]','["lint"]',
            0,1,${status},'one_worker_per_project',1)`;
      const waiter = yield* waiting;
      yield* sql`UPDATE factory_distributed_jobs SET state='cancelled' WHERE state='queued'`;
      yield* Fiber.join(waiter);
      const { note, message } = yield* row;
      assert.include(note, why);
      assert.match(note ?? "", /then run the check again\.$/);
      // The message is for a build that has ended.
      assert.match(message, /then start a new run\.$/);
    }),
  ),
);

it.live(
  "the pause ends with its reason after seven days or when builds go off, not in a freeze",
  () =>
    run(({ attempt, hold, as, sweep, sql, wakeups, control, row }) =>
      Effect.gen(function* () {
        yield* attempt(missing);
        assert.strictEqual(kind(yield* Effect.flip(hold.pipe(as()))), "paused");
        assert.strictEqual((yield* sweep.pipe(as())).wake.size, 0);
        const off = yield* Effect.flip(hold.pipe(as({ builds: "0" })));
        assert.deepStrictEqual([kind(off), off.reason], ["failed", "builds_disabled"]);

        // Only a build that ended because its check never ran keeps the mark.
        assert.isNull((yield* row).paused_at_ms);

        yield* sql`UPDATE factory_paused_checks SET paused_at_ms=1,ends_at_ms=1`;
        const over = yield* Effect.flip(hold.pipe(as()));
        assert.strictEqual(kind(over), "failed");
        assert.match(over.message, /did not run on runner: .*Nobody ran it again within 7 days\.$/);
        yield* sql`UPDATE factory_paused_checks SET presses=1`;
        const pressed = yield* Effect.flip(hold.pipe(as()));
        assert.match(pressed.message, /did not run on runner: .*It did not run within 7 days\.$/);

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

const besideSlowStep = (): WorkflowDefinitionV1 => {
  const id = WorkflowNodeId.make;
  const [split, join, slow] = [id("split"), id("join"), id("slow")];
  return {
    schemaVersion: 1,
    workflowId: WorkflowDefId.make("build"),
    version: 1,
    projectId: ProjectId.make("project"),
    name: "Build",
    entryNodeId: split,
    pinnedTemplates: {},
    nodes: [
      {
        kind: "fanout",
        nodeId: split,
        label: "Split",
        fanOutBounds: { maxBranches: 2, maxConcurrency: 2, joinNodeId: join },
      },
      {
        kind: "trusted_action",
        nodeId,
        label: "Check",
        trustedAction: {
          actionId: TrustedActionId.make(action.actionId),
          version: action.version,
          contentSha256: Sha256Hex.make(action.contentSha256),
          displayLabel: "Check",
          editable: false,
        },
      },
      { kind: "step", nodeId: slow, label: "Paid step" },
      { kind: "join", nodeId: join, label: "Join", fanOutNodeId: split, joinPolicy: "all" },
    ],
    edges: [nodeId, slow].flatMap((branch) => [
      { edgeId: `to-${branch}`, fromNodeId: split, toNodeId: branch },
      { edgeId: `from-${branch}`, fromNodeId: branch, toNodeId: join },
    ]),
    layout: {},
  };
};

it.live("a press while a paid step still runs beside the check starts the check once", () =>
  run(({ sql, ledger, as, handler, queued, press, row, jobs, wakeups }) =>
    Effect.gen(function* () {
      yield* sql`DELETE FROM factory_interpreter_runs`;
      const definitions = makeFakeWorkflowDefinitionStore();
      definitions.seedPublished(besideSlowStep());
      const registry = makeFakeTrustedActionRegistry();
      yield* registry.service.register({
        actionId: TrustedActionId.make(action.actionId),
        version: action.version,
        contentSha256: Sha256Hex.make(action.contentSha256),
        scriptRelPath: "check",
        displayLabel: "Check",
      });
      const slow = yield* Deferred.make<void>();
      let paid = 0;
      const hooks = Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, {
        stepHandler: () =>
          Effect.sync(() => ++paid).pipe(
            Effect.andThen(Deferred.await(slow)),
            Effect.as({ output: null }),
          ),
        trustedActionHandler: handler,
        beforeTrustedAction: holdPausedCheck(sql),
      });
      const report = Effect.gen(function* () {
        const { job, leaseToken } = (yield* JobStore.claim(offer))!;
        yield* JobStore.reportNotRun("runner", job.jobId, leaseToken, "check_tool_missing", "pnpm");
      });
      yield* Effect.gen(function* () {
        const interpreter = yield* WorkflowInterpreterPort;
        const approval = yield* Approval.DurableApprovalResumeService.pipe(
          Effect.provide(Approval.layer),
          Effect.provideService(ExecutionLedgerStore.ExecutionLedgerStore, ledger),
        );
        const drain = approval.processPendingWakeups({ maxAttempts: 1 }).pipe(as());
        const building = yield* interpreter
          .startInterpretedRun({
            runId,
            projectId: ProjectId.make("project"),
            workflowId: WorkflowDefId.make("build"),
            input: {},
            idempotencyKey: "first",
          })
          .pipe(as(), Effect.forkChild);
        yield* Queue.take(queued);
        yield* report;
        yield* row.pipe(
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The step polls its job, and the pause it saves has no event.
          Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 200 }),
        );
        assert.strictEqual(yield* press(0), "started");
        assert.isEmpty(yield* drain);
        // The press waits, unharmed, for the paid step.
        assert.deepStrictEqual(yield* wakeups, [
          { decision_id: "check:run:check:1", status: "pending" },
        ]);
        assert.lengthOf(yield* jobs, 1);

        yield* Deferred.succeed(slow, undefined);
        assert.strictEqual((yield* Fiber.join(building)).status, "running");
        const again = yield* drain.pipe(Effect.forkChild);
        yield* Queue.take(queued);
        const { job, leaseToken } = (yield* JobStore.claim({ ...offer, slots: 5 }))!;
        assert.isNull(yield* JobStore.claim({ ...offer, slots: 5 }));
        yield* JobStore.finish("runner", job.jobId, leaseToken, {
          exitCode: 0,
          ok: true,
          outputSha256: "f".repeat(64),
        });
        assert.strictEqual((yield* Fiber.join(again))[0]?.interpretedStatus, "completed");
        assert.deepStrictEqual(
          (yield* jobs).map((queuedJob) => [queuedJob.step_id, queuedJob.state]),
          [
            ["check", "indeterminate"],
            ["check#2", "passed"],
          ],
        );
        assert.strictEqual(paid, 1);
        assert.isEmpty(yield* drain);
      }).pipe(
        Effect.provide(
          FactoryWorkflowInterpreter.layer.pipe(
            Layer.provide(Layer.mergeAll(definitions.layer, registry.layer, hooks)),
          ),
        ),
      );
    }),
  ),
);
