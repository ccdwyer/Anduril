// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 fallback digest when candidateContentSha256 is omitted on startCanary.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { FactoryImprovementError } from "@t3tools/contracts/factoryImprovement";
import { ManagedPromptTemplateId } from "@t3tools/contracts/factoryPromptTemplates";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort, type ProjectRoleError } from "../../roles/ProjectRolePort.ts";
import { PromptTemplateStorePort } from "../../authoring/templates/PromptTemplateStorePort.ts";
import { WorkflowDefinitionStorePort } from "../../authoring/registry/WorkflowDefinitionStorePort.ts";
import {
  OrgRolePolicyPort,
  type OrgRolePolicyPortError,
} from "../../org/policies/OrgRolePolicyPort.ts";
import { CanaryVersionOverridePort } from "../canary/CanaryVersionOverridePort.ts";
import { DataSplitPort } from "../splits/DataSplitPort.ts";
import type { FRpcGateway, FRpcSession } from "../ImprovementGateways.ts";
import { FailureMiningPort } from "../mining/FailureMiningPort.ts";
import { OfflineEvalPort } from "../evaluation/OfflineEvalPort.ts";
import { OutcomeReportPort } from "./OutcomeReportPort.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";
import { DEFAULT_MIN_REQUIRED_CASES } from "../evaluation/OfflineEvaluator.ts";
import { BuilderLessons } from "../lessons/LessonService.ts";

export type ImprovementRpcShape = Pick<
  FRpcGateway["Service"],
  | "listFailureClusters"
  | "getClusterRuns"
  | "createDataSplit"
  | "createProposal"
  | "runOfflineEval"
  | "recordOwnerDecision"
  | "startCanary"
  | "rollbackCanary"
  | "getOutcomeReport"
  | "listLessons"
  | "decideLesson"
  | "withdrawLesson"
>;

const MUTATION_ROLES: ReadonlySet<FactoryProjectRole> = new Set([
  "owner",
  "operator",
  "workflow_admin",
]);
const ROLLBACK_ROLES: ReadonlySet<FactoryProjectRole> = new Set(["owner", "operator"]);
const decodePromptTemplateId = Schema.decodeUnknownOption(ManagedPromptTemplateId);
const OWNER_ONLY_ROLES: ReadonlySet<FactoryProjectRole> = new Set(["owner"]);

const serializeJsonDeterministic = (value: Schema.Json): string => {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeJsonDeterministic(item)).join(",")}]`;
  }
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${k}:${serializeJsonDeterministic(v)}`).join(",")}}`;
};

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const mapRoleError = (error: ProjectRoleError, projectId: ProjectId): FactoryImprovementError =>
  new FactoryImprovementError({
    reason: error.reason === "store" ? "store" : "not_permitted",
    message: error.message,
    projectId,
  });

const mapPolicyError = (
  error: OrgRolePolicyPortError,
  projectId: ProjectId,
): FactoryImprovementError =>
  new FactoryImprovementError({
    reason: error.reason === "store" ? "store" : "not_permitted",
    message: error.message,
    projectId,
  });

export interface ImprovementRpcOptions {
  /**
   * R2-S4-15: When `true`, `startCanary` fails closed with `unimplemented` if the D store port
   * (`PromptTemplateStorePort` / `WorkflowDefinitionStorePort`) for the target kind is absent.
   */
  readonly requireTargetStore?: boolean;
}

/**
 * Milestone F Builder 3 WS RPC handler service for all 9 `factory.improvement.*` methods of
 * `FRpcGateway`, enforcing fail-closed project & role RBAC across every method (`S4-04`).
 */
export class ImprovementRpc extends Context.Service<ImprovementRpc, ImprovementRpcShape>()(
  "t3/factory/improvement/outcomes/ImprovementRpc",
) {}

const makeImprovementRpcHandlersWith = Effect.fn("ImprovementRpc.make")(function* (
  options: ImprovementRpcOptions = {},
) {
  const failureMining = yield* FailureMiningPort;
  const dataSplit = yield* DataSplitPort;
  const proposalStore = yield* ProposalStorePort;
  const offlineEval = yield* OfflineEvalPort;
  const canaryOverride = yield* CanaryVersionOverridePort;
  const outcomeReport = yield* OutcomeReportPort;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedOrgRolePolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedPromptTemplateStore = yield* Effect.serviceOption(PromptTemplateStorePort);
  const constructedWorkflowDefStore = yield* Effect.serviceOption(WorkflowDefinitionStorePort);
  const constructedLessons = Option.getOrUndefined(yield* Effect.serviceOption(BuilderLessons));

  /**
   * Fail-closed server-side principal & project role resolution matching `MemoryRpc.ts` (`S4-04`).
   */
  const resolveProjectActor = Effect.fn("ImprovementRpc.resolveProjectActor")(function* (
    session: FRpcSession,
    projectId: ProjectId,
  ): Effect.fn.Return<
    {
      readonly actorId: SteeringAuthorId;
      readonly actorRoles: ReadonlyArray<FactoryProjectRole>;
    },
    FactoryImprovementError
  > {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return yield* new FactoryImprovementError({
        reason: "not_permitted",
        projectId,
        message: "MCP client tokens cannot access factory improvement governance endpoints.",
      });
    }
    const trimmed = session.subject.trim();
    if (trimmed.length === 0) {
      return yield* new FactoryImprovementError({
        reason: "not_permitted",
        projectId,
        message: "Authenticated session subject must be non-empty.",
      });
    }

    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    const orgRolePolicyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedOrgRolePolicy,
    );

    let actorId: SteeringAuthorId;
    let projectRolesFromPrincipal: ReadonlyArray<FactoryProjectRole> = [];
    let isGlobalOperator = false;

    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value
        .resolveActor(session)
        .pipe(Effect.mapError((error) => mapRoleError(error, projectId)));
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryImprovementError({
          reason: "not_permitted",
          projectId,
          message: `Authenticated subject "${session.subject}" is not bound to any project principal.`,
        });
      }
      actorId = principalOpt.value.actorId;
      isGlobalOperator = principalOpt.value.globalOperator;
      projectRolesFromPrincipal = principalOpt.value.rolesByProject[projectId] ?? [];
    } else {
      actorId = SteeringAuthorId.make(trimmed);
    }

    if (Option.isSome(orgRolePolicyOpt)) {
      const decision = yield* orgRolePolicyOpt.value
        .authorize({
          actorId,
          projectId,
          action: "read_request",
        })
        .pipe(Effect.mapError((error) => mapPolicyError(error, projectId)));
      if (!decision.allowed) {
        return yield* new FactoryImprovementError({
          reason: "not_permitted",
          projectId,
          message:
            decision.reason ??
            `Actor ${actorId} lacks access to project ${projectId} improvement endpoints.`,
        });
      }
      return {
        actorId,
        actorRoles: decision.matchedRoles,
      };
    }

    if (Option.isSome(projectRolesOpt)) {
      if (!isGlobalOperator && projectRolesFromPrincipal.length === 0) {
        return yield* new FactoryImprovementError({
          reason: "not_permitted",
          projectId,
          message: `Actor ${actorId} holds no roles on project ${projectId}.`,
        });
      }
      const effectiveRoles: ReadonlyArray<FactoryProjectRole> = isGlobalOperator
        ? projectRolesFromPrincipal.length > 0
          ? projectRolesFromPrincipal
          : ["owner"]
        : projectRolesFromPrincipal;
      return {
        actorId,
        actorRoles: effectiveRoles,
      };
    }

    return yield* new FactoryImprovementError({
      reason: "not_permitted",
      projectId,
      message: `No project role policy service available to authorize ${actorId} on project ${projectId}.`,
    });
  });

  const requireProjectRoles = Effect.fn("ImprovementRpc.requireProjectRoles")(function* (
    session: FRpcSession,
    projectId: ProjectId,
    allowedRoles: ReadonlySet<FactoryProjectRole>,
    actionLabel: string,
  ) {
    const resolved = yield* resolveProjectActor(session, projectId);
    if (!resolved.actorRoles.some((role) => allowedRoles.has(role))) {
      return yield* new FactoryImprovementError({
        reason: "not_permitted",
        projectId,
        message: `Actor ${resolved.actorId} lacks required role (${[...allowedRoles].join(" | ")}) on project ${projectId} to ${actionLabel}.`,
      });
    }
    return resolved;
  });

  const listFailureClusters: ImprovementRpcShape["listFailureClusters"] = Effect.fn(
    "ImprovementRpc.listFailureClusters",
  )(function* (input, session) {
    yield* resolveProjectActor(session, input.projectId);
    // R2-S4-05: Run failure mining on demand so clusters are populated from recorded outcomes.
    yield* failureMining.clusterFailures(input.projectId, input.sinceMs);
    const clusters = yield* failureMining.listClusters({
      projectId: input.projectId,
      ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    return { clusters: [...clusters] };
  });

  const getClusterRuns: ImprovementRpcShape["getClusterRuns"] = Effect.fn(
    "ImprovementRpc.getClusterRuns",
  )(function* (input, session) {
    yield* resolveProjectActor(session, input.projectId);
    const result = yield* failureMining.getClusterRuns(input.projectId, input.clusterId);
    return {
      cluster: result.cluster,
      runs: [...result.runs],
    };
  });

  const createDataSplit: ImprovementRpcShape["createDataSplit"] = Effect.fn(
    "ImprovementRpc.createDataSplit",
  )(function* (input, session) {
    yield* requireProjectRoles(session, input.projectId, OWNER_ONLY_ROLES, "create a data split");
    const manifest = yield* dataSplit.createDisjointSplit({
      projectId: input.projectId,
      proposalFormationRunIds: input.proposalFormationRunIds,
      ...(input.proposalFormationFixtureIds !== undefined
        ? { proposalFormationFixtureIds: input.proposalFormationFixtureIds }
        : {}),
      heldOutEvalRunIds: input.heldOutEvalRunIds,
      ...(input.heldOutEvalFixtureIds !== undefined
        ? { heldOutEvalFixtureIds: input.heldOutEvalFixtureIds }
        : {}),
      canaryProjectIds: input.canaryProjectIds,
    });
    return { manifest };
  });

  const createProposal: ImprovementRpcShape["createProposal"] = Effect.fn(
    "ImprovementRpc.createProposal",
  )(function* (input, session) {
    const resolved = yield* requireProjectRoles(
      session,
      input.projectId,
      MUTATION_ROLES,
      "create an improvement proposal",
    );
    const proposal = yield* proposalStore.createProposal({
      projectId: input.projectId,
      clusterId: input.clusterId,
      splitManifestId: input.splitManifestId,
      targetKind: input.targetKind,
      targetRef: input.targetRef,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      candidatePatchJson: input.candidatePatchJson,
      sourceRunIds: input.sourceRunIds,
      requestedScope: input.requestedScope,
      createdBy: resolved.actorId,
    });
    return { proposal };
  });

  const runOfflineEval: ImprovementRpcShape["runOfflineEval"] = Effect.fn(
    "ImprovementRpc.runOfflineEval",
  )(function* (input, session) {
    yield* requireProjectRoles(
      session,
      input.projectId,
      MUTATION_ROLES,
      "run an offline evaluation",
    );
    const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
    if (Option.isNone(proposalOpt) || proposalOpt.value.projectId !== input.projectId) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: input.projectId,
        message: `Proposal ${input.proposalId} not found in project ${input.projectId}.`,
      });
    }
    // S4-03: Clamp minRequiredCases so callers cannot pass minRequiredCases: 1 to bypass inconclusive.
    const effectiveMinRequiredCases = Math.max(
      input.minRequiredCases ?? DEFAULT_MIN_REQUIRED_CASES,
      DEFAULT_MIN_REQUIRED_CASES,
    );
    const report = yield* offlineEval.evaluateProposal({
      proposalId: input.proposalId,
      minRequiredCases: effectiveMinRequiredCases,
    });
    // Keep case identifiers, ground truth and runner notes inside the evaluator.
    return { report: { ...report, caseDiffs: [] } };
  });

  const recordOwnerDecision: ImprovementRpcShape["recordOwnerDecision"] = Effect.fn(
    "ImprovementRpc.recordOwnerDecision",
  )(function* (input, session) {
    const resolved = yield* requireProjectRoles(
      session,
      input.projectId,
      OWNER_ONLY_ROLES,
      "record an owner promotion decision",
    );
    const ownerDecision = yield* canaryOverride.recordOwnerDecision({
      projectId: input.projectId,
      proposalId: input.proposalId,
      evalId: input.evalId,
      ownerId: resolved.actorId,
      decision: input.decision,
      allowedScope: input.allowedScope,
      rationale: input.rationale,
    });
    return { ownerDecision };
  });

  const startCanary: ImprovementRpcShape["startCanary"] = Effect.fn("ImprovementRpc.startCanary")(
    function* (input, session) {
      const resolved = yield* requireProjectRoles(
        session,
        input.projectId,
        OWNER_ONLY_ROLES,
        "start a canary rollout",
      );
      if (input.canaryProjectId !== input.projectId) {
        yield* requireProjectRoles(
          session,
          input.canaryProjectId,
          ROLLBACK_ROLES,
          "start a canary rollout on target canary project",
        );
      }

      const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
      if (Option.isNone(proposalOpt) || proposalOpt.value.projectId !== input.projectId) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId: input.projectId,
          message: `Proposal ${input.proposalId} not found in project ${input.projectId}.`,
        });
      }
      const proposal = proposalOpt.value;

      // S4-05: Refuse rollbackPointer target mismatch against the approved proposal.
      if (
        input.rollbackPointer.targetKind !== proposal.targetKind ||
        input.rollbackPointer.targetRef.trim() !== proposal.targetRef.trim()
      ) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: input.projectId,
          message: `Canary rollbackPointer (${input.rollbackPointer.targetKind}:${input.rollbackPointer.targetRef}) does not match proposal target (${proposal.targetKind}:${proposal.targetRef}).`,
        });
      }

      const candidateVersion = input.candidateVersion ?? input.rollbackPointer.previousVersion + 1;
      if (candidateVersion <= input.rollbackPointer.previousVersion) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: input.projectId,
          message: `candidateVersion (${candidateVersion}) must be strictly greater than rollbackPointer.previousVersion (${input.rollbackPointer.previousVersion}).`,
        });
      }

      // R6 (S4-05 residual): Always derive candidateContentSha256 server-side — never prefer an
      // unverified client-supplied hash over the stored D-store digest or server proposal digest.
      const serverProposalSha256: Sha256Hex =
        proposal.sanitizationDigestSha256 ??
        sha256Hex(serializeJsonDeterministic(proposal.candidatePatchJson));
      let resolvedCandidateSha256: Sha256Hex = serverProposalSha256;
      let matchedStoredCandidate = false;

      if (proposal.targetKind === "prompt_template") {
        const promptStoreOpt = Option.orElse(
          yield* Effect.serviceOption(PromptTemplateStorePort),
          () => constructedPromptTemplateStore,
        );
        if (Option.isNone(promptStoreOpt)) {
          if (options.requireTargetStore === true) {
            return yield* new FactoryImprovementError({
              reason: "unimplemented",
              projectId: input.projectId,
              message:
                "PromptTemplateStorePort is not mounted; refusing to start prompt_template canary without store verification.",
            });
          }
        } else {
          const templateIdOpt = decodePromptTemplateId(proposal.targetRef.trim());
          if (Option.isNone(templateIdOpt)) {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `Invalid managed prompt template targetRef "${proposal.targetRef}".`,
            });
          }
          const templateId = templateIdOpt.value;
          // R2-S4-09: Look up candidate versions strictly in the canary project's store.
          const storedCandOpt = yield* promptStoreOpt.value
            .getVersion(input.canaryProjectId, templateId, candidateVersion)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(storedCandOpt)) {
            if (
              input.candidateContentSha256 !== undefined &&
              input.candidateContentSha256 !== storedCandOpt.value.contentSha256
            ) {
              return yield* new FactoryImprovementError({
                reason: "invalid_input",
                projectId: input.projectId,
                message: `candidateContentSha256 does not match stored prompt template "${templateId}" v${candidateVersion}.`,
              });
            }
            resolvedCandidateSha256 = storedCandOpt.value.contentSha256;
            matchedStoredCandidate = true;
          }
        }
      } else if (proposal.targetKind === "workflow_default") {
        const workflowStoreOpt = Option.orElse(
          yield* Effect.serviceOption(WorkflowDefinitionStorePort),
          () => constructedWorkflowDefStore,
        );
        if (Option.isNone(workflowStoreOpt)) {
          if (options.requireTargetStore === true) {
            return yield* new FactoryImprovementError({
              reason: "unimplemented",
              projectId: input.projectId,
              message:
                "WorkflowDefinitionStorePort is not mounted; refusing to start workflow_default canary without store verification.",
            });
          }
        } else {
          const workflowId = WorkflowDefId.make(proposal.targetRef.trim());
          // R2-S4-09: Look up candidate versions strictly in the canary project's store.
          const storedCandOpt = yield* workflowStoreOpt.value
            .getVersion(input.canaryProjectId, workflowId, candidateVersion)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(storedCandOpt)) {
            if (
              input.candidateContentSha256 !== undefined &&
              input.candidateContentSha256 !== storedCandOpt.value.canonicalSha256
            ) {
              return yield* new FactoryImprovementError({
                reason: "invalid_input",
                projectId: input.projectId,
                message: `candidateContentSha256 does not match stored workflow "${workflowId}" v${candidateVersion}.`,
              });
            }
            resolvedCandidateSha256 = storedCandOpt.value.canonicalSha256;
            matchedStoredCandidate = true;
          }
        }
      }

      if (
        !matchedStoredCandidate &&
        input.candidateContentSha256 !== undefined &&
        input.candidateContentSha256 !== serverProposalSha256
      ) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: input.projectId,
          message:
            "candidateContentSha256 does not match the server-derived proposal digest for the unstored candidate version.",
        });
      }

      const rollout = yield* canaryOverride.startCanary({
        projectId: input.projectId,
        proposalId: input.proposalId,
        canaryProjectId: input.canaryProjectId,
        rollbackPointer: input.rollbackPointer,
        candidateVersion,
        candidateContentSha256: resolvedCandidateSha256,
        actorId: resolved.actorId,
      });
      return { rollout };
    },
  );

  const rollbackCanary: ImprovementRpcShape["rollbackCanary"] = Effect.fn(
    "ImprovementRpc.rollbackCanary",
  )(function* (input, session) {
    yield* requireProjectRoles(
      session,
      input.projectId,
      ROLLBACK_ROLES,
      "roll back a canary rollout",
    );

    const rolloutOpt = yield* canaryOverride.getRollout(input.rolloutId);
    if (Option.isNone(rolloutOpt)) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: input.projectId,
        message: `Canary rollout ${input.rolloutId} not found.`,
      });
    }
    const existingRollout = rolloutOpt.value;
    const proposalOpt = yield* proposalStore.getProposal(existingRollout.proposalId);
    const proposalProjectId = Option.isSome(proposalOpt) ? proposalOpt.value.projectId : undefined;

    // R2-S4-23: Verify input.projectId matches either canaryProjectId or proposalProjectId,
    // and authorize rollback specifically on canaryProjectId.
    if (
      input.projectId !== existingRollout.canaryProjectId &&
      input.projectId !== proposalProjectId
    ) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: input.projectId,
        message: `Canary rollout ${input.rolloutId} does not belong to project ${input.projectId}.`,
      });
    }
    const canaryResolved = yield* requireProjectRoles(
      session,
      existingRollout.canaryProjectId,
      ROLLBACK_ROLES,
      "roll back a canary rollout on target canary project",
    );

    const rollout = yield* canaryOverride.rollback(
      input.rolloutId,
      input.reason,
      canaryResolved.actorId,
    );
    return { rollout };
  });

  const getOutcomeReport: ImprovementRpcShape["getOutcomeReport"] = Effect.fn(
    "ImprovementRpc.getOutcomeReport",
  )(function* (input, session) {
    yield* resolveProjectActor(session, input.projectId);
    const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
    if (Option.isNone(proposalOpt) || proposalOpt.value.projectId !== input.projectId) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: input.projectId,
        message: `Proposal ${input.proposalId} not found in project ${input.projectId}.`,
      });
    }

    // R2-S4-19: Return the latest cached report whenever it already covers the rollout's current
    // verdict count, avoiding unbounded row insertion on repeated read-scope queries.
    const rolloutOpt = yield* canaryOverride.getRollout(input.rolloutId);
    const existingOpt = yield* outcomeReport.getReportByRollout(input.proposalId, input.rolloutId);
    if (
      Option.isSome(existingOpt) &&
      (Option.isNone(rolloutOpt) ||
        existingOpt.value.promotedRunCount === rolloutOpt.value.runCount)
    ) {
      return { report: existingOpt.value };
    }

    const report = yield* outcomeReport.generateReport({
      proposalId: input.proposalId,
      rolloutId: input.rolloutId,
    });
    return { report };
  });

  const requireLessons = (projectId: ProjectId) =>
    constructedLessons
      ? Effect.succeed(constructedLessons)
      : Effect.fail(
          new FactoryImprovementError({
            reason: "unimplemented",
            projectId,
            message: "Builder lessons are not available on this server.",
          }),
        );

  // Lessons change what every builder in the project is told, so only an owner sees or decides them.
  const listLessons: ImprovementRpcShape["listLessons"] = Effect.fn("ImprovementRpc.listLessons")(
    function* (input, session) {
      const resolved = yield* requireProjectRoles(
        session,
        input.projectId,
        OWNER_ONLY_ROLES,
        "list builder lessons",
      );
      const lessons = yield* requireLessons(input.projectId);
      return {
        lessons: yield* lessons.list({ projectId: input.projectId, ownerId: resolved.actorId }),
      };
    },
  );

  const decideLesson: ImprovementRpcShape["decideLesson"] = Effect.fn(
    "ImprovementRpc.decideLesson",
  )(function* (input, session) {
    const resolved = yield* requireProjectRoles(
      session,
      input.projectId,
      OWNER_ONLY_ROLES,
      `${input.decision} a builder lesson`,
    );
    const lessons = yield* requireLessons(input.projectId);
    const lesson = yield* lessons.decide({
      projectId: input.projectId,
      lessonId: input.lessonId,
      ownerId: resolved.actorId,
      decision: input.decision,
      note: input.note,
    });
    return { lesson };
  });

  const withdrawLesson: ImprovementRpcShape["withdrawLesson"] = Effect.fn(
    "ImprovementRpc.withdrawLesson",
  )(function* (input, session) {
    const resolved = yield* requireProjectRoles(
      session,
      input.projectId,
      OWNER_ONLY_ROLES,
      "withdraw a builder lesson",
    );
    const lessons = yield* requireLessons(input.projectId);
    const lesson = yield* lessons.withdraw({
      projectId: input.projectId,
      lessonId: input.lessonId,
      ownerId: resolved.actorId,
      note: input.note,
    });
    return { lesson };
  });

  return ImprovementRpc.of({
    listLessons,
    decideLesson,
    withdrawLesson,
    listFailureClusters,
    getClusterRuns,
    createDataSplit,
    createProposal,
    runOfflineEval,
    recordOwnerDecision,
    startCanary,
    rollbackCanary,
    getOutcomeReport,
  });
});

export const makeImprovementRpcHandlers = makeImprovementRpcHandlersWith();

export const layerWith = (
  options?: ImprovementRpcOptions,
): Layer.Layer<
  ImprovementRpc,
  never,
  | FailureMiningPort
  | DataSplitPort
  | ProposalStorePort
  | OfflineEvalPort
  | CanaryVersionOverridePort
  | OutcomeReportPort
> => Layer.effect(ImprovementRpc, makeImprovementRpcHandlersWith(options));

export const layer: Layer.Layer<
  ImprovementRpc,
  never,
  | FailureMiningPort
  | DataSplitPort
  | ProposalStorePort
  | OfflineEvalPort
  | CanaryVersionOverridePort
  | OutcomeReportPort
> = layerWith();
