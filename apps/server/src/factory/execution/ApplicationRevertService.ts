// @effect-diagnostics nodeBuiltinImport:off -- Uses node:child_process/crypto/fs/path for isolated git revert worktree operations.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ProjectRolePort, type ProjectRoleSession } from "../c1/ports/ProjectRolePort.ts";
import {
  ExecutionLedgerStore,
  type ExecutionMergeMethod,
  type RevertOperationRecord,
} from "./ExecutionLedgerStore.ts";
import { GitHubPrTransportPort, type RemotePullRequestView } from "./GitHubPrDeliveryService.ts";

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export class ApplicationRevertError extends Schema.TaggedError<ApplicationRevertError>()(
  "ApplicationRevertError",
  {
    reason: Schema.Literals([
      "not_permitted",
      "not_found",
      "invalid_state",
      "conflict_parked",
      "verification_failed",
      "git_error",
      "transport_error",
      "ledger_error",
    ]),
    message: Schema.String,
    revertOperation: Schema.optional(Schema.Unknown),
  },
) {}

export interface RevertRunInput {
  readonly session: ProjectRoleSession;
  readonly sourceCorrelationId: string;
  readonly repo: string;
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly baseBranch: string;
  readonly reason: string;
  /** Optional explicit ordered commit SHAs (oldest first) for `rebase` merge reverts. */
  readonly sourceLandedShas?: ReadonlyArray<string>;
  readonly revertMergeMethod?: ExecutionMergeMethod;
  /** When true, retries a previously `conflict_parked` revert operation instead of adopting it. */
  readonly retryConflict?: boolean;
  /** Optional verification callback run on the isolated revert worktree before opening the PR. */
  readonly runVerificationCheck?: (input: {
    readonly workspacePath: string;
    readonly revertCommitSha: string;
  }) => Effect.Effect<{ readonly ok: boolean; readonly detail?: string }, never>;
  /** Optional override to read post-revert tree SHA after merge (defaults to `git rev-parse <baseBranch>^{tree}` in repoPath). */
  readonly resolvePostRevertTreeSha?: (input: {
    readonly repoPath: string;
    readonly baseBranch: string;
    readonly mergeCommitSha: string;
  }) => Effect.Effect<string, ApplicationRevertError>;
  readonly nowMs?: number;
}

export interface RevertRunResult {
  readonly operation: RevertOperationRecord;
  readonly adoptedExisting: boolean;
  readonly exactTreeMatch: boolean | null;
}

export class ApplicationRevertService extends Context.Service<
  ApplicationRevertService,
  {
    readonly revertRun: (
      input: RevertRunInput,
    ) => Effect.Effect<RevertRunResult, ApplicationRevertError>;
  }
>()("t3/factory/execution/ApplicationRevertService") {}

const buildIsolatedGitEnv = (cwd: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? cwd,
  LANG: "C",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Factory Revert Operator",
  GIT_AUTHOR_EMAIL: "factory-revert@local",
  GIT_COMMITTER_NAME: "Factory Revert Operator",
  GIT_COMMITTER_EMAIL: "factory-revert@local",
});

const runGit = (
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<
  { readonly stdout: string; readonly stderr: string; readonly code: number },
  ApplicationRevertError
> =>
  Effect.callback((resume) => {
    const env = buildIsolatedGitEnv(cwd);
    const child = NodeChildProcess.execFile(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "advice.detachedHead=false",
        "-c",
        "user.name=Factory Revert Operator",
        "-c",
        "user.email=factory-revert@local",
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
  });

const runGitChecked = Effect.fn("ApplicationRevertService.runGitChecked")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  label: string,
) {
  const res = yield* runGit(cwd, args);
  if (res.code !== 0) {
    return yield* new ApplicationRevertError({
      reason: "git_error",
      message: `git ${label} failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
    });
  }
  return res.stdout.trim();
});

const sanitizeSlug = (raw: string): string => {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "revert";
};

const buildRevertMarker = (revertId: string, sourceCorrelationId: string): string =>
  `<!-- factory-revert-marker:${revertId}:${sourceCorrelationId} -->`;

const make = Effect.gen(function* () {
  const roles = yield* ProjectRolePort;
  const ledger = yield* ExecutionLedgerStore;
  const transport = yield* GitHubPrTransportPort;

  const assertOperatorOrOwner = Effect.fn("ApplicationRevertService.assertOperatorOrOwner")(
    function* (session: ProjectRoleSession, projectId: string) {
      const principalOpt = yield* roles.resolveActor(session).pipe(
        Effect.mapError(
          (err) =>
            new ApplicationRevertError({
              reason: "not_permitted",
              message: `Actor resolution failed: ${err.message}`,
            }),
        ),
      );
      if (Option.isNone(principalOpt)) {
        return yield* new ApplicationRevertError({
          reason: "not_permitted",
          message: "Unauthenticated session cannot execute application revert.",
        });
      }
      const principal = principalOpt.value;
      const typedProjectId = ProjectId.make(projectId);
      const projectRoles = principal.rolesByProject[typedProjectId] ?? [];
      const isAuthorized =
        principal.globalOperator ||
        projectRoles.includes("operator") ||
        projectRoles.includes("owner");
      if (!isAuthorized) {
        return yield* new ApplicationRevertError({
          reason: "not_permitted",
          message: `Actor "${principal.actorId}" lacks operator or owner role on project "${projectId}" for application revert.`,
        });
      }
      return principal.actorId;
    },
  );

  const revertRun: ApplicationRevertService["Service"]["revertRun"] = Effect.fn(
    "ApplicationRevertService.revertRun",
  )(function* (input) {
    if (input.reason.trim().length === 0) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: "Revert reason must be non-empty.",
      });
    }

    // 1. Load source correlation
    const corrOpt = yield* ledger.getCorrelationById(input.sourceCorrelationId).pipe(
      Effect.mapError(
        (err) =>
          new ApplicationRevertError({
            reason: "ledger_error",
            message: `Failed loading correlation ${input.sourceCorrelationId}: ${err.message}`,
          }),
      ),
    );
    if (Option.isNone(corrOpt)) {
      return yield* new ApplicationRevertError({
        reason: "not_found",
        message: `Source correlation ${input.sourceCorrelationId} not found.`,
      });
    }
    const sourceCorrelation = corrOpt.value;

    // 2. Authenticate operator/owner via ProjectRolePort
    const actorId = yield* assertOperatorOrOwner(input.session, sourceCorrelation.projectId);

    if (sourceCorrelation.mergeCommitSha === null || sourceCorrelation.mergeMethod === null) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: `Correlation ${sourceCorrelation.correlationId} has no recorded merge commit/method to revert.`,
      });
    }

    // 2b. H-4: Refuse any mismatch against server-bound correlation repo/repoPath/baseBranch/worktreeRoot.
    if (sourceCorrelation.repo !== null && sourceCorrelation.repo !== input.repo) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: `Revert repo "${input.repo}" does not match server-bound correlation repo "${sourceCorrelation.repo}".`,
      });
    }
    if (
      sourceCorrelation.baseBranch !== null &&
      sourceCorrelation.baseBranch !== input.baseBranch
    ) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: `Revert baseBranch "${input.baseBranch}" does not match server-bound correlation baseBranch "${sourceCorrelation.baseBranch}".`,
      });
    }
    if (
      sourceCorrelation.repoPath !== null &&
      NodePath.resolve(sourceCorrelation.repoPath) !== NodePath.resolve(input.repoPath)
    ) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: "Revert repoPath does not match server-bound correlation repoPath.",
      });
    }
    if (
      sourceCorrelation.worktreeRoot !== null &&
      NodePath.resolve(sourceCorrelation.worktreeRoot) !== NodePath.resolve(input.worktreeRoot)
    ) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: "Revert worktreeRoot does not match server-bound correlation worktreeRoot.",
      });
    }

    // 3. Idempotent adoption on retry
    const existingOpt = yield* ledger
      .findRevertBySourceCorrelation(sourceCorrelation.correlationId)
      .pipe(
        Effect.mapError(
          (err) =>
            new ApplicationRevertError({
              reason: "ledger_error",
              message: `Failed checking existing revert operations: ${err.message}`,
            }),
        ),
      );

    if (Option.isSome(existingOpt)) {
      const existing = existingOpt.value;
      if (existing.status === "verified_restored") {
        return {
          operation: existing,
          adoptedExisting: true,
          exactTreeMatch: existing.exactTreeMatch,
        };
      }
      if (existing.status === "conflict_parked" && input.retryConflict !== true) {
        return {
          operation: existing,
          adoptedExisting: true,
          exactTreeMatch: null,
        };
      }
    }

    const adoptExistingRecord =
      Option.isSome(existingOpt) &&
      existingOpt.value.status !== "conflict_parked" &&
      existingOpt.value.status !== "failed";
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const revertId = adoptExistingRecord
      ? existingOpt.value.revertId
      : `rev-${NodeCrypto.randomUUID().slice(0, 12)}`;
    const revertBranch = adoptExistingRecord
      ? existingOpt.value.revertBranch
      : `factory/revert-${sanitizeSlug(revertId)}`;

    let operation: RevertOperationRecord = adoptExistingRecord
      ? existingOpt.value
      : yield* ledger
          .recordRevertOperation({
            revertId,
            sourceCorrelationId: sourceCorrelation.correlationId,
            sourcePrNumber: sourceCorrelation.prNumber,
            sourceMergeSha: sourceCorrelation.mergeCommitSha,
            sourceMergeMethod: sourceCorrelation.mergeMethod,
            preRunTreeSha: sourceCorrelation.preRunTreeSha,
            revertBranch,
            status: "planned",
            actorId,
            reason: input.reason.trim(),
            nowMs,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new ApplicationRevertError({
                  reason: "ledger_error",
                  message: `Failed recording revert operation: ${err.message}`,
                }),
            ),
          );

    // 4. Create compensating commit on new `factory/revert-<id>` branch in an isolated git worktree
    const repoRoot = yield* Effect.try({
      try: () => NodeFS.realpathSync(NodePath.resolve(input.repoPath)),
      catch: (cause) =>
        new ApplicationRevertError({
          reason: "git_error",
          message: `Invalid repoPath: ${String(cause)}`,
        }),
    });
    const realWorktreeRoot = yield* Effect.try({
      try: () => {
        NodeFS.mkdirSync(input.worktreeRoot, { recursive: true });
        return NodeFS.realpathSync(NodePath.resolve(input.worktreeRoot));
      },
      catch: (cause) =>
        new ApplicationRevertError({
          reason: "git_error",
          message: `Invalid worktreeRoot: ${String(cause)}`,
        }),
    });
    const wtPath = NodePath.join(
      realWorktreeRoot,
      `revert-${sanitizeSlug(revertId)}-${NodeCrypto.randomUUID().slice(0, 6)}`,
    );

    // H-3: Fetch remote `origin` when configured so real GitHub merge commits exist locally before revert!
    const originRemoteCheck = yield* runGit(repoRoot, ["remote", "get-url", "origin"]);
    const hasOriginRemote =
      originRemoteCheck.code === 0 && originRemoteCheck.stdout.trim().length > 0;
    if (hasOriginRemote) {
      yield* runGitChecked(repoRoot, ["fetch", "origin"], "fetch origin");
    }

    const remoteBaseRef = `refs/remotes/origin/${input.baseBranch}`;
    const hasRemoteBaseRef =
      hasOriginRemote &&
      (yield* runGit(repoRoot, ["show-ref", "--verify", "--quiet", remoteBaseRef])).code === 0;
    const effectiveBaseRef = hasRemoteBaseRef ? remoteBaseRef : input.baseBranch;

    const baseSha = yield* runGitChecked(
      repoRoot,
      ["rev-parse", "--verify", `${effectiveBaseRef}^{commit}`],
      "rev-parse baseBranch",
    );

    const authoritativeLandedShas =
      sourceCorrelation.sourceLandedShas.length > 0
        ? sourceCorrelation.sourceLandedShas
        : input.sourceLandedShas;
    const targets: ReadonlyArray<string> =
      sourceCorrelation.mergeMethod === "rebase"
        ? authoritativeLandedShas !== undefined && authoritativeLandedShas.length > 0
          ? [...authoritativeLandedShas].toReversed()
          : [sourceCorrelation.mergeCommitSha]
        : [sourceCorrelation.mergeCommitSha];

    let revertCommitSha: string | null = operation.revertCommitSha;
    let conflicted = false;

    const runDefaultRevertIntegrityCheck = Effect.fn(
      "ApplicationRevertService.runDefaultRevertIntegrityCheck",
    )(function* (workspacePath: string, expectedRevertSha: string) {
      const statusRes = yield* runGit(workspacePath, ["status", "--porcelain"]);
      if (statusRes.code !== 0 || statusRes.stdout.trim().length > 0) {
        return {
          ok: false as const,
          detail: "Revert worktree is not clean before PR open.",
        };
      }
      const headRes = yield* runGit(workspacePath, ["rev-parse", "--verify", "HEAD"]);
      if (headRes.code !== 0 || headRes.stdout.trim() !== expectedRevertSha) {
        return {
          ok: false as const,
          detail: `Revert worktree HEAD (${headRes.stdout.trim()}) does not match expected revertCommitSha (${expectedRevertSha}).`,
        };
      }
      const diffStatRes = yield* runGit(workspacePath, [
        "diff",
        "--stat",
        `${baseSha}..${expectedRevertSha}`,
      ]);
      if (diffStatRes.code !== 0 || diffStatRes.stdout.trim().length === 0) {
        return {
          ok: false as const,
          detail: "Revert commit produced an empty diff relative to base.",
        };
      }
      const fsckRes = yield* runGit(workspacePath, [
        "fsck",
        "--no-progress",
        "--connectivity-only",
      ]);
      if (fsckRes.code !== 0) {
        return {
          ok: false as const,
          detail: `git fsck failed on revert worktree: ${fsckRes.stderr.trim() || fsckRes.stdout.trim()}`,
        };
      }
      return { ok: true as const };
    });

    yield* Effect.ensuring(
      Effect.gen(function* () {
        const branchExists = yield* runGit(repoRoot, [
          "show-ref",
          "--verify",
          "--quiet",
          `refs/heads/${revertBranch}`,
        ]);

        if (revertCommitSha !== null) {
          // H-3: On retry of an existing `checking`/`pr_opened` operation, re-materialize the
          // isolated worktree from the stored revert branch or commit SHA so verification & push succeed!
          if (branchExists.code === 0) {
            yield* runGitChecked(
              repoRoot,
              ["worktree", "add", "--", wtPath, revertBranch],
              "worktree add existing revert branch on retry",
            );
          } else {
            yield* runGitChecked(
              repoRoot,
              ["worktree", "add", "-b", revertBranch, "--", wtPath, revertCommitSha],
              "worktree add revert commit on retry",
            );
          }
        } else {
          if (branchExists.code === 0) {
            yield* runGitChecked(
              repoRoot,
              ["worktree", "add", "--", wtPath, revertBranch],
              "worktree add existing revert branch",
            );
            revertCommitSha = yield* runGitChecked(
              wtPath,
              ["rev-parse", "HEAD"],
              "rev-parse revert HEAD",
            );
          } else {
            yield* runGitChecked(
              repoRoot,
              ["worktree", "add", "-b", revertBranch, "--", wtPath, baseSha],
              "worktree add revert branch",
            );

            const mainlineArgs = sourceCorrelation.mergeMethod === "merge" ? ["-m", "1"] : [];
            for (const targetSha of targets) {
              const revRes = yield* runGit(wtPath, [
                "revert",
                "--no-commit",
                ...mainlineArgs,
                targetSha,
              ]);
              if (revRes.code !== 0) {
                const unmerged = yield* runGit(wtPath, ["ls-files", "--unmerged"]);
                if (unmerged.stdout.trim().length > 0) {
                  yield* runGit(wtPath, ["revert", "--abort"]).pipe(Effect.ignore);
                  conflicted = true;
                  return;
                }
                return yield* new ApplicationRevertError({
                  reason: "git_error",
                  message: `git revert ${targetSha} failed: ${revRes.stderr.trim() || revRes.stdout.trim()}`,
                });
              }
            }

            const stagedDiff = yield* runGit(wtPath, ["diff", "--cached", "--quiet"]);
            if (stagedDiff.code === 0) {
              return yield* new ApplicationRevertError({
                reason: "invalid_state",
                message: "Revert produced an empty diff (change is already reverted).",
              });
            }

            const commitMsg = `Revert PR #${sourceCorrelation.prNumber ?? "unknown"} (${sourceCorrelation.mergeCommitSha!.slice(0, 12)})\n\nReason: ${input.reason.trim()}`;
            yield* runGitChecked(wtPath, ["commit", "-m", commitMsg], "commit revert");
            revertCommitSha = yield* runGitChecked(
              wtPath,
              ["rev-parse", "HEAD"],
              "rev-parse revert commit",
            );
          }

          operation = yield* ledger
            .updateRevertOperation(revertId, {
              revertCommitSha,
              status: "checking",
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ApplicationRevertError({
                    reason: "ledger_error",
                    message: `Failed updating revert operation with commit SHA: ${err.message}`,
                  }),
              ),
            );
        }

        // 5. H-3: Always run verification checks before opening/merging PR (never silently skipped!)
        if (revertCommitSha !== null) {
          const check =
            input.runVerificationCheck !== undefined
              ? yield* input.runVerificationCheck({
                  workspacePath: wtPath,
                  revertCommitSha,
                })
              : yield* runDefaultRevertIntegrityCheck(wtPath, revertCommitSha);
          if (!check.ok) {
            yield* ledger
              .updateRevertOperation(revertId, {
                status: "failed",
                errorMessage: check.detail ?? "Revert verification check failed.",
                completedAtMs: yield* Clock.currentTimeMillis,
              })
              .pipe(Effect.ignore);
            return yield* new ApplicationRevertError({
              reason: "verification_failed",
              message: `Revert verification failed: ${check.detail ?? "check returned ok=false"}`,
            });
          }
        }

        // 6. Push branch & open/adopt ONE revert PR
        const marker = buildRevertMarker(revertId, sourceCorrelation.correlationId);
        const existingPrs = yield* transport
          .findPullRequests({
            repo: input.repo,
            baseBranch: input.baseBranch,
            headBranch: revertBranch,
            requestMarker: marker,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new ApplicationRevertError({
                  reason: "transport_error",
                  message: `Failed searching existing revert PRs: ${err.message}`,
                }),
            ),
          );

        const matchingPrs = existingPrs.filter(
          (pr) =>
            (pr.baseBranch === input.baseBranch && pr.headBranch === revertBranch) ||
            pr.body.includes(marker),
        );

        let activePr: RemotePullRequestView | undefined = matchingPrs.find(
          (pr) => pr.state === "open" || pr.state === "merged",
        );

        if (activePr === undefined) {
          yield* transport
            .pushBranch({
              repo: input.repo,
              workspacePath: wtPath,
              branchName: revertBranch,
              headSha: revertCommitSha!,
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ApplicationRevertError({
                    reason: "transport_error",
                    message: `Failed pushing revert branch ${revertBranch}: ${err.message}`,
                  }),
              ),
            );

          activePr = yield* transport
            .createPullRequest({
              repo: input.repo,
              baseBranch: input.baseBranch,
              headBranch: revertBranch,
              title: `Revert: PR #${sourceCorrelation.prNumber ?? sourceCorrelation.correlationId}`,
              body: [
                `## Application Revert`,
                `- Revert ID: \`${revertId}\``,
                `- Source Correlation: \`${sourceCorrelation.correlationId}\``,
                `- Source Merge Commit: \`${sourceCorrelation.mergeCommitSha}\` (${sourceCorrelation.mergeMethod})`,
                `- Authorized Operator: \`${actorId}\``,
                `- Reason: ${input.reason.trim()}`,
                "",
                marker,
              ].join("\n"),
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ApplicationRevertError({
                    reason: "transport_error",
                    message: `Failed creating revert PR: ${err.message}`,
                  }),
              ),
            );
        }

        operation = yield* ledger
          .updateRevertOperation(revertId, {
            revertPrNumber: activePr.prNumber,
            revertPrUrl: activePr.prUrl,
            status: activePr.state === "merged" ? "merged" : "pr_opened",
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new ApplicationRevertError({
                  reason: "ledger_error",
                  message: `Failed recording revert PR #${activePr.prNumber}: ${err.message}`,
                }),
            ),
          );

        // 7. Merge revert PR via authorized provider merge API
        let mergedSha = activePr.mergeCommitSha ?? null;
        if (activePr.state !== "merged") {
          const mergeRes = yield* transport
            .mergePullRequest({
              repo: input.repo,
              prNumber: activePr.prNumber,
              expectedHeadSha: revertCommitSha!,
              mergeMethod: input.revertMergeMethod ?? "squash",
              commitTitle: `Revert: PR #${sourceCorrelation.prNumber ?? sourceCorrelation.correlationId}`,
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ApplicationRevertError({
                    reason: "transport_error",
                    message: `Failed merging revert PR #${activePr.prNumber}: ${err.message}`,
                  }),
              ),
            );
          if (!mergeRes.merged) {
            return yield* new ApplicationRevertError({
              reason: "transport_error",
              message: `Provider merge API refused revert PR #${activePr.prNumber}.`,
            });
          }
          mergedSha = mergeRes.mergeCommitSha;
        }

        operation = yield* ledger
          .updateRevertOperation(revertId, {
            status: "merged",
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new ApplicationRevertError({
                  reason: "ledger_error",
                  message: `Failed marking revert merged: ${err.message}`,
                }),
            ),
          );

        // 8. H-3 & N-5: Fetch remote (when present) and enforce tree parity BEFORE setting `verified_restored`!
        if (hasOriginRemote && input.resolvePostRevertTreeSha === undefined) {
          const postFetchRes = yield* runGit(repoRoot, ["fetch", "origin"]);
          if (postFetchRes.code !== 0) {
            return yield* new ApplicationRevertError({
              reason: "git_error",
              message: `Post-merge git fetch origin failed before parity verification (exit ${postFetchRes.code}): ${postFetchRes.stderr.trim() || postFetchRes.stdout.trim()}`,
            });
          }
        }
        const postRevertRef = hasRemoteBaseRef ? remoteBaseRef : input.baseBranch;
        const postRevertTreeSha =
          input.resolvePostRevertTreeSha !== undefined
            ? yield* input.resolvePostRevertTreeSha({
                repoPath: repoRoot,
                baseBranch: input.baseBranch,
                mergeCommitSha: mergedSha ?? revertCommitSha!,
              })
            : yield* runGitChecked(
                repoRoot,
                ["rev-parse", "--verify", `${postRevertRef}^{tree}`],
                "rev-parse post-revert tree",
              );

        const recordedPreRunTreeSha = sourceCorrelation.preRunTreeSha?.trim() ?? "";
        let exactTreeMatch: boolean | null = null;
        let parityVerified = false;
        let parityErrorMessage: string | null = null;

        if (recordedPreRunTreeSha.length === 0) {
          // H-3: NEVER report `verified_restored` when preRunTreeSha is missing! Fail closed.
          exactTreeMatch = false;
          parityVerified = false;
          parityErrorMessage = `missing_pre_run_tree: Correlation ${sourceCorrelation.correlationId} has no recorded preRunTreeSha; refusing to mark revert verified_restored.`;
        } else {
          const treeDiff = yield* runGit(repoRoot, [
            "diff",
            "--exit-code",
            recordedPreRunTreeSha,
            postRevertTreeSha,
          ]);
          if (treeDiff.code === 0) {
            exactTreeMatch = true;
            parityVerified = true;
          } else {
            exactTreeMatch = false;
            // N-5: Resolve actual pre-merge parent commit & tree (`<firstTarget>^1^{tree}`) so
            // unrelated PRs landed BEFORE or AFTER `sourceMergeSha` do not cause false parity failures,
            // while bogus/post-merge `preRunTreeSha` or incomplete reverts still fail closed!
            const firstTarget = targets[0] ?? sourceCorrelation.mergeCommitSha;
            const preMergeParentShaRes = yield* runGit(repoRoot, [
              "rev-parse",
              "--verify",
              `${firstTarget}^1`,
            ]);
            const preMergeParentTreeRes = yield* runGit(repoRoot, [
              "rev-parse",
              "--verify",
              `${firstTarget}^1^{tree}`,
            ]);
            const sourceMergeTreeRes = yield* runGit(repoRoot, [
              "rev-parse",
              "--verify",
              `${sourceCorrelation.mergeCommitSha}^{tree}`,
            ]);
            const preMergeParentSha =
              preMergeParentShaRes.code === 0 ? preMergeParentShaRes.stdout.trim() : null;
            const preMergeParentTree =
              preMergeParentTreeRes.code === 0 ? preMergeParentTreeRes.stdout.trim() : null;
            const sourceMergeTree =
              sourceMergeTreeRes.code === 0 ? sourceMergeTreeRes.stdout.trim() : null;

            const touchedPaths = new Set<string>();
            const manifestOpt = yield* ledger
              .getLatestCandidateManifest(sourceCorrelation.correlationId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(manifestOpt)) {
              for (const p of manifestOpt.value.changedPaths) {
                touchedPaths.add(p);
              }
            }
            for (const targetSha of targets) {
              const dt = yield* runGit(repoRoot, [
                "diff-tree",
                "--no-commit-id",
                "--name-only",
                "-r",
                "-m",
                "--first-parent",
                targetSha,
              ]);
              if (dt.code === 0) {
                for (const line of dt.stdout.split("\n")) {
                  const trimmed = line.trim();
                  if (trimmed.length > 0) touchedPaths.add(trimmed);
                }
              }
            }

            const hasPostMergeIntervening = baseSha !== sourceCorrelation.mergeCommitSha;
            let hasPreMergeIntervening = false;
            if (recordedPreRunTreeSha !== sourceMergeTree) {
              if (
                sourceCorrelation.baseSha !== null &&
                preMergeParentSha !== null &&
                sourceCorrelation.baseSha !== preMergeParentSha
              ) {
                const isAnc = yield* runGit(repoRoot, [
                  "merge-base",
                  "--is-ancestor",
                  sourceCorrelation.baseSha,
                  preMergeParentSha,
                ]);
                hasPreMergeIntervening = isAnc.code === 0;
              } else if (
                preMergeParentTree !== null &&
                preMergeParentTree !== recordedPreRunTreeSha &&
                touchedPaths.size > 0
              ) {
                const preDiff = yield* runGit(repoRoot, [
                  "diff",
                  "--exit-code",
                  recordedPreRunTreeSha,
                  preMergeParentTree,
                  "--",
                  ...touchedPaths,
                ]);
                hasPreMergeIntervening = preDiff.code === 0;
              }
            }

            if ((hasPostMergeIntervening || hasPreMergeIntervening) && touchedPaths.size > 0) {
              const comparisonBaseTree = preMergeParentTree ?? recordedPreRunTreeSha;
              const scopedDiff = yield* runGit(repoRoot, [
                "diff",
                "--exit-code",
                comparisonBaseTree,
                postRevertTreeSha,
                "--",
                ...touchedPaths,
              ]);
              parityVerified = scopedDiff.code === 0;
            } else {
              parityVerified = false;
            }
          }
          if (!parityVerified) {
            parityErrorMessage = `tree_parity_mismatch: post-revert tree ${postRevertTreeSha} does not match pre-run tree ${recordedPreRunTreeSha}.`;
          }
        }

        const completedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
        if (!parityVerified) {
          const failureDetail =
            parityErrorMessage ??
            `tree_parity_mismatch: post-revert tree ${postRevertTreeSha} failed parity verification.`;
          operation = yield* ledger
            .updateRevertOperation(revertId, {
              postRevertTreeSha,
              exactTreeMatch: false,
              status: "failed",
              errorMessage: failureDetail,
              completedAtMs,
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ApplicationRevertError({
                    reason: "ledger_error",
                    message: `Failed recording revert parity failure: ${err.message}`,
                  }),
              ),
            );
          return yield* new ApplicationRevertError({
            reason: "verification_failed",
            message: failureDetail,
            revertOperation: operation,
          });
        }

        operation = yield* ledger
          .updateRevertOperation(revertId, {
            postRevertTreeSha,
            exactTreeMatch,
            status: "verified_restored",
            completedAtMs,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new ApplicationRevertError({
                  reason: "ledger_error",
                  message: `Failed finalizing revert operation: ${err.message}`,
                }),
            ),
          );
      }),
      // Always clean up temporary revert worktree (and drop temp branch if conflicted)
      Effect.gen(function* () {
        if (NodeFS.existsSync(wtPath)) {
          yield* runGit(repoRoot, ["worktree", "remove", "--force", "--", wtPath]).pipe(
            Effect.ignore,
          );
        }
        if (conflicted) {
          yield* runGit(repoRoot, ["branch", "-D", revertBranch]).pipe(Effect.ignore);
        }
      }),
    );

    if (conflicted) {
      const completedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const parked = yield* ledger
        .updateRevertOperation(revertId, {
          status: "conflict_parked",
          errorMessage: `Revert of ${sourceCorrelation.mergeCommitSha} conflicted against current ${input.baseBranch}; parked without force-reset.`,
          completedAtMs,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new ApplicationRevertError({
                reason: "ledger_error",
                message: `Failed marking conflict_parked: ${err.message}`,
              }),
          ),
        );
      return {
        operation: parked,
        adoptedExisting: false,
        exactTreeMatch: null,
      };
    }

    return {
      operation,
      adoptedExisting: false,
      exactTreeMatch: operation.exactTreeMatch,
    };
  });

  return ApplicationRevertService.of({
    revertRun,
  });
});

export const layer: Layer.Layer<
  ApplicationRevertService,
  never,
  ProjectRolePort | ExecutionLedgerStore | GitHubPrTransportPort
> = Layer.effect(ApplicationRevertService, make);
