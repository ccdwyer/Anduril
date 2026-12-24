// oxlint-disable effecttsgo/node-builtin-import -- Disposable Git checkout, pinned fixture executable and standalone worker process.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as PgClient from "@effect/sql-pg/PgClient";
import * as Redacted from "effect/Redacted";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { afterEach, expect, it, vi, beforeEach } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  WorkflowDefId,
  WorkflowNodeId,
  type WorkflowStepNode,
} from "@t3tools/contracts/factoryAuthoring";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as ConfigProvider from "effect/ConfigProvider";

import { builderOptions, chooseBuilder, idleBuilder, waitingBuilders } from "./BuilderChoice.ts";
import { layerFactoryDistributedWorkerRoutes } from "../../http.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import * as Ledger from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import * as Dispatch from "../execution/ProviderMeteredDispatcher.ts";
import { builderModelManifest } from "../execution/BuilderModel.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import * as PluginRegistry from "../plugins/host/PluginRegistry.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import { runSchedulerMigrations } from "../fleet/scheduler/SchedulerMigrations.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as Jobs from "./JobStore.ts";
import { QueueClient, queueClient } from "./QueueClient.ts";
import { distributedMigration } from "./Migration.ts";
import { reviewMigration } from "./ReviewMigration.ts";
import { makeLiveAgentTurnTransportLayer } from "../execution/ExecutionRuntime.ts";
import { eventsSince } from "./Events.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import * as Leases from "../fleet/leases/LeaseStore.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { makeFakeWorkflowDefinitionStore } from "../authoring/fakes/FakeAuthoringPorts.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";
import * as Interpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { makeRemoteResume } from "../execution/RemoteResume.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import * as Worktrees from "../execution/WorktreeSessionCoordinator.ts";

// These tests are about other gates; builds are on for every project here.
beforeEach(() => {
  vi.stubEnv("T3CODE_FACTORY", "1");
  vi.stubEnv("T3CODE_FACTORY_EXECUTION_ENABLED", "1");
});
afterEach(() => void vi.unstubAllEnvs());

const platform = HostProcess.Platform.defaultValue();
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const worker = NodeURL.fileURLToPath(
  new URL("../../../../../scripts/factory/distributed/worker.mjs", import.meta.url),
);
const projectId = ProjectId.make("builder-demo");
const workerId = WorkerId.make("builder-runner");
const model = "gpt-5.3-codex";
const prompt = "Private builder instructions";
const text = "Private builder result";
const requestId = FactoryRequestId.make("build-request");
const runId = FactoryRunId.make("interp-run-build-run");
const actorId = SteeringAuthorId.make("pm");
const workflowId = WorkflowDefId.make("builder-flow");
const input = { pmActorId: actorId, acceptedCriteria: ["Update the marker and add a file."] };
const correlationId = "build-correlation";
const newFile = "Private candidate payload";
const changed = "The build computer changed before this build started. Nothing was charged.";
const stopped = new Error("Fixture stopped after durable acceptance");
const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

// A fixture executable keeps this exercise offline, including when the developer is signed in.
const fakeCodex = `#!/bin/sh
set -eu
test -z "\${FACTORY_WORKER_TOKEN-}"
test -z "\${OPENAI_API_KEY-}"
test "$(cat "$CODEX_HOME/marker")" = disposable
if [ "$*" = "login status" ]; then exit 0; fi
test "$(cat marker)" = pinned
grep -Fq "${prompt}"
echo launched >>"$CODEX_HOME/launches"
while [ -e "$CODEX_HOME/hold" ]; do sleep 0.1; done
case " $* " in *" --sandbox workspace-write "*) ;; *) exit 2 ;; esac
printf 'updated' >marker
printf '%s' "${newFile}" >added.txt
printf '%s\\n' '{"type":"thread.started","thread_id":"fixture"}' \\
  '{"type":"turn.started"}' \\
  '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"${text}"}}' \\
  '{"type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":20,"output_tokens":31}}'
`;

async function fixture(root: string) {
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, GIT_CONFIG_NOSYSTEM: "1" };
  const repository = NodePath.join(root, "stale-mirror");
  const repoPath = NodePath.join(root, "project");
  const worktreeRoot = NodePath.join(root, "leases");
  const executable = NodePath.join(root, "fake-codex");
  const codexHome = NodePath.join(root, "profile");
  const manifest = NodePath.join(root, "manifest.json");
  await NodeFSP.mkdir(codexHome, { mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(codexHome, "marker"), "disposable");
  await NodeFSP.writeFile(executable, fakeCodex, { mode: 0o700 });
  const contentSha256 = hash(fakeCodex);
  await NodeFSP.writeFile(
    manifest,
    JSON.stringify({
      actions: [
        {
          projectId,
          actionId: "build.codex",
          version: 1,
          contentSha256,
          executable,
          repository,
          syncFrom: "coordinator",
          model,
          codexHome,
        },
      ],
    }),
  );
  await NodeFSP.mkdir(repoPath);
  const git = (...args: string[]) => exec("git", args, { cwd: repoPath, env, timeout: 5000 });
  const commit = async (marker: string) => {
    await NodeFSP.writeFile(NodePath.join(repoPath, "marker"), marker);
    await git("add", "marker");
    await git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      marker,
    );
  };
  await git("init", "-q", "-b", "main", "--template=");
  await commit("old");
  await git("clone", "-q", "--no-local", repoPath, repository);
  await exec("git", ["remote", "remove", "origin"], { cwd: repository, env });
  await commit("pinned");
  const revision = (await git("rev-parse", "HEAD")).stdout.trim();
  await expect(
    exec("git", ["cat-file", "-e", revision], { cwd: repository, env }),
  ).rejects.toThrow();
  const route = {
    projectId,
    workerId,
    model,
    contentSha256,
    capability: "node.build",
    syncFromCoordinator: true,
  };
  const launches = async () =>
    (await NodeFSP.readFile(NodePath.join(codexHome, "launches"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean).length;
  const hold = NodePath.join(codexHome, "hold");
  return { env, manifest, route, revision, repoPath, worktreeRoot, git, launches, hold };
}

const node: WorkflowStepNode = {
  nodeId: WorkflowNodeId.make("implement"),
  kind: "step",
  label: "Builder",
  role: TrimmedNonEmptyString.make("builder"),
  extensions: { prompt },
};
const definition = {
  projectId,
  workflowId,
  schemaVersion: 1 as const,
  name: "Build",
  version: 1,
  entryNodeId: node.nodeId,
  nodes: [node],
  edges: [],
  pinnedTemplates: {},
  layout: {},
};
const interpreterLayer = (
  worktreeRoot: string,
  store: ReturnType<typeof makeFakeWorkflowDefinitionStore>,
) => {
  const hooks = Layer.effect(
    Interpreter.FactoryInterpreterHooks,
    Effect.gen(function* () {
      const dispatcher = yield* Dispatch.ProviderMeteredDispatcher;
      const hook = dispatcher.makeInterpreterStepHook({
        defaultProviderFamily: "codex",
        defaultModel: model,
        defaultWorktreeRoot: worktreeRoot,
        defaultTimeoutMs: 60000,
        worktreeCoordinator: yield* Worktrees.WorktreeSessionCoordinator,
        leasePort: yield* LeasePort,
        workerRegistry: yield* WorkerRegistryPort,
      });
      return { stepHandler: hook };
    }),
  );
  return Interpreter.layer.pipe(Layer.provide(Layer.merge(store.layer, hooks)));
};

function coordinator(
  filename: string,
  postgres: SqlClient.SqlClient | undefined,
  route?: Awaited<ReturnType<typeof fixture>>["route"],
  local?: Dispatch.AgentTurnTransportPort["Service"],
  selected = false,
) {
  const remoteQueue = postgres ? Layer.succeed(QueueClient, postgres) : Layer.empty;
  const db = NodeSqliteClient.layer({ filename });
  const registry = WorkerRegistry.layerWith({ signingSecret: "fixture-signing-key" }).pipe(
    Layer.provide(db),
  );
  const ledger = Ledger.layerWith({ checkBuilds: false }).pipe(Layer.provide(db));
  const outcomes = RunOutcomeLedger.layer.pipe(Layer.provide(db));
  const budget = BudgetTracker.layer.pipe(Layer.provide(Layer.merge(db, outcomes)));
  const live = makeLiveAgentTurnTransportLayer().pipe(
    Layer.provide(
      Layer.mergeAll(
        db,
        remoteQueue,
        Layer.succeed(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: {
              T3CODE_FACTORY: "1",
              T3CODE_FACTORY_EXECUTION_ENABLED: "1",
              ...(selected
                ? {}
                : { T3CODE_FACTORY_REMOTE_BUILDERS: JSON.stringify(route ? [route] : []) }),
            },
          }),
        ),
      ),
    ),
  );
  const transport = Layer.effect(
    Dispatch.AgentTurnTransportPort,
    Effect.gen(function* () {
      const remote = yield* Dispatch.AgentTurnTransportPort;
      if (!route) return remote;
      return Dispatch.AgentTurnTransportPort.of({
        ...remote,
        dispatchTurn: (request) =>
          remote.dispatchTurn({
            ...request,
            onAccepted: (thread, turn) =>
              request.onAccepted!(thread, turn).pipe(Effect.andThen(Effect.die(stopped))),
          }),
      });
    }),
  ).pipe(Layer.provide(live));
  const leases = Leases.layer.pipe(Layer.provide(Layer.merge(db, registry)));
  const worktrees = Worktrees.layer.pipe(Layer.provide(Layer.merge(ledger, leases)));
  const deps = Layer.mergeAll(
    db,
    remoteQueue,
    registry,
    ledger,
    budget,
    local ? Layer.succeed(Dispatch.AgentTurnTransportPort, local) : transport,
    leases,
    worktrees,
  );
  return Dispatch.layer.pipe(Layer.provideMerge(deps));
}

async function journey(
  postgres?: SqlClient.SqlClient,
  selected = false,
  ending?: "offline before pickup" | "offline after pickup" | "switched" | "fixed by setting",
) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "builder-journey-"));
  try {
    const { env, manifest, route, revision, repoPath, worktreeRoot, git, launches, hold } =
      await fixture(root);
    const filename = NodePath.join(root, "coordinator.db");
    const store = makeFakeWorkflowDefinitionStore();
    const published = store.seedPublished(definition);
    const roles = makeFakeProjectRoleStore().service;
    const runtime = () => interpreterLayer(worktreeRoot, store);
    const settings = (builders?: readonly unknown[]) =>
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({
          env: {
            T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
            T3CODE_FACTORY_DEFAULT_MODEL: model,
            T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ [projectId]: repoPath }),
            T3CODE_FACTORY: "1",
            T3CODE_FACTORY_EXECUTION_ENABLED: "1",
            ...(builders ? { T3CODE_FACTORY_REMOTE_BUILDERS: JSON.stringify(builders) } : {}),
          },
        }),
      );
    const token = await Effect.gen(function* () {
      yield* runInterpreterMigrations();
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runOrgPolicyMigrations();
      yield* runFleetMigrations();
      yield* runSchedulerMigrations();
      const queue = yield* queueClient;
      const inQueue = Effect.provideService(SqlClient.SqlClient, queue);
      yield* queue
        .withTransaction(
          Effect.gen(function* () {
            yield* distributedMigration;
            yield* reviewMigration;
            yield* distributedEventsMigration;
          }),
        )
        .pipe(inQueue);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE projects(id TEXT PRIMARY KEY,workspace_root TEXT NOT NULL)`;
      yield* sql`INSERT INTO projects VALUES(${projectId},${repoPath})`;
      const budget = yield* BudgetEnforcementPort;
      yield* budget.setBudgetCap({
        scopeKind: "project",
        scopeId: projectId,
        projectId,
        cap: { maxCostUsd: 1 },
      });
      const registry = yield* WorkerRegistryPort;
      const os = platform === "darwin" ? "macos" : "linux";
      const enroll = (workerId: WorkerId) =>
        registry.enroll({
          workerId,
          hostName: "builder.local",
          os,
          labels: { dispatch: "distributed" },
          allowedProjectIds: [projectId],
          capabilities: [`os.${os}`, "node.build"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
      const enrolled = yield* enroll(workerId);
      if (selected) {
        const server = yield* Layer.build(
          HttpRouter.serve(layerFactoryDistributedWorkerRoutes, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
        );
        const address = Context.get(server, HttpServer.HttpServer).address;
        if (address._tag !== "InetAddressV4") throw new Error("Expected loopback listener");
        const poll = (id = workerId, token = enrolled.enrollmentToken) =>
          Effect.promise(() =>
            exec(process.execPath, [worker, "--once"], {
              cwd: root,
              timeout: 10000,
              env: {
                ...env,
                FACTORY_COORDINATOR_URL: `http://127.0.0.1:${address.port}`,
                FACTORY_WORKER_ID: id,
                FACTORY_WORKER_TOKEN: token,
                FACTORY_WORKER_MANIFEST: manifest,
                OPENAI_API_KEY: "disposable-canary",
              },
            }),
          );
        const workers = yield* registry.listWorkers({ projectId });
        const choose = chooseBuilder(sql, projectId, workerId, workers);
        expect(yield* Effect.isFailure(choose)).toBe(true);
        expect(yield* idleBuilder(sql, projectId)).toBeUndefined();
        yield* poll();
        expect((yield* builderOptions(sql, projectId, workers, true))?.builder.choices).toEqual([
          { workerId, status: "ready" },
        ]);
        expect(yield* idleBuilder(sql, projectId)).toBe("builder.local");
        yield* sql`UPDATE factory_builder_reports SET route=json_set(route,'$.model','other')`;
        expect((yield* builderOptions(sql, projectId, workers, true)).builder.choices).toEqual([
          { workerId, status: "model", requiredModel: model, builderModel: "other" },
        ]);
        expect(yield* idleBuilder(sql, projectId)).toBeUndefined();
        yield* poll();
        yield* choose;
        expect(yield* idleBuilder(sql, projectId)).toBeUndefined();
        yield* sql`UPDATE factory_builder_reports SET reported_at_ms=0`;
        expect((yield* waitingBuilders(sql)).get(projectId)).toEqual({
          name: "builder.local",
          reason: "away",
        });
        yield* chooseBuilder(sql, projectId, null, workers);
        expect((yield* waitingBuilders(sql)).size).toBe(0);
        yield* poll();
        const old = WorkerId.make("earlier-builder");
        const earlier = yield* enroll(old);
        yield* poll(old, earlier.enrollmentToken);
        yield* chooseBuilder(sql, projectId, old, yield* registry.listWorkers({ projectId }));
        yield* registry.revoke(old, "removed");
        expect((yield* waitingBuilders(sql)).get(projectId)).toEqual({
          name: "builder.local",
          reason: "removed",
        });
        expect(
          (yield* builderOptions(sql, projectId, workers, true))?.builder.selected?.workerId,
        ).toBe(old);
        yield* choose;
        expect((yield* waitingBuilders(sql)).size).toBe(0);
        expect(
          yield* sql`SELECT c.worker_id, r.signed_in FROM factory_builder_choices c
          JOIN factory_builder_reports r ON c.worker_id=r.worker_id AND c.route=r.route
          WHERE c.project_id=${projectId}`,
        ).toEqual([{ worker_id: workerId, signed_in: 1 }]);
        if (postgres) {
          expect(
            yield* queue`SELECT table_name FROM information_schema.tables
            WHERE table_schema=current_schema() AND table_name IN ('factory_builder_choices','factory_builder_reports')`,
          ).toEqual([]);
        }
      }
      const ledger = yield* Ledger.ExecutionLedgerStore;
      yield* ledger.createCorrelation({
        correlationId,
        projectId,
        requestId,
        interpretedRunId: runId,
        pmActorId: actorId,
        outerRunId: "build-run",
        workflowId,
        workflowVersion: 1,
        workflowDigest: published.canonicalSha256,
        repoPath,
        baseBranch: "main",
        worktreeRoot,
        status: "running",
      });
      yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
        VALUES ('build-run',${workflowId},1,'start',${projectId},'pending',100)`;
      // Contact is lost only after admission. The returning worker picks up the original job.
      if (selected) yield* sql`UPDATE factory_builder_reports SET reported_at_ms=0`;
      const interrupted = yield* Effect.exit(
        Effect.gen(function* () {
          const interpreter = yield* WorkflowInterpreterPort;
          return yield* interpreter.startInterpretedRun({
            projectId,
            workflowId,
            runId,
            requestId,
            input,
            idempotencyKey: "start",
          });
        }).pipe(Effect.provide(runtime())),
      );
      if (Exit.isSuccess(interrupted)) throw new Error("Build finished before worker connected");
      expect(Cause.squash(interrupted.cause)).toBe(stopped);
      expect(yield* ledger.listRecoverableDispatches()).toMatchObject([{ status: "dispatched" }]);
      const jobs = yield* Jobs.list(projectId).pipe(inQueue);
      expect(jobs).toMatchObject([{ state: "queued", job: { revision, actionId: "build.codex" } }]);
      expect(JSON.stringify(jobs)).not.toContain(prompt);
      expect(yield* eventsSince(projectId, 0, 10).pipe(inQueue)).toMatchObject([
        { cursor: 1, state: "queued" },
      ]);
      expect(
        yield* queue`SELECT job_id FROM factory_distributed_snapshots WHERE pack IS NOT NULL`,
      ).toHaveLength(1);
      const leases = yield* LeasePort;
      expect(yield* leases.listLeases({ projectId, requestId, activeOnly: true })).toEqual([]);
      if (ending === "switched") {
        yield* chooseBuilder(sql, projectId, null, [], queue);
        expect(yield* Jobs.list(projectId).pipe(inQueue)).toMatchObject([{ state: "cancelled" }]);
      }
      return enrolled.enrollmentToken;
    }).pipe(
      Effect.provide(coordinator(filename, postgres, route, undefined, selected)),
      settings(),
      Effect.scoped,
      Effect.runPromise,
    );

    // Pickup needs the route the build was queued for. Reading its result back must not.
    await Effect.gen(function* () {
      const queue = yield* queueClient;
      const inQueue = Effect.provideService(SqlClient.SqlClient, queue);
      const server = yield* Layer.build(
        HttpRouter.serve(layerFactoryDistributedWorkerRoutes, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
      );
      const address = Context.get(server, HttpServer.HttpServer).address;
      if (address._tag !== "InetAddressV4") throw new Error("Expected loopback listener");
      expect(yield* Effect.promise(launches)).toBe(0);
      const poll = () =>
        exec(process.execPath, [worker, "--once"], {
          cwd: root,
          timeout: 10000,
          env: {
            ...env,
            FACTORY_COORDINATOR_URL: `http://127.0.0.1:${address.port}`,
            FACTORY_WORKER_ID: workerId,
            FACTORY_WORKER_TOKEN: token,
            FACTORY_WORKER_MANIFEST: manifest,
            OPENAI_API_KEY: "disposable-canary",
          },
        });
      if (ending === "switched" || ending === "fixed by setting") {
        yield* Effect.promise(poll);
        expect(yield* Effect.promise(launches)).toBe(0);
        expect(yield* Jobs.list(projectId).pipe(inQueue)).toMatchObject([
          { state: "cancelled", workerId: null },
        ]);
        expect(
          yield* queue`SELECT pack,input_json FROM factory_distributed_snapshots JOIN factory_distributed_reviews USING (job_id)`,
        ).toEqual([{ pack: null, input_json: null }]);
        const dispatcher = yield* Dispatch.ProviderMeteredDispatcher;
        const ledger = yield* Ledger.ExecutionLedgerStore;
        const sql = yield* SqlClient.SqlClient;
        const turn = sql`SELECT status,cost_usd,debit_pending,settled_at_ms,error_message FROM factory_dispatch_outbox`;
        yield* dispatcher.reconcileDispatches();
        const settled = yield* turn;
        expect(settled).toMatchObject([
          { status: "interrupted", cost_usd: 0, debit_pending: 0, error_message: changed },
        ]);
        // The reservation is released once: a second pass finds nothing left to settle or debit.
        yield* dispatcher.reconcileDispatches();
        expect(yield* turn).toEqual(settled);
        expect(yield* ledger.listRecoverableDispatches()).toEqual([]);
        const budget = yield* BudgetEnforcementPort;
        expect(
          (yield* budget.getBudgetUsage({ projectId, requestId })).projectBudget,
        ).toMatchObject({ spentTurns: 0, spentCostUsd: 0 });
        // It stops for the owner. Resuming reads the receipt and never starts another paid build.
        const interpreter = WorkflowInterpreterPort.pipe(Effect.provide(runtime()));
        const run = yield* (yield* interpreter).resumeRun(runId);
        expect(run).toMatchObject({ status: "failed" });
        expect(run.failureReason).toContain(changed);
        expect(yield* Jobs.list(projectId).pipe(inQueue)).toHaveLength(1);
        expect(yield* Effect.promise(launches)).toBe(0);
        return;
      }
      if (ending) {
        const lost = ending === "offline after pickup";
        if (lost) {
          yield* Effect.promise(() => NodeFSP.writeFile(hold, ""));
          const late = poll().then(
            () => "exited",
            () => "failed",
          );
          yield* Effect.promise(() => vi.waitUntil(async () => (await launches()) === 1, 9000));
          yield* queue`UPDATE factory_distributed_jobs SET lease_until_ms=1`;
          yield* Effect.promise(() => NodeFSP.rm(hold));
          yield* Effect.promise(() => late);
        } else yield* queue`UPDATE factory_distributed_jobs SET deadline_ms=1`;
        // The computer comes back: it neither repeats lost work nor starts expired work.
        yield* Effect.promise(poll);
        expect(yield* Jobs.list(projectId).pipe(inQueue)).toMatchObject([
          { state: lost ? "indeterminate" : "cancelled", receipt: null },
        ]);
        expect(yield* Effect.promise(launches)).toBe(lost ? 1 : 0);
        const dispatcher = yield* Dispatch.ProviderMeteredDispatcher;
        yield* dispatcher.reconcileDispatches();
        const ledger = yield* Ledger.ExecutionLedgerStore;
        // An unknown charge keeps its reservation; expired work releases it at no cost.
        expect(yield* ledger.listRecoverableDispatches()).toHaveLength(lost ? 1 : 0);
        const budget = yield* BudgetEnforcementPort;
        expect(
          (yield* budget.getBudgetUsage({ projectId, requestId })).projectBudget,
        ).toMatchObject({ spentTurns: 0, spentCostUsd: 0 });
        return;
      }
      yield* Effect.promise(poll);
      expect(yield* Effect.promise(launches)).toBe(1);
      const jobs = yield* Jobs.list(projectId).pipe(inQueue);
      expect(jobs).toMatchObject([
        { state: "passed", workerId, receipt: { outputSha256: hash(text) } },
      ]);
      expect(JSON.stringify(jobs)).not.toContain(text);
      expect(JSON.stringify(jobs)).not.toContain(prompt);
      expect(JSON.stringify(jobs)).not.toContain(newFile);
      const ledger = yield* Ledger.ExecutionLedgerStore;
      // Startup accounting can settle a dispatch, but cannot mutate the checkout
      // or create a candidate until the interpreter has reacquired the lease.
      const dispatcher = yield* Dispatch.ProviderMeteredDispatcher;
      yield* dispatcher.reconcileDispatches();
      expect(yield* ledger.listRecoverableDispatches()).toEqual([]);
      const saved = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
      if (!saved.workspacePath) throw new Error("Lost builder checkout");
      const checkout = saved.workspacePath;
      expect(
        yield* Effect.promise(async () =>
          (await git("-C", checkout, "rev-parse", "HEAD")).stdout.trim(),
        ),
      ).toBe(revision);
      expect(
        yield* Effect.promise(
          async () => (await git("-C", checkout, "status", "--porcelain")).stdout,
        ),
      ).toBe("");
      expect(Option.isNone(yield* ledger.getLatestCandidateManifest(correlationId))).toBe(true);
      yield* roles.setRole({ actorId, projectId, role: "owner" });
      const scan = yield* makeRemoteResume(yield* Clock.currentTimeMillis).pipe(
        Effect.provide(Layer.merge(runtime(), Layer.succeed(ProjectRolePort, roles))),
      );
      const sql = yield* SqlClient.SqlClient;
      // Fault after Git commit but before the outer receipt. SQLite rolls back candidate
      // and cursor together. The next scan must recognize the dispatch-owned commit.
      yield* sql`CREATE TRIGGER stop_receipt BEFORE UPDATE ON factory_workflow_starter_runs
        BEGIN SELECT RAISE(ABORT,'fixture interruption'); END`;
      yield* scan;
      const committed = yield* Effect.promise(async () =>
        (await git("-C", checkout, "rev-parse", "HEAD")).stdout.trim(),
      );
      expect(committed).not.toBe(revision);
      expect(yield* sql`SELECT status FROM factory_interpreter_runs`).toEqual([
        { status: "running" },
      ]);
      expect(Option.isNone(yield* ledger.getLatestCandidateManifest(correlationId))).toBe(true);
      yield* sql`DROP TRIGGER stop_receipt`;
      yield* scan;
      expect(
        yield* sql`SELECT status,json_extract(execution_context_json,'$.outputs.implement.text') AS text FROM factory_interpreter_runs`,
      ).toEqual([{ status: "completed", text }]);
      expect(yield* sql`SELECT status FROM factory_workflow_starter_runs`).toEqual([
        { status: "completed" },
      ]);
      const candidate = Option.getOrThrow(yield* ledger.getLatestCandidateManifest(correlationId));
      const { workspacePath } = candidate;
      expect(workspacePath).not.toBe(repoPath);
      const content = (file: string) =>
        Effect.promise(() => NodeFSP.readFile(NodePath.join(workspacePath, file), "utf8"));
      expect(yield* content("marker")).toBe("updated");
      expect(yield* content("added.txt")).toBe(newFile);
      expect(
        yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(repoPath, "marker"), "utf8")),
      ).toBe("pinned");
      const inspect = (...args: string[]) =>
        Effect.promise(async () => (await git("-C", workspacePath, ...args)).stdout.trim());
      expect(yield* inspect("rev-parse", "HEAD^")).toBe(revision);
      expect(yield* inspect("status", "--porcelain")).toBe("");
      const head = yield* inspect("rev-parse", "HEAD");
      expect(head).toBe(committed);
      yield* scan;
      expect(yield* inspect("rev-parse", "HEAD")).toBe(head);
      expect(Option.getOrThrow(yield* ledger.getLatestCandidateManifest(correlationId))).toEqual(
        candidate,
      );
      expect(yield* sql`SELECT candidate_id FROM factory_candidate_jobs`).toHaveLength(1);
      if (postgres) {
        expect(
          yield* sql`SELECT name FROM sqlite_master WHERE name='factory_distributed_jobs'`,
        ).toEqual([]);
        expect(
          yield* queue`SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='factory_dispatch_outbox'`,
        ).toEqual([]);
      }
      expect(
        yield* queue`SELECT pack,input_json FROM factory_distributed_snapshots JOIN factory_distributed_reviews USING (job_id)`,
      ).toEqual([{ pack: null, input_json: null }]);
      expect(yield* eventsSince(projectId, 1, 10).pipe(inQueue)).toMatchObject([
        { cursor: 2, state: "running" },
        { cursor: 3, state: "passed" },
      ]);
      const budget = yield* BudgetEnforcementPort;
      expect((yield* budget.getBudgetUsage({ projectId, requestId })).projectBudget).toMatchObject({
        spentTurns: 1,
        spentCostUsd: 0.000613,
      });
      expect(yield* Jobs.list(projectId).pipe(inQueue)).toEqual(jobs);
      const sessions = yield* Worktrees.WorktreeSessionCoordinator;
      expect(yield* sessions.cleanupSession({ repoPath, worktreeRoot, workspacePath })).toEqual({
        removed: true,
      });
    }).pipe(
      Effect.provide(coordinator(filename, postgres)),
      settings(ending === "fixed by setting" ? [] : selected ? undefined : [route]),
      Effect.scoped,
      Effect.runPromise,
    );
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
}

it.each([
  { name: "unchanged setting", first: "high", second: "high", pin: {} },
  { name: "changed setting", first: "high", second: "low", pin: {} },
  { name: "remote review only", first: "high", second: undefined, pin: {}, remoteReview: true },
  { name: "legacy choice", first: undefined, second: "low", pin: {} },
  { name: "pinned model", first: "high", second: undefined, pin: { model } },
  {
    name: "pinned options",
    first: "high",
    second: "medium",
    pin: { options: [{ id: "reasoningEffort", value: "medium" }] },
  },
])(
  "resumes a held builder on the same request after restart ($name)",
  async ({ first, second, pin, remoteReview }) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "effort-"));
    try {
      const { repoPath, worktreeRoot } = await fixture(root);
      const file = NodePath.join(root, "state.db");
      const store = makeFakeWorkflowDefinitionStore();
      const next = WorkflowNodeId.make("finish");
      const step = {
        nodeId: node.nodeId,
        kind: "step" as const,
        label: "Build",
        extensions: { prompt },
      };
      const published = store.seedPublished({
        ...definition,
        nodes: [
          step,
          {
            ...step,
            nodeId: next,
            extensions: { prompt, ...pin },
            ...(remoteReview ? { role: TrimmedNonEmptyString.make("reviewer") } : {}),
          },
        ],
        edges: [{ edgeId: "next", fromNodeId: node.nodeId, toNodeId: next }],
      });
      const turns: Array<string | undefined> = [];
      const result = (turnId: string) => ({
        threadId: "thread",
        turnId,
        text,
        status: "completed" as const,
        usage: { inputTokens: 120, outputTokens: 31 },
      });
      const services = () =>
        Layer.merge(interpreterLayer(worktreeRoot, store), PluginRegistry.layer).pipe(
          Layer.provideMerge(
            coordinator(file, undefined, undefined, {
              hasRemoteReviewer: (id) => !!remoteReview && id === projectId,
              preflight: (request) =>
                request.effort === "removed"
                  ? Effect.fail(
                      new Dispatch.AgentTurnTransportError({
                        reason: "invalid_input",
                        rejectedBeforeLaunch: "effort_unavailable",
                        message: "Choose another effort.",
                      }),
                    )
                  : Effect.void,
              dispatchTurn: (request) =>
                Effect.gen(function* () {
                  turns.push(request.effort);
                  yield* request.onAccepted!("thread", request.stepId);
                  if (turns.length === 1) return yield* Effect.die(stopped);
                  return result(request.stepId);
                }),
              readAcceptedTurn: (_project, _thread, turnId) => Effect.succeed(result(turnId)),
            }),
          ),
        );
      const save = (effort?: string) =>
        Effect.flatMap(PluginHostPort, (host) =>
          host.bindProject({
            projectId,
            pluginName: builderModelManifest.name,
            config: { providerFamily: "codex", model, ...(effort ? { effort } : {}) },
            secretBindings: {},
          }),
        );
      const start = Effect.flatMap(WorkflowInterpreterPort, (interpreter) =>
        interpreter.startInterpretedRun({
          projectId,
          workflowId,
          runId,
          requestId,
          input,
          idempotencyKey: "start",
        }),
      );
      await Effect.gen(function* () {
        yield* runInterpreterMigrations();
        yield* runWorkflowCompositionMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runOrgPolicyMigrations();
        yield* runFleetMigrations();
        yield* runSchedulerMigrations();
        yield* runFactoryPluginMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE projects(id TEXT PRIMARY KEY,workspace_root TEXT NOT NULL)`;
        yield* sql`INSERT INTO projects VALUES(${projectId},${repoPath})`;
        yield* (yield* Ledger.ExecutionLedgerStore).createCorrelation({
          correlationId,
          projectId,
          requestId,
          interpretedRunId: runId,
          pmActorId: actorId,
          workflowId,
          workflowVersion: 1,
          workflowDigest: published.canonicalSha256,
          repoPath,
          baseBranch: "main",
          worktreeRoot,
          status: "running",
        });
        yield* (yield* PluginHostPort).registerPlugin(builderModelManifest);
        yield* save("removed");
        expect(yield* Effect.flip(start)).toBeInstanceOf(Dispatch.DispatchHold);
        expect(turns).toEqual([]);
        expect(yield* sql`SELECT dispatch_id FROM factory_dispatch_outbox`).toEqual([]);
        yield* save(first);
        const interrupted = yield* Effect.exit(start);
        if (Exit.isSuccess(interrupted)) throw new Error("Expected interruption");
        expect(Cause.squash(interrupted.cause)).toBe(stopped);
        expect(turns).toEqual([first]);
        if (!first) {
          const [row] = yield* sql<{
            tariff_json: string;
          }>`SELECT tariff_json FROM factory_dispatch_outbox`;
          expect(row?.tariff_json).not.toContain("effort");
        }
      }).pipe(Effect.provide(services()), Effect.runPromise);
      await Effect.gen(function* () {
        if (first !== second && !remoteReview) yield* save("low");
        expect((yield* start).status).toBe("completed");
        expect(turns).toEqual([first, second]);
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql`SELECT effort_level FROM factory_run_outcomes`).toEqual([
          { effort_level: first === second ? first : null },
        ]);
        const saved = Option.getOrThrow(
          yield* (yield* Ledger.ExecutionLedgerStore).getCorrelationById(correlationId),
        );
        yield* (yield* Worktrees.WorktreeSessionCoordinator).cleanupSession({
          repoPath,
          worktreeRoot,
          workspacePath: saved.workspacePath!,
        });
      }).pipe(Effect.provide(services()), Effect.runPromise);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);

const url = HostProcess.Environment.defaultValue().FACTORY_TEST_POSTGRES_URL;
// The Codex worker currently supports only POSIX process groups.
it.skipIf(platform === "win32")(
  "syncs a missing builder revision and applies one candidate under a fresh lease after restart",
  () => journey(),
);

it.skipIf(platform === "win32")(
  "chooses a signed-in builder after startup and keeps its dispatched turn across restart",
  () => journey(undefined, true),
);

it
  .skipIf(platform === "win32")
  .each(["offline before pickup", "offline after pickup", "switched", "fixed by setting"] as const)(
  "never repeats or charges a turn the chosen builder did not finish (%s)",
  (ending) => journey(undefined, true, ending),
);

it.skipIf(platform === "win32" || !url).each([[false], [true], [true, "switched"]] as const)(
  "recovers a PostgreSQL builder job with a separate SQLite ledger and exactly one debit (saved choice %s)",
  async (selected, ending?: "switched") => {
    if (!url) return;
    const schema = "factory_builder_" + NodeCrypto.randomBytes(16).toString("hex");
    const layer = PgClient.layer({
      url: Redacted.make(url),
      startupParameters: { search_path: schema },
    });
    await Effect.gen(function* () {
      const postgres = yield* SqlClient.SqlClient;
      yield* Effect.acquireRelease(postgres`CREATE SCHEMA ${postgres(schema)}`, () =>
        postgres`DROP SCHEMA ${postgres(schema)} CASCADE`.pipe(Effect.orDie),
      );
      yield* Effect.promise(() => journey(postgres, selected, ending));
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise);
  },
);
