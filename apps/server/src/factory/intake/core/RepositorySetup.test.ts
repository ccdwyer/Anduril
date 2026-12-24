// oxlint-disable effecttsgo/node-builtin-import -- Real project folders.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import { projectFolder } from "./RepositorySetup.testSupport.ts";
import { assert, it, vi } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { readRepositorySetup, repositoryManifest } from "./RepositorySetup.ts";
import {
  type AppendAuditEventInput,
  AuditLogPort,
  AuditLogPortError,
} from "../../ops/audit/AuditLogPort.ts";
import { PluginHostPort } from "../../plugins/host/PluginHostPort.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { resolveServerProjectWorkspaceBinding } from "../../execution/ProjectWorkspaceBinding.ts";
import { runFactoryPluginMigrations } from "../../plugins/host/PluginMigrations.ts";
import * as PluginRegistry from "../../plugins/host/PluginRegistry.ts";
import * as PluginRpc from "../../plugins/host/PluginRpc.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";

const projectId = ProjectId.make("checkout");
const pluginName = TrimmedNonEmptyString.make("factory.workspace.repository");
const owner = {
  subject: "user:alice",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const setup = Effect.gen(function* () {
  const roles = makeFakeProjectRoleStore();
  for (const [name, role] of [
    ["alice", "owner"],
    ["bob", "operator"],
  ] as const) {
    const actorId = SteeringAuthorId.make(name);
    roles.registerPrincipal({ subject: "user:" + name, actorId, displayName: name });
    yield* roles.service.setRole({ projectId, actorId, role });
  }
  const sql = yield* SqlClient.SqlClient;
  const rpc = yield* PluginRpc.PluginRpc.pipe(
    Effect.provide(PluginRpc.layer),
    Effect.provideService(ProjectRolePort, roles.service),
  );
  const host = yield* PluginHostPort;
  yield* host.registerPlugin(repositoryManifest);
  const { config, git, init } = yield* projectFolder(projectId);
  const input = { projectId, pluginName, expectedUpdatedAtMs: null, config };
  return { rpc, host, sql, git, init, input, config, roles };
});
const provide = Effect.provide(
  Layer.merge(PluginRegistry.layer, SteeringIdentity.layer).pipe(
    Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  ),
);
const defaults = Effect.provideService(
  ConfigProvider.ConfigProvider,
  ConfigProvider.fromUnknown({ GH_HOST: "fixture.invalid" }),
);

it.effect(
  "suggests a checkout without binding it, then uses the confirmed project settings at dispatch",
  () =>
    Effect.gen(function* () {
      const { rpc, host, sql, init, input, config, git } = yield* setup;
      const list = rpc.listPlugins({ projectId, kind: "harness" }, owner);
      assert.deepInclude(yield* list, {
        repositorySetup: { status: "not_git", projectId, repoPath: config.repoPath },
      });
      init();
      git("branch", "topic");
      git("update-ref", "refs/remotes/origin/trunk", "HEAD");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
      git("symbolic-ref", "HEAD", "refs/heads/topic");
      assert.deepInclude(yield* list, {
        repositorySetup: { status: "unbound", projectId, ...config, expectedUpdatedAtMs: null },
      });
      assert.isTrue(Option.isNone(yield* host.getBinding(projectId, pluginName)));
      yield* rpc.bindPluginProject(input, owner);
      assert.deepStrictEqual(
        yield* resolveServerProjectWorkspaceBinding(projectId, Option.some(sql)),
        config,
      );
      assert.strictEqual(
        (yield* rpc.bindPluginProject(input, owner).pipe(Effect.flip)).reason,
        "invalid_config",
      );
      assert.deepStrictEqual((yield* rpc.listPlugins({}, owner)).bindings, []);
      assert.deepStrictEqual(
        (yield* rpc.listPlugins({ projectId, kind: "harness" }, { ...owner, subject: "user:bob" }))
          .bindings,
        [],
      );
    }).pipe(Effect.scoped, provide, defaults),
);

it.effect.each(["current", "origin"] as const)(
  "suggests the exact %s branch when a tag shares Git's short name",
  (source) =>
    Effect.gen(function* () {
      const { rpc, init, input, git } = yield* setup;
      init();
      if (source === "origin") {
        git("update-ref", "refs/remotes/origin/trunk", "HEAD");
        git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
        git("branch", "topic");
        git("symbolic-ref", "HEAD", "refs/heads/topic");
      }
      git("tag", source === "origin" ? "origin/trunk" : "trunk", "HEAD");
      const { repositorySetup } = yield* rpc.listPlugins({ projectId, kind: "harness" }, owner);
      assert.deepInclude(repositorySetup, { status: "unbound", baseBranch: "trunk" });
      yield* rpc.bindPluginProject(input, owner);
    }).pipe(Effect.scoped, provide, defaults),
);

it.effect("keeps a server-managed folder read-only even before Git initialization", () =>
  Effect.gen(function* () {
    const { rpc, config } = yield* setup;
    const list = yield* rpc.listPlugins({ projectId, kind: "harness" }, owner).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ [projectId]: config }),
        }),
      ),
    );
    assert.deepStrictEqual(list.repositorySetup, {
      projectId,
      repoPath: config.repoPath,
      status: "not_git",
      managed: true,
    });
  }).pipe(Effect.scoped, provide, defaults),
);

it.effect("only an owner who may change source control saves a first version", () =>
  Effect.gen(function* () {
    const { rpc, config, git } = yield* setup;
    NodeFS.writeFileSync(config.repoPath + "/index.html", "x");
    const saver = { ...owner, scopes: [...owner.scopes, AuthSourceControlWriteScope] };
    const audited: Array<AppendAuditEventInput> = [];
    let auditFails = false;
    const audit = Effect.provideService(AuditLogPort, {
      append: (event: AppendAuditEventInput) =>
        auditFails
          ? Effect.fail(new AuditLogPortError({ reason: "store", message: "audit down" }))
          : Effect.sync(() => void audited.push(event)).pipe(Effect.as({} as never)),
    } as never);
    const listing = yield* rpc.firstVersion({ projectId }, saver);
    if (listing.status !== "ready") return assert.fail(listing.reason);
    const { fingerprint } = listing;
    const input = { projectId, fingerprint, paths: ["index.html"], name: "Kim" as never };
    for (const session of [owner, { ...saver, subject: "user:bob" }, { ...saver, subject: "x" }]) {
      const read = yield* rpc.firstVersion({ projectId }, session).pipe(Effect.flip);
      const save = yield* rpc.saveFirstVersion(input, session).pipe(audit, Effect.flip);
      assert.deepStrictEqual([read.reason, save.reason], ["not_permitted", "not_permitted"]);
    }
    const managed = yield* rpc.saveFirstVersion(input, saver).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ [projectId]: config }),
        }),
      ),
      Effect.flip,
    );
    assert.strictEqual(managed.repositoryIssue, "managed");
    assert.isFalse(NodeFS.existsSync(config.repoPath + "/.git"));
    assert.deepStrictEqual(audited, []);

    assert.deepStrictEqual(yield* rpc.saveFirstVersion(input, saver).pipe(audit), {
      status: "saved",
    });
    assert.strictEqual(git("ls-tree", "--name-only", "HEAD").toString(), "index.html\n");
    assert.deepInclude(audited[0], {
      actorId: SteeringAuthorId.make("alice"),
      projectId,
      summary: "Saved a first version with 1 file",
      payloadSha256: fingerprint,
    });
    assert.strictEqual(audited.length, 1);

    // The files are saved by then, so a record that cannot be written does not report a failure.
    NodeFS.rmSync(config.repoPath + "/.git", { recursive: true });
    auditFails = true;
    assert.strictEqual((yield* rpc.saveFirstVersion(input, saver).pipe(audit)).status, "saved");
  }).pipe(Effect.scoped, provide, defaults),
);

it.effect("reads one folder at a time, and the folder the project has by then", () =>
  Effect.gen(function* () {
    const { rpc, sql, config } = yield* setup;
    NodeFS.writeFileSync(config.repoPath + "/index.html", "x");
    const saver = { ...owner, scopes: [...owner.scopes, AuthSourceControlWriteScope] };
    const list = rpc.firstVersion({ projectId }, saver);
    const { mkdtemp, rm } = NodeFS.promises;
    let open = 0;
    let most = 0;
    let started = () => {};
    let gate = Promise.resolve();
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        vi.spyOn(NodeFS.promises, "mkdtemp").mockImplementation((async (prefix: string) => {
          most = Math.max(most, ++open);
          started();
          await gate;
          return mkdtemp(prefix);
        }) as never);
        vi.spyOn(NodeFS.promises, "rm").mockImplementation(async (...args) => {
          open--;
          return rm(...args);
        });
        NodeModule.syncBuiltinESMExports();
      }),
      () =>
        Effect.sync(() => {
          vi.restoreAllMocks();
          NodeModule.syncBuiltinESMExports();
        }),
    );
    const [listing] = yield* Effect.all([list, list, list], { concurrency: 3 });
    assert.strictEqual(most, 1);
    if (listing.status !== "ready") return assert.fail(listing.reason);

    // The project moves to a copy while a save waits for its turn.
    NodeFS.cpSync(config.repoPath, config.repoPath + "-copy", { recursive: true });
    const input = {
      projectId,
      fingerprint: listing.fingerprint,
      paths: ["index.html"],
      name: "Kim" as never,
    };
    const { promise, resolve: letGo } = Promise.withResolvers<void>();
    gate = promise;
    const reading = new Promise<void>((resolve) => (started = resolve));
    const first = yield* Effect.forkChild(list);
    yield* Effect.promise(() => reading);
    const save = yield* Effect.forkChild(rpc.saveFirstVersion(input, saver));
    for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
    yield* sql`UPDATE projection_projects SET workspace_root=${config.repoPath + "-copy"}`;
    letGo();
    yield* Fiber.join(first);
    const saved = yield* Fiber.join(save);
    NodeFS.rmSync(config.repoPath + "-copy", { recursive: true });
    assert.deepStrictEqual(saved, { status: "changed" });
    assert.isFalse(NodeFS.existsSync(config.repoPath + "/.git"));
  }).pipe(Effect.scoped, provide, defaults),
);

it.effect("names the larger repository around a project folder", () =>
  Effect.gen(function* () {
    const { rpc, sql, init, config } = yield* setup;
    init();
    NodeFS.mkdirSync(config.repoPath + "/site");
    yield* sql`UPDATE projection_projects SET workspace_root=${config.repoPath + "/site"}`;
    const error = yield* rpc.listPlugins({ projectId, kind: "harness" }, owner).pipe(Effect.flip);
    assert.deepInclude(error, { repositoryIssue: "checkout", outerFolder: config.repoPath });
  }).pipe(Effect.scoped, provide, defaults),
);

it.effect.each(["bare", "damaged"] as const)(
  "does not suggest Initialize Git on a %s repository",
  (kind) =>
    Effect.gen(function* () {
      const { rpc, git, init } = yield* setup;
      if (kind === "bare") git("init", "--bare", "-b", "trunk");
      else {
        init();
        git("config", "core.repositoryformatversion", "999");
      }
      const result = yield* rpc
        .listPlugins({ projectId, kind: "harness" }, owner)
        .pipe(Effect.flip);
      assert.strictEqual(result.repositoryIssue, "checkout");
    }).pipe(Effect.scoped, provide, defaults),
);

it.effect(
  "shows a different effective push destination before the owner confirms the checkout",
  () =>
    Effect.gen(function* () {
      const { rpc, init, input, git } = yield* setup;
      init();
      git("config", "url.git@fixture.invalid:other/.pushInsteadOf", "git@fixture.invalid:team/");
      const { repositorySetup } = yield* rpc.listPlugins({ projectId, kind: "harness" }, owner);
      assert.deepInclude(repositorySetup, { status: "invalid_origin", repo: "team/app" });
      const refused = yield* rpc.bindPluginProject(input, owner).pipe(Effect.flip);
      assert.strictEqual(refused.repositoryIssue, "origin");
    }).pipe(Effect.scoped, provide, defaults),
);

it.effect.each(["branch", "worktree"] as const)(
  "explains an unusable suggested %s before the first save",
  (invalid) =>
    Effect.gen(function* () {
      const { rpc, init, config, git } = yield* setup;
      init();
      if (invalid === "branch") {
        git("update-ref", "refs/remotes/origin/main", "HEAD");
        git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      } else git("init", "-b", "main", config.worktreeRoot);
      const { repositorySetup } = yield* rpc.listPlugins({ projectId, kind: "harness" }, owner);
      assert.deepInclude(repositorySetup, {
        status: `invalid_${invalid}` as const,
        expectedUpdatedAtMs: null,
      });
    }).pipe(Effect.scoped, provide, defaults),
);

it.effect.each(["branch", "worktree", "origin"] as const)(
  "reports a changed %s before the owner queues a build",
  (changed) =>
    Effect.gen(function* () {
      const { rpc, init, input, git, config } = yield* setup;
      init();
      if (changed === "origin") {
        git("remote", "remove", "origin");
        config.repo = "";
      }
      yield* rpc.bindPluginProject(input, owner);
      const load = rpc.listPlugins({ projectId, kind: "harness" }, owner);
      assert.strictEqual((yield* load).repositorySetup?.status, "configured");
      if (changed === "branch") git("branch", "-m", "renamed");
      if (changed === "worktree") git("init", "-b", "main", config.worktreeRoot);
      if (changed === "origin") git("remote", "add", "origin", "git@fixture.invalid:team/app.git");
      assert.strictEqual((yield* load).repositorySetup?.status, "invalid_" + changed);
    }).pipe(Effect.scoped, provide, defaults),
);

it.effect.each(["disabled", "review"] as const)(
  "preserves the saved branch and directory when an owner rechecks a %s binding",
  (state) =>
    Effect.gen(function* () {
      const { rpc, sql, init, git, config, input } = yield* setup;
      init();
      git("branch", "release");
      config.baseBranch = "release";
      config.worktreeRoot += "-approved";
      const { binding } = yield* rpc.bindPluginProject(input, owner);
      yield* sql`UPDATE factory_plugin_project_bindings
        SET enabled=${state === "disabled" ? 0 : 1}, requires_review=${state === "review" ? 1 : 0}
        WHERE project_id=${projectId} AND plugin_name=${pluginName}`;
      const { repositorySetup } = yield* rpc.listPlugins({ projectId, kind: "harness" }, owner);
      assert.deepInclude(repositorySetup, {
        status: "unbound",
        ...config,
        expectedUpdatedAtMs: binding.updatedAtMs,
      });
      assert.isNull(yield* resolveServerProjectWorkspaceBinding(projectId, Option.some(sql)));
    }).pipe(Effect.scoped, provide, defaults),
);

it.effect("does not pair a newly approved branch with an older revision during inspection", () =>
  Effect.gen(function* () {
    const { rpc, sql, init, git, input, config } = yield* setup;
    init();
    git("branch", "release");
    const { binding } = yield* rpc.bindPluginProject(input, owner);
    const latest = yield* rpc.bindPluginProject(
      {
        ...input,
        expectedUpdatedAtMs: binding.updatedAtMs,
        config: { ...config, baseBranch: "release" },
      },
      owner,
    );
    const stale = yield* readRepositorySetup(sql, projectId, binding).pipe(Effect.result);
    assert.strictEqual(stale._tag, "Failure");
    const { repositorySetup } = yield* rpc.listPlugins({ projectId, kind: "harness" }, owner);
    assert.deepInclude(repositorySetup, {
      status: "configured",
      baseBranch: "release",
      expectedUpdatedAtMs: latest.binding.updatedAtMs,
    });
  }).pipe(Effect.scoped, provide, defaults),
);

it.effect("does not offer a stale checkout when the project moves during Git inspection", () =>
  Effect.gen(function* () {
    const { sql, init } = yield* setup;
    init();
    const moveDuringInspection = ConfigProvider.make((path) =>
      path[0] === "GH_HOST"
        ? sql`UPDATE projection_projects SET workspace_root='/another/checkout'`.pipe(
            Effect.orDie,
            Effect.as(ConfigProvider.makeValue("fixture.invalid")),
          )
        : Effect.undefined,
    );
    const result = yield* readRepositorySetup(sql, projectId, undefined).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, moveDuringInspection),
      Effect.match({
        onFailure: (error) => error.repositoryIssue,
        onSuccess: (view) => view.status,
      }),
    );
    assert.strictEqual(result, "checkout");
  }).pipe(Effect.scoped, provide, defaults),
);

it.effect("does not return checkout paths when ownership is revoked during the setup read", () =>
  Effect.gen(function* () {
    const { host, init, roles } = yield* setup;
    init();
    const rpc = yield* PluginRpc.PluginRpc.pipe(
      Effect.provide(PluginRpc.layer),
      Effect.provideService(ProjectRolePort, roles.service),
      Effect.provideService(
        PluginHostPort,
        PluginHostPort.of({
          ...host,
          listBindings: (project) =>
            host
              .listBindings(project)
              .pipe(
                Effect.tap(() =>
                  roles.service
                    .revokeRole({ projectId, actorId: SteeringAuthorId.make("alice") })
                    .pipe(Effect.orDie),
                ),
              ),
        }),
      ),
    );
    const denied = yield* rpc.listPlugins({ projectId, kind: "harness" }, owner).pipe(Effect.flip);
    assert.strictEqual(denied.reason, "not_permitted");
  }).pipe(Effect.scoped, provide, defaults),
);

it.effect.each(["role", "folder"] as const)(
  "does not save when the project %s changes during confirmation",
  (change) =>
    Effect.gen(function* () {
      const { host, sql, init, input, roles } = yield* setup;
      init();
      const rpc = yield* PluginRpc.PluginRpc.pipe(
        Effect.provide(PluginRpc.layer),
        Effect.provideService(ProjectRolePort, roles.service),
        Effect.provideService(
          PluginHostPort,
          PluginHostPort.of({
            ...host,
            getBinding: (project, name) =>
              host
                .getBinding(project, name)
                .pipe(
                  Effect.tap(() =>
                    change === "role"
                      ? roles.service
                          .revokeRole({ projectId, actorId: SteeringAuthorId.make("alice") })
                          .pipe(Effect.orDie, Effect.asVoid)
                      : sql`UPDATE projection_projects SET deleted_at='gone'`.pipe(
                          Effect.orDie,
                          Effect.asVoid,
                        ),
                  ),
                ),
          }),
        ),
      );
      const denied = yield* rpc.bindPluginProject(input, owner).pipe(Effect.flip);
      assert.strictEqual(denied.reason, change === "role" ? "not_permitted" : "invalid_config");
      assert.isTrue(Option.isNone(yield* host.getBinding(projectId, pluginName)));
    }).pipe(Effect.scoped, provide, defaults),
);

it.effect.each([
  "not_git",
  "missing_branch",
  "non_branch",
  "wrong_checkout",
  "wrong_target",
  "blank_push",
  "multiple_push",
  "inside_checkout",
  "relative_root",
  "operator",
  "deleted",
  "unversioned",
  "administrator",
] as const)("refuses repository setup for %s", (reason) =>
  Effect.gen(function* () {
    const { rpc, sql, host, init, input, config, git } = yield* setup;
    if (reason !== "not_git") init();
    if (reason === "missing_branch") config.baseBranch = "unknown";
    if (reason === "non_branch") config.baseBranch = "HEAD";
    if (reason === "wrong_checkout") config.repoPath = config.worktreeRoot;
    if (reason === "wrong_target")
      git("remote", "set-url", "--push", "origin", "git@fixture.invalid:other/app.git");
    if (reason === "blank_push") {
      git("config", "remote.origin.pushurl", "   ");
      config.repo = "";
    }
    if (reason === "multiple_push") {
      git("remote", "set-url", "--add", "--push", "origin", "git@fixture.invalid:team/app.git");
      git("remote", "set-url", "--add", "--push", "origin", "git@fixture.invalid:other/app.git");
    }
    if (reason === "inside_checkout") config.worktreeRoot = config.repoPath + "/worktrees";
    if (reason === "relative_root") config.worktreeRoot = "worktrees";
    if (reason === "deleted") yield* sql`UPDATE projection_projects SET deleted_at='gone'`;
    const save = rpc.bindPluginProject(
      reason === "unversioned" ? { projectId, pluginName, config } : input,
      reason === "operator" ? { ...owner, subject: "user:bob" } : owner,
    );
    const refused = yield* (
      reason === "administrator"
        ? save.pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({
                GH_HOST: "fixture.invalid",
                T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ [projectId]: config }),
              }),
            ),
          )
        : save
    ).pipe(Effect.flip);
    assert.strictEqual(refused.reason, reason === "operator" ? "not_permitted" : "invalid_config");
    assert.isTrue(Option.isNone(yield* host.getBinding(projectId, pluginName)));
  }).pipe(Effect.scoped, provide, defaults),
);

it.effect("keeps a matching local origin build-only and refuses a different push URL", () =>
  Effect.gen(function* () {
    const { rpc, git, init, input, config } = yield* setup;
    init();
    git("remote", "set-url", "origin", config.repoPath + ".git");
    const list = rpc.listPlugins({ projectId, kind: "harness" }, owner);
    assert.deepInclude((yield* list).repositorySetup, { status: "unbound", repo: "" });
    yield* rpc.bindPluginProject({ ...input, config: { ...config, repo: "" } }, owner);
    assert.strictEqual((yield* list).repositorySetup?.status, "configured");
    git("remote", "set-url", "--push", "origin", config.repoPath + "-other.git");
    assert.strictEqual((yield* list).repositorySetup?.status, "invalid_origin");
  }).pipe(Effect.scoped, provide, defaults),
);
