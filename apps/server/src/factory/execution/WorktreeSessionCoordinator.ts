// oxlint-disable effecttsgo/node-builtin-import -- Uses node:child_process/crypto/fs/path for real git worktree management and digesting.
import {
  resolveGit,
  toolLookup,
  gitEnvironment,
  fetchEnvironment,
} from "../verification/TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FactoryRequestId } from "@t3tools/contracts";
import type {
  FactoryAttemptId,
  FactoryLeaseFence,
  FactoryStepId,
  WorkerId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { YoloYeetModeService } from "../ideation/YoloYeetModeService.ts";
import { computeDirectoryBuildId } from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import {
  baselineDiffArgs,
  findBaselineLoosening,
  DEFAULT_TIGHTENING_POLICY,
  readTighteningPolicy,
  UNREADABLE_DIFF,
} from "./BaselineTightening.ts";
import {
  ExecutionLedgerStore,
  type CandidateManifestRecord,
  type RecordCandidateManifestInput,
  type SensitiveClearedBy,
} from "./ExecutionLedgerStore.ts";

const LOCKFILE_CANDIDATES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
] as const;

const GIT_TIMEOUT_MS = 60_000;
const SCRATCH_DIR = "ideation";
const FULL_COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
// One streamed record past this (a path is far shorter) stops git, so it cannot hold memory.
const GIT_MAX_RECORD_CHARS = 64 * 1024;

export class WorktreeSessionError extends Schema.TaggedError<WorktreeSessionError>()(
  "WorktreeSessionError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "path_escape",
      "git_error",
      "stale_fence",
      "dirty_worktree",
      "ancestry_violation",
      "no_commit_advance",
      "ledger_error",
    ]),
    message: Schema.String,
  },
) {}

export interface PrepareWorktreeSessionInput {
  readonly verifyLease?: Effect.Effect<void, { readonly message: string }>;
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly correlationId: string;
  readonly baseRef: string;
  readonly reviewedHead?: string;
  readonly branchName?: string;
  readonly sessionKey?: string;
}

export interface PreparedWorktreeSession {
  readonly repoPath: string | null;
  readonly worktreeRoot: string | null;
  readonly baseBranch: string | null;
  readonly workspacePath: string;
  readonly branchName: string;
  readonly baseSha: string;
  readonly preRunTreeSha: string;
  readonly lockfileDigest: string;
  readonly reused: boolean;
}

export interface FinalizeCandidateInput {
  readonly verifyBinding?: Effect.Effect<void, { readonly message: string }>;
  readonly worktreeRoot: string;
  readonly workspacePath: string;
  readonly correlationId: string;
  readonly projectId: string;
  readonly requestId: FactoryRequestId;
  readonly runId: string;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly workerId: WorkerId;
  readonly leaseId: string;
  readonly leaseFence: FactoryLeaseFence;
  readonly baseSha: string;
  readonly branchName: string;
  readonly buildId?: string;
  readonly lockfileDigest?: string;
  readonly testReport?: Schema.Json | null;
  readonly sensitiveClearedBy?: SensitiveClearedBy | null;
  readonly sensitivePaths?: ReadonlyArray<string>;
  /** Project-configured Partial YOLO safe path globs (used when YOLO mode is active). */
  readonly yoloSafePaths?: ReadonlyArray<string>;
  readonly requireCommitAdvance?: boolean;
  readonly reviewedHead?: string;
  readonly nowMs?: number;
}

export interface CleanupWorktreeSessionInput {
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly workspacePath: string;
}

/**
 * Ideation reads the project in a detached checkout at `<worktreeRoot>/ideation/<session>`.
 * It has no branch and no correlation row, so no candidate, push or PR can come from it.
 */
export interface ScratchWorkspaceTarget {
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly sessionId: string;
}

export interface PrepareScratchWorkspaceInput extends ScratchWorkspaceTarget {
  /** A full commit id, fixed for the session, so later merges never move what it reads. */
  readonly baseSha: string;
  readonly verifyLease: Effect.Effect<void, { readonly message: string }>;
}

export interface ScratchWorkspace {
  readonly sessionId: string;
  readonly workspacePath: string;
  readonly baseSha: string;
  readonly reused: boolean;
}

export interface CleanupScratchWorkspaceInput extends ScratchWorkspaceTarget {
  /** Fails while a turn may still run in the checkout, which is then kept. */
  readonly assertIdle: Effect.Effect<void, { readonly message: string }>;
}

export interface ListedScratchWorkspace {
  readonly workspacePath: string;
  /** Null when neither a marker nor a pending start proves Factory made it. */
  readonly sessionId: string | null;
  /** Git added it but the start stopped before the marker was written. */
  readonly interrupted: boolean;
  readonly headSha: string | null;
}

export class WorktreeSessionCoordinator extends Context.Service<
  WorktreeSessionCoordinator,
  {
    readonly prepareSession: (
      input: PrepareWorktreeSessionInput,
    ) => Effect.Effect<PreparedWorktreeSession, WorktreeSessionError>;
    readonly verifyWorkspace: (
      input: Pick<
        FinalizeCandidateInput,
        | "worktreeRoot"
        | "workspacePath"
        | "correlationId"
        | "projectId"
        | "requestId"
        | "baseSha"
        | "branchName"
      >,
    ) => Effect.Effect<string, WorktreeSessionError>;
    readonly finalizeCandidate: (
      input: FinalizeCandidateInput,
    ) => Effect.Effect<CandidateManifestRecord, WorktreeSessionError>;
    readonly cleanupSession: (
      input: CleanupWorktreeSessionInput,
    ) => Effect.Effect<{ readonly removed: boolean }, WorktreeSessionError>;
    readonly prepareScratchWorkspace: (
      input: PrepareScratchWorkspaceInput,
    ) => Effect.Effect<ScratchWorkspace, WorktreeSessionError>;
    readonly cleanupScratchWorkspace: (
      input: CleanupScratchWorkspaceInput,
    ) => Effect.Effect<{ readonly removed: boolean }, WorktreeSessionError>;
    readonly listScratchWorkspaces: (
      input: Omit<ScratchWorkspaceTarget, "sessionId">,
    ) => Effect.Effect<ReadonlyArray<ListedScratchWorkspace>, WorktreeSessionError>;
  }
>()("t3/factory/execution/WorktreeSessionCoordinator") {}

const isWorktreeSessionError = Schema.is(WorktreeSessionError);

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const buildIsolatedGitEnv = (): NodeJS.ProcessEnv => ({
  ...gitEnvironment,
  LANG: "C",
  LC_ALL: "C",
});

const ISOLATED_GIT_ARGS = [
  "--no-replace-objects",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "credential.helper=",
  "-c",
  "protocol.allow=never",
  "-c",
  "advice.detachedHead=false",
];

const gitFailure = (message: string) => new WorktreeSessionError({ reason: "git_error", message });

export const runGit = (
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<
  { readonly stdout: string; readonly stderr: string; readonly code: number },
  WorktreeSessionError
> =>
  toolLookup(() => resolveGit([cwd])).pipe(
    Effect.mapError(gitFailure),
    Effect.flatMap((gitPath) =>
      Effect.callback<{ stdout: string; stderr: string; code: number }>((resume) => {
        const env = buildIsolatedGitEnv();
        const child = NodeChildProcess.execFile(
          gitPath,
          [...ISOLATED_GIT_ARGS, ...args],
          {
            cwd,
            env,
            timeout: GIT_TIMEOUT_MS,
            maxBuffer: GIT_MAX_BUFFER_BYTES,
            encoding: "utf8",
          },
          (error, stdout, stderr) => {
            if (error === null) {
              resume(Effect.succeed({ stdout, stderr, code: 0 }));
              return;
            }
            const exitCode =
              typeof (error as { code?: unknown }).code === "number"
                ? (error as { code: number }).code
                : 1;
            resume(
              Effect.succeed({
                stdout: stdout ?? "",
                stderr: stderr ?? error.message,
                code: exitCode,
              }),
            );
          },
        );
        return Effect.sync(() => {
          child.kill("SIGTERM");
        });
      }),
    ),
  );

/**
 * Runs git like `runGit`, but hands each NUL-terminated stdout record to `onRecord` as it arrives,
 * so output past the buffer `runGit` keeps is still read. `onRecord` returns false to stop git;
 * the result then has a non-zero code, as do a timeout and an overlong record.
 */
export const streamGitRecords = (
  cwd: string,
  args: ReadonlyArray<string>,
  onRecord: (record: string) => boolean | void,
): Effect.Effect<{ readonly code: number }, WorktreeSessionError> =>
  toolLookup(() => resolveGit([cwd])).pipe(
    Effect.mapError(gitFailure),
    Effect.flatMap((gitPath) =>
      Effect.callback<{ readonly code: number }>((resume) => {
        const child = NodeChildProcess.spawn(gitPath, [...ISOLATED_GIT_ARGS, ...args], {
          cwd,
          env: buildIsolatedGitEnv(),
          stdio: ["ignore", "pipe", "ignore"],
        });
        const decoder = new TextDecoder("utf-8");
        let partial = "";
        let stopped = false;
        let settled = false;
        const settle = (code: number) => {
          if (settled) return;
          settled = true;
          resume(Effect.succeed({ code }));
        };
        const stop = () => {
          stopped = true;
          child.kill("SIGTERM");
        };
        const deliver = (text: string) => {
          const records = text.split("\0");
          partial = records.pop() ?? "";
          if (partial.length > GIT_MAX_RECORD_CHARS) stop();
          for (const record of records) {
            if (stopped) return;
            if (onRecord(record) === false) stop();
          }
        };
        child.stdout.on("data", (chunk: Buffer) => {
          if (!stopped) deliver(partial + decoder.decode(chunk, { stream: true }));
        });
        child.on("error", () => settle(1));
        child.on("close", (code) => {
          // A record without its terminator is a cut-off listing.
          const tail = partial + decoder.decode();
          settle(stopped || tail !== "" ? 1 : (code ?? 1));
        });
        return Effect.sync(() => {
          stopped = true;
          child.kill("SIGTERM");
        });
      }),
    ),
    Effect.timeoutOrElse({
      duration: GIT_TIMEOUT_MS,
      orElse: () => Effect.succeed({ code: 1 }),
    }),
  );

export const runGitChecked = Effect.fn("WorktreeSessionCoordinator.runGitChecked")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  label: string,
) {
  const res = yield* runGit(cwd, args);
  if (res.code !== 0) {
    return yield* new WorktreeSessionError({
      reason: "git_error",
      message: `Git could not complete ${label} (exit ${res.code}). Check the project root, branch and workspace permissions before retrying.`,
    });
  }
  return res.stdout.trimEnd();
});

/** A diff that cannot be read is itself a finding: the candidate then waits for a person. */
export const readBaselineFindings = Effect.fn("WorktreeSessionCoordinator.readBaselineFindings")(
  function* (cwd: string, baseSha: string, headSha: string, changedPaths: ReadonlyArray<string>) {
    const diff = yield* runGit(cwd, baselineDiffArgs(baseSha, headSha)).pipe(
      Effect.orElseSucceed(() => ({ code: 1, stdout: "", stderr: "" })),
    );
    if (diff.code !== 0) return [UNREADABLE_DIFF];
    const policy = yield* readTighteningPolicy.pipe(
      Effect.orElseSucceed(() => DEFAULT_TIGHTENING_POLICY),
    );
    return findBaselineLoosening({ changedPaths, diff: diff.stdout, policy });
  },
);

const verifyCheckoutBase = Effect.fn("WorktreeSessionCoordinator.verifyCheckoutBase")(function* (
  workspacePath: string,
  baseSha: string,
) {
  const result = yield* runGit(workspacePath, ["merge-base", "--is-ancestor", baseSha, "HEAD"]);
  if (result.code !== 0) {
    return yield* new WorktreeSessionError({
      reason: "ancestry_violation",
      message: `Reused worktree HEAD is not a descendant of baseSha ${baseSha}.`,
    });
  }
});

const sanitizeSegment = (raw: string): string => {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "session";
};

const assertContainedPath = (
  rootDir: string,
  candidatePath: string,
  createForRepo?: string,
): Effect.Effect<string, WorktreeSessionError> =>
  Effect.try({
    try: () => {
      if (candidatePath.includes("\0") || rootDir.includes("\0")) {
        throw new WorktreeSessionError({
          reason: "path_escape",
          message: "Null byte in path is forbidden.",
        });
      }
      const root = NodePath.resolve(rootDir);
      const target = NodePath.resolve(candidatePath);
      const refused = new WorktreeSessionError({
        reason: "path_escape",
        message:
          "Use a dedicated Factory worktree directory outside the project and a direct, non-symlink workspace inside it.",
      });
      if (
        !NodePath.isAbsolute(rootDir) ||
        !NodePath.isAbsolute(candidatePath) ||
        root === NodePath.parse(root).root
      )
        throw refused;
      if (createForRepo !== undefined) {
        let ancestor = root;
        while (!NodeFS.existsSync(ancestor)) {
          const parent = NodePath.dirname(ancestor);
          if (parent === ancestor) throw refused;
          ancestor = parent;
        }
        const realAncestor = NodeFS.realpathSync(ancestor);
        if (realAncestor === createForRepo || realAncestor.startsWith(createForRepo + NodePath.sep))
          throw refused;
        for (let dir = realAncestor; ; dir = NodePath.dirname(dir)) {
          if (NodeFS.lstatSync(NodePath.join(dir, ".git"), { throwIfNoEntry: false }))
            throw refused;
          if (dir === NodePath.dirname(dir)) break;
        }
        NodeFS.mkdirSync(root, { recursive: true, mode: 0o700 });
      }
      const realRoot = NodeFS.realpathSync(root);
      if (
        realRoot === NodePath.parse(realRoot).root ||
        (NodePath.dirname(target) !== root && NodePath.dirname(target) !== realRoot)
      )
        throw refused;
      const workspace = NodePath.join(realRoot, NodePath.basename(target));
      const stat = NodeFS.lstatSync(workspace, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || NodeFS.realpathSync(workspace) !== workspace))
        throw refused;
      return workspace;
    },
    catch: (cause) =>
      isWorktreeSessionError(cause)
        ? cause
        : new WorktreeSessionError({
            reason: "path_escape",
            message: `Failed to verify path containment: ${String(cause)}`,
          }),
  });

/**
 * A run restarted after a failure gets its own checkout and branch. The failed one stays
 * as evidence, bound to nothing, so its commits and leftovers never reach the new candidate.
 */
export const restartWorkspaceBinding = (correlationId: string, runId: string) => ({
  workspacePath: null,
  baseSha: null,
  preRunTreeSha: null,
  prBranch: `factory/${restartSessionPrefix(correlationId)}${NodeCrypto.createHash("sha256")
    .update(runId)
    .digest("hex")
    .slice(0, 12)}`,
});

const restartSessionPrefix = (correlationId: string) =>
  `${sanitizeSegment(correlationId).slice(0, 60)}.restart-`;

const ownershipError = () =>
  new WorktreeSessionError({
    reason: "path_escape",
    message:
      "Factory could not verify workspace ownership. Leave the directory intact and start a new session with a separate worktree path.",
  });

const canonicalPath = (path: string) =>
  Effect.try({
    try: () => NodeFS.realpathSync(path),
    catch: ownershipError,
  });

export const resolveWorktreeBase = Effect.fn("WorktreeSessionCoordinator.resolveWorktreeBase")(
  function* (repoRoot: string, baseRef: string) {
    const top = yield* runGitChecked(
      repoRoot,
      ["rev-parse", "--show-toplevel"],
      "verify project root",
    );
    if (top !== (yield* canonicalPath(repoRoot))) return yield* ownershipError();
    return yield* runGitChecked(
      repoRoot,
      ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`],
      "rev-parse baseRef",
    );
  },
);

/** Updates `refs/remotes/origin/<branch>` with the owner's own Git credentials. */
class WorktreeBaseRemote extends Context.Service<
  WorktreeBaseRemote,
  {
    readonly fetchBase: (
      repoRoot: string,
      branch: string,
    ) => Effect.Effect<void, WorktreeSessionError>;
  }
>()("t3/factory/execution/WorktreeSessionCoordinator/WorktreeBaseRemote") {}

// Unlike runGit this reaches the network, as a push does; it moves no branch or checkout.
const layerLiveBaseRemote = Layer.succeed(
  WorktreeBaseRemote,
  WorktreeBaseRemote.of({
    fetchBase: Effect.fn("WorktreeBaseRemote.fetchBase")((repoRoot: string, branch: string) =>
      toolLookup(() => ({ gitPath: resolveGit([repoRoot]), env: fetchEnvironment(repoRoot) })).pipe(
        Effect.mapError(gitFailure),
        Effect.flatMap(({ gitPath, env }) =>
          Effect.callback<void, WorktreeSessionError>((resume) => {
            const child = NodeChildProcess.execFile(
              gitPath,
              [
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
                "fetch",
                "--no-tags",
                "--quiet",
                "--no-write-fetch-head",
                "origin",
                `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
              ],
              {
                cwd: repoRoot,
                env,
                timeout: GIT_TIMEOUT_MS,
                encoding: "utf8",
              },
              (error) =>
                resume(
                  error === null
                    ? Effect.void
                    : Effect.fail(
                        new WorktreeSessionError({
                          reason: "git_error",
                          message: `Could not refresh ${branch} from origin. Check the connection to the remote, then retry.`,
                        }),
                      ),
                ),
            );
            return Effect.sync(() => {
              child.kill("SIGTERM");
            });
          }),
        ),
      ),
    ),
  }),
);

// A merged PR lands on the remote, so a local branch that was never pulled holds old code.
const resolveBuildBase = Effect.fn("WorktreeSessionCoordinator.resolveBuildBase")(function* (
  repoRoot: string,
  baseRef: string,
  remote: WorktreeBaseRemote["Service"] | null,
  localDelivery: boolean,
) {
  const local = yield* resolveWorktreeBase(repoRoot, baseRef);
  const origin = yield* runGit(repoRoot, ["remote", "get-url", "origin"]);
  if (
    origin.code !== 0 ||
    (yield* runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${baseRef}`]))
      .code !== 0
  )
    return local;
  // Setup reads local mirrors directly. For network remotes it must not prompt for credentials
  // or update tracking refs on every read. New builds always fetch before pinning the base.
  const url = origin.stdout.trimEnd();
  const mirror = !remote && NodePath.isAbsolute(url) ? url : undefined;
  const ref = mirror ? `refs/heads/${baseRef}` : `refs/remotes/origin/${baseRef}`;
  if (remote) yield* remote.fetchBase(repoRoot, baseRef);
  else if (
    !mirror &&
    (yield* runGit(repoRoot, ["show-ref", "--verify", "--quiet", ref])).code === 1
  )
    return local;
  const fetched = yield* runGitChecked(
    mirror ?? repoRoot,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    "read the refreshed base",
  );
  if (fetched === local) return local;
  const isAncestor = Effect.fn("WorktreeSessionCoordinator.isAncestor")(function* (
    cwd: string,
    older: string,
    newer: string,
  ) {
    // Before a fetch, each side may only have its own commits.
    if (mirror && (yield* runGit(cwd, ["cat-file", "-e", older])).code !== 0) return false;
    const { code } = yield* runGit(cwd, ["merge-base", "--is-ancestor", older, newer]);
    if (code === 0 || code === 1) return code === 0;
    return yield* new WorktreeSessionError({
      reason: "git_error",
      message: `Could not compare ${baseRef} with origin. Check the repository, then retry.`,
    });
  });
  if (yield* isAncestor(mirror ?? repoRoot, local, fetched)) return fetched;
  const ahead = yield* isAncestor(repoRoot, fetched, local);
  if (ahead && localDelivery) return local;
  return yield* new WorktreeSessionError({
    reason: "ancestry_violation",
    message: ahead
      ? `Ask the project owner to share the local commits on ${baseRef} with GitHub before starting a pull request. Then try again.`
      : `This computer and the shared copy of ${baseRef} both have new commits. Ask the project owner to combine the changes and update both copies, then try again.`,
  });
});

export const checkProjectBase = (repoPath: string, branch: string, localDelivery: boolean) =>
  resolveBuildBase(repoPath, branch, null, localDelivery);

export const resolveProjectBase = (repoPath: string, branch: string, localDelivery: boolean) =>
  WorktreeBaseRemote.pipe(
    Effect.flatMap((remote) => resolveBuildBase(repoPath, branch, remote, localDelivery)),
    Effect.provide(layerLiveBaseRemote),
  );

// Git removes this private admin directory when a worktree is removed. A replacement
// checkout at the same path must never inherit permission to reuse or remove it.
const sessionMarker = Effect.fn("WorktreeSessionCoordinator.sessionMarker")(function* (
  repo: string,
  workspace: string,
  name: "factory-session" | "factory-ideation" = "factory-session",
) {
  const common = yield* runGitChecked(
    repo,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    "locate project metadata",
  );
  const admin = yield* runGitChecked(
    workspace,
    ["rev-parse", "--absolute-git-dir"],
    "locate worktree metadata",
  );
  return yield* Effect.try({
    try: () => {
      const dotGit = NodePath.join(workspace, ".git");
      if (
        !NodeFS.lstatSync(dotGit).isFile() ||
        NodePath.dirname(NodeFS.realpathSync(admin)) !==
          NodePath.join(NodeFS.realpathSync(common), "worktrees") ||
        NodeFS.realpathSync(
          NodePath.resolve(
            admin,
            NodeFS.readFileSync(NodePath.join(admin, "gitdir"), "utf8").trimEnd(),
          ),
        ) !== dotGit
      )
        throw ownershipError();
      return NodePath.join(admin, name);
    },
    catch: ownershipError,
  });
});

/** Written before `git worktree add` and removed once the session marker exists. */
const pendingSessionFile = Effect.fn("WorktreeSessionCoordinator.pendingSessionFile")(function* (
  repo: string,
  workspace: string,
  folder: "factory-pending" | "factory-ideation-pending" = "factory-pending",
) {
  const common = yield* runGitChecked(
    repo,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    "locate project metadata",
  );
  return yield* Effect.try({
    try: () => NodePath.join(NodeFS.realpathSync(common), folder, NodePath.basename(workspace)),
    catch: ownershipError,
  });
});

const readPendingSession = (file: string) =>
  Effect.sync(() => {
    try {
      return NodeFS.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  });

const computeLockfileDigest = (
  workspacePath: string,
): Effect.Effect<string, WorktreeSessionError> =>
  Effect.try({
    try: () => {
      const hash = NodeCrypto.createHash("sha256");
      let found = 0;
      for (const fileName of LOCKFILE_CANDIDATES) {
        const fullPath = NodePath.join(workspacePath, fileName);
        if (NodeFS.existsSync(fullPath)) {
          const stat = NodeFS.lstatSync(fullPath);
          if (stat.isFile()) {
            hash.update(`${fileName}\0`);
            hash.update(NodeFS.readFileSync(fullPath));
            hash.update("\0");
            found += 1;
          }
        }
      }
      if (found === 0) {
        hash.update("no-lockfile");
      }
      return hash.digest("hex");
    },
    catch: (cause) =>
      new WorktreeSessionError({
        reason: "git_error",
        message: `Failed to compute lockfile digest: ${String(cause)}`,
      }),
  });

// Mobile verifiers build the app at the commit, so its id must carry the head, not a web export.
// An unreadable criteria table counts as mobile: a head-bound id also verifies web after a clean build.
const hasMobileCriteria = (requestId: string) =>
  Effect.serviceOption(SqlClient.SqlClient).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (sql) =>
          sql<{ readonly mobile: number }>`SELECT CASE
              WHEN NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table'
                AND name = 'factory_evidence_criteria') THEN 0
              ELSE (SELECT EXISTS (SELECT 1 FROM factory_evidence_criteria
                WHERE request_id = ${requestId} AND platform IN ('ios', 'android')))
            END AS mobile`.pipe(
            Effect.map(([row]) => row?.mobile === 1),
            Effect.orElseSucceed(() => true),
          ),
      }),
    ),
  );

const make = Effect.gen(function* () {
  const ledger = yield* ExecutionLedgerStore;
  const leasePort = yield* LeasePort;
  const baseRemote = yield* WorktreeBaseRemote;
  const yoloYeetOpt = yield* Effect.serviceOption(YoloYeetModeService);

  const resolveEnvYoloSafePaths = (): ReadonlyArray<string> => {
    const raw = process.env.T3CODE_FACTORY_YOLO_SAFE_PATHS ?? "";
    return raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  };

  const readCorrelation = Effect.fn("WorktreeSessionCoordinator.readCorrelation")(function* (
    id: string,
  ) {
    const record = yield* ledger.getCorrelationById(id).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to read the Factory workspace binding", { cause }),
      ),
      Effect.mapError(
        () =>
          new WorktreeSessionError({
            reason: "ledger_error",
            message:
              "Could not read the Factory workspace binding. Retry when storage is available.",
          }),
      ),
    );
    if (Option.isNone(record)) return yield* ownershipError();
    return record.value;
  });

  const readSessionId = Effect.fn("WorktreeSessionCoordinator.readSessionId")(function* (
    repo: string,
    workspace: string,
  ) {
    const marker = yield* sessionMarker(repo, workspace);
    return yield* Effect.try({
      try: () => {
        if (!NodeFS.lstatSync(marker).isFile()) throw ownershipError();
        return NodeFS.readFileSync(marker, "utf8");
      },
      catch: ownershipError,
    });
  });

  const verifySession = Effect.fn("WorktreeSessionCoordinator.verifySession")(function* (
    repo: string,
    workspace: string,
  ) {
    const record = yield* readCorrelation(yield* readSessionId(repo, workspace));
    if (
      !record.prBranch ||
      !record.repoPath ||
      !record.worktreeRoot ||
      record.workspacePath !== workspace ||
      (yield* canonicalPath(record.repoPath)) !== repo ||
      (yield* canonicalPath(record.worktreeRoot)) !== NodePath.dirname(workspace)
    )
      return yield* ownershipError();
    const branch = yield* runGitChecked(
      workspace,
      ["symbolic-ref", "HEAD"],
      "verify session branch",
    );
    if (branch !== "refs/heads/" + record.prBranch) return yield* ownershipError();
    return record;
  });

  const prepareSession: WorktreeSessionCoordinator["Service"]["prepareSession"] = Effect.fn(
    "WorktreeSessionCoordinator.prepareSession",
  )(function* (input) {
    if (
      input.repoPath.trim().length === 0 ||
      input.worktreeRoot.trim().length === 0 ||
      input.correlationId.trim().length === 0 ||
      input.baseRef.includes("\0") ||
      input.baseRef.trim().length === 0
    ) {
      return yield* new WorktreeSessionError({
        reason: "invalid_input",
        message: "repoPath, worktreeRoot, correlationId, and baseRef must be non-empty.",
      });
    }

    const repoRoot = yield* Effect.try({
      try: () => NodeFS.realpathSync(NodePath.resolve(input.repoPath)),
      catch: (cause) =>
        new WorktreeSessionError({
          reason: "invalid_input",
          message: `Invalid repoPath: ${String(cause)}`,
        }),
    });

    const record = yield* readCorrelation(input.correlationId);
    if (
      !NodePath.isAbsolute(input.repoPath) ||
      (record.repoPath && (yield* canonicalPath(record.repoPath)) !== repoRoot) ||
      (record.worktreeRoot &&
        NodePath.resolve(record.worktreeRoot) !== NodePath.resolve(input.worktreeRoot) &&
        (yield* canonicalPath(record.worktreeRoot)) !== (yield* canonicalPath(input.worktreeRoot)))
    )
      return yield* ownershipError();
    // A recorded session stays on its base; later merges to origin must not strand it.
    const baseSha = record.baseSha
      ? yield* runGitChecked(
          repoRoot,
          ["rev-parse", "--verify", "--end-of-options", `${record.baseSha}^{commit}`],
          "verify the recorded base",
        )
      : yield* resolveBuildBase(repoRoot, input.baseRef, baseRemote, !record.repo);
    const preRunTreeSha = yield* runGitChecked(
      repoRoot,
      ["rev-parse", "--verify", `${baseSha}^{tree}`],
      "rev-parse base tree",
    );

    const restartBranch = record.prBranch?.startsWith(
      `factory/${restartSessionPrefix(input.correlationId)}`,
    )
      ? record.prBranch.slice("factory/".length)
      : undefined;
    const sessionSlug = sanitizeSegment(input.sessionKey ?? restartBranch ?? input.correlationId);
    if (sessionSlug === "." || sessionSlug === ".." || sessionSlug.toLowerCase() === ".git")
      return yield* ownershipError();
    const branchName = input.branchName?.trim() || `factory/${sessionSlug}`;
    const rawTargetPath = NodePath.join(input.worktreeRoot, sessionSlug);
    if (
      branchName.startsWith("-") ||
      branchName.includes("\0") ||
      (record.prBranch && record.prBranch !== branchName)
    )
      return yield* ownershipError();
    yield* runGitChecked(
      repoRoot,
      ["check-ref-format", "refs/heads/" + branchName],
      "validate session branch",
    );
    const verifyLease = (input.verifyLease ?? Effect.void).pipe(
      Effect.mapError(
        ({ message }) => new WorktreeSessionError({ reason: "stale_fence", message }),
      ),
    );
    yield* verifyLease;
    const workspacePath = yield* assertContainedPath(input.worktreeRoot, rawTargetPath, repoRoot);
    if (record.workspacePath && record.workspacePath !== workspacePath)
      return yield* ownershipError();

    let reused = false;
    let orphanMarker: string | null = null;
    const pendingFile = yield* pendingSessionFile(repoRoot, workspacePath);
    if (NodeFS.existsSync(workspacePath)) {
      // Git and the private marker can survive a lost lease before the SQL binding commits.
      const unbound = record.workspacePath === null && record.baseSha === null;
      if (unbound) {
        if (!input.verifyLease) return yield* ownershipError();
        // A start interrupted between `worktree add` and the marker leaves an unmarked checkout
        // and this correlation's pending file. Only a record never bound to a branch qualifies,
        // so a restart's checkouts and checkouts Factory did not start never do.
        const marker = yield* sessionMarker(repoRoot, workspacePath);
        const marked = yield* Effect.sync(() => {
          try {
            NodeFS.lstatSync(marker);
            return true;
          } catch {
            return false;
          }
        });
        orphanMarker =
          record.prBranch === null &&
          !marked &&
          (yield* readPendingSession(pendingFile)) === input.correlationId
            ? marker
            : null;
        if (
          orphanMarker === null &&
          (yield* readSessionId(repoRoot, workspacePath)) !== input.correlationId
        )
          return yield* ownershipError();
        if (
          (yield* runGitChecked(
            workspacePath,
            ["symbolic-ref", "HEAD"],
            "verify session branch",
          )) !==
            "refs/heads/" + branchName ||
          (yield* runGitChecked(workspacePath, ["rev-parse", "HEAD"], "verify session base")) !==
            baseSha
        )
          return yield* orphanMarker
            ? new WorktreeSessionError({
                reason: "dirty_worktree",
                message: `A leftover workspace at "${workspacePath}" from an interrupted start is not on ${branchName} at the base commit. Remove it, then retry.`,
              })
            : ownershipError();
      } else {
        const owner = yield* verifySession(repoRoot, workspacePath);
        if (owner.correlationId !== input.correlationId || owner.baseSha !== baseSha)
          return yield* ownershipError();
      }
      const existingStatus = yield* runGitChecked(
        workspacePath,
        [
          "status",
          "--porcelain",
          "--untracked-files=all",
          "--ignore-submodules=none",
          ...(unbound ? ["--ignored"] : []),
        ],
        "status on reused worktree",
      );
      if (existingStatus.length > 0) {
        return yield* new WorktreeSessionError({
          reason: "dirty_worktree",
          message: `Cannot reuse worktree at "${workspacePath}" because it has uncommitted changes.`,
        });
      }
      yield* verifyCheckoutBase(workspacePath, baseSha);
      if (orphanMarker) {
        const adopted = orphanMarker;
        yield* verifyLease;
        yield* Effect.try({
          try: () =>
            NodeFS.writeFileSync(adopted, input.correlationId, { flag: "wx", mode: 0o600 }),
          catch: ownershipError,
        });
      }
      reused = true;
    } else {
      const pending = yield* readPendingSession(pendingFile);
      if (pending !== null && pending !== input.correlationId) return yield* ownershipError();
      yield* Effect.try({
        try: () => {
          NodeFS.mkdirSync(NodePath.dirname(pendingFile), { recursive: true, mode: 0o700 });
          NodeFS.writeFileSync(pendingFile, input.correlationId, { mode: 0o600 });
        },
        catch: ownershipError,
      });
      const branchExists = yield* runGit(repoRoot, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${branchName}`,
      ]);
      // A start interrupted between creating the branch and its checkout leaves the branch at
      // the base commit, attached to no worktree, with this correlation's pending file.
      const resumable =
        branchExists.code === 0 &&
        pending === input.correlationId &&
        input.verifyLease !== undefined &&
        record.workspacePath === null &&
        record.baseSha === null &&
        record.prBranch === null &&
        (yield* runGitChecked(
          repoRoot,
          ["rev-parse", `refs/heads/${branchName}`],
          "rev-parse leftover branch",
        )) === baseSha &&
        !(yield* runGitChecked(repoRoot, ["worktree", "list", "--porcelain"], "list worktrees"))
          .split("\n")
          .includes(`branch refs/heads/${branchName}`);
      if (resumable) {
        yield* verifyLease;
        yield* runGitChecked(
          repoRoot,
          ["worktree", "add", "--", workspacePath, branchName],
          "worktree add leftover branch",
        );
      } else if (branchExists.code === 0) {
        if (record.prBranch !== branchName || !record.baseSha) return yield* ownershipError();
        const existingTip = yield* runGitChecked(
          repoRoot,
          ["rev-parse", `refs/heads/${branchName}`],
          "rev-parse existing branch",
        );
        const ancestorCheck = yield* runGit(repoRoot, [
          "merge-base",
          "--is-ancestor",
          baseSha,
          existingTip,
        ]);
        if (ancestorCheck.code !== 0) {
          return yield* new WorktreeSessionError({
            reason: "ancestry_violation",
            message: `Existing branch "${branchName}" (${existingTip}) is not a descendant of baseSha ${baseSha}.`,
          });
        }
        yield* verifyLease;
        yield* runGitChecked(
          repoRoot,
          ["worktree", "add", "--", workspacePath, branchName],
          "worktree add existing branch",
        );
      } else {
        yield* verifyLease;
        yield* runGitChecked(
          repoRoot,
          ["worktree", "add", "-b", branchName, "--", workspacePath, input.reviewedHead ?? baseSha],
          "worktree add new branch",
        );
      }
    }

    const finalWorkspacePath = yield* assertContainedPath(input.worktreeRoot, workspacePath);
    if (!reused) {
      const marker = yield* sessionMarker(repoRoot, finalWorkspacePath);
      yield* Effect.try({
        try: () => NodeFS.writeFileSync(marker, input.correlationId, { flag: "wx", mode: 0o600 }),
        catch: ownershipError,
      });
    }
    if (!reused || orphanMarker)
      yield* Effect.sync(() => NodeFS.rmSync(pendingFile, { force: true }));
    const lockfileDigest = yield* computeLockfileDigest(finalWorkspacePath);
    const looksLikeBranchName = !/^[0-9a-fA-F]{40}$/.test(input.baseRef.trim());
    const updated = yield* ledger
      .updateCorrelation(input.correlationId, {
        ...(input.verifyLease ? { verifyLease: input.verifyLease } : {}),
        preRunTreeSha: record.preRunTreeSha ?? preRunTreeSha,
        prBranch: branchName,
        repoPath: record.repoPath ?? repoRoot,
        worktreeRoot: record.worktreeRoot ?? NodePath.dirname(finalWorkspacePath),
        workspacePath: finalWorkspacePath,
        baseSha,
        ...(record.baseBranch === null && looksLikeBranchName
          ? { baseBranch: input.baseRef.trim() }
          : {}),
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new WorktreeSessionError({
              reason: err.reason === "conflict" ? "stale_fence" : "ledger_error",
              message: `Failed updating correlation ${input.correlationId}: ${err.message}`,
            }),
        ),
      );

    return {
      repoPath: updated.repoPath,
      worktreeRoot: updated.worktreeRoot,
      baseBranch: updated.baseBranch,
      workspacePath: finalWorkspacePath,
      branchName,
      baseSha,
      preRunTreeSha,
      lockfileDigest,
      reused,
    };
  });

  const verifySessionPath: WorktreeSessionCoordinator["Service"]["verifyWorkspace"] = Effect.fn(
    "WorktreeSessionCoordinator.verifySessionPath",
  )(function* (input) {
    const verifiedWorkspacePath = yield* assertContainedPath(
      input.worktreeRoot,
      input.workspacePath,
    );
    if (!NodeFS.existsSync(verifiedWorkspacePath)) {
      return yield* new WorktreeSessionError({
        reason: "invalid_input",
        message: `Worktree workspace "${verifiedWorkspacePath}" does not exist.`,
      });
    }

    const binding = yield* readCorrelation(input.correlationId);
    if (
      verifiedWorkspacePath !== input.workspacePath ||
      !binding.repoPath ||
      binding.projectId !== input.projectId ||
      binding.requestId !== input.requestId ||
      binding.workspacePath !== verifiedWorkspacePath ||
      binding.baseSha !== input.baseSha ||
      binding.prBranch !== input.branchName
    )
      return yield* ownershipError();
    const owner = yield* verifySession(
      yield* canonicalPath(binding.repoPath),
      verifiedWorkspacePath,
    );
    if (owner.correlationId !== binding.correlationId) return yield* ownershipError();

    return verifiedWorkspacePath;
  });

  const verifyWorkspace: WorktreeSessionCoordinator["Service"]["verifyWorkspace"] = Effect.fn(
    "WorktreeSessionCoordinator.verifyWorkspace",
  )(function* (input) {
    const path = yield* verifySessionPath(input);
    yield* verifyCheckoutBase(path, input.baseSha);
    return path;
  });

  const finalizeCandidate: WorktreeSessionCoordinator["Service"]["finalizeCandidate"] = Effect.fn(
    "WorktreeSessionCoordinator.finalizeCandidate",
  )(function* (input) {
    const verifyFence = Effect.gen(function* () {
      const unavailable = ({ message }: { readonly message: string }) =>
        new WorktreeSessionError({
          reason: "stale_fence",
          message: `Lease fence verification failed: ${message}`,
        });
      const active = yield* leasePort
        .getActiveLease(input.stepId, input.requestId)
        .pipe(Effect.mapError(unavailable));
      if (
        Option.isNone(active) ||
        active.value.leaseId !== input.leaseId ||
        active.value.fenceToken !== input.leaseFence ||
        active.value.projectId !== input.projectId ||
        active.value.runId !== input.runId
      ) {
        return yield* unavailable({
          message: "Active lease belongs to another worker, slot or attempt.",
        });
      }
      const fenceResult = yield* leasePort
        .verifyActiveFence({
          requestId: input.requestId,
          stepId: input.stepId,
          attemptId: input.attemptId,
          fenceToken: input.leaseFence,
          workerId: input.workerId,
        })
        .pipe(Effect.mapError(unavailable));

      if (!fenceResult.valid) {
        return yield* new WorktreeSessionError({
          reason: "stale_fence",
          message: `Refusing to finalize candidate under invalid lease fence (${fenceResult.reason ?? "unknown"}): ${fenceResult.message ?? "lease fence rejected"}`,
        });
      }
    });
    yield* verifyFence;

    const verifiedWorkspacePath = yield* verifySessionPath(input);

    // 3. Require clean working tree (all changes must be committed)
    const porcelain = yield* runGitChecked(
      verifiedWorkspacePath,
      ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
      "status --porcelain",
    );
    if (porcelain.length > 0) {
      return yield* new WorktreeSessionError({
        reason: "dirty_worktree",
        message: `Worktree "${verifiedWorkspacePath}" has uncommitted or untracked changes:\n${porcelain.slice(0, 500)}`,
      });
    }

    // 4. Verify headSha and ancestry from baseSha
    const headSha = yield* runGitChecked(
      verifiedWorkspacePath,
      ["rev-parse", "HEAD"],
      "rev-parse HEAD",
    );
    const treeSha = yield* runGitChecked(
      verifiedWorkspacePath,
      ["rev-parse", `${headSha}^{tree}`],
      "rev-parse HEAD tree",
    );
    const ancestor = yield* runGit(verifiedWorkspacePath, [
      "merge-base",
      "--is-ancestor",
      input.baseSha,
      headSha,
    ]);
    if (ancestor.code !== 0) {
      return yield* new WorktreeSessionError({
        reason: "ancestry_violation",
        message: `Committed HEAD ${headSha} is not a descendant of baseSha ${input.baseSha}.`,
      });
    }
    if (input.reviewedHead) yield* verifyCheckoutBase(verifiedWorkspacePath, input.reviewedHead);
    if (
      (input.requireCommitAdvance ?? true) &&
      (headSha === input.baseSha || headSha === input.reviewedHead)
    ) {
      return yield* new WorktreeSessionError({
        reason: "no_commit_advance",
        message: `Worktree HEAD (${headSha}) did not advance beyond baseSha (${input.baseSha}).`,
      });
    }

    // 5. Compute changed paths & deterministic build digest
    const diffOut = yield* runGitChecked(
      verifiedWorkspacePath,
      [
        "diff",
        "--no-ext-diff",
        "--no-renames",
        "--name-only",
        "-z",
        `${input.baseSha}..${headSha}`,
        "--",
      ],
      "diff --name-only",
    );
    const changedPaths = diffOut
      .split("\0")
      .filter((line) => line.length > 0)
      .toSorted();
    const baselineFindings = yield* readBaselineFindings(
      verifiedWorkspacePath,
      input.baseSha,
      headSha,
      changedPaths,
    );

    const lockfileDigest = yield* computeLockfileDigest(verifiedWorkspacePath);
    const buildDigest = NodeCrypto.createHash("sha256")
      .update(
        encodeUnknownJson({
          baseSha: input.baseSha,
          headSha,
          treeSha,
          lockfileDigest,
          changedPaths,
        }),
      )
      .digest("hex");
    // A reused tree can still contain the previous preview's ignored dist/.
    // Only bind an ambient build for a fresh workspace. Corrections require
    // a clean verifier build unless the caller supplied a specific artifact.
    const previous = yield* ledger
      .getLatestCandidateManifest(input.correlationId)
      .pipe(
        Effect.mapError(
          (err) => new WorktreeSessionError({ reason: "ledger_error", message: err.message }),
        ),
      );
    const reused =
      Option.isSome(previous) && previous.value.workspacePath === verifiedWorkspacePath;
    const detectedWebBuildId =
      input.buildId?.trim() ||
      (reused || (yield* hasMobileCriteria(input.requestId))
        ? null
        : yield* Effect.tryPromise({
            try: () => computeDirectoryBuildId(verifiedWorkspacePath),
            catch: () => null,
          }).pipe(Effect.orElseSucceed(() => null)));
    const buildId =
      detectedWebBuildId ?? `build:${headSha.slice(0, 12)}:${buildDigest.slice(0, 12)}`;

    // 5b. H-5 & H-6: When YoloYeetModeService is mounted, sync sticky YOLO/YEET provenance
    // and evaluate real git-reading Partial YOLO clearance directly against the git repo.
    let resolvedSensitiveClearedBy: SensitiveClearedBy | null = input.sensitiveClearedBy ?? null;
    let resolvedSensitivePaths: ReadonlyArray<string> = input.sensitivePaths ?? [];
    let builtModes: RecordCandidateManifestInput["builtModes"];
    let verifyModes: Effect.Effect<void, WorktreeSessionError> = Effect.void;

    if (Option.isSome(yoloYeetOpt)) {
      const modeError = () =>
        new WorktreeSessionError({
          reason: "ledger_error",
          message:
            "Could not save the workflow receipt. Reconcile the existing run before resubmitting.",
        });
      const readModes = yoloYeetOpt.value
        .getModeStateByRequest(input.requestId)
        .pipe(Effect.map(Option.getOrUndefined), Effect.mapError(modeError));
      const mode = yield* readModes;
      verifyModes = Effect.gen(function* () {
        const current = yield* readModes;
        if (
          current?.sessionId !== mode?.sessionId ||
          current?.projectId !== mode?.projectId ||
          current?.requestId !== mode?.requestId ||
          current?.intentRevision !== mode?.intentRevision ||
          current?.currentVersion !== mode?.currentVersion ||
          current?.yoloEnabled !== mode?.yoloEnabled ||
          current?.yeetEnabled !== mode?.yeetEnabled
        ) {
          return yield* modeError();
        }
      });
      if (mode) {
        if (mode.projectId !== input.projectId || mode.requestId !== input.requestId) {
          return yield* modeError();
        }
        if (mode.yoloEnabled || mode.yeetEnabled || mode.yoloBuilt || mode.yeetBuilt) {
          builtModes = {
            yoloEnabled: mode.yoloEnabled,
            yeetEnabled: mode.yeetEnabled,
            yoloBuilt: mode.yoloEnabled || mode.yoloBuilt,
            yeetBuilt: mode.yeetEnabled || mode.yeetBuilt,
          };
        }
        if (mode.yoloEnabled && input.sensitiveClearedBy === undefined) {
          const safePaths =
            input.yoloSafePaths !== undefined ? input.yoloSafePaths : resolveEnvYoloSafePaths();
          if (safePaths.length > 0) {
            const gitClearance = yield* yoloYeetOpt.value
              .evaluatePartialYoloClearanceFromGit({
                sessionId: mode.sessionId,
                repoPath: verifiedWorkspacePath,
                baseSha: input.baseSha,
                headSha,
                safePaths,
                ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
              })
              .pipe(Effect.orElseSucceed(() => null));
            if (gitClearance !== null && gitClearance.cleared) {
              resolvedSensitiveClearedBy = "yolo";
              resolvedSensitivePaths =
                gitClearance.decision.paths.length > 0 ? gitClearance.decision.paths : changedPaths;
            } else {
              resolvedSensitiveClearedBy = "none";
              resolvedSensitivePaths =
                gitClearance !== null && gitClearance.decision.paths.length > 0
                  ? gitClearance.decision.paths
                  : changedPaths;
            }
          }
        }
      }
    }

    // 6. Persist immutable CandidateManifest into ExecutionLedgerStore
    return yield* ledger
      .recordCandidateManifest({
        verifyLease: (input.verifyBinding ?? Effect.void).pipe(
          Effect.andThen(verifyModes),
          Effect.andThen(verifyFence),
        ),
        ...(builtModes ? { builtModes } : {}),
        correlationId: input.correlationId,
        projectId: input.projectId,
        requestId: input.requestId,
        runId: input.runId,
        stepId: input.stepId,
        attemptId: input.attemptId,
        workerId: input.workerId,
        leaseId: input.leaseId,
        leaseFence: input.leaseFence,
        baseSha: input.baseSha,
        headSha,
        branchName: input.branchName,
        workspacePath: verifiedWorkspacePath,
        buildId,
        buildDigest,
        changedPaths,
        testReport: input.testReport ?? null,
        sensitiveClearedBy: resolvedSensitiveClearedBy,
        sensitivePaths: resolvedSensitivePaths,
        baselineFindings,
        status: "committed",
        ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new WorktreeSessionError({
              reason: "ledger_error",
              message: `Failed to persist candidate manifest: ${err.message}`,
            }),
        ),
      );
  });

  const cleanupSession: WorktreeSessionCoordinator["Service"]["cleanupSession"] = Effect.fn(
    "WorktreeSessionCoordinator.cleanupSession",
  )(function* (input) {
    const verifiedWorkspacePath = yield* assertContainedPath(
      input.worktreeRoot,
      input.workspacePath,
    );
    if (!NodeFS.existsSync(verifiedWorkspacePath)) {
      return { removed: false };
    }
    const repoRoot = yield* canonicalPath(input.repoPath);
    const owner = yield* verifySession(repoRoot, verifiedWorkspacePath);
    const active = yield* leasePort
      .listLeases({
        requestId: FactoryRequestId.make(owner.requestId),
        activeOnly: true,
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to list active leases before cleanup", { cause }),
        ),
        Effect.mapError(
          () =>
            new WorktreeSessionError({
              reason: "ledger_error",
              message: "Workspace kept. Retry cleanup when Factory can verify active leases.",
            }),
        ),
      );
    if (active.length > 0)
      return yield* new WorktreeSessionError({
        reason: "stale_fence",
        message:
          "Workspace kept. Wait for the request’s active work to finish before retrying cleanup.",
      });
    const porcelain = yield* runGitChecked(
      verifiedWorkspacePath,
      ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none", "--ignored"],
      "status before cleanup",
    );
    if (porcelain.length > 0) {
      return yield* new WorktreeSessionError({
        reason: "dirty_worktree",
        message:
          "Workspace kept. Review and move or commit changed, untracked or ignored files before retrying cleanup.",
      });
    }
    // A restart can rebind this request while Git inspects the tree. Check again just before removing.
    const changed = new WorktreeSessionError({
      reason: "stale_fence",
      message:
        "Workspace kept. Its request changed while cleanup ran. Retry cleanup when the request has finished.",
    });
    const unchanged = ledger.getCorrelationById(owner.correlationId).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to read the session before cleanup", { cause }),
      ),
      Effect.mapError(
        () =>
          new WorktreeSessionError({
            reason: "ledger_error",
            message: "Workspace kept. Retry cleanup when Factory can read the session.",
          }),
      ),
      Effect.flatMap((current) =>
        Option.isSome(current) &&
        current.value.status === owner.status &&
        current.value.updatedAtMs === owner.updatedAtMs &&
        current.value.workspacePath === verifiedWorkspacePath
          ? Effect.void
          : Effect.fail(changed),
      ),
    );
    const recheckedLeases = yield* leasePort
      .listLeases({ requestId: FactoryRequestId.make(owner.requestId), activeOnly: true })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to recheck active leases before cleanup", { cause }),
        ),
        Effect.mapError(
          () =>
            new WorktreeSessionError({
              reason: "ledger_error",
              message: "Workspace kept. Retry cleanup when Factory can verify active leases.",
            }),
        ),
      );
    if (recheckedLeases.length > 0) return yield* changed;
    yield* unchanged;
    yield* runGitChecked(
      repoRoot,
      ["worktree", "remove", "--", verifiedWorkspacePath],
      "worktree remove",
    );
    // verifyLease runs in the update's transaction, so this clears only the binding just checked.
    yield* ledger
      .updateCorrelation(owner.correlationId, { workspacePath: null, verifyLease: unchanged })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to clear the removed workspace path", { cause }),
        ),
        Effect.mapError(
          () =>
            new WorktreeSessionError({
              reason: "ledger_error",
              message:
                "Workspace removed, but its saved path was not cleared because the request changed. Reconcile the session before resuming.",
            }),
        ),
      );
    return { removed: true };
  });

  const scratchTarget = Effect.fn("WorktreeSessionCoordinator.scratchTarget")(function* (
    input: ScratchWorkspaceTarget,
    create: boolean,
  ) {
    if (
      input.repoPath.trim().length === 0 ||
      input.worktreeRoot.trim().length === 0 ||
      input.sessionId.trim().length === 0 ||
      input.sessionId.includes("\0")
    )
      return yield* new WorktreeSessionError({
        reason: "invalid_input",
        message: "repoPath, worktreeRoot and sessionId must be non-empty.",
      });
    const repoRoot = yield* Effect.try({
      try: () => NodeFS.realpathSync(NodePath.resolve(input.repoPath)),
      catch: (cause) =>
        new WorktreeSessionError({
          reason: "invalid_input",
          message: `Invalid repoPath: ${String(cause)}`,
        }),
    });
    if (
      !NodePath.isAbsolute(input.repoPath) ||
      (yield* runGitChecked(repoRoot, ["rev-parse", "--show-toplevel"], "verify project root")) !==
        repoRoot
    )
      return yield* ownershipError();
    const slug = sanitizeSegment(input.sessionId);
    if (slug === "." || slug === ".." || slug.toLowerCase() === ".git")
      return yield* ownershipError();
    const root = yield* assertContainedPath(
      input.worktreeRoot,
      NodePath.join(input.worktreeRoot, SCRATCH_DIR),
      create ? repoRoot : undefined,
    );
    if (!create && !NodeFS.existsSync(root)) return { repoRoot, root, workspacePath: null };
    const workspacePath = yield* assertContainedPath(
      root,
      NodePath.join(root, slug),
      create ? repoRoot : undefined,
    );
    return { repoRoot, root, workspacePath };
  });

  const scratchOwner = Effect.fn("WorktreeSessionCoordinator.scratchOwner")(function* (
    repoRoot: string,
    workspacePath: string,
  ) {
    const marker = yield* sessionMarker(repoRoot, workspacePath, "factory-ideation");
    const marked = yield* Effect.sync(() => {
      try {
        return NodeFS.lstatSync(marker).isFile() ? NodeFS.readFileSync(marker, "utf8") : null;
      } catch {
        return null;
      }
    });
    const pendingFile = yield* pendingSessionFile(
      repoRoot,
      workspacePath,
      "factory-ideation-pending",
    );
    if (marked !== null) return { sessionId: marked, interrupted: false, pendingFile };
    const pending = yield* readPendingSession(pendingFile);
    return { sessionId: pending, interrupted: pending !== null, pendingFile };
  });

  // Exit 1 is a detached HEAD. A checkout someone moved onto a branch is no longer disposable.
  const requireDetached = (workspacePath: string) =>
    runGit(workspacePath, ["symbolic-ref", "-q", "HEAD"]).pipe(
      Effect.flatMap(({ code }) => (code === 1 ? Effect.void : Effect.fail(ownershipError()))),
    );

  const prepareScratchWorkspace: WorktreeSessionCoordinator["Service"]["prepareScratchWorkspace"] =
    Effect.fn("WorktreeSessionCoordinator.prepareScratchWorkspace")(function* (input) {
      if (!FULL_COMMIT_ID.test(input.baseSha))
        return yield* new WorktreeSessionError({
          reason: "invalid_input",
          message: "Ideation reads one pinned commit. Pass its full commit id, not a branch.",
        });
      const target = yield* scratchTarget(input, true);
      const workspacePath = target.workspacePath;
      if (workspacePath === null) return yield* ownershipError();
      if (
        (yield* runGitChecked(
          target.repoRoot,
          ["rev-parse", "--verify", "--end-of-options", `${input.baseSha}^{commit}`],
          "verify the pinned base",
        )) !== input.baseSha
      )
        return yield* ownershipError();
      const verifyLease = input.verifyLease.pipe(
        Effect.mapError(
          ({ message }) => new WorktreeSessionError({ reason: "stale_fence", message }),
        ),
      );
      yield* verifyLease;
      const pendingFile = yield* pendingSessionFile(
        target.repoRoot,
        workspacePath,
        "factory-ideation-pending",
      );
      if (NodeFS.existsSync(workspacePath)) {
        const owner = yield* scratchOwner(target.repoRoot, workspacePath);
        if (owner.sessionId !== input.sessionId) return yield* ownershipError();
        yield* requireDetached(workspacePath);
        const head = yield* runGitChecked(
          workspacePath,
          ["rev-parse", "HEAD"],
          "read scratch HEAD",
        );
        const status = yield* runGitChecked(
          workspacePath,
          [
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--ignore-submodules=none",
            "--ignored",
          ],
          "status on scratch checkout",
        );
        if (!owner.interrupted && head === input.baseSha && status.length === 0)
          return {
            sessionId: input.sessionId,
            workspacePath,
            baseSha: input.baseSha,
            reused: true,
          };
        // Nothing in a scratch checkout is kept: what a turn left behind is rebuilt from the base.
        yield* verifyLease;
        yield* runGitChecked(
          target.repoRoot,
          ["worktree", "remove", "--force", "--", workspacePath],
          "remove the stale scratch checkout",
        );
      } else {
        const pending = yield* readPendingSession(pendingFile);
        if (pending !== null && pending !== input.sessionId) return yield* ownershipError();
      }
      yield* Effect.try({
        try: () => {
          NodeFS.mkdirSync(NodePath.dirname(pendingFile), { recursive: true, mode: 0o700 });
          NodeFS.writeFileSync(pendingFile, input.sessionId, { mode: 0o600 });
        },
        catch: ownershipError,
      });
      yield* verifyLease;
      yield* runGitChecked(
        target.repoRoot,
        ["worktree", "add", "--detach", "--", workspacePath, input.baseSha],
        "worktree add scratch checkout",
      );
      const finalPath = yield* assertContainedPath(target.root, workspacePath);
      const marker = yield* sessionMarker(target.repoRoot, finalPath, "factory-ideation");
      yield* Effect.try({
        try: () => NodeFS.writeFileSync(marker, input.sessionId, { flag: "wx", mode: 0o600 }),
        catch: ownershipError,
      });
      yield* Effect.sync(() => NodeFS.rmSync(pendingFile, { force: true }));
      return {
        sessionId: input.sessionId,
        workspacePath: finalPath,
        baseSha: input.baseSha,
        reused: false,
      };
    });

  const cleanupScratchWorkspace: WorktreeSessionCoordinator["Service"]["cleanupScratchWorkspace"] =
    Effect.fn("WorktreeSessionCoordinator.cleanupScratchWorkspace")(function* (input) {
      const target = yield* scratchTarget(input, false);
      const workspacePath = target.workspacePath;
      if (workspacePath === null) return { removed: false };
      if (!NodeFS.existsSync(workspacePath)) {
        const pendingFile = yield* pendingSessionFile(
          target.repoRoot,
          workspacePath,
          "factory-ideation-pending",
        );
        if ((yield* readPendingSession(pendingFile)) === input.sessionId)
          yield* Effect.sync(() => NodeFS.rmSync(pendingFile, { force: true }));
        return { removed: false };
      }
      const owner = yield* scratchOwner(target.repoRoot, workspacePath);
      if (owner.sessionId !== input.sessionId) return yield* ownershipError();
      yield* requireDetached(workspacePath);
      yield* input.assertIdle.pipe(
        Effect.mapError(
          ({ message }) =>
            new WorktreeSessionError({
              reason: "stale_fence",
              message: `Workspace kept. ${message}`,
            }),
        ),
      );
      yield* runGitChecked(
        target.repoRoot,
        ["worktree", "remove", "--force", "--", workspacePath],
        "worktree remove scratch checkout",
      );
      yield* Effect.sync(() => NodeFS.rmSync(owner.pendingFile, { force: true }));
      return { removed: true };
    });

  const listScratchWorkspaces: WorktreeSessionCoordinator["Service"]["listScratchWorkspaces"] =
    Effect.fn("WorktreeSessionCoordinator.listScratchWorkspaces")(function* (input) {
      const target = yield* scratchTarget({ ...input, sessionId: "list" }, false);
      if (target.workspacePath === null) return [];
      const root = target.root;
      const porcelain = yield* runGitChecked(
        target.repoRoot,
        ["worktree", "list", "--porcelain"],
        "list worktrees",
      );
      const listed: Array<ListedScratchWorkspace> = [];
      for (const block of porcelain.split("\n\n")) {
        const lines = block.split("\n");
        const listedPath = lines.find((line) => line.startsWith("worktree "))?.slice(9);
        if (listedPath === undefined) continue;
        const workspacePath = yield* Effect.sync(() => {
          try {
            return NodeFS.realpathSync(listedPath);
          } catch {
            return null;
          }
        });
        if (workspacePath === null || NodePath.dirname(workspacePath) !== root) continue;
        const owner = yield* scratchOwner(target.repoRoot, workspacePath).pipe(
          Effect.orElseSucceed(() => ({ sessionId: null, interrupted: false })),
        );
        listed.push({
          workspacePath,
          sessionId: owner.sessionId,
          interrupted: owner.interrupted,
          headSha: lines.find((line) => line.startsWith("HEAD "))?.slice(5) ?? null,
        });
      }
      return listed;
    });

  return WorktreeSessionCoordinator.of({
    prepareSession,
    verifyWorkspace,
    finalizeCandidate,
    cleanupSession,
    prepareScratchWorkspace,
    cleanupScratchWorkspace,
    listScratchWorkspaces,
  });
});

export const layer: Layer.Layer<
  WorktreeSessionCoordinator,
  never,
  ExecutionLedgerStore | LeasePort
> = Layer.effect(WorktreeSessionCoordinator, make).pipe(Layer.provide(layerLiveBaseRemote));
