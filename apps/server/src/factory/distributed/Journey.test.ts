// oxlint-disable effecttsgo/node-builtin-import -- Real OS processes, disposable Git repository and a file-backed coordinator.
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
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { afterEach, expect, it, vi, beforeEach } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  TrustedActionId,
  WorkflowDefId,
  WorkflowNodeId,
  type WorkflowTrustedActionNode,
} from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { layerFactoryDistributedWorkerRoutes } from "../../http.ts";
import { runAuthoringMigrations } from "../authoring/registry/AuthoringMigrations.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import { runSchedulerMigrations } from "../fleet/scheduler/SchedulerMigrations.ts";
import * as JobStore from "./JobStore.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import { reviewMigration } from "./ReviewMigration.ts";
import { distributedMigration } from "./Migration.ts";
import { makeRemoteCheckHandler } from "./RemoteCheck.ts";

// These tests are about other gates; builds are on for every project here.
beforeEach(() => {
  vi.stubEnv("T3CODE_FACTORY", "1");
  vi.stubEnv("T3CODE_FACTORY_EXECUTION_ENABLED", "1");
});
afterEach(() => void vi.unstubAllEnvs());

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const sha256 = (text: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex");
const workerScript = NodeURL.fileURLToPath(
  new URL("../../../../../scripts/factory/distributed/worker.mjs", import.meta.url),
);
const platform = HostProcess.Platform.defaultValue();
const os = platform === "win32" ? "windows" : platform === "darwin" ? "macos" : "linux";
const projectId = ProjectId.make("demo");
const workerId = WorkerId.make("journey-runner");

async function prepare(root: string) {
  const repository = NodePath.join(root, "repository");
  const executable = NodePath.join(root, "check");
  const manifest = NodePath.join(root, "actions.json");
  const scratch = NodePath.join(root, "scratch");
  await NodeFSP.mkdir(scratch);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    TMPDIR: scratch,
    TEMP: scratch,
    TMP: scratch,
    SystemRoot: process.env.SystemRoot,
    ProgramFiles: process.env.ProgramFiles,
  };
  await NodeFSP.mkdir(repository);
  const git = (...args: string[]) => exec("git", args, { cwd: repository, env });
  const commit = async (value: string) => {
    await NodeFSP.writeFile(NodePath.join(repository, "marker"), value);
    await git("add", "marker");
    await git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      value,
    );
  };
  await git("init", "-q");
  const script = `#!/bin/sh
set -eu
test -z "\${FACTORY_WORKER_TOKEN-}"
test "$(cat marker)" = pinned
printf 'pinned:%s\\n' "$(git rev-parse HEAD)"
`;
  // Windows workers take native executables. Compare raw output against the same local utility.
  const hostname = NodePath.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "hostname.exe",
  );
  const check = os === "windows" ? await NodeFSP.readFile(hostname) : script;
  await NodeFSP.writeFile(executable, check, { mode: 0o700 });
  await NodeFSP.copyFile(executable, NodePath.join(repository, "check"));
  await git("add", "check");
  await commit("pinned");
  const revision = (await git("rev-parse", "HEAD")).stdout.trim();
  await commit("later");
  const workspacePath = NodePath.join(root, "workspace");
  await git("clone", "--no-local", "--no-checkout", repository, workspacePath);
  await git("-C", workspacePath, "checkout", "--detach", revision);

  const expected =
    os === "windows"
      ? (await exec(hostname, [], { env, encoding: "buffer" })).stdout
      : `pinned:${revision}\n`;
  const action = {
    actionId: TrustedActionId.make("check"),
    version: 1,
    contentSha256: Sha256Hex.make(sha256(check)),
  };
  await NodeFSP.writeFile(
    manifest,
    JSON.stringify({ actions: [{ ...action, projectId, executable, repository }] }),
  );
  const pin = { ...action, projectId, capability: "node.build" };
  const config = ConfigProvider.fromUnknown({
    T3CODE_FACTORY: "1",
    T3CODE_FACTORY_EXECUTION_ENABLED: "1",
    T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify([pin]),
    T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ [projectId]: workspacePath }),
  });
  const node: WorkflowTrustedActionNode = {
    nodeId: WorkflowNodeId.make("step-a"),
    kind: "trusted_action",
    label: "Check",
    trustedAction: { ...action, displayLabel: "Check", editable: false },
    budget: { maxTurns: 1, maxDurationMs: 60_000, maxCostUsd: 0 },
  };
  const runId = FactoryRunId.make("run-a");
  const workspace = { workspacePath, requestId: "request-a", baseSha: revision };
  const run = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const handler = makeRemoteCheckHandler({
      sql,
      stateSql: sql,
      local: () => Effect.die("Unexpected local execution"),
      resolveWorkspace: (run, project) =>
        Effect.succeed(run === runId && project === projectId ? workspace : null),
    });
    return yield* handler({
      runId,
      node,
      input: null,
      outputs: {},
      descriptor: {
        ...action,
        scriptRelPath: "check",
        displayLabel: "Check",
        description: "",
        registeredAtMs: 0,
      },
      definition: {
        schemaVersion: 1,
        workflowId: WorkflowDefId.make("journey"),
        version: 1,
        projectId,
        entryNodeId: node.nodeId,
        pinnedTemplates: {},
        nodes: [node],
        edges: [],
        layout: {},
      },
    });
  }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config));
  const spec = {
    ...pin,
    requestId: workspace.requestId,
    runId,
    stepId: node.nodeId,
    revision,
    timeoutMs: 60_000,
  };
  const checkout = await NodeFSP.realpath(workspacePath);
  return { run, spec, manifest, env, scratch, expected, checkout };
}

function coordinator(filename: string) {
  const sqlite = NodeSqliteClient.layer({ filename });
  return WorkerRegistry.layerWith({ signingSecret: "journey-signing-secret" }).pipe(
    Layer.provideMerge(sqlite),
  );
}

const listen = (run: Awaited<ReturnType<typeof prepare>>["run"]) =>
  Effect.gen(function* () {
    // Once the durable row is visible, raceFirst interrupts and joins the waiting handler.
    // The test-only endpoint lets a separate client trigger this one fixed workflow step.
    const queued = Effect.yieldNow.pipe(
      Effect.andThen(JobStore.list(projectId)),
      Effect.repeat({ until: (jobs) => jobs[0]?.state === "queued" }),
      Effect.timeout("3 seconds"),
    );
    const submit = HttpRouter.add(
      "POST",
      "/fixture/submit",
      Effect.raceFirst(
        queued,
        run.pipe(Effect.andThen(Effect.die("Workflow finished before a worker connected"))),
      ).pipe(Effect.as(HttpServerResponse.empty({ status: 202 })), Effect.orDie),
    );
    const server = yield* Layer.build(
      HttpRouter.serve(Layer.merge(submit, layerFactoryDistributedWorkerRoutes), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
    );
    const address = Context.get(server, HttpServer.HttpServer).address;
    if (address._tag !== "InetAddressV4") throw new Error("Expected a loopback TCP listener");
    return `http://127.0.0.1:${address.port}`;
  });

it("replays the pinned workflow check after the submitter exits and the coordinator restarts", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "distributed-journey-"));
  try {
    const { run, spec, env, manifest, scratch, expected, checkout } = await prepare(root);
    const filename = NodePath.join(root, "coordinator.db");
    const { token, job } = await Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runSchedulerMigrations();
      yield* distributedMigration;
      yield* reviewMigration;
      yield* distributedEventsMigration;
      yield* runAuthoringMigrations();
      yield* (yield* SqlClient.SqlClient)`
        INSERT INTO factory_trusted_actions (
          action_id, content_sha256, version, script_rel_path, display_label, description,
          registered_at_ms, workspace_dir
        ) VALUES (${spec.actionId}, ${spec.contentSha256}, ${spec.version}, 'check', 'Check', '', 1, ${checkout})`;
      const registry = yield* WorkerRegistryPort;
      const enrolled = yield* registry.enroll({
        workerId,
        hostName: "runner.local",
        os,
        labels: { dispatch: "distributed" },
        allowedProjectIds: [projectId],
        capabilities: [`os.${os}`, "node.build"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      });
      const origin = yield* listen(run);
      yield* Effect.promise(() =>
        exec(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            'const response = await fetch(process.argv[1], {method:"POST"}); if (response.status !== 202) process.exitCode = 1',
            origin + "/fixture/submit",
          ],
          { env, cwd: root },
        ),
      );
      const jobs = yield* JobStore.list(projectId);
      expect(jobs).toMatchObject([{ state: "queued", job: spec }]);
      const [queued] = jobs;
      if (!queued) throw new Error("Missing durable job");
      return { token: enrolled.enrollmentToken, job: queued.job };
    }).pipe(Effect.provide(coordinator(filename)), Effect.scoped, Effect.runPromise);

    // Both the original listener and its database connection have been released.
    await Effect.gen(function* () {
      expect(yield* JobStore.status(job.jobId)).toMatchObject({
        job,
        state: "queued",
        workerId: null,
      });
      const origin = yield* listen(run);
      yield* Effect.promise(() =>
        exec(process.execPath, [workerScript, "--once"], {
          cwd: root,
          env: {
            ...env,
            FACTORY_COORDINATOR_URL: origin,
            FACTORY_WORKER_ID: workerId,
            FACTORY_WORKER_TOKEN: token,
            FACTORY_WORKER_MANIFEST: manifest,
          },
        }),
      );
    }).pipe(Effect.provide(coordinator(filename)), Effect.scoped, Effect.runPromise);

    expect(
      (await NodeFSP.readdir(scratch)).filter((name) => name.startsWith("factory-check-")),
    ).toEqual([]);
    await Effect.gen(function* () {
      const result = yield* JobStore.status(job.jobId);
      expect(result).toMatchObject({
        job,
        workerId,
        state: "passed",
        receipt: { ok: true, exitCode: 0, outputSha256: sha256(expected) },
      });
      const replay = yield* run.pipe(Effect.timeout("3 seconds"));
      expect(replay.output).toEqual({
        actionId: job.actionId,
        version: job.version,
        exitCode: 0,
        jobId: job.jobId,
        revision: job.revision,
        workerId,
        outputSha256: sha256(expected),
      });
      expect(yield* JobStore.list(projectId)).toEqual([result]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })), Effect.runPromise);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
