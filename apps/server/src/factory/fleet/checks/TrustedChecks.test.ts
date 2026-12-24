// oxlint-disable effecttsgo/node-builtin-import -- Disposable Git checkout for the registered script.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeURL from "node:url";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import { layerFactoryDistributedWorkerRoutes } from "../../../http.ts";
import { describe, afterEach, assert, beforeEach, it, vi } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TrustedActionId } from "@t3tools/contracts/factoryAuthoring";
import { builderRepairCommand, WorkerId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import * as AuditLogStore from "../../ops/audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../../ops/audit/ComplianceMigrations.ts";
import type { C1RpcSession } from "../FleetGateways.ts";
import { runAuthoringMigrations } from "../../authoring/registry/AuthoringMigrations.ts";
import * as TrustedActionRegistry from "../../authoring/registry/TrustedActionRegistry.ts";
import { WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";
import { TrustedActionRegistryPort } from "../../authoring/registry/TrustedActionRegistryPort.ts";
import * as JobStore from "../../distributed/JobStore.ts";
import { distributedMigration } from "../../distributed/Migration.ts";
import { reviewMigration } from "../../distributed/ReviewMigration.ts";
import { checkSetup } from "../../distributed/RemoteCheck.ts";
import { handleWorkerJob } from "../../distributed/WorkerHttp.ts";
import * as LeaseStore from "../leases/LeaseStore.ts";
import * as CheckRoutes from "./CheckRoutes.ts";
import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import { runFleetMigrations } from "../registry/FleetMigrations.ts";
import * as FleetRegistryRpc from "../registry/FleetRegistryRpc.ts";
import * as WorkerRegistry from "../registry/WorkerRegistry.ts";
import { runSchedulerMigrations } from "../scheduler/SchedulerMigrations.ts";
import * as ProjectRoleStore from "../../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";

// These tests are about other gates; builds are on for every project here.
beforeEach(() => void vi.stubEnv("T3CODE_FACTORY_EXECUTION_ENABLED", "1"));
afterEach(() => void vi.unstubAllEnvs());

const makeLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const registry = WorkerRegistry.layerWith({ signingSecret: "checks-test-secret" }).pipe(
    Layer.provide(sqlite),
  );
  const leases = LeaseStore.layer.pipe(Layer.provide(Layer.mergeAll(sqlite, registry)));
  const roles = ProjectRoleStore.layer.pipe(Layer.provide(sqlite));
  const identity = ProjectRoleStore.steeringIdentityLayer.pipe(Layer.provide(roles));
  // Production verifies against the server's working directory, never the project checkout.
  const trusted = TrustedActionRegistry.layerWith({ workspaceDir: NodeOS.tmpdir() }).pipe(
    Layer.provide(sqlite),
  );
  const audit = AuditLogStore.layer.pipe(Layer.provide(sqlite));
  const rpc = FleetRegistryRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(registry, leases, identity, roles, audit)),
  );
  return Layer.mergeAll(sqlite, registry, leases, roles, identity, trusted, audit, rpc);
};

const checkout = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-checks-"));
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
    });
  git("init", "-q", "--template=");
  const script = "#!/bin/sh\necho ok\n";
  NodeFS.mkdirSync(NodePath.join(root, "checks"));
  NodeFS.writeFileSync(NodePath.join(root, "checks", "verify"), script, { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(root, "notes"), "plain", { mode: 0o644 });
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  const contentSha256 = NodeCrypto.createHash("sha256").update(script).digest("hex");
  return { root, contentSha256, git };
};

it.effect(
  "registers a committed check for the server owner only and withdraws it on removal",
  () => {
    const repo = checkout();
    const previousPath = process.env.PATH;
    const projectId = ProjectId.make("alpha");
    const route = {
      projectId,
      actionId: "verify",
      version: 1,
      contentSha256: repo.contentSha256,
      capability: "node.build",
      syncFromCoordinator: true,
    };
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runRolesMigrations();
      yield* runAuthoringMigrations();
      yield* runSchedulerMigrations();
      yield* runComplianceMigrations();
      yield* distributedMigration;
      yield* reviewMigration;
      const roles = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
      const register = (session: C1RpcSession, change = {}) =>
        rpc.registerCheck(
          { projectId, actionId: "verify", version: 1, scriptRelPath: "checks/verify", ...change },
          session,
        );
      const session = (subject: string): C1RpcSession => ({
        subject,
        scopes: [AuthOrchestrationOperateScope],
      });
      const admin = session("admin");
      const owner = session("owner");
      const operator = session("operator");
      // The registry is server-wide, so a project owner could change what another project's workers run.
      yield* roles.registerPrincipal({
        actorId: SteeringAuthorId.make("admin"),
        subject: "admin",
        displayName: "admin",
        globalOperator: true,
      });
      for (const [subject, role] of [
        ["owner", "owner"],
        ["operator", "operator"],
      ] as const) {
        const actorId = SteeringAuthorId.make(subject);
        yield* roles.registerPrincipal({ actorId, subject, displayName: subject });
        yield* roles.setRole({ projectId, actorId, role });
      }

      for (const caller of [
        owner,
        operator,
        { subject: MCP_CLIENT_SUBJECT, scopes: [AuthOrchestrationOperateScope] },
        { ...admin, scopes: [] },
      ]) {
        assert.isTrue(yield* Effect.isFailure(register(caller)));
        assert.equal(
          (yield* Effect.flip(rpc.setBuilder({ projectId, workerId: null }, caller))).reason,
          "not_permitted",
        );
      }
      // Sending a project's files to another computer also takes an owner of that project.
      const refusal = (caller: C1RpcSession) =>
        Effect.map(
          Effect.flip(rpc.setBuilder({ projectId, workerId: null }, caller)),
          (e) => e.message,
        );
      assert.equal(yield* refusal(owner), "Ask the server owner to choose this.");
      assert.equal(
        yield* refusal(admin),
        "Only an owner of this project can send its files to another computer. Ask one to add you.",
      );
      assert.isUndefined((yield* rpc.listWorkers({ projectId }, admin)).builder);
      yield* roles.setRole({ projectId, actorId: SteeringAuthorId.make("admin"), role: "owner" });
      assert.deepStrictEqual((yield* rpc.listWorkers({ projectId }, admin)).builder, {
        choices: [],
        fixed: false,
        selected: null,
        setupModel: "test-model",
      });
      assert.isUndefined((yield* rpc.listWorkers({ projectId }, owner)).builder);
      // Registration and discovery use installed Git even with no shell tools on PATH.
      vi.stubEnv("PATH", repo.root);
      const wrong = yield* Effect.flip(register(admin, { contentSha256: "a".repeat(64) }));
      assert.include(wrong.message, repo.contentSha256);
      assert.include(
        (yield* Effect.flip(register(admin, { scriptRelPath: "notes" }))).message,
        "executable",
      );
      NodeFS.appendFileSync(NodePath.join(repo.root, "checks", "verify"), "echo changed\n");
      assert.include((yield* Effect.flip(register(admin))).message, "Commit");
      NodeFS.writeFileSync(NodePath.join(repo.root, "checks", "verify"), "#!/bin/sh\necho ok\n");

      // The owner picks from committed executables instead of typing a path.
      assert.deepStrictEqual(yield* rpc.listCheckScripts({ projectId }, admin), {
        scripts: ["checks/verify"],
      });
      assert.isTrue(yield* Effect.isFailure(rpc.listCheckScripts({ projectId }, owner)));
      const registered = yield* register(admin, { contentSha256: repo.contentSha256 });
      vi.stubEnv("PATH", previousPath);
      assert.deepStrictEqual(registered, {
        actionId: "verify",
        version: 1,
        contentSha256: repo.contentSha256,
        scriptRelPath: "checks/verify",
      });
      assert.deepStrictEqual(yield* checkSetup(projectId), { capabilities: ["node.build"] });
      // Execution re-verifies the checkout it was registered from, not the server's working directory.
      const trusted = yield* TrustedActionRegistryPort;
      const resolved = yield* trusted.resolveVerified(
        TrustedActionId.make("verify"),
        repo.contentSha256,
      );
      assert.strictEqual(resolved.scriptRelPath, "checks/verify");
      NodeFS.appendFileSync(NodePath.join(repo.root, "checks", "verify"), "echo tampered\n");
      assert.isTrue(
        yield* Effect.isFailure(
          trusted.resolveVerified(TrustedActionId.make("verify"), repo.contentSha256),
        ),
      );
      NodeFS.writeFileSync(NodePath.join(repo.root, "checks", "verify"), "#!/bin/sh\necho ok\n");

      const workerId = WorkerId.make("mac-runner");
      const { enrollmentToken } = yield* (yield* WorkerRegistryPort).enroll({
        workerId,
        hostName: "mac",
        os: "macos",
        labels: { dispatch: "distributed" },
        allowedProjectIds: [projectId],
        capabilities: ["os.macos", "node.build"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      });
      const call = (operation: "manifest" | "script" | "pull", body: unknown, proof?: string) =>
        handleWorkerJob(
          HttpServerRequest.fromWeb(
            new Request("http://localhost/jobs/" + operation, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: "Bearer " + enrollmentToken,
                ...(proof ? { "x-factory-builder": proof } : {}),
              },
              body: JSON.stringify(body),
            }),
          ),
          workerId,
          operation,
        ).pipe(
          Effect.flatMap((response) =>
            Effect.promise(async () => ({
              status: response.status,
              body:
                response.status === 200 ? await HttpServerResponse.toWeb(response).json() : null,
            })),
          ),
        );
      const pin = {
        projectId,
        actionId: "verify",
        version: 1,
        contentSha256: repo.contentSha256,
      };
      const select = rpc.setBuilder({ projectId, workerId }, admin);
      const options = rpc.listWorkers({ projectId }, admin).pipe(Effect.map((r) => r.builder));
      const offer = { actions: [{ ...pin, actionId: "build.codex", model: "test-model" }] };
      yield* call("pull", offer, "login");
      assert.equal((yield* options)?.choices[0]?.status, "login");
      assert.isTrue(yield* Effect.isFailure(select));
      yield* call("pull", offer, "snapshot");
      assert.deepStrictEqual(yield* select, { workerId });
      assert.equal((yield* options)?.selected?.workerId, workerId);
      assert.isUndefined((yield* rpc.listWorkers({ projectId }, owner)).builder);
      const queueDown = vi.spyOn(JobStore, "queued").mockReturnValueOnce(Effect.never);
      try {
        const result = yield* options.pipe(Effect.forkChild);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* Fiber.join(result))?.selected?.workerId, workerId);
      } finally {
        queueDown.mockRestore();
      }

      yield* call("pull", offer, "local");
      assert.isTrue((yield* options)?.selected?.needsConfirmation);
      yield* call("pull", offer, "snapshot");
      assert.isUndefined((yield* options)?.selected?.needsConfirmation);
      for (const variable of [
        "T3CODE_FACTORY_REMOTE_BUILDERS",
        "T3CODE_FACTORY_MEMBER_PROVIDERS",
        "T3CODE_FACTORY_REMOTE_REVIEWS",
      ]) {
        const setting = Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
            T3CODE_FACTORY_DEFAULT_MODEL: "test-model",
            T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: repo.root }),
            [variable]: variable.endsWith("REVIEWS")
              ? JSON.stringify([
                  {
                    projectId,
                    workerId,
                    model: "test-model",
                    contentSha256: pin.contentSha256,
                    capability: "node.build",
                  },
                ])
              : "[]",
          }),
        );
        assert.isTrue(yield* Effect.isFailure(select.pipe(setting)));
        if (variable.endsWith("BUILDERS")) assert.isTrue((yield* options.pipe(setting))?.fixed);
      }
      yield* rpc.setBuilder({ projectId, workerId: null }, admin);
      const job = (jobId: string, project = projectId) =>
        JobStore.enqueue({
          ...pin,
          projectId: project,
          jobId,
          requestId: "request-" + jobId,
          runId: "run",
          stepId: jobId,
          revision: "b".repeat(40),
          capability: "node.build",
          timeoutMs: 60_000,
        });

      assert.deepStrictEqual((yield* call("manifest", { projectId })).body, {
        checks: [{ ...pin, scriptRelPath: "checks/verify", syncFromCoordinator: true }],
      });
      // A worker with no checkout installs the registered bytes, even after the file changes on disk.
      NodeFS.appendFileSync(NodePath.join(repo.root, "checks", "verify"), "echo later\n");
      assert.deepStrictEqual((yield* call("script", pin)).body, {
        script: Buffer.from("#!/bin/sh\necho ok\n").toString("base64"),
      });
      NodeFS.writeFileSync(NodePath.join(repo.root, "checks", "verify"), "#!/bin/sh\necho ok\n");
      for (const other of [{ version: 2 }, { contentSha256: "d".repeat(64) }])
        assert.strictEqual((yield* call("script", { ...pin, ...other })).status, 404);
      assert.strictEqual(
        (yield* call("script", { ...pin, projectId: ProjectId.make("beta") })).status,
        403,
      );
      const { token: shortLived } = yield* (yield* WorkerRegistryPort).issueShortLivedCredential({
        workerId,
        projectId,
      });
      for (const authorization of [undefined, "Bearer " + shortLived]) {
        const refused = yield* handleWorkerJob(
          HttpServerRequest.fromWeb(
            new Request("http://localhost/jobs/script", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(authorization ? { authorization } : {}),
              },
              body: JSON.stringify(pin),
            }),
          ),
          workerId,
          "script",
        );
        assert.oneOf(refused.status, [401, 403]);
      }
      // Once the commit moves on, only a regular file in the checkout can supply the registered bytes.
      const verify = NodePath.join(repo.root, "checks", "verify");
      NodeFS.writeFileSync(verify, "#!/bin/sh\necho newer\n");
      repo.git(
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.invalid",
        "commit",
        "-qam",
        "newer",
      );
      const outside = NodePath.join(NodeFS.mkdtempSync(repo.root + "-outside-"), "verify");
      NodeFS.writeFileSync(outside, "#!/bin/sh\necho ok\n");
      NodeFS.rmSync(verify);
      NodeFS.symlinkSync(outside, verify);
      assert.strictEqual((yield* call("script", pin)).status, 404);
      NodeFS.rmSync(verify);
      NodeChildProcess.execFileSync("mkfifo", [verify]);
      assert.strictEqual((yield* call("script", pin)).status, 404);
      NodeFS.rmSync(NodePath.dirname(outside), { recursive: true, force: true });
      NodeFS.rmSync(verify);
      repo.git("reset", "-q", "--hard", "HEAD~1");
      yield* job("first");
      const claimed = yield* call("pull", { actions: [pin] });
      assert.strictEqual(claimed.status, 200);
      assert.strictEqual((claimed.body as { job: { jobId: string } }).job.jobId, "first");

      yield* job("second");
      yield* job("other-project", ProjectId.make("beta"));
      const remove = (session: C1RpcSession) =>
        rpc.removeCheck(
          { projectId, actionId: "verify", contentSha256: repo.contentSha256 },
          session,
        );
      for (const caller of [owner, operator])
        assert.isTrue(yield* Effect.isFailure(remove(caller)));
      assert.strictEqual((yield* JobStore.status("other-project"))?.state, "queued");
      assert.deepStrictEqual(yield* remove(admin), { removed: true, cancelledJobs: 2 });
      assert.strictEqual((yield* JobStore.status("second"))?.state, "cancelled");
      assert.deepStrictEqual((yield* call("manifest", { projectId })).body, {
        checks: [],
        reason: "not_registered",
      });
      // A row from before checkouts were recorded still verifies under the server's directory.
      yield* (yield* SqlClient.SqlClient)`
        INSERT INTO factory_trusted_actions (
          action_id, content_sha256, version, script_rel_path, display_label, description,
          registered_at_ms
        ) VALUES ('verify', ${repo.contentSha256}, 1, 'checks/verify', 'verify', '', 1)`;
      assert.deepStrictEqual(yield* checkSetup(projectId), {
        capabilities: ["node.build"],
        reregister: [{ actionId: "verify", contentSha256: repo.contentSha256 }],
      });
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY: "1",
          T3CODE_FACTORY_EXECUTION_ENABLED: "1",
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: repo.root }),
          T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
          T3CODE_FACTORY_DEFAULT_MODEL: "test-model",
          T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify([route]),
        }),
      ),
      Effect.provide(makeLayer()),
      Effect.ensuring(
        Effect.sync(() => NodeFS.rmSync(repo.root, { recursive: true, force: true })),
      ),
    );
  },
);

it.effect("still offers an unregistered routed check once another one is registered", () => {
  const repo = checkout();
  const projectId = ProjectId.make("alpha");
  const route = (actionId: string) => ({
    projectId,
    actionId,
    version: 1,
    contentSha256: repo.contentSha256,
    capability: "node.build",
  });
  return Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runRolesMigrations();
    yield* runAuthoringMigrations();
    yield* runSchedulerMigrations();
    yield* distributedMigration;
    yield* reviewMigration;
    const roles = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
    yield* roles.registerPrincipal({
      actorId: SteeringAuthorId.make("admin"),
      subject: "admin",
      displayName: "admin",
      globalOperator: true,
    });
    yield* rpc.registerCheck(
      { projectId, actionId: "verify", version: 1, scriptRelPath: "checks/verify" },
      { subject: "admin", scopes: [AuthOrchestrationOperateScope] },
    );
    assert.deepStrictEqual(yield* checkSetup(projectId), {
      capabilities: ["node.build"],
      pending: [{ actionId: "lint", version: 1, contentSha256: repo.contentSha256 }],
    });
  }).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        T3CODE_FACTORY_EXECUTION_ENABLED: "1",
        T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: repo.root }),
        T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify([route("verify"), route("lint")]),
      }),
    ),
    Effect.provide(makeLayer()),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(repo.root, { recursive: true, force: true }))),
  );
});

it.effect(
  "lets the server owner route a registered check to added workers from the app, audited",
  () => {
    const repo = checkout();
    const projectId = ProjectId.make("alpha");
    const entityId = "check-route:alpha:verify";
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runRolesMigrations();
      yield* runAuthoringMigrations();
      yield* runSchedulerMigrations();
      yield* runComplianceMigrations();
      yield* distributedMigration;
      yield* reviewMigration;
      const roles = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
      yield* roles.registerPrincipal({
        actorId: SteeringAuthorId.make("admin"),
        subject: "admin",
        displayName: "admin",
        globalOperator: true,
      });
      yield* roles.registerPrincipal({
        actorId: SteeringAuthorId.make("owner"),
        subject: "owner",
        displayName: "owner",
      });
      yield* roles.setRole({ projectId, actorId: SteeringAuthorId.make("owner"), role: "owner" });
      const admin: C1RpcSession = { subject: "admin", scopes: [AuthOrchestrationOperateScope] };
      const setRoute = (
        route: { capability: string; syncFromCoordinator?: boolean } | null,
        session = admin,
        project = projectId,
      ) => rpc.setCheckRoute({ projectId: project, actionId: "verify", route }, session);

      assert.include(
        (yield* Effect.flip(setRoute({ capability: "node.build" }))).message,
        "Register the check",
      );
      assert.deepStrictEqual(yield* checkSetup(projectId), { reason: "no_routes" });
      // The first remote check is one submit: register the committed script and route it.
      const registered = yield* rpc.registerCheck(
        {
          projectId,
          actionId: "verify",
          scriptRelPath: "checks/verify",
          route: { capability: "node.build" },
        },
        admin,
      );
      assert.strictEqual(registered.version, 1);
      assert.deepStrictEqual(yield* checkSetup(projectId), { capabilities: ["node.build"] });
      const again = yield* rpc.registerCheck(
        { projectId, actionId: "verify", scriptRelPath: "checks/verify" },
        admin,
      );
      assert.strictEqual(again.version, 1);

      for (const caller of [
        { subject: "owner", scopes: [AuthOrchestrationOperateScope] },
        { subject: MCP_CLIENT_SUBJECT, scopes: [AuthOrchestrationOperateScope] },
        { ...admin, scopes: [] },
      ])
        assert.isTrue(yield* Effect.isFailure(setRoute({ capability: "os.macos" }, caller)));
      // A project that does not point at the registered checkout cannot run it.
      assert.include(
        (yield* Effect.flip(setRoute({ capability: "node.build" }, admin, ProjectId.make("beta"))))
          .message,
        "register it again",
      );

      assert.deepStrictEqual(
        yield* setRoute({ capability: "os.macos", syncFromCoordinator: true }),
        {
          route: {
            version: 1,
            contentSha256: repo.contentSha256,
            capability: "os.macos",
            syncFromCoordinator: true,
          },
          overriddenBySetting: false,
        },
      );
      assert.deepStrictEqual(yield* CheckRoutes.listRoutes(), [
        {
          projectId,
          actionId: "verify",
          version: 1,
          contentSha256: repo.contentSha256,
          capability: "os.macos",
          syncFromCoordinator: true,
        },
      ]);
      // The server setting wins for the same check, and the result says so for any client.
      const withSetting = (actionId: string) =>
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            T3CODE_FACTORY_EXECUTION_ENABLED: "1",
            T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: repo.root }),
            T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify([
              {
                projectId,
                actionId,
                version: 1,
                contentSha256: repo.contentSha256,
                capability: "lint",
              },
            ]),
          }),
        );
      const macos = { capability: "os.macos", syncFromCoordinator: true };
      assert.isTrue((yield* setRoute(macos).pipe(withSetting("verify"))).overriddenBySetting);
      assert.isFalse((yield* setRoute(macos).pipe(withSetting("other"))).overriddenBySetting);
      assert.deepStrictEqual(yield* setRoute(null), { route: null, overriddenBySetting: false });
      assert.deepStrictEqual(yield* checkSetup(projectId), { reason: "no_routes" });
      assert.deepStrictEqual(yield* setRoute(null), { route: null, overriddenBySetting: false });

      yield* setRoute({ capability: "node.build" });
      yield* rpc.removeCheck(
        { projectId, actionId: "verify", contentSha256: repo.contentSha256 },
        admin,
      );
      assert.deepStrictEqual(yield* CheckRoutes.listRoutes(), []);

      const audit = yield* (yield* AuditLogPort).query({ entityId });
      assert.deepStrictEqual(
        audit.map((entry) => [entry.actorId, entry.projectId, entry.category, entry.summary]),
        [
          "Check verify@1 runs on added workers with node.build.",
          "Check verify@1 runs on added workers with os.macos, from this server's snapshot.",
          "Check verify@1 runs on added workers with os.macos, from this server's snapshot.",
          "Check verify@1 runs on added workers with os.macos, from this server's snapshot.",
          "Check verify no longer runs on added workers.",
          "Check verify@1 runs on added workers with node.build.",
          "Check verify no longer runs on added workers.",
        ].map((summary) => ["admin", projectId, "command", summary]),
      );
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_EXECUTION_ENABLED: "1",
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: repo.root }),
        }),
      ),
      Effect.provide(makeLayer()),
      Effect.ensuring(
        Effect.sync(() => NodeFS.rmSync(repo.root, { recursive: true, force: true })),
      ),
    );
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("POSIX builder setup", () => {
  it.effect(
    "repairs a first builder over HTTP after its one-time code was consumed and expired",
    () => {
      const repo = checkout();
      const projectId = ProjectId.make("alpha");
      const workerId = WorkerId.make("workshop");
      const subject = "operator";
      const admin = { subject, scopes: [AuthOrchestrationOperateScope] };
      const executable = NodePath.join(repo.root, "codex");
      const signedIn = NodePath.join(repo.root, "signed-in");
      const fake = `#!/bin/sh
case "$*" in
  "login status") test -f "${signedIn}";;
  "login --device-auth") echo sign-in >> "${signedIn}";;
  *) exit 40;;
esac
`;
      const script = NodeURL.fileURLToPath(
        new URL("../../../../../../scripts/factory/distributed/worker.mjs", import.meta.url),
      );
      const exec = NodeUtil.promisify(NodeChildProcess.execFile);
      return Effect.gen(function* () {
        yield* runFleetMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runRolesMigrations();
        yield* runAuthoringMigrations();
        yield* runSchedulerMigrations();
        yield* runComplianceMigrations();
        yield* distributedMigration;
        yield* reviewMigration;
        const roles = yield* ProjectRoleStore.ProjectRoleStore;
        yield* roles.registerPrincipal({
          actorId: SteeringAuthorId.make(subject),
          subject,
          displayName: "Owner",
          globalOperator: true,
        });
        yield* roles.setRole({ projectId, actorId: SteeringAuthorId.make(subject), role: "owner" });
        const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
        const options = rpc.listWorkers({ projectId }, admin).pipe(Effect.map((r) => r.builder));
        const first = yield* options;
        assert.equal(first?.setupModel, "test-model");
        assert.deepEqual(first?.choices, []);
        const server = yield* Layer.build(
          HttpRouter.serve(layerFactoryDistributedWorkerRoutes, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
        );
        const address = Context.get(server, HttpServer.HttpServer).address;
        if (address._tag !== "InetAddressV4") throw new Error("Expected loopback");
        const origin = "http://127.0.0.1:" + address.port;
        const registry = yield* WorkerRegistryPort;
        const enrolled = yield* registry.enroll({
          workerId,
          hostName: "Workshop",
          os: "linux",
          allowedProjectIds: [projectId],
          labels: { dispatch: "distributed" },
          capabilities: ["os.linux", "node.build"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
          oneTimeSetup: true,
        });
        const code = enrolled.enrollmentToken;
        const payload = Buffer.from(JSON.stringify({ origin, projectId, workerId, code })).toString(
          "base64url",
        );
        const run = (file: string, args: string[], setup = false) =>
          Effect.promise(async () => {
            const result = await exec(file, args, {
              cwd: repo.root,
              timeout: 10000,
              env: {
                HOME: repo.root,
                TMPDIR: repo.root,
                PATH: repo.root + ":/usr/bin:/bin",
                ...(setup ? { FACTORY_WORKER_SETUP: payload } : {}),
              },
            });
            return result.stdout;
          });
        NodeFS.writeFileSync(executable, fake, { mode: 0o700 });
        const output = yield* run(
          process.execPath,
          [script, "--setup", "--builder", first!.setupModel!, "--on-coordinator", "--once"],
          true,
        );
        const profile = output.match(/--start ([a-f0-9]{24})/)?.[1];
        assert.isDefined(profile);
        assert.equal((yield* options)?.choices[0]?.status, "ready");
        const choose = rpc.setBuilder({ projectId, workerId }, admin);
        yield* choose;
        yield* TestClock.adjust("6 minutes");
        assert.isTrue(
          yield* Effect.isFailure(
            WorkerRegistry.getWorkerRegistryAdmin(registry)!.exchangeSetupCode(
              workerId,
              projectId,
              code,
            ),
          ),
        );
        const poll = run(process.execPath, [script, "--start", profile!, "--once"]);
        NodeFS.appendFileSync(executable, "# updated\n");
        yield* poll;
        const changed = (yield* options)?.choices[0];
        assert.equal(changed?.status, "setup");
        assert.isTrue(changed?.updated);
        const command = builderRepairCommand(changed?.repairProfile ?? "");
        assert.isString(command);
        assert.notInclude(command!, code);
        assert.notInclude(command!, workerId);
        const repair = run("/bin/sh", ["-c", command!]);
        yield* repair;
        assert.equal(NodeFS.readFileSync(signedIn, "utf8"), "sign-in\n");
        assert.isTrue((yield* options)?.selected?.needsConfirmation);
        yield* choose;
        NodeFS.unlinkSync(signedIn);
        yield* poll;
        const login = (yield* options)?.choices[0];
        assert.equal(login?.status, "login");
        assert.equal(builderRepairCommand(login?.repairProfile ?? ""), command);
        yield* repair;
        assert.equal((yield* options)?.choices[0]?.status, "ready");
        assert.isUndefined((yield* options)?.selected?.needsConfirmation);
      }).pipe(
        Effect.scoped,
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            T3CODE_FACTORY: "1",
            T3CODE_FACTORY_EXECUTION_ENABLED: "1",
            T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: repo.root }),
            T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
            T3CODE_FACTORY_DEFAULT_MODEL: "test-model",
          }),
        ),
        Effect.provide(makeLayer()),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(repo.root, { recursive: true, force: true })),
        ),
      );
    },
  );
});
