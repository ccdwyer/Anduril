// @effect-diagnostics nodeBuiltinImport:off -- Uses node:child_process/crypto/fs/path for real git worktree management and digesting.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  FactoryAttemptId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryStepId,
  WorkerId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { LeasePort } from "../c1/ports/LeasePort.ts";
import { YoloYeetModeService } from "../ideation/YoloYeetModeService.ts";
import { computeDirectoryBuildId } from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import {
  ExecutionLedgerStore,
  type CandidateManifestRecord,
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
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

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
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly correlationId: string;
  readonly baseRef: string;
  readonly branchName?: string;
  readonly sessionKey?: string;
}

export interface PreparedWorktreeSession {
  readonly workspacePath: string;
  readonly branchName: string;
  readonly baseSha: string;
  readonly preRunTreeSha: string;
  readonly lockfileDigest: string;
  readonly reused: boolean;
}

export interface FinalizeCandidateInput {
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
  readonly nowMs?: number;
}

export interface CleanupWorktreeSessionInput {
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly workspacePath: string;
}

export class WorktreeSessionCoordinator extends Context.Service<
  WorktreeSessionCoordinator,
  {
    readonly prepareSession: (
      input: PrepareWorktreeSessionInput,
    ) => Effect.Effect<PreparedWorktreeSession, WorktreeSessionError>;
    readonly finalizeCandidate: (
      input: FinalizeCandidateInput,
    ) => Effect.Effect<CandidateManifestRecord, WorktreeSessionError>;
    readonly cleanupSession: (
      input: CleanupWorktreeSessionInput,
    ) => Effect.Effect<{ readonly removed: boolean }, WorktreeSessionError>;
  }
>()("t3/factory/execution/WorktreeSessionCoordinator") {}

const isWorktreeSessionError = Schema.is(WorktreeSessionError);

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const buildIsolatedGitEnv = (cwd: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? cwd,
  LANG: "C",
  LC_ALL: "C",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
});

const runGit = (
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<
  { readonly stdout: string; readonly stderr: string; readonly code: number },
  WorktreeSessionError
> =>
  Effect.callback((resume) => {
    const env = buildIsolatedGitEnv(cwd);
    const child = NodeChildProcess.execFile(
      "git",
      [
        "--no-replace-objects",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "advice.detachedHead=false",
        ...args,
      ],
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
          Effect.succeed({ stdout: stdout ?? "", stderr: stderr ?? error.message, code: exitCode }),
        );
      },
    );
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });

const runGitChecked = Effect.fn("WorktreeSessionCoordinator.runGitChecked")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  label: string,
) {
  const res = yield* runGit(cwd, args);
  if (res.code !== 0) {
    return yield* new WorktreeSessionError({
      reason: "git_error",
      message: `git ${label} failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
    });
  }
  return res.stdout.trim();
});

const sanitizeSegment = (raw: string): string => {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "session";
};

const assertContainedPath = (
  rootDir: string,
  candidatePath: string,
): Effect.Effect<string, WorktreeSessionError> =>
  Effect.try({
    try: () => {
      if (candidatePath.includes("\0") || rootDir.includes("\0")) {
        throw new WorktreeSessionError({
          reason: "path_escape",
          message: "Null byte in path is forbidden.",
        });
      }
      NodeFS.mkdirSync(rootDir, { recursive: true });
      const resolvedRoot = NodePath.resolve(rootDir);
      const realRoot = NodeFS.realpathSync(resolvedRoot);
      const resolvedCandidate = NodePath.resolve(candidatePath);

      // Compute lexical containment against either resolvedRoot or realRoot
      let normalizedTarget: string;
      if (resolvedCandidate.startsWith(`${realRoot}${NodePath.sep}`)) {
        normalizedTarget = resolvedCandidate;
      } else if (resolvedCandidate.startsWith(`${resolvedRoot}${NodePath.sep}`)) {
        const rel = NodePath.relative(resolvedRoot, resolvedCandidate);
        normalizedTarget = NodePath.resolve(realRoot, rel);
      } else {
        throw new WorktreeSessionError({
          reason: "path_escape",
          message: `Worktree path "${candidatePath}" escapes worktreeRoot.`,
        });
      }

      if (
        normalizedTarget === realRoot ||
        !normalizedTarget.startsWith(`${realRoot}${NodePath.sep}`)
      ) {
        throw new WorktreeSessionError({
          reason: "path_escape",
          message: `Worktree path "${candidatePath}" escapes worktreeRoot.`,
        });
      }

      if (NodeFS.existsSync(normalizedTarget)) {
        const realCandidate = NodeFS.realpathSync(normalizedTarget);
        if (realCandidate === realRoot || !realCandidate.startsWith(`${realRoot}${NodePath.sep}`)) {
          throw new WorktreeSessionError({
            reason: "path_escape",
            message: `Worktree path "${candidatePath}" symlink escapes worktreeRoot.`,
          });
        }
        return realCandidate;
      }

      // Verify nearest existing ancestor does not symlink outside realRoot
      let probe = NodePath.dirname(normalizedTarget);
      while (probe !== realRoot && !NodeFS.existsSync(probe)) {
        const parent = NodePath.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
      if (NodeFS.existsSync(probe)) {
        const realProbe = NodeFS.realpathSync(probe);
        if (realProbe !== realRoot && !realProbe.startsWith(`${realRoot}${NodePath.sep}`)) {
          throw new WorktreeSessionError({
            reason: "path_escape",
            message: `Worktree parent path "${probe}" symlink escapes worktreeRoot.`,
          });
        }
      }
      return normalizedTarget;
    },
    catch: (cause) =>
      isWorktreeSessionError(cause)
        ? cause
        : new WorktreeSessionError({
            reason: "path_escape",
            message: `Failed to verify path containment: ${String(cause)}`,
          }),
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

const make = Effect.gen(function* () {
  const ledger = yield* ExecutionLedgerStore;
  const leasePort = yield* LeasePort;
  const yoloYeetOpt = yield* Effect.serviceOption(YoloYeetModeService);

  const resolveEnvYoloSafePaths = (): ReadonlyArray<string> => {
    const raw = process.env.T3CODE_FACTORY_YOLO_SAFE_PATHS ?? "";
    return raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  };

  const prepareSession: WorktreeSessionCoordinator["Service"]["prepareSession"] = Effect.fn(
    "WorktreeSessionCoordinator.prepareSession",
  )(function* (input) {
    if (
      input.repoPath.trim().length === 0 ||
      input.worktreeRoot.trim().length === 0 ||
      input.correlationId.trim().length === 0 ||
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

    const baseSha = yield* runGitChecked(
      repoRoot,
      ["rev-parse", "--verify", `${input.baseRef}^{commit}`],
      "rev-parse baseRef",
    );
    const preRunTreeSha = yield* runGitChecked(
      repoRoot,
      ["rev-parse", "--verify", `${baseSha}^{tree}`],
      "rev-parse base tree",
    );

    const sessionSlug = sanitizeSegment(input.sessionKey ?? input.correlationId);
    const branchName = input.branchName?.trim() || `factory/${sessionSlug}`;
    const rawTargetPath = NodePath.join(input.worktreeRoot, sessionSlug);
    const workspacePath = yield* assertContainedPath(input.worktreeRoot, rawTargetPath);

    let reused = false;
    if (NodeFS.existsSync(workspacePath)) {
      const existingStatus = yield* runGitChecked(
        workspacePath,
        ["status", "--porcelain"],
        "status on reused worktree",
      );
      if (existingStatus.length > 0) {
        return yield* new WorktreeSessionError({
          reason: "dirty_worktree",
          message: `Cannot reuse worktree at "${workspacePath}" because it has uncommitted changes.`,
        });
      }
      const currentBranch = yield* runGitChecked(
        workspacePath,
        ["rev-parse", "--abbrev-ref", "HEAD"],
        "abbrev-ref on reused worktree",
      );
      if (currentBranch !== branchName) {
        return yield* new WorktreeSessionError({
          reason: "ancestry_violation",
          message: `Reused worktree is on branch "${currentBranch}", expected "${branchName}".`,
        });
      }
      const ancestorCheck = yield* runGit(workspacePath, [
        "merge-base",
        "--is-ancestor",
        baseSha,
        "HEAD",
      ]);
      if (ancestorCheck.code !== 0) {
        return yield* new WorktreeSessionError({
          reason: "ancestry_violation",
          message: `Reused worktree HEAD is not a descendant of baseSha ${baseSha}.`,
        });
      }
      reused = true;
    } else {
      const branchExists = yield* runGit(repoRoot, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${branchName}`,
      ]);
      if (branchExists.code === 0) {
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
        yield* runGitChecked(
          repoRoot,
          ["worktree", "add", "--", workspacePath, branchName],
          "worktree add existing branch",
        );
      } else {
        yield* runGitChecked(
          repoRoot,
          ["worktree", "add", "-b", branchName, "--", workspacePath, baseSha],
          "worktree add new branch",
        );
      }
    }

    const finalWorkspacePath = yield* assertContainedPath(input.worktreeRoot, workspacePath);
    const realWorktreeRoot = yield* Effect.sync(() => {
      try {
        return NodeFS.realpathSync(NodePath.resolve(input.worktreeRoot));
      } catch {
        return NodePath.resolve(input.worktreeRoot);
      }
    });
    const lockfileDigest = yield* computeLockfileDigest(finalWorkspacePath);

    // Best-effort sync of workspace/repo/base metadata onto correlation if it already exists
    const corrOpt = yield* ledger.getCorrelationById(input.correlationId).pipe(
      Effect.mapError(
        (err) =>
          new WorktreeSessionError({
            reason: "ledger_error",
            message: `Failed reading correlation ${input.correlationId}: ${err.message}`,
          }),
      ),
    );
    if (Option.isSome(corrOpt)) {
      const looksLikeBranchName = !/^[0-9a-fA-F]{40}$/.test(input.baseRef.trim());
      yield* ledger
        .updateCorrelation(input.correlationId, {
          preRunTreeSha: corrOpt.value.preRunTreeSha ?? preRunTreeSha,
          prBranch: branchName,
          repoPath: corrOpt.value.repoPath ?? repoRoot,
          worktreeRoot: corrOpt.value.worktreeRoot ?? realWorktreeRoot,
          workspacePath: finalWorkspacePath,
          baseSha,
          ...(corrOpt.value.baseBranch === null && looksLikeBranchName
            ? { baseBranch: input.baseRef.trim() }
            : {}),
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new WorktreeSessionError({
                reason: "ledger_error",
                message: `Failed updating correlation ${input.correlationId}: ${err.message}`,
              }),
          ),
        );
    }

    return {
      workspacePath: finalWorkspacePath,
      branchName,
      baseSha,
      preRunTreeSha,
      lockfileDigest,
      reused,
    };
  });

  const finalizeCandidate: WorktreeSessionCoordinator["Service"]["finalizeCandidate"] = Effect.fn(
    "WorktreeSessionCoordinator.finalizeCandidate",
  )(function* (input) {
    // 1. Verify active C1 lease fence BEFORE touching or recording candidate state
    const fenceResult = yield* leasePort
      .verifyActiveFence({
        requestId: input.requestId,
        stepId: input.stepId,
        attemptId: input.attemptId,
        fenceToken: input.leaseFence,
        workerId: input.workerId,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new WorktreeSessionError({
              reason: "stale_fence",
              message: `Lease fence verification failed: ${err.message}`,
            }),
        ),
      );

    if (!fenceResult.valid) {
      return yield* new WorktreeSessionError({
        reason: "stale_fence",
        message: `Refusing to finalize candidate under invalid lease fence (${fenceResult.reason ?? "unknown"}): ${fenceResult.message ?? "lease fence rejected"}`,
      });
    }

    // 2. Enforce strict path containment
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

    // 3. Require clean working tree (all changes must be committed)
    const porcelain = yield* runGitChecked(
      verifiedWorkspacePath,
      ["status", "--porcelain"],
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
      ["rev-parse", "HEAD^{tree}"],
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
    if ((input.requireCommitAdvance ?? true) && headSha === input.baseSha) {
      return yield* new WorktreeSessionError({
        reason: "no_commit_advance",
        message: `Worktree HEAD (${headSha}) did not advance beyond baseSha (${input.baseSha}).`,
      });
    }

    // 5. Compute changed paths & deterministic build digest
    const diffOut = yield* runGitChecked(
      verifiedWorkspacePath,
      ["diff", "--name-only", `${input.baseSha}..${headSha}`],
      "diff --name-only",
    );
    const changedPaths = diffOut
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .toSorted();

    const lockfileDigest =
      input.lockfileDigest ?? (yield* computeLockfileDigest(verifiedWorkspacePath));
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
    // N-3: When the candidate worktree contains a built web output directory (`dist/`), compute
    // the exact `web-build:<24-hex>` identity matching `WebVerifierPlugin` so verification never
    // fails with `build_mismatch` on a hook-produced manifest!
    const detectedWebBuildId =
      input.buildId?.trim() ||
      (yield* Effect.tryPromise({
        try: () => computeDirectoryBuildId(verifiedWorkspacePath),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null)));
    const buildId =
      detectedWebBuildId ?? `build:${headSha.slice(0, 12)}:${buildDigest.slice(0, 12)}`;

    // 5b. H-5 & H-6: When YoloYeetModeService is mounted, sync sticky YOLO/YEET provenance
    // and evaluate real git-reading Partial YOLO clearance directly against the git repo.
    let resolvedSensitiveClearedBy: SensitiveClearedBy | null = input.sensitiveClearedBy ?? null;
    let resolvedSensitivePaths: ReadonlyArray<string> = input.sensitivePaths ?? [];

    if (Option.isSome(yoloYeetOpt)) {
      const modeOpt = yield* yoloYeetOpt.value
        .getModeStateByRequest(input.requestId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(modeOpt)) {
        const mode = modeOpt.value;
        if (mode.yoloEnabled || mode.yeetEnabled || mode.yoloBuilt || mode.yeetBuilt) {
          yield* ledger
            .markBuiltModes({
              correlationId: input.correlationId,
              yoloEnabled: mode.yoloEnabled,
              yeetEnabled: mode.yeetEnabled,
              yoloBuilt: mode.yoloEnabled || mode.yoloBuilt,
              yeetBuilt: mode.yeetEnabled || mode.yeetBuilt,
              ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
            })
            .pipe(Effect.ignore);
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
    const porcelain = yield* runGitChecked(
      verifiedWorkspacePath,
      ["status", "--porcelain"],
      "status before cleanup",
    );
    if (porcelain.length > 0) {
      return yield* new WorktreeSessionError({
        reason: "dirty_worktree",
        message: "Refusing to remove dirty worktree with uncommitted changes.",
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
    yield* runGitChecked(
      repoRoot,
      ["worktree", "remove", "--", verifiedWorkspacePath],
      "worktree remove",
    );
    return { removed: true };
  });

  return WorktreeSessionCoordinator.of({
    prepareSession,
    finalizeCandidate,
    cleanupSession,
  });
});

export const layer: Layer.Layer<
  WorktreeSessionCoordinator,
  never,
  ExecutionLedgerStore | LeasePort
> = Layer.effect(WorktreeSessionCoordinator, make);
