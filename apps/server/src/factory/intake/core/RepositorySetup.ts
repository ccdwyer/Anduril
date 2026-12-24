// oxlint-disable effecttsgo/node-builtin-import -- Read the same effective origin URLs as the GitHub transport.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_REPOSITORY_PLUGIN,
  FactoryPluginError,
  FactoryRepositoryConfig,
  type FactoryRepositorySetup,
  type PluginManifest,
  type PluginProjectBinding,
} from "@t3tools/contracts/factoryPlugins";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { sha256Hex } from "../../authoring/registry/CanonicalSerializer.ts";
import { matchesFactoryPushTarget } from "../../execution/GitHubPrDeliveryService.ts";
import {
  readAdminProjectRepository,
  type ResolvedProjectWorkspaceBinding,
  resolveServerProjectWorkspaceBinding,
} from "../../execution/ProjectWorkspaceBinding.ts";
import {
  resolveWorktreeBase,
  runGit,
  runGitChecked,
} from "../../execution/WorktreeSessionCoordinator.ts";
import { pullRequestTarget, writableDirectory } from "../../roles/ProjectReadiness.ts";

export const repositoryManifest: PluginManifest = {
  name: FACTORY_REPOSITORY_PLUGIN,
  version: "1.0.0",
  kind: "harness",
  capabilities: [],
  secretNames: [],
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: ["repoPath", "repo", "baseBranch", "worktreeRoot"],
    properties: {
      repoPath: { type: "string" },
      repo: { type: "string" },
      baseBranch: { type: "string" },
      worktreeRoot: { type: "string" },
    },
  },
};

// A queued request must not follow a later project move or branch change.
export const repositoryDigest = (binding: ResolvedProjectWorkspaceBinding | null) =>
  binding && !binding.requiresConfirmation
    ? sha256Hex(
        JSON.stringify([binding.repoPath, binding.repo, binding.baseBranch, binding.worktreeRoot]),
      )
    : null;

const isConfig = Schema.is(FactoryRepositoryConfig);
const reasons = {
  checkout: "Use the Git checkout at the current project folder.",
  branch: "Choose a local base branch with a commit.",
  worktree: "Choose a writable absolute worktree directory outside all Git checkouts.",
  origin: "Use a single origin push URL matching the repository.",
  managed: "The server administrator manages this repository binding.",
};
const refuse = (repositoryIssue: keyof typeof reasons) =>
  new FactoryPluginError({
    reason: "invalid_config",
    repositoryIssue,
    message: reasons[repositoryIssue],
  });

const folder = Effect.fn("RepositorySetup.folder")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  const [row] = yield* sql<{
    workspace_root: string | null;
  }>`SELECT workspace_root FROM projection_projects
    WHERE project_id=${projectId} AND deleted_at IS NULL`.pipe(
    Effect.mapError(() => refuse("checkout")),
  );
  const path = yield* Path.Path.pipe(Effect.provide(NodePath.layer));
  const repoPath = row?.workspace_root;
  if (!repoPath || !path.isAbsolute(repoPath) || repoPath.includes("\0"))
    return yield* refuse("checkout");
  return repoPath;
});

/** The folder a first version may be saved in: never one the administrator manages. */
export const firstVersionFolder = Effect.fn("RepositorySetup.firstVersionFolder")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  if (yield* readAdminProjectRepository(projectId)) return yield* refuse("managed");
  return yield* folder(sql, projectId);
});

const gitHost = Config.String("GH_HOST").pipe(
  Config.withDefault("github.com"),
  Effect.map((host) => host || "github.com"),
  Effect.mapError(() => refuse("origin")),
);
const git = NodeUtil.promisify(NodeChildProcess.execFile);
const origin = Effect.fn("RepositorySetup.origin")(function* (cwd: string, detect = false) {
  // The transport also honors the host's Git URL rewrites. Never expose the raw URLs.
  const read = (args: string[]) =>
    Effect.tryPromise({
      try: async (signal) =>
        (
          await git("git", ["remote", ...args], {
            cwd,
            signal,
            timeout: 3000,
            maxBuffer: 65536,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          })
        ).stdout.trim(),
      catch: () => refuse("origin"),
    });
  if (!(yield* read([])).split(/\r?\n/).includes("origin")) return { urls: null, remote: null };
  const urls = yield* read(["get-url", "--push", "--all", "origin"]);
  const path = yield* Path.Path.pipe(Effect.provide(NodePath.layer));
  const local = path.isAbsolute(urls) && !/[\r\n]/.test(urls);
  const fetch = detect || local ? yield* read(["get-url", "origin"]) : "";
  // A local mirror is useful for builds but can never identify a pull request destination.
  if (local && fetch === urls) return { urls: null, remote: null };
  const remote = detect ? parseGitRemoteRepository(fetch) : null;
  return { urls, remote };
});

const checkWorkspace = Effect.fn("RepositorySetup.checkWorkspace")(function* (
  real: string,
  baseBranch: string,
  worktreeRoot: string,
  fs: FileSystem.FileSystem,
  path: Path.Path,
) {
  if (baseBranch.startsWith("-") || baseBranch.includes("\0")) return yield* refuse("branch");
  const base = yield* resolveWorktreeBase(real, baseBranch).pipe(
    Effect.mapError(() => refuse("branch")),
  );
  const branch = yield* runGitChecked(
    real,
    ["show-ref", "--verify", "--hash", "refs/heads/" + baseBranch],
    "check branch",
  ).pipe(Effect.mapError(() => refuse("branch")));
  if (branch !== base) return yield* refuse("branch");
  if (
    !path.isAbsolute(worktreeRoot) ||
    worktreeRoot.includes("\0") ||
    !(yield* writableDirectory(fs, path, path.resolve(worktreeRoot), true))
  )
    return yield* refuse("worktree");
});

export const readRepositorySetup = Effect.fn("RepositorySetup.read")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  saved: PluginProjectBinding | undefined,
): Effect.fn.Return<FactoryRepositorySetup, FactoryPluginError> {
  const path = yield* Path.Path.pipe(Effect.provide(NodePath.layer));
  const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer));
  const managed = yield* readAdminProjectRepository(projectId);
  const repoPath = managed?.repoPath ?? (yield* folder(sql, projectId));
  const confirmFolder = Effect.gen(function* () {
    if (!managed && (yield* folder(sql, projectId)) !== repoPath) return yield* refuse("checkout");
    return repoPath;
  });
  const real = yield* fs.realPath(repoPath).pipe(Effect.mapError(() => refuse("checkout")));
  const probe = (...args: string[]) =>
    runGitChecked(real, args, "inspect repository").pipe(Effect.orElseSucceed(() => ""));
  const top = yield* runGit(real, ["rev-parse", "--show-toplevel"]).pipe(
    Effect.mapError(() => refuse("checkout")),
  );
  if (top.code !== 0) {
    // Only offer initialization for an ordinary folder. The isolated Git runner uses the C locale.
    if (!top.stderr.includes("not a git repository")) return yield* refuse("checkout");
    const missing = yield* fs.lstat(path.join(real, ".git")).pipe(
      Effect.match({
        onSuccess: () => false,
        onFailure: (error) => error.reason._tag === "NotFound",
      }),
    );
    if (!missing) return yield* refuse("checkout");
    return {
      status: "not_git",
      projectId,
      repoPath: yield* confirmFolder,
      ...(managed ? { managed: true as const } : {}),
    };
  }
  const found = top.stdout.trimEnd();
  if (found !== real)
    return yield* new FactoryPluginError({
      reason: "invalid_config",
      repositoryIssue: "checkout",
      ...(real.startsWith(found + path.sep) ? { outerFolder: found } : {}),
      message: reasons.checkout,
    });
  const effective = yield* resolveServerProjectWorkspaceBinding(projectId, Option.some(sql));
  const configured = !!saved && !!effective;
  // A disabled binding can prefill a review, but never authorize dispatch or follow a folder move.
  const previous =
    !managed &&
    !effective &&
    saved?.projectId === projectId &&
    isConfig(saved.config) &&
    saved.config.repoPath === repoPath
      ? saved.config
      : null;
  // --short can add a disambiguating prefix when a tag shares the branch name.
  const remoteHead = yield* probe("symbolic-ref", "refs/remotes/origin/HEAD");
  const current = yield* probe("symbolic-ref", "HEAD");
  const defaultBranch = yield* Config.String("T3CODE_FACTORY_DEFAULT_BASE_BRANCH").pipe(
    Effect.orElseSucceed(() => ""),
  );
  const baseBranch =
    ((managed || configured) && effective?.baseBranch) ||
    previous?.baseBranch ||
    defaultBranch ||
    remoteHead.replace(/^refs\/remotes\/origin\//, "") ||
    current.replace(/^refs\/heads\//, "") ||
    "main";
  const { urls, remote: fetchTarget } = yield* origin(real, true);
  const host = yield* gitHost;
  const remote = fetchTarget ?? parseGitRemoteRepository(urls ?? "");
  const target =
    remote && (remote.host === host.toLowerCase() ? remote.path : remote.host + "/" + remote.path);
  const repo =
    effective?.repo ?? previous?.repo ?? (target && pullRequestTarget.test(target) ? target : "");
  const approvedRepo = configured ? (effective.repo ?? "") : repo;
  const invalid =
    urls !== null ? !matchesFactoryPushTarget(approvedRepo, urls, host) : !!approvedRepo;
  const worktreeRoot =
    effective?.worktreeRoot ?? previous?.worktreeRoot ?? path.join(path.dirname(real), "worktrees");
  const hasHead = yield* probe("rev-parse", "--verify", "HEAD^{commit}");
  let status: Exclude<FactoryRepositorySetup, { status: "not_git" }>["status"] = configured
    ? "configured"
    : "unbound";
  if (managed) status = "managed";
  else if (!hasHead) status = "no_commit";
  else if (invalid) status = "invalid_origin";
  else {
    const workspace = yield* Effect.result(
      checkWorkspace(real, baseBranch, worktreeRoot, fs, path),
    );
    if (workspace._tag === "Failure")
      status =
        workspace.failure.repositoryIssue === "branch" ? "invalid_branch" : "invalid_worktree";
  }
  const expectedUpdatedAtMs = saved?.updatedAtMs ?? null;
  // Git probes run outside a transaction. Never pair another owner's settings with an old revision.
  const [currentBinding] = yield* sql<{ updated_at_ms: number }>`
    SELECT updated_at_ms FROM factory_plugin_project_bindings
    WHERE project_id=${projectId} AND plugin_name=${FACTORY_REPOSITORY_PLUGIN}
  `.pipe(Effect.mapError(() => refuse("checkout")));
  if ((currentBinding?.updated_at_ms ?? null) !== expectedUpdatedAtMs)
    return yield* new FactoryPluginError({
      reason: "invalid_config",
      message: "This connection changed. Reload before saving.",
    });
  return {
    projectId,
    repoPath: yield* confirmFolder,
    repo,
    baseBranch,
    worktreeRoot,
    expectedUpdatedAtMs,
    status,
  };
});

export const validateRepository = Effect.fn("RepositorySetup.validate")(function* (
  config: unknown,
) {
  if (!isConfig(config)) return yield* refuse("checkout");
  const { repoPath, baseBranch, repo, worktreeRoot } = config;
  const path = yield* Path.Path.pipe(Effect.provide(NodePath.layer));
  const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer));
  if (!path.isAbsolute(repoPath) || repoPath.includes("\0")) return yield* refuse("checkout");
  const real = yield* fs.realPath(repoPath).pipe(Effect.mapError(() => refuse("checkout")));
  if (
    (yield* runGitChecked(real, ["rev-parse", "--show-toplevel"], "inspect checkout").pipe(
      Effect.mapError(() => refuse("checkout")),
    )) !== real
  )
    return yield* refuse("checkout");
  yield* checkWorkspace(real, baseBranch, worktreeRoot, fs, path);
  const { urls } = yield* origin(real);
  if (urls === null && !repo) return;
  if (
    urls === null ||
    !pullRequestTarget.test(repo) ||
    !matchesFactoryPushTarget(repo, urls, yield* gitHost)
  )
    return yield* refuse("origin");
});

// The starter persists its failure message across a crash before the outbox acknowledgement.
export const repositoryChanged =
  "Repository settings changed. Ask a project owner to restore the original repository, base branch and worktree directory to resume this build.";
export const checkoutUnavailable =
  "The approved repository is unavailable. Ask a project owner to restore the checkout, base branch, push destination and worktree directory. The build will retry automatically.";

export const repositoryReady = (binding: ResolvedProjectWorkspaceBinding | null) =>
  binding && !binding.requiresConfirmation
    ? Effect.isSuccess(validateRepository({ ...binding, repo: binding.repo ?? "" }))
    : Effect.succeed(false);

export const checkRepositoryScope = Effect.fn("RepositorySetup.checkScope")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  config: unknown,
) {
  if (yield* readAdminProjectRepository(projectId)) return yield* refuse("managed");
  if (!isConfig(config) || config.repoPath !== (yield* folder(sql, projectId)))
    return yield* refuse("checkout");
});
