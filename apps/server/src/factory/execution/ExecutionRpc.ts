// oxlint-disable effecttsgo/node-builtin-import -- Uses node:path for server-side worktree root derivation.
import * as NodePath from "node:path";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, type FactoryIntentRevision } from "@t3tools/contracts/factory";
import {
  FactoryExecutionRevertCheckRefusal,
  FactoryGitHubIssue,
  FactoryExecutionReviewRequirementRefusal,
  type FactoryCandidateReverifyReason,
} from "@t3tools/contracts/factoryExecution";
import {
  decisionGateRole,
  FactoryProjectRole,
  meetsGateRole,
  type ProjectAccessAction,
} from "@t3tools/contracts/factoryRoles";
import type { SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { DecisionReadPort } from "../evidence/decisions/DecisionReadPort.ts";
import { ProjectRolePort, type ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { localCheckoutFolder } from "./LocalCheckout.ts";
import { ApplicationRevertService, type RevertRunResult } from "./ApplicationRevertService.ts";
import {
  DurableApprovalResumeService,
  type WakeupExecutionOutcome,
} from "./DurableApprovalResumeService.ts";
import {
  ExecutionLedgerStore,
  isExecutionStopped,
  type CandidateManifestRecord,
  type ExecutionCorrelationRecord,
  type ExecutionMergeMethod,
  type RevertOperationRecord,
} from "./ExecutionLedgerStore.ts";
import {
  GitHubPrDeliveryError,
  GitHubPrDeliveryService,
  candidateMatchesExecution,
  resolveRepository,
  type DeliverMergedPrResult,
} from "./GitHubPrDeliveryService.ts";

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
    revertCheck: Schema.optional(FactoryExecutionRevertCheckRefusal),
    githubIssue: Schema.optional(FactoryGitHubIssue),
    reviewRequirement: Schema.optional(FactoryExecutionReviewRequirementRefusal),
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
  readonly expectedPrHost?: string;
  readonly expectedPrNumber?: number | null;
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
  readonly expectedMergeCommitSha?: string;
  readonly expectedPrUrl?: string;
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
  readonly skipBlockedCheck?: { readonly blockedReason: string };
  readonly releaseUnopenedPr?: { readonly revertBranch: string };
}

export interface ServerProjectWorkspaceBinding {
  readonly requiresConfirmation?: boolean;
  readonly repo?: string | null;
  readonly repoPath?: string | null;
  readonly worktreeRoot?: string | null;
  readonly baseBranch?: string | null;
}

export const chatTargetChanged = (
  correlation: ExecutionCorrelationRecord,
  binding: ServerProjectWorkspaceBinding | null,
  repo: string,
  baseBranch: string,
) =>
  correlation.pmThreadId !== null &&
  (binding?.repo !== repo ||
    binding.baseBranch !== baseBranch ||
    (correlation.repoPath !== null && binding.repoPath !== correlation.repoPath) ||
    (correlation.worktreeRoot !== null && binding.worktreeRoot !== correlation.worktreeRoot));

export interface ExecutionRpcOptions {
  /** Server-configured project workspace lookup used when correlation fields need project defaults (never client-supplied). */
  readonly resolveProjectWorkspace?: (
    projectId: string,
  ) => Effect.Effect<ServerProjectWorkspaceBinding | null>;
  /** The project's build check, run on the revert commit before its PR opens. */
  readonly runRevertCheck?: (input: {
    readonly projectId: string;
    readonly workspacePath: string;
    readonly revertCommitSha: string;
  }) => Effect.Effect<{
    readonly ok: boolean;
    readonly blocked?: boolean;
    readonly detail?: string;
  }>;
  /** Why this verified build must be verified again for the viewer, if it must. */
  readonly candidateReverify?: (
    manifest: CandidateManifestRecord,
    viewer: { readonly actorId: string; readonly intentRevision: number },
  ) => Effect.Effect<FactoryCandidateReverifyReason | undefined>;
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
    ) => Effect.Effect<
      {
        readonly correlation: ExecutionCorrelationRecord;
        readonly revert?: RevertOperationRecord | null;
      },
      ExecutionRpcError
    >;
    readonly getCandidateManifest: (
      input: GetCandidateManifestRpcInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<
      {
        readonly manifest: CandidateManifestRecord;
        readonly checkoutFolder?: string | null;
        readonly verification?: {
          readonly status: string;
          readonly detail: string | null;
          readonly reverify?: FactoryCandidateReverifyReason;
        };
      },
      ExecutionRpcError
    >;
    readonly addLocal: (
      input: DeliverMergedPrRpcInput & { readonly undoPaths?: readonly string[] },
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly correlation: ExecutionCorrelationRecord }, ExecutionRpcError>;
    readonly openPr: (
      input: DeliverMergedPrRpcInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly correlation: ExecutionCorrelationRecord }, ExecutionRpcError>;
    readonly checkPr: (
      input: DeliverMergedPrRpcInput & { readonly expectedPrNumber: number | null },
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly correlation: ExecutionCorrelationRecord }, ExecutionRpcError>;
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
    /** Owner of the dispatch's own project only; a global operator is not enough to spend. */
    readonly authorizeDispatchSettlement: (
      input: { readonly projectId: ProjectId; readonly dispatchId: string },
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly actorId: string }, ExecutionRpcError>;
    /** A rerun repeats a blocked candidate's checks, so it needs the right to steer its request. */
    readonly authorizeCandidateRerun: (
      input: { readonly candidateId: string; readonly ownerOnly?: boolean },
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly actorId: string }, ExecutionRpcError>;
    /** Running a paused worker check again needs what retrying a project check needs. */
    readonly authorizeCheckRerun: (
      input: { readonly projectId: string; readonly requestId: string },
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly actorId: string }, ExecutionRpcError>;
    /** Verifying a head runs the project's verifiers, as a rerun does: it needs `steer`. */
    readonly authorizeVerifyHead: (
      input: { readonly projectId: string },
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly actorId: string }, ExecutionRpcError>;
    readonly authorizeVerifyHeadRead: (
      input: { readonly verificationId: string },
      session: ProjectRoleSession,
    ) => Effect.Effect<void, ExecutionRpcError>;
  }
>()("t3/factory/execution/ExecutionRpc") {}

const make = Effect.fn("ExecutionRpc.make")(function* (options: ExecutionRpcOptions = {}) {
  const roles = yield* ProjectRolePort;
  const decisions = yield* DecisionReadPort;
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

    if (
      Option.isNone(corrOpt) ||
      (input.requestId !== undefined && corrOpt.value.requestId !== input.requestId)
    ) {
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

    // A repository linked after the build moves delivery to GitHub on the next refresh.
    const binding =
      !correlation.repo && !correlation.prNumber && options.resolveProjectWorkspace
        ? yield* options.resolveProjectWorkspace(correlation.projectId)
        : null;
    // Only a rollback of the delivery as merged now belongs to it; the board applies the same match.
    const revert =
      correlation.status === "merged" && !correlation.pendingDelivery
        ? Option.getOrNull(
            yield* ledger
              .findRevertBySourceCorrelation(correlation.correlationId)
              .pipe(Effect.orElseSucceed(() => Option.none<RevertOperationRecord>())),
          )
        : null;
    const githubObservation = prDelivery.observationFor(correlation);
    return {
      correlation: {
        ...correlation,
        ...(binding?.repo && !correlation.localDelivery ? { repo: binding.repo } : {}),
        ...(githubObservation ? { githubObservation } : {}),
      },
      revert:
        revert &&
        revert.sourceMergeSha === correlation.mergeCommitSha &&
        revert.sourceMergeMethod === correlation.mergeMethod &&
        revert.sourcePrNumber === correlation.prNumber &&
        revert.preRunTreeSha === correlation.preRunTreeSha
          ? revert
          : null,
    };
  });

  const getCandidateManifest: ExecutionRpc["Service"]["getCandidateManifest"] = Effect.fn(
    "ExecutionRpc.getCandidateManifest",
  )(function* (input, session) {
    const principal = yield* resolveAuthenticatedActor(session);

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

    const verification = yield* ledger
      .getCandidateVerification(manifest.candidateId)
      .pipe(
        Effect.mapError(
          (err) => new ExecutionRpcError({ reason: "execution_failed", message: err.message }),
        ),
      );
    if (input.correlationId !== undefined && manifest.correlationId !== input.correlationId) {
      return yield* new ExecutionRpcError({
        reason: "not_found",
        message: "Candidate does not belong to this execution.",
      });
    }
    if (verification?.status === "verified" || verification?.status === "project_checks_passed") {
      const { correlation } = yield* getCorrelation(
        { correlationId: manifest.correlationId },
        session,
      );
      const latest = yield* ledger
        .getLatestCandidateManifest(manifest.correlationId)
        .pipe(
          Effect.mapError(
            (err) => new ExecutionRpcError({ reason: "execution_failed", message: err.message }),
          ),
        );
      if (
        Option.isNone(latest) ||
        latest.value.candidateId !== manifest.candidateId ||
        isExecutionStopped(correlation.status) ||
        verification.intentRevision !== correlation.intentRevision ||
        !candidateMatchesExecution(manifest, correlation)
      ) {
        return {
          manifest,
          verification: {
            status: "stale",
            detail: "Refresh and verify the current request revision.",
          },
        };
      }
      const reverify =
        (verification.status === "verified" || verification.look) &&
        options.candidateReverify &&
        (yield* options.candidateReverify(manifest, {
          actorId: principal.actorId,
          intentRevision: correlation.intentRevision,
        }));
      if (reverify) return { manifest, verification: { ...verification, reverify } };
      const { repo, repoPath, baseBranch } = correlation;
      if (!repo && repoPath && baseBranch && !correlation.prNumber && !correlation.localDelivery) {
        const checkoutFolder = yield* Effect.promise(() =>
          localCheckoutFolder(repoPath, baseBranch).catch(() => undefined),
        );
        if (checkoutFolder !== undefined) return { manifest, verification, checkoutFolder };
      }
    }
    return { manifest, ...(verification ? { verification } : {}) };
  });

  const deliveryInput = Effect.fn("ExecutionRpc.deliveryInput")(function* (
    input: DeliverMergedPrRpcInput,
    session: ProjectRoleSession,
    action: "approve" | "open_pr",
  ) {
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
      action,
    });

    // H-4: Derive repo & baseBranch strictly from server-persisted ledger/project binding;
    // NEVER trust client-supplied repo or baseBranch!
    const projectBinding =
      options.resolveProjectWorkspace !== undefined
        ? yield* options.resolveProjectWorkspace(correlation.projectId)
        : null;
    const serverRepo = (correlation.repo ?? projectBinding?.repo ?? "").trim();
    const serverBaseBranch = (correlation.baseBranch ?? projectBinding?.baseBranch ?? "").trim();
    if (chatTargetChanged(correlation, projectBinding, serverRepo, serverBaseBranch)) {
      return yield* new ExecutionRpcError({
        reason: "eligibility_failed",
        message: "The saved request no longer matches the project workspace. Start a new request.",
      });
    }
    if (serverRepo.length === 0 || serverBaseBranch.length === 0) {
      return yield* new ExecutionRpcError({
        reason: "invalid_input",
        message: `Correlation ${correlation.correlationId} is missing server-bound repo or baseBranch.`,
      });
    }
    yield* assertOptionalClientMatch("repo", input.repo, serverRepo);
    yield* assertOptionalClientMatch("baseBranch", input.baseBranch, serverBaseBranch);
    if (input.expectedPrNumber !== undefined && correlation.prNumber !== input.expectedPrNumber) {
      return yield* new ExecutionRpcError({
        reason: "eligibility_failed",
        message: "Refresh the request and check the recorded pull request and build.",
      });
    }
    const expectedPrNumber = correlation.prNumber ?? input.expectedPrNumber;
    const configuredHost = resolveRepository(serverRepo).pipe(
      Effect.map(({ prHost }) => prHost),
      Effect.orElseSucceed(() => null),
    );
    const host = yield* configuredHost;
    if (!host)
      return yield* new ExecutionRpcError({
        reason: "eligibility_failed",
        message: "Cannot resolve the configured GitHub host.",
      });
    yield* assertOptionalClientMatch("prHost", input.expectedPrHost?.toLowerCase(), host);

    const checkAccess = Effect.fn("ExecutionRpc.checkDeliveryAccess")(function* (
      current: ExecutionCorrelationRecord,
      effect?: "open_pr",
    ) {
      const denied = new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message:
          "Delivery access or target changed. Refresh the request and check your project role.",
      });
      if (
        current.projectId !== correlation.projectId ||
        current.requestId !== correlation.requestId ||
        (expectedPrNumber !== undefined && current.prNumber !== expectedPrNumber) ||
        current.pmThreadId !== correlation.pmThreadId ||
        current.pmActorId !== correlation.pmActorId ||
        current.repoPath !== correlation.repoPath ||
        current.worktreeRoot !== correlation.worktreeRoot
      )
        return yield* denied;
      const binding =
        (correlation.pmThreadId || !correlation.repo || !correlation.baseBranch) &&
        options.resolveProjectWorkspace
          ? yield* options.resolveProjectWorkspace(current.projectId)
          : null;
      if (
        chatTargetChanged(correlation, binding, serverRepo, serverBaseBranch) ||
        (yield* configuredHost) !== host ||
        (correlation.repo ?? binding?.repo)?.trim() !== serverRepo ||
        (correlation.baseBranch ?? binding?.baseBranch)?.trim() !== serverBaseBranch ||
        (current.repo !== correlation.repo && current.repo !== serverRepo) ||
        (current.baseBranch !== correlation.baseBranch && current.baseBranch !== serverBaseBranch)
      )
        return yield* denied;
      for (const required of effect && action !== effect ? [action, effect] : [action]) {
        const actor = yield* assertProjectAndRequestAccess({
          session,
          projectId: current.projectId,
          requestId: current.requestId,
          action: required,
        }).pipe(Effect.mapError(() => denied));
        if (actor.actorId !== principal.actorId) return yield* denied;
      }
    });

    return {
      humanDelivery:
        session.subject !== MCP_CLIENT_SUBJECT &&
        session.scopes.includes(AuthOrchestrationOperateScope),
      checkAccess,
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
    };
  });

  const deliveryError = (err: GitHubPrDeliveryError) =>
    new ExecutionRpcError({
      reason:
        err.reason === "not_found" ||
        err.reason === "eligibility_failed" ||
        err.reason === "remote_unknown_parked"
          ? err.reason
          : "execution_failed",
      message: err.message,
      ...(err.githubIssue ? { githubIssue: err.githubIssue } : {}),
      ...(err.reviewRequirement ? { reviewRequirement: err.reviewRequirement } : {}),
    });

  const openPr: ExecutionRpc["Service"]["openPr"] = Effect.fn("ExecutionRpc.openPr")(
    function* (input, session) {
      const request = yield* deliveryInput(input, session, "open_pr");
      const correlation = yield* prDelivery.openPr(request).pipe(Effect.mapError(deliveryError));
      return { correlation };
    },
  );

  const checkPr: ExecutionRpc["Service"]["checkPr"] = Effect.fn("ExecutionRpc.checkPr")(
    function* (input, session) {
      const request = yield* deliveryInput(input, session, "open_pr").pipe(
        Effect.catchIf(
          (error) => error.reason === "not_permitted",
          () => deliveryInput(input, session, "approve"),
        ),
      );
      const correlation = yield* prDelivery
        .checkPr({ ...request, expectedPrNumber: input.expectedPrNumber })
        .pipe(Effect.mapError(deliveryError));
      return { correlation };
    },
  );

  const isFactoryProjectRole = Schema.is(FactoryProjectRole);

  // Merging cites a release decision. The approve action is not enough: the caller has to hold
  // that decision's role. A PM with approve still cannot land a build an owner must release.
  const assertMergeRole = Effect.fn("ExecutionRpc.assertMergeRole")(function* (
    decisionId: SteeringDecisionId,
    principal: {
      readonly actorId: string;
      readonly globalOperator: boolean;
      readonly rolesByProject: Readonly<Record<string, ReadonlyArray<FactoryProjectRole>>>;
    },
    projectId: string,
  ) {
    if (principal.globalOperator) return;
    const card = yield* decisions.getDecision(decisionId).pipe(
      Effect.mapError(
        (err) =>
          new ExecutionRpcError({
            reason: "execution_failed",
            message: `Failed loading decision ${decisionId}: ${err.message}`,
          }),
      ),
    );
    if (Option.isNone(card)) return;
    const required = decisionGateRole(card.value);
    if (required === undefined || !isFactoryProjectRole(required)) return;
    const held = principal.rolesByProject[projectId] ?? [];
    if (!meetsGateRole(held, required)) {
      return yield* new ExecutionRpcError({
        reason: "not_permitted",
        message: `Actor "${principal.actorId}" does not hold the ${required} role this release decision requires.`,
      });
    }
  });

  const addLocal: ExecutionRpc["Service"]["addLocal"] = Effect.fn("ExecutionRpc.addLocal")(
    function* (input, session) {
      const { correlation } = yield* getCorrelation(
        { correlationId: input.correlationId },
        session,
      );
      const principal = yield* resolveAuthenticatedActor(session);
      const checkAccess = Effect.fn("ExecutionRpc.checkLocalAccess")(function* (
        current: ExecutionCorrelationRecord,
      ) {
        const denied = new GitHubPrDeliveryError({
          reason: "eligibility_failed",
          message: "Access or project settings changed. Refresh the project and review the build.",
        });
        const binding = options.resolveProjectWorkspace
          ? yield* options.resolveProjectWorkspace(current.projectId)
          : null;
        if (
          !binding ||
          binding.requiresConfirmation ||
          binding.repo ||
          current.repo ||
          current.projectId !== correlation.projectId ||
          current.requestId !== correlation.requestId ||
          !current.repoPath ||
          binding.repoPath !== current.repoPath ||
          binding.baseBranch !== current.baseBranch ||
          current.baseBranch !== input.baseBranch ||
          current.repoPath !== correlation.repoPath ||
          (current.worktreeRoot && binding.worktreeRoot !== current.worktreeRoot)
        )
          return yield* denied;
        const actor = yield* assertProjectAndRequestAccess({
          session,
          projectId: current.projectId,
          requestId: current.requestId,
          action: "approve",
        }).pipe(Effect.mapError(() => denied));
        if (actor.actorId !== principal.actorId) return yield* denied;
        yield* assertMergeRole(input.decisionId, actor, current.projectId).pipe(
          Effect.mapError(() => denied),
        );
      });
      yield* checkAccess(correlation).pipe(Effect.mapError(deliveryError));
      yield* prDelivery
        .addLocal({
          ...input,
          humanDelivery:
            session.subject !== MCP_CLIENT_SUBJECT &&
            session.scopes.includes(AuthOrchestrationOperateScope),
          repo: "",
          baseBranch: input.baseBranch ?? "",
          viewerActorId: principal.actorId,
          checkAccess,
        })
        .pipe(Effect.mapError(deliveryError));
      return yield* getCorrelation({ correlationId: input.correlationId }, session);
    },
  );

  const deliverMergedPr: ExecutionRpc["Service"]["deliverMergedPr"] = Effect.fn(
    "ExecutionRpc.deliverMergedPr",
  )(function* (input, session) {
    const request = yield* deliveryInput(input, session, "approve");
    const principal = yield* resolveAuthenticatedActor(session);
    const correlation = yield* ledger.getCorrelationById(input.correlationId).pipe(
      Effect.mapError(
        (err) =>
          new ExecutionRpcError({
            reason: "execution_failed",
            message: `Failed loading correlation: ${err.message}`,
          }),
      ),
    );
    if (Option.isSome(correlation)) {
      yield* assertMergeRole(input.decisionId, principal, correlation.value.projectId);
    }
    const delivery = yield* prDelivery
      .deliverMergedPr(request)
      .pipe(Effect.mapError(deliveryError));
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
      yield* assertProjectAndRequestAccess({
        session,
        projectId: correlation.projectId,
        requestId: correlation.requestId,
        action: "manage_fleet",
      });

      // H-4: Derive repo, repoPath, worktreeRoot, baseBranch, and sourceLandedShas strictly from
      // server-persisted ledger/manifest/project config; NEVER trust client-supplied paths or SHAs!
      const resolveTarget = Effect.gen(function* () {
        const binding =
          options.resolveProjectWorkspace &&
          (correlation.pmThreadId !== null ||
            !correlation.repo ||
            !correlation.repoPath ||
            !correlation.worktreeRoot ||
            !correlation.baseBranch)
            ? yield* options.resolveProjectWorkspace(correlation.projectId)
            : null;
        const serverRepo = (correlation.repo ?? binding?.repo ?? "").trim();
        const serverBaseBranch = (correlation.baseBranch ?? binding?.baseBranch ?? "").trim();
        if (chatTargetChanged(correlation, binding, serverRepo, serverBaseBranch)) return null;
        let root = correlation.worktreeRoot ?? binding?.worktreeRoot;
        if (root == null) {
          const manifest = yield* ledger
            .getLatestCandidateManifest(correlation.correlationId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(manifest)) root = NodePath.dirname(manifest.value.workspacePath);
        }
        return {
          serverRepo,
          serverRepoPath: (correlation.repoPath ?? binding?.repoPath ?? "").trim(),
          serverWorktreeRoot: (root ?? "").trim(),
          serverBaseBranch,
        };
      });
      const target = yield* resolveTarget;
      if (!target) {
        return yield* new ExecutionRpcError({
          reason: "eligibility_failed",
          message:
            "The project workspace changed. Refresh the request and review the rollback target.",
        });
      }
      const { serverRepo, serverRepoPath, serverWorktreeRoot, serverBaseBranch } = target;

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

      yield* assertOptionalClientMatch(
        "expectedMergeCommitSha",
        input.expectedMergeCommitSha,
        correlation.mergeCommitSha ?? "",
      );
      yield* assertOptionalClientMatch(
        "expectedPrUrl",
        input.expectedPrUrl?.toLowerCase(),
        correlation.prUrl?.toLowerCase() ?? "",
      );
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
          expectedMergeCommitSha: correlation.mergeCommitSha ?? "",
          expectedPrUrl: correlation.prUrl,
          checkTarget: resolveTarget.pipe(
            Effect.map(
              (current) =>
                current?.serverRepo === serverRepo &&
                current.serverRepoPath === serverRepoPath &&
                current.serverWorktreeRoot === serverWorktreeRoot &&
                current.serverBaseBranch === serverBaseBranch,
            ),
          ),
          repo: serverRepo,
          repoPath: serverRepoPath,
          worktreeRoot: serverWorktreeRoot,
          baseBranch: serverBaseBranch,
          reason: input.reason,
          ...(input.revertMergeMethod !== undefined
            ? { revertMergeMethod: input.revertMergeMethod }
            : {}),
          ...(input.skipBlockedCheck ? { skipBlockedCheck: input.skipBlockedCheck } : {}),
          ...(input.releaseUnopenedPr ? { releaseUnopenedPr: input.releaseUnopenedPr } : {}),
          ...(options.runRevertCheck
            ? {
                runVerificationCheck: (check: {
                  readonly workspacePath: string;
                  readonly revertCommitSha: string;
                }) => options.runRevertCheck!({ ...check, projectId: correlation.projectId }),
              }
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
                        : err.reason === "verification_blocked"
                          ? "eligibility_failed"
                          : "execution_failed",
                message: err.message,
                ...(err.revertCheck ? { revertCheck: err.revertCheck } : {}),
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

  const authorizeDispatchSettlement: ExecutionRpc["Service"]["authorizeDispatchSettlement"] =
    Effect.fn("ExecutionRpc.authorizeDispatchSettlement")(function* (input, session) {
      const principal = yield* resolveAuthenticatedActor(session);
      const dispatch = yield* ledger.getDispatchById(input.dispatchId).pipe(
        Effect.mapError(
          (err) =>
            new ExecutionRpcError({
              reason: "execution_failed",
              message: `Failed loading dispatch: ${err.message}`,
            }),
        ),
      );
      const projectId = Option.isSome(dispatch)
        ? dispatch.value.projectId
        : (yield* ledger.getDispatchResolution(input.dispatchId).pipe(
            Effect.map(Option.map((resolution) => resolution.projectId)),
            Effect.orElseSucceed(() => Option.none<string>()),
          )).pipe(Option.getOrNull);
      if (
        projectId !== input.projectId ||
        !principal.rolesByProject[input.projectId]?.includes("owner")
      ) {
        return yield* new ExecutionRpcError({
          reason: "not_permitted",
          message: "Only an owner of this project can settle its provider turns.",
        });
      }
      return { actorId: principal.actorId };
    });

  const authorizeCheckRerun: ExecutionRpc["Service"]["authorizeCheckRerun"] = Effect.fn(
    "ExecutionRpc.authorizeCheckRerun",
  )(function* ({ projectId, requestId }, session) {
    const principal = yield* resolveAuthenticatedActor(session);
    if (!principal.rolesByProject[ProjectId.make(projectId)]?.includes("owner"))
      return yield* new ExecutionRpcError({
        reason: "not_permitted",
        message: "Only a project owner can restart a project check.",
      });
    yield* assertProjectAndRequestAccess({ session, projectId, requestId, action: "steer" });
    return { actorId: principal.actorId };
  });

  const authorizeCandidateRerun: ExecutionRpc["Service"]["authorizeCandidateRerun"] = Effect.fn(
    "ExecutionRpc.authorizeCandidateRerun",
  )(function* (input, session) {
    const principal = yield* resolveAuthenticatedActor(session);
    const manifest = yield* ledger
      .getCandidateManifestById(input.candidateId)
      .pipe(
        Effect.mapError(
          (err) => new ExecutionRpcError({ reason: "execution_failed", message: err.message }),
        ),
      );
    if (Option.isNone(manifest)) {
      return yield* new ExecutionRpcError({
        reason: "not_found",
        message: "Candidate manifest not found.",
      });
    }
    if (input.ownerOnly) return yield* authorizeCheckRerun(manifest.value, session);
    yield* assertProjectAndRequestAccess({
      session,
      projectId: manifest.value.projectId,
      requestId: manifest.value.requestId,
      action: "steer",
    });
    return { actorId: principal.actorId };
  });

  const authorizeVerifyHead: ExecutionRpc["Service"]["authorizeVerifyHead"] = Effect.fn(
    "ExecutionRpc.authorizeVerifyHead",
  )(function* (input, session) {
    const principal = yield* assertProjectAccess({
      session,
      projectId: ProjectId.make(input.projectId),
      action: "steer",
    });
    return { actorId: principal.actorId };
  });

  const authorizeVerifyHeadRead: ExecutionRpc["Service"]["authorizeVerifyHeadRead"] = Effect.fn(
    "ExecutionRpc.authorizeVerifyHeadRead",
  )(function* (input, session) {
    const manifest = Option.getOrUndefined(
      yield* ledger
        .getCandidateManifestById(input.verificationId)
        .pipe(
          Effect.mapError(
            (err) => new ExecutionRpcError({ reason: "execution_failed", message: err.message }),
          ),
        ),
    );
    if (!manifest)
      return yield* new ExecutionRpcError({
        reason: "not_found",
        message: "No verification of a head has that id.",
      });
    yield* assertProjectAndRequestAccess({
      session,
      projectId: manifest.projectId,
      requestId: manifest.requestId,
      action: "read_request",
    });
  });

  return ExecutionRpc.of({
    authorizeCandidateRerun,
    authorizeCheckRerun,
    authorizeVerifyHead,
    authorizeVerifyHeadRead,
    authorizeDispatchSettlement,
    getCorrelation,
    getCandidateManifest,
    openPr,
    checkPr,
    addLocal,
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
  | DecisionReadPort
  | ExecutionLedgerStore
  | GitHubPrDeliveryService
  | ApplicationRevertService
  | DurableApprovalResumeService
> => Layer.effect(ExecutionRpc, make(options));
