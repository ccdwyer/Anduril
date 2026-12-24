// oxlint-disable effecttsgo/node-builtin-import -- Disposable Git checkout, pinned fixture executable and standalone worker process.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { afterEach, expect, it, vi, beforeEach } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ConfigProvider from "effect/ConfigProvider";

import { layerFactoryDistributedWorkerRoutes } from "../../http.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import * as Ledger from "../execution/ExecutionLedgerStore.ts";
import { runExecutionLedgerMigrations } from "../execution/testkit/LedgerMigrations.ts";
import * as Dispatch from "../execution/ProviderMeteredDispatcher.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import { runSchedulerMigrations } from "../fleet/scheduler/SchedulerMigrations.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as Jobs from "./JobStore.ts";
import { distributedMigration } from "./Migration.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import { reviewMigration } from "./ReviewMigration.ts";
import { makeLiveAgentTurnTransportLayer } from "../execution/ExecutionRuntime.ts";
import { type ReviewRoute } from "./ReviewTransport.ts";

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
const projectId = ProjectId.make("review-demo");
const workerId = WorkerId.make("review-runner");
const model = "gpt-5.3-codex";
const prompt = "Private review instructions";
const text = "Private review result";
const stopped = new Error("Fixture stopped after durable acceptance");
const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

// A fixture executable keeps this exercise offline, including when the developer is signed in.
const fakeCodex = `#!/bin/sh
set -eu
test -z "\${FACTORY_WORKER_TOKEN-}"
test -z "\${OPENAI_API_KEY-}"
test "$(cat "$CODEX_HOME/marker")" = disposable
test "$(cat marker)" = pinned
test "$(cat)" = "${prompt}"
printf '%s\\n' '{"type":"thread.started","thread_id":"fixture"}' \\
  '{"type":"turn.started"}' \\
  '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"${text}"}}' \\
  '{"type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":20,"output_tokens":31}}'
`;

async function fixture(root: string) {
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, GIT_CONFIG_NOSYSTEM: "1" };
  const repository = NodePath.join(root, "repo");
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
          actionId: "review.codex",
          version: 1,
          contentSha256,
          executable,
          repository,
          model,
          codexHome,
        },
      ],
    }),
  );
  await NodeFSP.mkdir(repository);
  const git = (...args: string[]) => exec("git", args, { cwd: repository, env, timeout: 5000 });
  const commit = async (marker: string) => {
    await NodeFSP.writeFile(NodePath.join(repository, "marker"), marker);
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
  await git("init", "-q", "--template=");
  await commit("pinned");
  const revision = (await git("rev-parse", "HEAD")).stdout.trim();
  const workspacePath = NodePath.join(root, "workspace");
  await git("clone", "-q", "--no-local", repository, workspacePath);
  await commit("newer");
  const route = { projectId, workerId, model, contentSha256, capability: "node.build" };
  const input = {
    projectId,
    requestId: FactoryRequestId.make("review-request"),
    correlationId: "review-run",
    nodeId: "node",
    stepId: "step",
    attemptId: "attempt",
    role: "reviewer",
    providerFamily: "codex" as const,
    model,
    prompt,
    workspacePath,
    timeoutMs: 60000,
    extraTariffs: [
      {
        providerFamily: "codex" as const,
        modelPrefix: model,
        inputUsdPer1M: 2,
        cachedInputUsdPer1M: 0.5,
        outputUsdPer1M: 8,
        fallbackTurnEstimateUsd: 0.06,
      },
    ],
  };
  return { env, manifest, route, input, revision };
}

function coordinator(filename: string, route?: ReviewRoute) {
  const db = NodeSqliteClient.layer({ filename });
  const registry = WorkerRegistry.layerWith({ signingSecret: "fixture-signing-key" }).pipe(
    Layer.provide(db),
  );
  const ledger = Ledger.layerWith({ checkBuilds: false }).pipe(Layer.provide(db));
  const outcomes = RunOutcomeLedger.layer.pipe(Layer.provide(db));
  const budget = BudgetTracker.layer.pipe(Layer.provide(Layer.merge(db, outcomes)));
  const live = makeLiveAgentTurnTransportLayer().pipe(
    Layer.provide(
      Layer.merge(
        db,
        Layer.succeed(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: {
              T3CODE_FACTORY: "1",
              T3CODE_FACTORY_EXECUTION_ENABLED: "1",
              T3CODE_FACTORY_REMOTE_REVIEWS: JSON.stringify(route ? [route] : []),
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
  const dispatcher = Dispatch.layer.pipe(Layer.provide(Layer.mergeAll(ledger, budget, transport)));
  return Layer.mergeAll(db, registry, ledger, budget, dispatcher);
}

// The Codex worker currently supports only POSIX process groups.
it.skipIf(platform === "win32")(
  "recovers a metered remote review after restart without a second turn or a second debit",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "review-journey-"));
    try {
      const { env, manifest, route, input, revision } = await fixture(root);
      const filename = NodePath.join(root, "coordinator.db");
      const token = await Effect.gen(function* () {
        yield* runExecutionLedgerMigrations();
        yield* runOrgPolicyMigrations();
        yield* runFleetMigrations();
        yield* runSchedulerMigrations();
        yield* distributedMigration;
        yield* reviewMigration;
        yield* distributedEventsMigration;
        const budget = yield* BudgetEnforcementPort;
        yield* budget.setBudgetCap({
          scopeKind: "project",
          scopeId: projectId,
          projectId,
          cap: { maxCostUsd: 1 },
        });
        const registry = yield* WorkerRegistryPort;
        const os = platform === "darwin" ? "macos" : "linux";
        const enrolled = yield* registry.enroll({
          workerId,
          hostName: "review.local",
          os,
          labels: { dispatch: "distributed" },
          allowedProjectIds: [projectId],
          capabilities: [`os.${os}`, "node.build"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        const dispatcher = yield* Dispatch.ProviderMeteredDispatcher;
        const ledger = yield* Ledger.ExecutionLedgerStore;
        const interrupted = yield* Effect.exit(dispatcher.dispatchStep(input));
        if (Exit.isSuccess(interrupted)) throw new Error("Review finished before worker connected");
        expect(Cause.squash(interrupted.cause)).toBe(stopped);
        expect(yield* ledger.listRecoverableDispatches()).toMatchObject([{ status: "dispatched" }]);
        const jobs = yield* Jobs.list(projectId);
        expect(jobs).toMatchObject([
          { state: "queued", job: { revision, actionId: "review.codex" } },
        ]);
        expect(JSON.stringify(jobs)).not.toContain(prompt);
        return enrolled.enrollmentToken;
      }).pipe(Effect.provide(coordinator(filename, route)), Effect.runPromise);

      // Replay must route through the durable receipt even if the operator removed this route.
      await Effect.gen(function* () {
        const server = yield* Layer.build(
          HttpRouter.serve(layerFactoryDistributedWorkerRoutes, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
        );
        const address = Context.get(server, HttpServer.HttpServer).address;
        if (address._tag !== "InetAddressV4") throw new Error("Expected loopback listener");
        yield* Effect.promise(() =>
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
          }),
        );
        const jobs = yield* Jobs.list(projectId);
        expect(jobs).toMatchObject([
          { state: "passed", workerId, receipt: { outputSha256: hash(text) } },
        ]);
        expect(JSON.stringify(jobs)).not.toContain(text);
        expect(JSON.stringify(jobs)).not.toContain(prompt);
        const dispatcher = yield* Dispatch.ProviderMeteredDispatcher;
        const budget = yield* BudgetEnforcementPort;
        const first = yield* dispatcher.dispatchStep(input);
        // 100 new input tokens, 20 cached and 31 output tokens at the fixture tariff.
        expect(first).toMatchObject({ text, turnsUsed: 1, costUsd: 0.000458 });
        expect(yield* dispatcher.dispatchStep(input)).toEqual(first);
        expect((yield* budget.getBudgetUsage(input)).projectBudget).toMatchObject({
          spentTurns: 1,
          spentCostUsd: first.costUsd,
        });
        expect(yield* Jobs.list(projectId)).toEqual(jobs);
      }).pipe(Effect.provide(coordinator(filename)), Effect.scoped, Effect.runPromise);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);
