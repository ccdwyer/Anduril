// oxlint-disable effecttsgo/node-builtin-import -- Uses node:child_process/crypto/fs/path for isolated git revert worktree operations.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  FactoryExecutionRevertCheckRefusal,
  REVERT_HELD_UNOPENED,
  REVERT_PR_NOT_CREATED,
} from "@t3tools/contracts/factoryExecution";
import { WebVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort, type ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { ReadOnlyRecoveryGuardPort } from "../ops/backup/ReadOnlyRecoveryGuardPort.ts";
import { runPresetBuildAtRevision } from "../plugins/verifiers/VerifierRunnerFactory.ts";
import { WEB_VERIFIER_PLUGIN_NAME } from "../plugins/verifiers/web/manifest.ts";
import {
  ExecutionLedgerStore,
  type ExecutionMergeMethod,
  type RevertOperationRecord,
} from "./ExecutionLedgerStore.ts";
import {
  GitHubPrTransportError,
  GitHubPrTransportPort,
  type MergeActivity,
  type RemotePullRequestView,
  resolveRepository,
  sanitizeUntrustedPrText,
} from "./GitHubPrDeliveryService.ts";

// Persist intent before dispatch. An empty or stale provider read cannot prove a write failed.
const CREATE_PENDING =
  "Revert PR creation is unconfirmed. Check the revert branch before continuing.";
const isCreatePending = (message: string | null) => message?.startsWith(CREATE_PENDING) ?? false;
// Marks an attempt an owner retired; its branch is still searched before any later create.
const RELEASED_UNOPENED = "Released: the revert PR request went unanswered.";
const MERGE_PENDING = "Revert merge is unconfirmed. Check the pull request before continuing.";
const isMergePending = (message: string | null) => message?.startsWith(MERGE_PENDING) ?? false;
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
      "verification_blocked",
      "git_error",
      "transport_error",
      "ledger_error",
    ]),
    message: Schema.String,
    revertOperation: Schema.optional(Schema.Unknown),
    revertCheck: Schema.optional(FactoryExecutionRevertCheckRefusal),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface RevertRunInput {
  readonly expectedMergeCommitSha?: string;
  readonly expectedPrUrl?: string | null;
  readonly checkTarget?: Effect.Effect<boolean>;
  readonly session: ProjectRoleSession;
  readonly sourceCorrelationId: string;
  readonly repo: string;
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly baseBranch: string;
  readonly reason: string;
  readonly revertMergeMethod?: ExecutionMergeMethod;
  /** When true, retries a previously `conflict_parked` revert operation instead of adopting it. */
  readonly retryConflict?: boolean;
  /** Project check run on the revert commit before the PR opens. `blocked` means it could not run. */
  readonly runVerificationCheck?: (input: {
    readonly workspacePath: string;
    readonly revertCommitSha: string;
  }) => Effect.Effect<
    { readonly ok: boolean; readonly blocked?: boolean; readonly detail?: string },
    never
  >;
  /** Owner-only: publish without a blocked check. Quotes the reason the owner saw; failed checks never qualify. */
  readonly skipBlockedCheck?: { readonly blockedReason: string };
  /**
   * Owner or global operator: GitHub never answered this branch's PR request and shows no PR
   * from it, so retire the held attempt and rebuild on the current base.
   */
  readonly releaseUnopenedPr?: { readonly revertBranch: string };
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

const decodeWebPreset = Schema.decodeUnknownOption(Schema.fromJsonString(WebVerifierPresetConfig));
const decodeOutputDir = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ buildOutputDir: Schema.optional(Schema.String) })),
);

/** The rollback check: the reverted tree builds with the project's pinned web preset recipe. */
export const runRevertBuildCheck = Effect.fn("ApplicationRevertService.runRevertBuildCheck")(
  function* (input: {
    readonly projectId: string;
    readonly workspacePath: string;
    readonly revertCommitSha: string;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const blocked = (detail: string) => ({ ok: false, blocked: true, detail });
    const rows = yield* sql<{ enabled: number; requires_review: number; config_json: string }>`
      SELECT enabled, requires_review, config_json FROM factory_plugin_project_bindings
      WHERE project_id = ${input.projectId} AND plugin_name = ${WEB_VERIFIER_PLUGIN_NAME}
    `.pipe(Effect.orElseSucceed(() => null));
    if (!rows) return blocked("The project's build settings could not be read. Try again.");
    const binding = rows[0];
    if (!binding)
      return blocked("This project has no web build preset, so the build check cannot run.");
    if (binding.requires_review)
      return blocked(
        "The project's web build preset is awaiting review, so the build check cannot run.",
      );
    if (!binding.enabled)
      return blocked(
        "The project's web build preset is turned off, so the build check cannot run.",
      );
    const preset = decodeWebPreset(binding.config_json);
    if (Option.isNone(preset))
      return blocked("The project's web build preset is invalid, so the build check cannot run.");
    const outputDir = Option.getOrUndefined(decodeOutputDir(binding.config_json))?.buildOutputDir;
    const build = yield* runPresetBuildAtRevision(
      input.workspacePath,
      input.revertCommitSha,
      preset.value.buildCommand,
      outputDir ?? "",
    );
    if (build.status === "passed") return { ok: true };
    return build.status === "blocked" ? blocked(build.detail) : { ok: false, detail: build.detail };
  },
);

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
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Factory Revert Operator",
  GIT_AUTHOR_EMAIL: "factory-revert@local",
  GIT_COMMITTER_NAME: "Factory Revert Operator",
  GIT_COMMITTER_EMAIL: "factory-revert@local",
});

const runGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  indexFile?: string,
): Effect.Effect<
  { readonly stdout: string; readonly stderr: string; readonly code: number },
  ApplicationRevertError
> =>
  Effect.callback((resume) => {
    const env = buildIsolatedGitEnv(cwd);
    if (indexFile) env.GIT_INDEX_FILE = indexFile;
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
  const recovery = yield* ReadOnlyRecoveryGuardPort;
  const transport = yield* GitHubPrTransportPort;

  const assertOperatorOrOwner = Effect.fn("ApplicationRevertService.assertOperatorOrOwner")(
    function* (session: ProjectRoleSession, projectId: string, requestId: string) {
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
      const allowed =
        isAuthorized &&
        (yield* roles
          .canAccessProject({
            actorId: principal.actorId,
            projectId: typedProjectId,
            action: "manage_fleet",
          })
          .pipe(Effect.orElseSucceed(() => false))) &&
        (yield* roles
          .canAccessRequest(principal.actorId, FactoryRequestId.make(requestId), "manage_fleet")
          .pipe(Effect.orElseSucceed(() => false)));
      if (!allowed) {
        return yield* new ApplicationRevertError({
          reason: "not_permitted",
          message: `Actor "${principal.actorId}" is not permitted to perform "manage_fleet" on project "${projectId}" / request "${requestId}".`,
        });
      }
      const write = yield* recovery
        .assertWriteAllowed(FactoryRequestId.make(requestId))
        .pipe(
          Effect.mapError(
            (err) => new ApplicationRevertError({ reason: "not_permitted", message: err.message }),
          ),
        );
      if (!write.allowed) {
        return yield* new ApplicationRevertError({
          reason: "not_permitted",
          message:
            write.reason ??
            "Coordinator is read-only. Run reconciliation and check for unresolved effects before resuming writes.",
        });
      }
      return {
        actorId: principal.actorId,
        isOwner: projectRoles.includes("owner"),
        canRelease: principal.globalOperator || projectRoles.includes("owner"),
      };
    },
  );

  const execute: (
    input: RevertRunInput,
    rebuilt?: boolean,
    attempt?: { revertId?: string },
  ) => Effect.Effect<RevertRunResult, ApplicationRevertError> = Effect.fn(
    "ApplicationRevertService.revertRun",
  )(function* (input, rebuilt = false, attempt = {}) {
    if (!input.reason.trim() || input.reason.length > 500 || /[\r\n]|<!--|-->/.test(input.reason)) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: "Give a single-line reason of up to 500 characters without HTML comments.",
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
    const { actorId, isOwner, canRelease } = yield* assertOperatorOrOwner(
      input.session,
      sourceCorrelation.projectId,
      sourceCorrelation.requestId,
    );
    if (input.releaseUnopenedPr && !canRelease) {
      return yield* new ApplicationRevertError({
        reason: "not_permitted",
        message: "Only a project owner or a global operator can release a held rollback.",
      });
    }
    if (input.skipBlockedCheck && !isOwner) {
      return yield* new ApplicationRevertError({
        reason: "not_permitted",
        message: "Only a project owner can publish a rollback without its build check.",
      });
    }

    if (
      sourceCorrelation.status !== "merged" ||
      !sourceCorrelation.mergeCommitSha ||
      !sourceCorrelation.mergeMethod
    ) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: `Correlation ${sourceCorrelation.correlationId} has no recorded merge commit/method to revert.`,
      });
    }

    const landedSha = sourceCorrelation.mergeCommitSha;
    if (
      (input.expectedMergeCommitSha !== undefined && input.expectedMergeCommitSha !== landedSha) ||
      (input.expectedPrUrl !== undefined && input.expectedPrUrl !== sourceCorrelation.prUrl)
    ) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: "The recorded merge changed. Refresh and review it before reverting.",
      });
    }
    const landedShas =
      sourceCorrelation.mergeMethod === "rebase" ? sourceCorrelation.sourceLandedShas : [landedSha];
    if (
      input.revertMergeMethod === "rebase" ||
      landedShas.at(-1) !== landedSha ||
      landedShas.some((sha) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha))
    ) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message:
          "Cannot verify landed history. Reconcile the complete server-side commit range before reverting.",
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

    const repository = resolveRepository(input.repo).pipe(
      Effect.mapError(
        (cause) =>
          new ApplicationRevertError({
            reason: "invalid_state",
            message: "Cannot resolve the configured GitHub host.",
            cause,
          }),
      ),
    );
    const { matchesTarget, prHost } = yield* repository;
    if (
      (sourceCorrelation.prHost !== undefined && sourceCorrelation.prHost !== prHost) ||
      (sourceCorrelation.prUrl !== null &&
        (sourceCorrelation.prNumber === null ||
          !matchesTarget({ prNumber: sourceCorrelation.prNumber, prUrl: sourceCorrelation.prUrl })))
    ) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: "The recorded merge changed. Refresh and review it before reverting.",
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
      if (
        existing.sourcePrNumber !== sourceCorrelation.prNumber ||
        (existing.revertPrNumber !== null && existing.revertPrNumber === existing.sourcePrNumber) ||
        (existing.revertPrUrl !== null &&
          (existing.revertPrNumber === null ||
            !matchesTarget({ prNumber: existing.revertPrNumber, prUrl: existing.revertPrUrl }))) ||
        existing.sourceMergeSha !== landedSha ||
        existing.sourceMergeMethod !== sourceCorrelation.mergeMethod ||
        existing.preRunTreeSha !== sourceCorrelation.preRunTreeSha
      ) {
        return yield* new ApplicationRevertError({
          reason: "invalid_state",
          message:
            "The recorded revert belongs to a different delivery. Reconcile before continuing.",
        });
      }
      if (existing.status === "failed" && existing.revertPrNumber !== null) {
        return yield* new ApplicationRevertError({
          reason: "verification_failed",
          message: `Revert PR #${existing.revertPrNumber} requires reconciliation before another attempt.`,
          revertOperation: existing,
        });
      }
      if (existing.status === "verified_restored") {
        if (
          !existing.revertPrUrl ||
          !existing.preRunTreeSha?.trim() ||
          !existing.postRevertTreeSha?.trim() ||
          existing.exactTreeMatch !== (existing.preRunTreeSha === existing.postRevertTreeSha)
        ) {
          return yield* new ApplicationRevertError({
            reason: "verification_failed",
            message: "Cannot confirm the recorded revert. Reconcile its PR and tree comparison.",
          });
        }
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

    const reauthorize = Effect.fn("ApplicationRevertService.reauthorize")(function* () {
      if (
        (input.checkTarget && !(yield* input.checkTarget)) ||
        (yield* repository).prHost !== prHost
      ) {
        return yield* new ApplicationRevertError({
          reason: "invalid_state",
          message:
            "The project workspace changed. Refresh the request and review the rollback target.",
        });
      }
      if (
        (yield* assertOperatorOrOwner(
          input.session,
          sourceCorrelation.projectId,
          sourceCorrelation.requestId,
        )).actorId !== actorId
      ) {
        return yield* new ApplicationRevertError({
          reason: "not_permitted",
          message: "The operator changed. Review the revert again.",
        });
      }
      const sourceCurrent = yield* ledger
        .isRevertSourceCurrent(sourceCorrelation)
        .pipe(
          Effect.mapError(
            (err) => new ApplicationRevertError({ reason: "ledger_error", message: err.message }),
          ),
        );
      if (!sourceCurrent) {
        return yield* new ApplicationRevertError({
          reason: "invalid_state",
          message: "The recorded merge changed. Refresh and review it before reverting.",
        });
      }
      const current = yield* ledger
        .getRevertOperation(revertId)
        .pipe(
          Effect.mapError(
            (err) => new ApplicationRevertError({ reason: "ledger_error", message: err.message }),
          ),
        );
      if (
        Option.isNone(current) ||
        current.value.status !== operation.status ||
        current.value.revertCommitSha !== operation.revertCommitSha ||
        current.value.revertPrNumber !== operation.revertPrNumber ||
        current.value.revertPrUrl !== operation.revertPrUrl ||
        current.value.revertMergeMethod !== operation.revertMergeMethod ||
        current.value.errorMessage !== operation.errorMessage
      ) {
        return yield* new ApplicationRevertError({
          reason: "invalid_state",
          message: "The delivery target or recorded PR changed. Refresh before retrying.",
        });
      }
    });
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

    attempt.revertId = revertId;
    const publishedReason = sanitizeUntrustedPrText(operation.reason);
    const requestedMethod = operation.revertMergeMethod ?? input.revertMergeMethod ?? "squash";
    const markPending = Effect.fn("ApplicationRevertService.markPending")(function* (
      errorMessage: string | null,
    ) {
      operation = yield* ledger
        .updateRevertOperation(revertId, {
          expectedOperation: operation,
          expectedSource: sourceCorrelation,
          errorMessage,
          ...(errorMessage === MERGE_PENDING ? { revertMergeMethod: requestedMethod } : {}),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ApplicationRevertError({
                reason: "ledger_error",
                message: "Could not record remote intent. Revert paused.",
                cause,
              }),
          ),
        );
    });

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
    if (hasOriginRemote && !hasRemoteBaseRef) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: "Cannot resolve the current remote base branch for revert.",
      });
    }
    const effectiveBaseRef = hasRemoteBaseRef ? remoteBaseRef : `refs/heads/${input.baseBranch}`;
    if ((yield* runGit(repoRoot, ["check-ref-format", effectiveBaseRef])).code !== 0) {
      return yield* new ApplicationRevertError({
        reason: "invalid_state",
        message: "Invalid revert target branch.",
      });
    }

    const baseSha = yield* runGitChecked(
      repoRoot,
      ["rev-parse", "--verify", `${effectiveBaseRef}^{commit}`],
      "rev-parse baseBranch",
    );

    // Read the actual ref after readiness I/O. A tracking ref can be stale or deleted upstream.
    const checkBase = Effect.fn("ApplicationRevertService.checkBase")(function* (
      expectedSha = baseSha,
      landed = false,
    ) {
      const ref = `refs/heads/${input.baseBranch}`;
      const current = yield* runGit(
        repoRoot,
        hasOriginRemote
          ? ["ls-remote", "--refs", "--exit-code", "origin", ref]
          : ["rev-parse", "--verify", `${ref}^{commit}`],
      );
      if (
        current.code !== 0 ||
        current.stdout.trim() !== (hasOriginRemote ? `${expectedSha}\t${ref}` : expectedSha)
      ) {
        const pr = operation.revertPrNumber;
        return yield* new ApplicationRevertError({
          reason: "invalid_state",
          message:
            pr === null
              ? "The base branch moved while this rollback was running, so Factory stopped before writing to GitHub. Retry the rollback to check it against the new base."
              : landed
                ? `The base branch moved after revert PR #${pr} merged, so Factory could not confirm what landed. Retry the rollback to check it against the new base.`
                : `The base branch moved, so Factory did not merge revert PR #${pr}. Retry the rollback to check it against the new base.`,
        });
      }
    });
    const checkWrite = () =>
      checkBase().pipe(
        Effect.andThen(reauthorize),
        Effect.mapError(
          (err) =>
            new GitHubPrTransportError({
              reason: err.reason === "not_permitted" ? "eligibility_changed" : "readback_failed",
              message: err.message,
            }),
        ),
      );

    const failParity = Effect.fn("ApplicationRevertService.failParity")(function* (
      detail: string,
      postRevertTreeSha?: string,
    ) {
      if (isCreatePending(operation.errorMessage)) {
        return yield* new ApplicationRevertError({
          reason: "verification_failed",
          message: detail,
          revertOperation: operation,
        });
      }
      operation = yield* ledger
        .updateRevertOperation(revertId, {
          expectedOperation: operation,
          ...(postRevertTreeSha !== undefined ? { postRevertTreeSha } : {}),
          exactTreeMatch: false,
          status: "failed",
          errorMessage: detail,
          completedAtMs: input.nowMs ?? (yield* Clock.currentTimeMillis),
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new ApplicationRevertError({
                reason: "ledger_error",
                message: `Failed recording revert verification failure: ${err.message}`,
              }),
          ),
        );
      return yield* new ApplicationRevertError({
        reason: "verification_failed",
        message: detail,
        revertOperation: operation,
      });
    });
    const recordedPreRunTreeSha = sourceCorrelation.preRunTreeSha?.trim();
    if (!recordedPreRunTreeSha) {
      return yield* failParity("missing_pre_run_tree: Revert requires the recorded pre-run tree.");
    }
    // Verify the whole range in chronological order. The merge tip alone is not a rebase receipt.
    let preMergeParent = "";
    for (const [index, sha] of landedShas.entries()) {
      const [tree, ...parents] = (yield* runGitChecked(
        repoRoot,
        ["show", "-s", "--format=%T %P", sha],
        "read landed tree and parents",
      )).split(" ");
      if (
        !parents[0] ||
        (sha === landedSha &&
          sourceCorrelation.landedTreeSha != null &&
          tree !== sourceCorrelation.landedTreeSha) ||
        (index === 0 &&
          sourceCorrelation.landedBaseSha != null &&
          parents[0] !== sourceCorrelation.landedBaseSha) ||
        parents.length !== (sourceCorrelation.mergeMethod === "merge" ? 2 : 1) ||
        (sourceCorrelation.mergeMethod === "merge" && parents[1] !== sourceCorrelation.prHeadSha) ||
        (index > 0 && parents[0] !== landedShas[index - 1])
      ) {
        return yield* failParity(
          "tree_parity_mismatch: Recorded landing history disagrees with Git. Reconcile the source PR before retrying.",
        );
      }
      if (index === 0) preMergeParent = parents[0];
    }
    const recordedBase = sourceCorrelation.baseSha ?? preMergeParent;
    const baseTree = yield* runGitChecked(
      repoRoot,
      ["rev-parse", "--verify", `${recordedBase}^{tree}`],
      "read recorded base tree",
    );
    if (
      baseTree !== recordedPreRunTreeSha ||
      // An ancestry gap could contain omitted commits from the same rebase.
      (sourceCorrelation.mergeMethod === "rebase" && recordedBase !== preMergeParent) ||
      (yield* runGit(repoRoot, ["merge-base", "--is-ancestor", recordedBase, preMergeParent]))
        .code !== 0 ||
      (yield* runGit(repoRoot, ["merge-base", "--is-ancestor", landedSha, baseSha])).code !== 0
    ) {
      return yield* failParity(
        "tree_parity_mismatch: Source is not a verified descendant of the recorded base on this branch.",
      );
    }
    const targets = [...landedShas].reverse();
    // Compare paths, modes and blob IDs, including during readback of a lost merge response.
    const delta = (from: string, to: string) =>
      runGitChecked(
        repoRoot,
        [
          "diff",
          "--raw",
          "-z",
          "--ignore-submodules=none",
          "--no-abbrev",
          "--no-renames",
          "--no-ext-diff",
          from,
          to,
          "--",
        ],
        "compare revert delta",
      );
    const inverseDelta = yield* delta(landedSha, preMergeParent);
    if (!inverseDelta)
      return yield* failParity("tree_parity_mismatch: Source has no change to revert.");

    let revertCommitSha: string | null = operation.revertCommitSha;
    let conflicted = false;
    let rebuild = false;
    let conflictPaths: string[] = [];

    const checkRevertWorktree = Effect.fn("ApplicationRevertService.checkRevertWorktree")(
      function* (workspacePath: string, expectedRevertSha: string) {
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
        return { ok: true as const };
      },
    );

    const runDefaultRevertIntegrityCheck = Effect.fn(
      "ApplicationRevertService.runDefaultRevertIntegrityCheck",
    )(function* (workspacePath: string, expectedRevertSha: string) {
      const workspace = yield* checkRevertWorktree(workspacePath, expectedRevertSha);
      if (!workspace.ok) return workspace;
      const diffStatRes = yield* runGit(workspacePath, [
        "diff",
        "--stat",
        `${expectedRevertSha}^1..${expectedRevertSha}`,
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
          // No commit was recorded, so nothing was pushed: a branch an interrupted attempt
          // left behind is rebuilt from the current base rather than trusted.
          yield* runGitChecked(
            repoRoot,
            ["worktree", "add", "-B", revertBranch, "--", wtPath, baseSha],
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
                conflictPaths = [
                  ...new Set(
                    unmerged.stdout
                      .trim()
                      .split("\n")
                      .map((line) => line.slice(line.indexOf("\t") + 1)),
                  ),
                ].slice(0, 5);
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
              message: `Nothing to roll back: ${input.baseBranch} already undoes this delivery, so nothing was pushed and no pull request was opened. Check the history of ${input.baseBranch} to confirm.`,
            });
          }

          const commitMsg = `Revert PR #${sourceCorrelation.prNumber ?? "unknown"} (${sourceCorrelation.mergeCommitSha!.slice(0, 12)})\n\nReason: ${publishedReason}`;
          yield* runGitChecked(wtPath, ["commit", "-m", commitMsg], "commit revert");
          revertCommitSha = yield* runGitChecked(
            wtPath,
            ["rev-parse", "HEAD"],
            "rev-parse revert commit",
          );

          operation = yield* ledger
            .updateRevertOperation(revertId, {
              expectedOperation: operation,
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
          let check: {
            readonly ok: boolean;
            readonly blocked?: boolean;
            readonly detail?: string;
          } = yield* runDefaultRevertIntegrityCheck(wtPath, revertCommitSha);
          let projectCheck = false;
          // Remote intent is recorded only after this commit passed its check or an owner skipped it.
          const remoteIntent =
            isCreatePending(operation.errorMessage) || operation.revertPrNumber !== null;
          if (check.ok && input.runVerificationCheck && !remoteIntent) {
            check = yield* input.runVerificationCheck({ workspacePath: wtPath, revertCommitSha });
            projectCheck = !check.ok;
            if (check.ok) check = yield* checkRevertWorktree(wtPath, revertCommitSha);
          }
          if (!check.ok) {
            if (remoteIntent) {
              return yield* new ApplicationRevertError({
                reason: "verification_failed",
                message:
                  "Local verification failed. Reconcile the existing revert before continuing.",
              });
            }
            const blockedDetail = check.detail ?? "The project check could not run.";
            const skip = input.skipBlockedCheck;
            // An owner's skip covers only the reason they confirmed, not a later one.
            const skipApplies = () => operation.checkSkip?.reason === blockedDetail;
            if (check.blocked && !operation.checkSkip && skip?.blockedReason === blockedDetail) {
              operation = yield* ledger
                .updateRevertOperation(revertId, {
                  expectedOperation: operation,
                  errorMessage: null,
                  checkSkip: {
                    actorId,
                    atMs: yield* Clock.currentTimeMillis,
                    reason: blockedDetail,
                  },
                })
                .pipe(
                  Effect.mapError(
                    (err) =>
                      new ApplicationRevertError({
                        reason: "ledger_error",
                        message: `Failed recording the skipped build check: ${err.message}`,
                      }),
                  ),
                );
            } else if (check.blocked && !skipApplies()) {
              // Not a verdict on the revert: keep it in checking so a retry runs the check again.
              yield* ledger
                .updateRevertOperation(revertId, {
                  expectedOperation: operation,
                  errorMessage: blockedDetail,
                })
                .pipe(Effect.ignore);
              return yield* new ApplicationRevertError({
                reason: "verification_blocked",
                revertCheck: { status: "blocked", detail: blockedDetail },
                message: skip
                  ? `The build check is now blocked for a different reason: ${blockedDetail} Confirm this reason to publish without it.`
                  : `Revert check blocked: ${blockedDetail}`,
              });
            }
            if (!check.blocked || !skipApplies()) {
              yield* ledger
                .updateRevertOperation(revertId, {
                  expectedOperation: operation,
                  status: "failed",
                  errorMessage: check.detail ?? "Revert verification check failed.",
                  completedAtMs: yield* Clock.currentTimeMillis,
                })
                .pipe(Effect.ignore);
              return yield* new ApplicationRevertError({
                reason: "verification_failed",
                message: `Revert verification failed: ${check.detail ?? "check returned ok=false"}`,
                ...(projectCheck
                  ? { revertCheck: { status: "failed" as const, detail: blockedDetail } }
                  : {}),
              });
            }
          }
        }

        const verifiedDelta = yield* delta(`${revertCommitSha}^1`, revertCommitSha!);
        if (verifiedDelta !== inverseDelta) {
          // A later edit in the same file changes both blob IDs. Independently apply the
          // inverse patch to the tested parent in a private index, without a merge driver.
          const gitDir = yield* runGitChecked(
            wtPath,
            ["rev-parse", "--absolute-git-dir"],
            "locate revert worktree metadata",
          );
          const patch = NodePath.join(gitDir, "inverse.patch");
          const index = NodePath.join(gitDir, "inverse.index");
          yield* runGitChecked(
            repoRoot,
            [
              "diff",
              "--binary",
              "--no-color",
              // Keep an independent edit between two changes out of the patch context.
              "--unified=1",
              "--inter-hunk-context=0",
              "--no-ext-diff",
              "--no-textconv",
              "--no-renames",
              "--ignore-submodules=none",
              "--src-prefix=a/",
              "--dst-prefix=b/",
              `--output=${patch}`,
              landedSha,
              preMergeParent,
              "--",
            ],
            "prepare inverse patch",
          );
          if (
            (yield* runGit(repoRoot, ["read-tree", `${revertCommitSha}^1`], index)).code !== 0 ||
            (yield* runGit(
              repoRoot,
              // A later header can shift a line-one hunk. Match all context supplied by
              // --unified=1 without requiring the hunk to start at the file boundary.
              ["apply", "--cached", "--unidiff-zero", "--whitespace=nowarn", "--", patch],
              index,
            )).code !== 0 ||
            (yield* runGit(
              repoRoot,
              ["diff", "--cached", "--quiet", "--ignore-submodules=none", revertCommitSha!, "--"],
              index,
            )).code !== 0
          ) {
            return yield* failParity(
              "tree_parity_mismatch: Proposed revert does not exactly reverse the landed changes.",
            );
          }
        }

        // 6. Push branch & open/adopt ONE revert PR
        const marker = buildRevertMarker(revertId, sourceCorrelation.correlationId);
        const matchesRevert = (pr: RemotePullRequestView) =>
          matchesTarget(pr) &&
          pr.prNumber !== sourceCorrelation.prNumber &&
          pr.baseBranch === input.baseBranch &&
          pr.headBranch === revertBranch &&
          pr.headSha === revertCommitSha &&
          pr.body.includes(marker) &&
          (pr.state === "open" || pr.state === "merged") &&
          (operation.revertPrNumber === null || operation.revertPrNumber === pr.prNumber);
        const findRevert = Effect.gen(function* () {
          const prs = yield* transport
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
          if (
            prs.length > 1 ||
            prs.some((pr) => !matchesRevert(pr)) ||
            (prs.length === 0 && operation.revertPrNumber !== null)
          ) {
            return yield* new ApplicationRevertError({
              reason: "invalid_state",
              message: `GitHub shows the revert pull request from ${revertBranch} closed, changed or duplicated. Reopen or merge it on GitHub, or close the duplicate, then retry the rollback.`,
            });
          }
          return prs[0];
        });
        let activePr = yield* findRevert;
        if (activePr?.state === "open" && operation.status === "merged") return;
        if (activePr?.state === "open" && isMergePending(operation.errorMessage)) {
          // Merge again only once GitHub shows nothing can still land this PR.
          const activity = yield* (
            transport.readMergeActivity?.({
              repo: input.repo,
              prNumber: activePr.prNumber,
              expectedHeadSha: revertCommitSha!,
              expectedBaseBranch: input.baseBranch,
              expectedHeadBranch: revertBranch,
              requestMarker: marker,
            }) ?? Effect.succeed<MergeActivity>({ status: "active", detail: "" })
          ).pipe(
            Effect.catch((error) =>
              Effect.succeed<MergeActivity>({ status: "active", detail: error.message }),
            ),
          );
          const message =
            activity.status === "idle"
              ? null
              : activity.detail
                ? `${MERGE_PENDING} ${activity.detail}`
                : MERGE_PENDING;
          if (message !== operation.errorMessage) yield* markPending(message);
          if (message !== null) return;
        }
        if (
          activePr?.state !== "merged" &&
          (yield* delta(baseSha, revertCommitSha!)) !== verifiedDelta
        ) {
          if (activePr === undefined && operation.revertPrNumber === null && !rebuilt) {
            // A stale read can hide the PR that request opened; a rebuild on a new branch
            // would open a second one.
            if (
              isCreatePending(operation.errorMessage) &&
              input.releaseUnopenedPr?.revertBranch === revertBranch
            ) {
              // Read GitHub again right before retiring: a PR found now is adopted instead.
              const found = yield* findRevert;
              if (found) {
                const adopted = `GitHub shows PR #${found.prNumber} from ${revertBranch}, so the rollback was not released. Factory recorded it; review and merge it on GitHub, then retry the rollback.`;
                operation = yield* ledger
                  .updateRevertOperation(revertId, {
                    expectedOperation: operation,
                    errorMessage: adopted,
                    revertPrNumber: found.prNumber,
                    revertPrUrl: found.prUrl,
                    status: found.state === "merged" ? "merged" : "pr_opened",
                  })
                  .pipe(
                    Effect.mapError(
                      (err) =>
                        new ApplicationRevertError({
                          reason: "ledger_error",
                          message: err.message,
                        }),
                    ),
                  );
                return yield* new ApplicationRevertError({
                  reason: "invalid_state",
                  message: adopted,
                });
              }
              const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
              operation = yield* ledger
                .updateRevertOperation(revertId, {
                  expectedOperation: operation,
                  status: "failed",
                  errorMessage: `${RELEASED_UNOPENED} ${revertBranch} was released by ${actorId} at ${DateTime.formatIso(DateTime.makeUnsafe(nowMs))} after GitHub showed no pull request from it, so the rollback is rebuilt on the current base.`,
                  completedAtMs: nowMs,
                })
                .pipe(
                  Effect.mapError(
                    (err) =>
                      new ApplicationRevertError({ reason: "ledger_error", message: err.message }),
                  ),
                );
              rebuild = true;
              return;
            }
            if (isCreatePending(operation.errorMessage)) {
              const held = `${REVERT_HELD_UNOPENED}${revertBranch}, and GitHub does not show it yet. Find that PR, or ask a project owner to release the rollback if it was never opened.`;
              // Kept on the row after the pending marker, so the board shows why it is held.
              if (operation.errorMessage !== `${CREATE_PENDING} ${held}`) {
                yield* markPending(`${CREATE_PENDING} ${held}`);
              }
              return yield* new ApplicationRevertError({ reason: "invalid_state", message: held });
            }
            // No PR was requested for this commit, so retire it and rebuild on the current base.
            operation = yield* ledger
              .updateRevertOperation(revertId, {
                expectedOperation: operation,
                status: "failed",
                errorMessage:
                  "Base advanced before the revert PR was opened. Retired so it can be rebuilt on the new base.",
                completedAtMs: input.nowMs ?? (yield* Clock.currentTimeMillis),
              })
              .pipe(
                Effect.mapError(
                  (err) =>
                    new ApplicationRevertError({ reason: "ledger_error", message: err.message }),
                ),
              );
            rebuild = true;
            return;
          }
          // A stale read can show the PR open after its own merge moved the base.
          const fresh = activePr ? yield* findRevert : undefined;
          if (fresh?.state !== "merged") {
            const waiting = fresh ?? activePr;
            const message = `The base branch moved while revert PR #${waiting?.prNumber ?? operation.revertPrNumber} was awaiting review, so Factory will not merge it. Review and merge it on GitHub; Factory records the merge when the rollback is retried.`;
            // Record a PR an unanswered request opened, so the board shows which one waits.
            if (waiting && operation.revertPrNumber === null) {
              operation = yield* ledger
                .updateRevertOperation(revertId, {
                  expectedOperation: operation,
                  errorMessage: message,
                  revertPrNumber: waiting.prNumber,
                  revertPrUrl: waiting.prUrl,
                  status: "pr_opened",
                })
                .pipe(
                  Effect.mapError(
                    (err) =>
                      new ApplicationRevertError({ reason: "ledger_error", message: err.message }),
                  ),
                );
            }
            return yield* new ApplicationRevertError({ reason: "invalid_state", message });
          }
          activePr = fresh;
        }
        // A person retried and GitHub shows no PR. GitHub allows one open PR per branch and
        // base, so creating it again cannot duplicate one that a stale read missed.
        if (!activePr && isCreatePending(operation.errorMessage)) yield* markPending(null);

        if (activePr === undefined) {
          yield* reauthorize();
          const published = yield* transport
            .pushBranch({
              beforePush: checkWrite,
              repo: input.repo,
              workspacePath: wtPath,
              branchName: revertBranch,
              headSha: revertCommitSha!,
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ApplicationRevertError({
                    reason:
                      err.reason === "eligibility_changed" ? "not_permitted" : "transport_error",
                    message: `Failed pushing revert branch ${revertBranch}: ${err.message}`,
                  }),
              ),
            );

          yield* reauthorize();
          activePr = yield* findRevert;
          if (!activePr && published.confirmHead) {
            yield* published.confirmHead.pipe(
              Effect.mapError(
                (err) =>
                  new ApplicationRevertError({ reason: "transport_error", message: err.message }),
              ),
            );
          }
        }

        if (activePr === undefined) {
          yield* checkBase();
          yield* reauthorize();
          // GitHub allows one open PR per branch, so a released branch can still get its PR late.
          const released = (yield* ledger
            .listRevertOperationsBySource(sourceCorrelation.correlationId)
            .pipe(
              Effect.mapError(
                (err) =>
                  new ApplicationRevertError({ reason: "ledger_error", message: err.message }),
              ),
            )).filter(
            (op) => op.revertId !== revertId && op.errorMessage?.startsWith(RELEASED_UNOPENED),
          );
          for (const op of released) {
            const late = (yield* transport
              .findPullRequests({
                repo: input.repo,
                baseBranch: input.baseBranch,
                headBranch: op.revertBranch,
                requestMarker: buildRevertMarker(op.revertId, sourceCorrelation.correlationId),
              })
              .pipe(
                Effect.mapError(
                  (err) =>
                    new ApplicationRevertError({
                      reason: "transport_error",
                      message: `Failed searching the released revert branch ${op.revertBranch}: ${err.message}`,
                    }),
                ),
              )).find(
              (pr) =>
                pr.headBranch === op.revertBranch && (pr.state === "open" || pr.state === "merged"),
            );
            if (late) {
              return yield* new ApplicationRevertError({
                reason: "invalid_state",
                message: `A pull request from the released revert branch ${op.revertBranch} (#${late.prNumber}) exists on GitHub. Merge or close it there before Factory opens another rollback.`,
              });
            }
          }
          yield* markPending(CREATE_PENDING);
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
                `- Reason: ${publishedReason}`,
                ...(operation.checkSkip
                  ? [
                      `- Published without build check by \`${operation.checkSkip.actorId}\` at ${DateTime.formatIso(DateTime.makeUnsafe(operation.checkSkip.atMs))}. The check could not run: ${sanitizeUntrustedPrText(operation.checkSkip.reason)}`,
                    ]
                  : []),
                "",
                marker,
              ].join("\n"),
            })
            .pipe(
              Effect.catch((error) =>
                // GitHub refused the request, so no PR exists and a retry may create it.
                (error.reason === "create_failed"
                  ? markPending(`${REVERT_PR_NOT_CREATED}${error.message}`)
                  : Effect.void
                ).pipe(Effect.as(undefined)),
              ),
            );
          if (!activePr) return;
        }

        if (!matchesRevert(activePr)) {
          return yield* new ApplicationRevertError({
            reason: "invalid_state",
            message: "Revert PR does not match the verified head, branch or marker.",
          });
        }
        operation = yield* ledger
          .updateRevertOperation(revertId, {
            expectedOperation: operation,
            errorMessage: null,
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
        let reportedMethod = activePr.mergeMethod;
        let mergedSha = activePr.mergeCommitSha ?? null;
        if (activePr.state !== "merged") {
          yield* reauthorize();
          const mergeRes = yield* transport
            .mergePullRequest({
              repo: input.repo,
              prNumber: activePr.prNumber,
              beforeMerge: (_, confirmReady) =>
                checkWrite().pipe(
                  Effect.andThen(
                    confirmReady ? confirmReady.pipe(Effect.andThen(checkWrite)) : Effect.void,
                  ),
                  // A readiness hold precedes dispatch and must remain retryable on this PR.
                  Effect.andThen(() =>
                    markPending(MERGE_PENDING).pipe(
                      Effect.mapError(
                        (error) =>
                          new GitHubPrTransportError({
                            reason: "merge_failed",
                            message: error.message,
                          }),
                      ),
                    ),
                  ),
                ),
              expectedHeadSha: revertCommitSha!,
              expectedBaseBranch: input.baseBranch,
              expectedHeadBranch: revertBranch,
              requestMarker: marker,
              mergeMethod: requestedMethod,
              commitTitle: `Revert: PR #${sourceCorrelation.prNumber ?? sourceCorrelation.correlationId}`,
            })
            .pipe(
              Effect.catch((error) => {
                if (isMergePending(operation.errorMessage)) return Effect.undefined;
                const refused = new ApplicationRevertError({
                  reason:
                    error.reason === "eligibility_changed" ? "not_permitted" : "transport_error",
                  message: error.message,
                });
                // Refused before the pending merge was recorded: a stale read may have hidden its merge.
                return error.reason === "eligibility_changed"
                  ? Effect.fail(refused)
                  : findRevert.pipe(
                      Effect.filterOrFail(
                        (landed): landed is RemotePullRequestView => landed?.state === "merged",
                        () => refused,
                      ),
                    );
              }),
            );
          if (!mergeRes) return;
          if ("merged" in mergeRes) {
            if (!mergeRes.merged) return;
            mergedSha = mergeRes.mergeCommitSha;
            reportedMethod = mergeRes.mergeMethod;
          } else {
            mergedSha = mergeRes.mergeCommitSha ?? null;
            reportedMethod = mergeRes.mergeMethod;
          }
        }

        if (reportedMethod != null && reportedMethod !== requestedMethod) {
          return yield* new ApplicationRevertError({
            reason: "verification_failed",
            message: "The reported revert method changed. Reconcile the recorded PR.",
            revertOperation: operation,
          });
        }
        if (!mergedSha || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(mergedSha)) {
          return yield* new ApplicationRevertError({
            reason: "transport_error",
            message: "Revert PR is missing its confirmed merge commit. Reconcile before retrying.",
          });
        }
        operation = yield* ledger
          .updateRevertOperation(revertId, {
            expectedOperation: operation,
            status: "merged",
            errorMessage: null,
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
        const parents = (yield* runGitChecked(
          repoRoot,
          ["show", "-s", "--format=%P", mergedSha],
          "read landed revert parents",
        )).split(" ");
        if (
          requestedMethod === "merge"
            ? parents.length !== 2 || parents[1] !== revertCommitSha
            : parents.length !== 1 || !parents[0]
        ) {
          return yield* new ApplicationRevertError({
            reason: "verification_failed",
            message:
              "The landed revert history differs from the verified method or head. Reconcile the recorded PR.",
            revertOperation: operation,
          });
        }
        // A previous release may have had an identical inverse patch on the same branch.
        if (
          (yield* runGit(repoRoot, [
            "merge-base",
            "--is-ancestor",
            `${revertCommitSha}^1`,
            `${mergedSha}^1`,
          ])).code !== 0
        ) {
          return yield* new ApplicationRevertError({
            reason: "verification_failed",
            message:
              "The revert receipt does not follow the verified base. Reconcile the recorded PR.",
            revertOperation: operation,
          });
        }
        const postRevertTreeSha =
          input.resolvePostRevertTreeSha !== undefined
            ? yield* input.resolvePostRevertTreeSha({
                repoPath: repoRoot,
                baseBranch: input.baseBranch,
                mergeCommitSha: mergedSha,
              })
            : yield* runGitChecked(
                repoRoot,
                ["rev-parse", "--verify", `${mergedSha}^{tree}`],
                "read landed revert tree",
              );
        const landedTip = yield* runGitChecked(
          repoRoot,
          ["rev-parse", "--verify", `${effectiveBaseRef}^{commit}`],
          "read post-merge base",
        );
        if (hasOriginRemote) yield* checkBase(landedTip, true);
        if (
          (yield* runGit(repoRoot, ["merge-base", "--is-ancestor", mergedSha, landedTip])).code !==
            0 ||
          (yield* delta(`${mergedSha}^1`, postRevertTreeSha)) !== verifiedDelta
        ) {
          return yield* failParity(
            "tree_parity_mismatch: Landed revert differs from the verified inverse.",
            postRevertTreeSha,
          );
        }
        const exactTreeMatch = recordedPreRunTreeSha === postRevertTreeSha;
        const completedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
        operation = yield* ledger
          .updateRevertOperation(revertId, {
            expectedOperation: operation,
            expectedSource: sourceCorrelation,
            postRevertTreeSha,
            revertMergeMethod: requestedMethod,
            revertMergeSha: mergedSha,
            revertMergeBaseSha: parents[0]!,
            exactTreeMatch,
            status: "verified_restored",
            completedAtMs,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new ApplicationRevertError({
                  reason: err.reason === "conflict" ? "invalid_state" : "ledger_error",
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
        if (conflicted || rebuild) {
          yield* runGit(repoRoot, ["branch", "-D", revertBranch]).pipe(Effect.ignore);
        }
      }),
    );

    if (rebuild) return yield* execute(input, true, attempt);
    if (conflicted) {
      const completedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const parked = yield* ledger
        .updateRevertOperation(revertId, {
          expectedOperation: operation,
          status: "conflict_parked",
          errorMessage: `Revert of ${sourceCorrelation.mergeCommitSha} conflicted against current ${input.baseBranch}; no PR opened. Conflicting paths (up to five): ${conflictPaths.join(", ")}.`,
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
      adoptedExisting: adoptExistingRecord,
      exactTreeMatch: operation.exactTreeMatch,
    };
  });

  // A rollback that stops before its revert commit is recorded has pushed nothing. End it with
  // the reason, so it does not stay planned and a new attempt starts from a clean branch.
  const settleUnprepared = Effect.fn("ApplicationRevertService.settleUnprepared")(function* (
    input: RevertRunInput,
    revertId: string | undefined,
    err: ApplicationRevertError,
  ) {
    const row = revertId
      ? yield* ledger.getRevertOperation(revertId).pipe(Effect.orElseSucceed(() => Option.none()))
      : Option.none<RevertOperationRecord>();
    if (
      Option.isNone(row) ||
      row.value.status !== "planned" ||
      row.value.revertCommitSha !== null ||
      row.value.revertPrNumber !== null
    ) {
      return yield* err;
    }
    // Git's own output can name server paths and remotes, so it goes to the log only.
    const step =
      err.reason === "git_error" ? /^git (.+?) failed/.exec(err.message)?.[1] : undefined;
    const cause =
      err.reason === "git_error"
        ? step
          ? `The Git step "${step}" failed.`
          : "A Git step failed."
        : err.message
            .trim()
            .slice(0, 1000)
            .replace(/([^.])$/, "$1.");
    if (err.reason === "git_error")
      yield* Effect.logWarning("factory.execution.revert-unprepared", {
        sourceCorrelationId: input.sourceCorrelationId,
        detail: err.message.slice(0, 2000),
      });
    const message = err.message.includes("no pull request was opened")
      ? err.message
      : `Factory could not prepare this rollback, so nothing was pushed and no pull request was opened. ${cause} Check the server log for details, fix the cause, then try the rollback again.`;
    yield* runGit(input.repoPath, ["branch", "-D", row.value.revertBranch]).pipe(Effect.ignore);
    const failed = yield* ledger
      .updateRevertOperation(row.value.revertId, {
        expectedOperation: row.value,
        status: "failed",
        errorMessage: message,
        completedAtMs: input.nowMs ?? (yield* Clock.currentTimeMillis),
      })
      .pipe(Effect.option);
    if (Option.isNone(failed)) return yield* err;
    return yield* new ApplicationRevertError({
      reason: err.reason,
      message,
      revertOperation: failed.value,
      ...(err.revertCheck ? { revertCheck: err.revertCheck } : {}),
    });
  });

  const running = new Set<string>();
  return ApplicationRevertService.of({
    revertRun: Effect.fn("ApplicationRevertService.revertRun")((input) =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          const id = input.sourceCorrelationId;
          if (running.has(id))
            return Effect.fail(
              new ApplicationRevertError({
                reason: "invalid_state",
                message: "Revert already in progress. Wait for the current attempt to finish.",
              }),
            );
          running.add(id);
          return Effect.succeed(id);
        }),
        () => {
          const attempt: { revertId?: string } = {};
          return execute(input, false, attempt).pipe(
            Effect.catch((err) => settleUnprepared(input, attempt.revertId, err)),
          );
        },
        (id) => Effect.sync(() => running.delete(id)),
      ),
    ),
  });
});

export const layer: Layer.Layer<
  ApplicationRevertService,
  never,
  ProjectRolePort | ExecutionLedgerStore | GitHubPrTransportPort | ReadOnlyRecoveryGuardPort
> = Layer.effect(ApplicationRevertService, make);
