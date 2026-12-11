// @effect-diagnostics nodeBuiltinImport:off -- Uses node:path for server-side worktree root derivation.
import * as NodePath from "node:path";

import {
  FactoryRequestId,
  ProjectId,
  type FactoryIntentRevision,
  type ProjectAccessAction,
  type SteeringDecisionId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ProjectRolePort, type ProjectRoleSession } from "../c1/ports/ProjectRolePort.ts";
import { ApplicationRevertService, type RevertRunResult } from "./ApplicationRevertService.ts";
import {
  DurableApprovalResumeService,
  type WakeupExecutionOutcome,
} from "./DurableApprovalResumeService.ts";
import {
  ExecutionLedgerStore,
  type CandidateManifestRecord,
  type ExecutionCorrelationRecord,
  type ExecutionMergeMethod,
} from "./ExecutionLedgerStore.ts";
import { GitHubPrDeliveryService, type DeliverMergedPrResult } from "./GitHubPrDeliveryService.ts";

export class ExecutionRpcError extends Schema.TaggedError<ExecutionRpcError>()(
  "ExecutionRpcError",
  {
    reason: Schema.Literals([
      "not_permitted",
      "not_found",
      "invalid_input",
      "eligibility_failed",
      "conflict_parked",
      "remote_unknown_parked",
      "execution_failed",
    ]),
    message: Schema.String,
  },
) {}

export interface GetCorrelationRpcInput {
  readonly correlationId?: string;
  readonly requestId?: string;
}

export interface GetCandidateManifestRpcInput {
  readonly candidateId?: string;
  readonly correlationId?: string;
}

export interface DeliverMergedPrRpcInput {
  readonly correlationId: string;
  /** Optional assertion checked against server-persisted correlation.repo; never trusted as source of truth. */
  readonly repo?: string;
  /** Optional assertion checked against server-persisted correlation.baseBranch; never trusted as source of truth. */
  readonly baseBranch?: string;
  readonly title: string;
  readonly summary: string;
  readonly decisionId: SteeringDecisionId;
  readonly expectedHeadSha: string;
  readonly expectedBuildId: string;
  readonly expectedIntentRevision: FactoryIntentRevision;
  readonly mergeMethod?: ExecutionMergeMethod;
  readonly disallowExceptions?: boolean;
}

export interface RevertRunRpcInput {
  readonly sourceCorrelationId: string;
  /** Optional assertion checked against server-persisted correlation.repo; never trusted as source of truth. */
  readonly repo?: string;
  /** Optional assertion checked against server-persisted correlation.repoPath; never trusted as source of truth. */
  readonly repoPath?: string;
  /** Optional assertion checked against server-persisted correlation.worktreeRoot; never trusted as source of truth. */
  readonly worktreeRoot?: string;
  /** Optional assertion checked against server-persisted correlation.baseBranch; never trusted as source of truth. */
  readonly baseBranch?: string;
  readonly reason: string;
  /** Optional assertion checked against server-persisted correlation.sourceLandedShas; never trusted as source of truth. */
  readonly sourceLandedShas?: ReadonlyArray<string>;
  readonly revertMergeMethod?: ExecutionMergeMethod;
}

export interface ServerProjectWorkspaceBinding {
  readonly repo?: string | null;
  readonly repoPath?: string | null;
  readonly worktreeRoot?: string | null;
  readonly baseBranch?: string | null;
}

export interface ExecutionRpcOptions {
  /** Server-configured project workspace lookup used when correlation fields need project defaults (never client-supplied). */
  readonly resolveProjectWorkspace?: (
    projectId: string,
  ) => Effect.Effect<ServerProjectWorkspaceBinding | null>;
}

export interface ResumeApprovedRunsRpcInput {
  readonly projectId: ProjectId;
  readonly claimerId?: string;
  readonly limit?: number;
}

export class ExecutionRpc extends Context.Service<
  ExecutionRpc,
  {
    readonly getCorrelation: (
      input: GetCorrelationRpcInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly correlation: ExecutionCorrelationRecord }, ExecutionRpcError>;
    readonly getCandidateManifest: (
      input: GetCandidateManifestRpcInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly manifest: CandidateManifestRecord }, ExecutionRpcError>;
    readonly deliverMergedPr: (
      input: DeliverMergedPrRpcInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly delivery: DeliverMergedPrResult }, ExecutionRpcError>;
    readonly revertRun: (
      input: RevertRunRpcInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly revert: RevertRunResult }, ExecutionRpcError>;
    readonly resumeApprovedRuns: (
      input: ResumeApprovedRunsRpcInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<
      { readonly outcomes: ReadonlyArray<WakeupExecutionOutcome> },
      ExecutionRpcError
    >;
  }
>()("t3/factory/execution/ExecutionRpc") {}

const make = Effect.fn("ExecutionRpc.make")(function* (options: ExecutionRpcOptions = {}) {
  const roles = yield* ProjectRolePort;
  const ledger = yield* ExecutionLedgerStore;
  const prDelivery = yield* GitHubPrDeliveryService;
  const revertService = yield* ApplicationRevertService;
  const resumeService = yield* DurableApprovalResumeService;

  const assertOptionalClientMatch = (
    field: string,
    clientValue: string | undefined,
    serverValue: string,
  ): Effect.Effect<void, ExecutionRpcError> => {
    if (clientValue !== undefined && clientValue.trim() !== serverValue) {
      return Effect.fail(
        new ExecutionRpcError({
          reason: "not_permitted",
          message: `Client-supplied ${field} does not match server-bound correlation ${field}.`,
        }),
      );
    }
    return Effect.void;
  };

  const resolveAuthenticatedActor = Effect.fn("ExecutionRpc.resolveAuthenticatedActor")(function* (
    session: ProjectRoleSession,
  ) {
    const principalOpt = yield* roles.resolveActor(session).pipe(
      Effect.mapError(
        (err) =>
          new ExecutionRpcError({
            reason: "not_permitted",
            message: `Failed resolving actor: ${err.message}`,
          }),
      ),
    );
    if (Option.isNone(principalOpt)) {
      return yield* new ExecutionRpcError({
        reason: "not_permitted",
        message: "Unauthenticated session is not permitted to invoke execution RPCs.",
      });
    }
    return principalOpt.value;
  });

  const assertProjectAndRequestAccess = Effect.fn("ExecutionRpc.assertProjectAndRequestAccess")(
    function* (input: {
      readonly session: ProjectRoleSession;
      readonly projectId: string;
      readonly requestId: string;
      readonly action: ProjectAccessAction;
    }) {
      const principal = yield* resolveAuthenticatedActor(input.session);
      const typedProjectId = ProjectId.make(input.projectId);
      const typedRequestId = FactoryRequestId.make(input.requestId);

      const projectAllowed = yield* roles
        .canAccessProject({
          actorId: principal.actorId,
          projectId: typedProjectId,
          action: input.action,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new ExecutionRpcError({
                reason: "not_permitted",
                message: `Project access check failed: ${err.message}`,
              }),
          ),
        );

      const requestAllowed = yield* roles
        .canAccessRequest(principal.actorId, typedRequestId, input.action)
        .pipe(
          Effect.mapError(
            (err) =>
              new ExecutionRpcError({
                reason: "not_permitted",
                message: `Request access check failed: ${err.message}`,
              }),
          ),
        );

      if (!projectAllowed || !requestAllowed) {
        return yield* new ExecutionRpcError({
          reason: "not_permitted",
          message: `Actor "${principal.actorId}" is not permitted to perform "${input.action}" on project "${input.projectId}" / request "${input.requestId}".`,
        });
      }

      return principal;
    },
  );

  const assertProjectAccess = Effect.fn("ExecutionRpc.assertProjectAccess")(function* (input: {
    readonly session: ProjectRoleSession;
    readonly projectId: ProjectId;
    readonly action: ProjectAccessAction;
  }) {
    const principal = yield* resolveAuthenticatedActor(input.session);
    const allowed = yield* roles
      .canAccessProject({
        actorId: principal.actorId,
        projectId: input.projectId,
        action: input.action,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new ExecutionRpcError({
              reason: "not_permitted",
              message: `Project access check failed: ${err.message}`,
            }),
        ),
      );
    if (!allowed) {
      return yield* new ExecutionRpcError({
        reason: "not_permitted",
        message: `Actor "${principal.actorId}" is not permitted to perform "${input.action}" on project "${input.projectId}".`,
      });
    }
    return principal;
  });

  const getCorrelation: ExecutionRpc["Service"]["getCorrelation"] = Effect.fn(
    "ExecutionRpc.getCorrelation",
  )(function* (input, session) {
    // Authenticate first so unauthenticated probes cannot enumerate IDs
    yield* resolveAuthenticatedActor(session);

    if (input.correlationId === undefined && input.requestId === undefined) {
      return yield* new ExecutionRpcError({
        reason: "invalid_input",
        message: "Either correlationId or requestId must be provided.",
      });
    }

    const corrOpt =
      input.correlationId !== undefined
        ? yield* ledger.getCorrelationById(input.correlationId).pipe(
            Effect.mapError(
              (err) =>
                new ExecutionRpcError({
                  reason: "execution_failed",
                  message: `Failed loading correlation: ${err.message}`,
                }),
            ),
          )
        : yield* ledger.getCorrelationByRequest(input.requestId!).pipe(
            Effect.mapError(
              (err) =>
                new ExecutionRpcError({
                  reason: "execution_failed",
                  message: `Failed loading correlation by request: ${err.message}`,
                }),
            ),
          );

    if (Option.isNone(corrOpt)) {
      return yield* new ExecutionRpcError({
        reason: "not_found",
        message: "Execution correlation not found.",
      });
    }

    const correlation = corrOpt.value;
    yield* assertProjectAndRequestAccess({
      session,
      projectId: correlation.projectId,
      requestId: correlation.requestId,
      action: "read_request",
    });

    return { correlation };
  });

  const getCandidateManifest: ExecutionRpc["Service"]["getCandidateManifest"] = Effect.fn(
    "ExecutionRpc.getCandidateManifest",
  )(function* (input, session) {
    yield* resolveAuthenticatedActor(session);

    if (input.candidateId === undefined && input.correlationId === undefined) {
      return yield* new ExecutionRpcError({
        reason: "invalid_input",
        message: "Either candidateId or correlationId must be provided.",
      });
    }

    const manifestOpt =
      input.candidateId !== undefined
        ? yield* ledger.getCandidateManifestById(input.candidateId).pipe(
            Effect.mapError(
              (err) =>
                new ExecutionRpcError({
                  reason: "execution_failed",
                  message: `Failed loading candidate manifest: ${err.message}`,
                }),
            ),
          )
        : yield* ledger.getLatestCandidateManifest(input.correlationId!).pipe(
            Effect.mapError(
              (err) =>
                new ExecutionRpcError({
                  reason: "execution_failed",
                  message: `Failed loading latest candidate manifest: ${err.message}`,
                }),
            ),
          );

    if (Option.isNone(manifestOpt)) {
      return yield* new ExecutionRpcError({
        reason: "not_found",
        message: "Candidate manifest not found.",
      });
    }

    const manifest = manifestOpt.value;
    yield* assertProjectAndRequestAccess({
      session,
      projectId: manifest.projectId,
      requestId: manifest.requestId,
      action: "read_request",
    });

    return { manifest };
  });

  const deliverMergedPr: ExecutionRpc["Service"]["deliverMergedPr"] = Effect.fn(
    "ExecutionRpc.deliverMergedPr",
  )(function* (input, session) {
    yield* resolveAuthenticatedActor(session);

    const corrOpt = yield* ledger.getCorrelationById(input.correlationId).pipe(
      Effect.mapError(
        (err) =>
          new ExecutionRpcError({
            reason: "execution_failed",
            message: `Failed loading correlation: ${err.message}`,
          }),
      ),
    );
    if (Option.isNone(corrOpt)) {
      return yield* new ExecutionRpcError({
        reason: "not_found",
        message: `Execution correlation ${input.correlationId} not found.`,
      });
    }

    const correlation = corrOpt.value;
    const principal = yield* assertProjectAndRequestAccess({
      session,
      projectId: correlation.projectId,
      requestId: correlation.requestId,
      action: "approve",
    });

    // H-4: Derive repo & baseBranch strictly from server-persisted ledger/project binding;
    // NEVER trust client-supplied repo or baseBranch!
    const projectBinding =
      options.resolveProjectWorkspace !== undefined
        ? yield* options.resolveProjectWorkspace(correlation.projectId)
        : null;
    const serverRepo = (correlation.repo ?? projectBinding?.repo ?? "").trim();
    const serverBaseBranch = (correlation.baseBranch ?? projectBinding?.baseBranch ?? "").trim();
    if (serverRepo.length === 0 || serverBaseBranch.length === 0) {
      return yield* new ExecutionRpcError({
        reason: "invalid_input",
        message: `Correlation ${correlation.correlationId} is missing server-bound repo or baseBranch.`,
      });
    }
    yield* assertOptionalClientMatch("repo", input.repo, serverRepo);
    yield* assertOptionalClientMatch("baseBranch", input.baseBranch, serverBaseBranch);

    const delivery = yield* prDelivery
      .deliverMergedPr({
        correlationId: input.correlationId,
        repo: serverRepo,
        baseBranch: serverBaseBranch,
        title: input.title,
        summary: input.summary,
        decisionId: input.decisionId,
        viewerActorId: principal.actorId,
        expectedHeadSha: input.expectedHeadSha,
        expectedBuildId: input.expectedBuildId,
        expectedIntentRevision: input.expectedIntentRevision,
        ...(input.mergeMethod !== undefined ? { mergeMethod: input.mergeMethod } : {}),
        ...(input.disallowExceptions !== undefined
          ? { disallowExceptions: input.disallowExceptions }
          : {}),
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new ExecutionRpcError({
              reason:
                err.reason === "not_found"
                  ? "not_found"
                  : err.reason === "eligibility_failed"
                    ? "eligibility_failed"
                    : err.reason === "remote_unknown_parked"
                      ? "remote_unknown_parked"
                      : "execution_failed",
              message: err.message,
            }),
        ),
      );

    return { delivery };
  });

  const revertRun: ExecutionRpc["Service"]["revertRun"] = Effect.fn("ExecutionRpc.revertRun")(
    function* (input, session) {
      yield* resolveAuthenticatedActor(session);

      const corrOpt = yield* ledger.getCorrelationById(input.sourceCorrelationId).pipe(
        Effect.mapError(
          (err) =>
            new ExecutionRpcError({
              reason: "execution_failed",
              message: `Failed loading correlation: ${err.message}`,
            }),
        ),
      );
      if (Option.isNone(corrOpt)) {
        return yield* new ExecutionRpcError({
          reason: "not_found",
          message: `Source correlation ${input.sourceCorrelationId} not found.`,
        });
      }

      const correlation = corrOpt.value;
      yield* assertProjectAccess({
        session,
        projectId: ProjectId.make(correlation.projectId),
        action: "manage_fleet",
      });

      // H-4: Derive repo, repoPath, worktreeRoot, baseBranch, and sourceLandedShas strictly from
      // server-persisted ledger/manifest/project config; NEVER trust client-supplied paths or SHAs!
      const projectBinding =
        options.resolveProjectWorkspace !== undefined
          ? yield* options.resolveProjectWorkspace(correlation.projectId)
          : null;
      const manifestOpt = yield* ledger
        .getLatestCandidateManifest(correlation.correlationId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const derivedWorktreeRoot =
        correlation.worktreeRoot ??
        projectBinding?.worktreeRoot ??
        (Option.isSome(manifestOpt) ? NodePath.dirname(manifestOpt.value.workspacePath) : null);

      const serverRepo = (correlation.repo ?? projectBinding?.repo ?? "").trim();
      const serverRepoPath = (correlation.repoPath ?? projectBinding?.repoPath ?? "").trim();
      const serverWorktreeRoot = (derivedWorktreeRoot ?? "").trim();
      const serverBaseBranch = (correlation.baseBranch ?? projectBinding?.baseBranch ?? "").trim();

      if (
        serverRepo.length === 0 ||
        serverRepoPath.length === 0 ||
        serverWorktreeRoot.length === 0 ||
        serverBaseBranch.length === 0
      ) {
        return yield* new ExecutionRpcError({
          reason: "invalid_input",
          message: `Correlation ${correlation.correlationId} is missing server-bound repo, repoPath, worktreeRoot, or baseBranch for revert.`,
        });
      }

      yield* assertOptionalClientMatch("repo", input.repo, serverRepo);
      yield* assertOptionalClientMatch(
        "repoPath",
        input.repoPath !== undefined ? NodePath.resolve(input.repoPath) : undefined,
        NodePath.resolve(serverRepoPath),
      );
      yield* assertOptionalClientMatch(
        "worktreeRoot",
        input.worktreeRoot !== undefined ? NodePath.resolve(input.worktreeRoot) : undefined,
        NodePath.resolve(serverWorktreeRoot),
      );
      yield* assertOptionalClientMatch("baseBranch", input.baseBranch, serverBaseBranch);

      const serverSourceLandedShas = correlation.sourceLandedShas;
      if (input.sourceLandedShas !== undefined) {
        const clientShas = input.sourceLandedShas;
        const matches =
          clientShas.length === serverSourceLandedShas.length &&
          clientShas.every((sha, idx) => sha === serverSourceLandedShas[idx]);
        if (!matches) {
          return yield* new ExecutionRpcError({
            reason: "not_permitted",
            message:
              "Client-supplied sourceLandedShas do not match server-bound correlation sourceLandedShas.",
          });
        }
      }

      const revert = yield* revertService
        .revertRun({
          session,
          sourceCorrelationId: input.sourceCorrelationId,
          repo: serverRepo,
          repoPath: serverRepoPath,
          worktreeRoot: serverWorktreeRoot,
          baseBranch: serverBaseBranch,
          reason: input.reason,
          ...(serverSourceLandedShas.length > 0
            ? { sourceLandedShas: serverSourceLandedShas }
            : {}),
          ...(input.revertMergeMethod !== undefined
            ? { revertMergeMethod: input.revertMergeMethod }
            : {}),
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new ExecutionRpcError({
                reason:
                  err.reason === "not_permitted"
                    ? "not_permitted"
                    : err.reason === "not_found"
                      ? "not_found"
                      : err.reason === "conflict_parked"
                        ? "conflict_parked"
                        : "execution_failed",
                message: err.message,
              }),
          ),
        );

      return { revert };
    },
  );

  const resumeApprovedRuns: ExecutionRpc["Service"]["resumeApprovedRuns"] = Effect.fn(
    "ExecutionRpc.resumeApprovedRuns",
  )(function* (input, session) {
    yield* assertProjectAccess({
      session,
      projectId: input.projectId,
      action: "manage_fleet",
    });

    // H-9: Scope wakeup claiming strictly to the authorized input.projectId!
    const outcomes = yield* resumeService
      .processPendingWakeups({
        projectId: input.projectId,
        ...(input.claimerId !== undefined ? { claimerId: input.claimerId } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new ExecutionRpcError({
              reason: "execution_failed",
              message: err.message,
            }),
        ),
      );

    return { outcomes };
  });

  return ExecutionRpc.of({
    getCorrelation,
    getCandidateManifest,
    deliverMergedPr,
    revertRun,
    resumeApprovedRuns,
  });
});

export const layerWith = (
  options: ExecutionRpcOptions = {},
): Layer.Layer<
  ExecutionRpc,
  never,
  | ProjectRolePort
  | ExecutionLedgerStore
  | GitHubPrDeliveryService
  | ApplicationRevertService
  | DurableApprovalResumeService
> => Layer.effect(ExecutionRpc, make(options));

export const layer: Layer.Layer<
  ExecutionRpc,
  never,
  | ProjectRolePort
  | ExecutionLedgerStore
  | GitHubPrDeliveryService
  | ApplicationRevertService
  | DurableApprovalResumeService
> = layerWith();
