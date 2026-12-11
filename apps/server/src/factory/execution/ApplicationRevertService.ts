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
      if (existing.status === "conflict_parked") {
        return {
          operation: existing,
          adoptedExisting: true,
          exactTreeMatch: null,
        };
      }
    }

    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const revertId = Option.isSome(existingOpt)
      ? existingOpt.value.revertId
      : `rev-${NodeCrypto.randomUUID().slice(0, 12)}`;
    const revertBranch = Option.isSome(existingOpt)
      ? existingOpt.value.revertBranch
      : `factory/revert-${sanitizeSlug(revertId)}`;

    let operation: RevertOperationRecord = Option.isSome(existingOpt)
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
    NodeFS.mkdirSync(input.worktreeRoot, { recursive: true });
    const realWorktreeRoot = NodeFS.realpathSync(NodePath.resolve(input.worktreeRoot));
    const wtPath = NodePath.join(
      realWorktreeRoot,
      `revert-${sanitizeSlug(revertId)}-${NodeCrypto.randomUUID().slice(0, 6)}`,
    );

    const baseSha = yield* runGitChecked(
      repoRoot,
      ["rev-parse", "--verify", `${input.baseBranch}^{commit}`],
      "rev-parse baseBranch",
    );

    const targets: ReadonlyArray<string> =
      sourceCorrelation.mergeMethod === "rebase"
        ? input.sourceLandedShas !== undefined && input.sourceLandedShas.length > 0
          ? [...input.sourceLandedShas].toReversed()
          : [sourceCorrelation.mergeCommitSha]
        : [sourceCorrelation.mergeCommitSha];

    let revertCommitSha: string | null = operation.revertCommitSha;
    let conflicted = false;

    yield* Effect.ensuring(
      Effect.gen(function* () {
        if (revertCommitSha === null) {
          const branchExists = yield* runGit(repoRoot, [
            "show-ref",
            "--verify",
            "--quiet",
            `refs/heads/${revertBranch}`,
          ]);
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

        // 5. Run verification checks before opening PR
        if (input.runVerificationCheck !== undefined && revertCommitSha !== null) {
          const check = yield* input.runVerificationCheck({
            workspacePath: wtPath,
            revertCommitSha,
          });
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

        // 8. Verify target tree parity (`git diff --exit-code <preRunTreeSha> <postRevertTreeSha>`)
        const postRevertTreeSha =
          input.resolvePostRevertTreeSha !== undefined
            ? yield* input.resolvePostRevertTreeSha({
                repoPath: repoRoot,
                baseBranch: input.baseBranch,
                mergeCommitSha: mergedSha ?? revertCommitSha!,
              })
            : yield* runGitChecked(
                repoRoot,
                ["rev-parse", "--verify", `${input.baseBranch}^{tree}`],
                "rev-parse post-revert tree",
              );

        let exactTreeMatch: boolean | null = null;
        if (sourceCorrelation.preRunTreeSha !== null) {
          const treeDiff = yield* runGit(repoRoot, [
            "diff",
            "--exit-code",
            sourceCorrelation.preRunTreeSha,
            postRevertTreeSha,
          ]);
          exactTreeMatch = treeDiff.code === 0;
        }

        const completedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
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
