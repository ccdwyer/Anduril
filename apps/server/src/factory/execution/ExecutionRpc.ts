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
  readonly repo: string;
  readonly baseBranch: string;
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
  readonly repo: string;
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly baseBranch: string;
  readonly reason: string;
  readonly sourceLandedShas?: ReadonlyArray<string>;
  readonly revertMergeMethod?: ExecutionMergeMethod;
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

const make = Effect.gen(function* () {
  const roles = yield* ProjectRolePort;
  const ledger = yield* ExecutionLedgerStore;
  const prDelivery = yield* GitHubPrDeliveryService;
  const revertService = yield* ApplicationRevertService;
  const resumeService = yield* DurableApprovalResumeService;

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

    const principal = yield* assertProjectAndRequestAccess({
      session,
      projectId: corrOpt.value.projectId,
      requestId: corrOpt.value.requestId,
      action: "approve",
    });

    const delivery = yield* prDelivery
      .deliverMergedPr({
        correlationId: input.correlationId,
        repo: input.repo,
        baseBranch: input.baseBranch,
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

      yield* assertProjectAccess({
        session,
        projectId: ProjectId.make(corrOpt.value.projectId),
        action: "manage_fleet",
      });

      const revert = yield* revertService
        .revertRun({
          session,
          sourceCorrelationId: input.sourceCorrelationId,
          repo: input.repo,
          repoPath: input.repoPath,
          worktreeRoot: input.worktreeRoot,
          baseBranch: input.baseBranch,
          reason: input.reason,
          ...(input.sourceLandedShas !== undefined
            ? { sourceLandedShas: input.sourceLandedShas }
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

    const outcomes = yield* resumeService
      .processPendingWakeups({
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

export const layer: Layer.Layer<
  ExecutionRpc,
  never,
  | ProjectRolePort
  | ExecutionLedgerStore
  | GitHubPrDeliveryService
  | ApplicationRevertService
  | DurableApprovalResumeService
> = Layer.effect(ExecutionRpc, make);
