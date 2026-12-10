import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  FactoryEvidenceError,
  FactoryIntentRevision,
  type FactoryRequestId,
  type FactoryEvidenceGetArtifactInput,
  type FactoryEvidenceGetArtifactResult,
  type FactoryEvidenceGetRunReportInput,
  type FactoryEvidenceGetRunReportResult,
  type FactoryEvidenceGrantExceptionInput,
  type FactoryEvidenceGrantExceptionResult,
  type FactoryEvidenceListArtifactsInput,
  type FactoryEvidenceListArtifactsResult,
  type FactoryEvidenceOpenWaiverDecisionInput,
  type FactoryEvidenceOpenWaiverDecisionResult,
  type SteeringAuthorId,
  type SteeringDecisionCard,
  SteeringDecisionId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { ArtifactStorePort, type ArtifactStoreError } from "../b2/ports/ArtifactStorePort.ts";
import type { B2RpcSession } from "../b2/ports/B2Gateways.ts";
import { VerdictPort, type VerdictPortError } from "../b2/ports/VerdictPort.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";

export type { FactoryEvidenceOpenWaiverDecisionInput, FactoryEvidenceOpenWaiverDecisionResult };

/** B2-2 / B2-3 WS RPC handler implementing `FACTORY_EVIDENCE_WS_METHODS`. */
export class EvidenceRpc extends Context.Service<
  EvidenceRpc,
  {
    readonly listArtifacts: (
      input: FactoryEvidenceListArtifactsInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceListArtifactsResult, FactoryEvidenceError>;
    readonly getArtifact: (
      input: FactoryEvidenceGetArtifactInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceGetArtifactResult, FactoryEvidenceError>;
    readonly getRunReport: (
      input: FactoryEvidenceGetRunReportInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceGetRunReportResult, FactoryEvidenceError>;
    readonly openWaiverDecision: (
      input: FactoryEvidenceOpenWaiverDecisionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceOpenWaiverDecisionResult, FactoryEvidenceError>;
    readonly grantException: (
      input: FactoryEvidenceGrantExceptionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceGrantExceptionResult, FactoryEvidenceError>;
  }
>()("t3/factory/evidence/EvidenceRpc") {}

const mapArtifactError = (error: ArtifactStoreError): FactoryEvidenceError => {
  switch (error.reason) {
    case "not_permitted":
      return new FactoryEvidenceError({ reason: "not_permitted", message: error.message });
    case "not_found":
      return new FactoryEvidenceError({ reason: "not_found", message: error.message });
    case "ambient_snapshot_forbidden":
      return new FactoryEvidenceError({
        reason: "ambient_snapshot_forbidden",
        message: error.message,
      });
    case "missing_binding":
    case "invalid_sha256":
    case "sha256_mismatch":
      return new FactoryEvidenceError({ reason: "missing_binding", message: error.message });
    case "store":
      return new FactoryEvidenceError({ reason: "store", message: error.message });
  }
};

const mapVerdictError = (error: VerdictPortError): FactoryEvidenceError => {
  switch (error.reason) {
    case "criterion_not_found":
      return new FactoryEvidenceError({ reason: "not_found", message: error.message });
    case "owner_required":
      return new FactoryEvidenceError({ reason: "owner_required", message: error.message });
    case "artifact_not_found_in_verification_store":
      return new FactoryEvidenceError({
        reason: "ambient_snapshot_forbidden",
        message: error.message,
      });
    case "invalid_artifact_binding":
      return new FactoryEvidenceError({ reason: "missing_binding", message: error.message });
    case "criteria_already_frozen":
    case "invalid_state":
      return new FactoryEvidenceError({ reason: "invalid_state", message: error.message });
    case "store":
      return new FactoryEvidenceError({ reason: "store", message: error.message });
  }
};

const make = Effect.gen(function* () {
  const artifacts = yield* ArtifactStorePort;
  const verdicts = yield* VerdictPort;
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const decisions = yield* Effect.serviceOption(SteeringDecisions.SteeringDecisions);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedCoordinator = yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator);
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  // R5 / R2-S1-10: Resolve current request intentRevision from FactoryCoordinator (or factory_requests)
  // so evaluateRun always rejects stale-revision passes. Read errors fail closed (never Option.none).
  const resolveExpectedIntentRevision = Effect.fn("EvidenceRpc.resolveExpectedIntentRevision")(
    function* (requestId: FactoryEvidenceGetRunReportInput["requestId"]) {
      const coordinatorOpt = Option.orElse(
        yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator),
        () => constructedCoordinator,
      );
      if (Option.isSome(coordinatorOpt)) {
        return yield* coordinatorOpt.value.currentIntentRevision(requestId).pipe(
          Effect.asSome,
          Effect.mapError(
            (error) =>
              new FactoryEvidenceError({
                reason: "store",
                message: `Failed to resolve current intent revision for ${requestId}: ${error.message}`,
              }),
          ),
        );
      }
      const sqlOpt = Option.orElse(
        yield* Effect.serviceOption(SqlClient.SqlClient),
        () => constructedSql,
      );
      if (Option.isSome(sqlOpt)) {
        const sql = sqlOpt.value;
        const [hasTable] = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_requests'
        `.pipe(
          Effect.mapError(
            (error) =>
              new FactoryEvidenceError({
                reason: "store",
                message: `Failed to check factory_requests table for ${requestId}: ${String(error)}`,
              }),
          ),
        );
        if (hasTable !== undefined) {
          const [row] = yield* sql<{ readonly intent_revision: number }>`
            SELECT intent_revision FROM factory_requests WHERE request_id = ${requestId} LIMIT 1
          `.pipe(
            Effect.mapError(
              (error) =>
                new FactoryEvidenceError({
                  reason: "store",
                  message: `Failed to read current intent revision for ${requestId}: ${String(error)}`,
                }),
            ),
          );
          if (row !== undefined) {
            return Option.some(FactoryIntentRevision.make(row.intent_revision));
          }
        }
      }
      return Option.none<FactoryIntentRevision>();
    },
  );

  const requireViewer = Effect.fn("EvidenceRpc.requireViewer")(function* (session: B2RpcSession) {
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isSome(projectRoles)) {
      const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
        Effect.mapError(
          (error) =>
            new FactoryEvidenceError({
              reason: "not_permitted",
              message: `Principal resolution failed: ${error.message}`,
            }),
        ),
      );
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryEvidenceError({
          reason: "not_permitted",
          message: "Authenticated session is not mapped to a registered project principal.",
        });
      }
      return principalOpt.value.actorId;
    }
    const actor = identity.actorOf(session);
    if (actor === null) {
      return yield* new FactoryEvidenceError({
        reason: "not_permitted",
        message: "Authenticated session has no permitted viewer identity.",
      });
    }
    return actor;
  });

  const requireRequestReadAccess = Effect.fn("EvidenceRpc.requireRequestReadAccess")(function* (
    requestId: FactoryEvidenceGetRunReportInput["requestId"],
    session: B2RpcSession,
    action: "read_request" | "read_artifact",
  ) {
    if (!session.scopes.includes(AuthOrchestrationReadScope)) {
      return yield* new FactoryEvidenceError({
        reason: "not_permitted",
        message: "Authenticated session lacks orchestration read scope.",
      });
    }
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isNone(projectRoles)) {
      return;
    }
    const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
      Effect.mapError(
        (error) =>
          new FactoryEvidenceError({
            reason: "not_permitted",
            message: `Project role resolution failed: ${error.message}`,
          }),
      ),
    );
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryEvidenceError({
        reason: "not_permitted",
        message: "Authenticated session has no registered project principal.",
      });
    }
    const allowed = yield* projectRoles.value
      .canAccessRequest(principalOpt.value.actorId, requestId, action)
      .pipe(
        Effect.mapError(
          (error) =>
            new FactoryEvidenceError({
              reason: "not_permitted",
              message: `Project access check failed: ${error.message}`,
            }),
        ),
      );
    if (!allowed) {
      return yield* new FactoryEvidenceError({
        reason: "not_permitted",
        message: `Principal ${principalOpt.value.actorId} is not permitted to access request ${requestId}.`,
      });
    }
  });

  const listArtifacts: EvidenceRpc["Service"]["listArtifacts"] = Effect.fn(
    "EvidenceRpc.listArtifacts",
  )(function* (input, session) {
    const viewer = yield* requireViewer(session);
    yield* requireRequestReadAccess(input.requestId, session, "read_artifact");
    const list = yield* artifacts
      .listByRequest(
        input.requestId,
        viewer,
        input.runId === undefined ? undefined : { runId: input.runId },
      )
      .pipe(Effect.mapError(mapArtifactError));
    return { artifacts: [...list] };
  });

  const getArtifact: EvidenceRpc["Service"]["getArtifact"] = Effect.fn("EvidenceRpc.getArtifact")(
    function* (input, session) {
      const viewer = yield* requireViewer(session);
      const found = yield* artifacts
        .get(input.artifactId, viewer)
        .pipe(Effect.mapError(mapArtifactError));
      if (Option.isNone(found)) {
        return yield* new FactoryEvidenceError({
          reason: "not_found",
          message: `Verification artifact ${input.artifactId} not found.`,
        });
      }
      yield* requireRequestReadAccess(found.value.requestId, session, "read_artifact");
      return {
        artifact: found.value,
        contentPath: TrimmedNonEmptyString.make(
          `/api/factory/evidence/${encodeURIComponent(found.value.artifactId)}/content`,
        ),
      };
    },
  );

  const getRunReport: EvidenceRpc["Service"]["getRunReport"] = Effect.fn(
    "EvidenceRpc.getRunReport",
  )(function* (input, session) {
    yield* requireRequestReadAccess(input.requestId, session, "read_request");
    const expectedRevOpt = yield* resolveExpectedIntentRevision(input.requestId);
    const report = yield* verdicts
      .evaluateRun({
        requestId: input.requestId,
        runId: input.runId,
        ...(Option.isSome(expectedRevOpt) ? { expectedIntentRevision: expectedRevOpt.value } : {}),
      })
      .pipe(Effect.mapError(mapVerdictError));
    return {
      criteria: [...report.criteria],
      verdicts: [...report.verdicts],
      accounting: report.accounting,
      acceptance: report.acceptance,
    };
  });

  const resolveApproverAndProject = Effect.fn("EvidenceRpc.resolveApproverAndProject")(function* (
    requestId: FactoryRequestId,
    session: B2RpcSession,
  ) {
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isSome(projectRoles)) {
      if (
        session.subject === MCP_CLIENT_SUBJECT ||
        !session.scopes.includes(AuthOrchestrationOperateScope)
      ) {
        return yield* new FactoryEvidenceError({
          reason: "owner_required",
          message:
            "Only an authorized project approver may manage a verification exception waiver.",
        });
      }
      const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
        Effect.mapError(
          (error) =>
            new FactoryEvidenceError({
              reason: "not_permitted",
              message: `Principal resolution failed: ${error.message}`,
            }),
        ),
      );
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryEvidenceError({
          reason: "owner_required",
          message: "Authenticated session is not mapped to a registered project principal.",
        });
      }
      const actor = principalOpt.value.actorId;
      const allowed = yield* projectRoles.value.canAccessRequest(actor, requestId, "approve").pipe(
        Effect.mapError(
          (error) =>
            new FactoryEvidenceError({
              reason: "not_permitted",
              message: `Project approval access check failed: ${error.message}`,
            }),
        ),
      );
      if (!allowed) {
        return yield* new FactoryEvidenceError({
          reason: "not_permitted",
          message: `Actor ${actor} is not permitted to approve waivers for request ${requestId}.`,
        });
      }
      const boundProject = yield* projectRoles.value.getProjectForRequest(requestId).pipe(
        Effect.mapError(
          (error) =>
            new FactoryEvidenceError({
              reason: "invalid_state",
              message: `Failed to resolve project for request ${requestId}: ${error.message}`,
            }),
        ),
      );
      if (Option.isNone(boundProject)) {
        return yield* new FactoryEvidenceError({
          reason: "invalid_state",
          message: `Request ${requestId} is not bound to a real project.`,
        });
      }
      return {
        actor,
        expectedProjectId: boundProject.value as typeof TrimmedNonEmptyString.Type,
        projectRoles: Option.some(projectRoles.value),
      };
    }

    const actor = identity.actorOf(session);
    const owner = identity.projectOwner(requestId);
    if (actor === null || owner === null || actor !== owner) {
      return yield* new FactoryEvidenceError({
        reason: "owner_required",
        message: "Only the projectOwner may grant a verification exception waiver.",
      });
    }
    return {
      actor,
      expectedProjectId: null as typeof TrimmedNonEmptyString.Type | null,
      projectRoles: Option.none<ProjectRolePort["Service"]>(),
    };
  });

  const openWaiverDecision: EvidenceRpc["Service"]["openWaiverDecision"] = Effect.fn(
    "EvidenceRpc.openWaiverDecision",
  )(function* (input, session) {
    if (Option.isNone(decisions)) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: "SteeringDecisions service is unavailable; cannot open waiver decision record.",
      });
    }

    const { actor, expectedProjectId } = yield* resolveApproverAndProject(input.requestId, session);

    const criteria = yield* verdicts
      .listCriteria(input.requestId)
      .pipe(Effect.mapError(mapVerdictError));
    const criterion = criteria.find((item) => item.criterionId === input.criterionId);
    if (criterion === undefined) {
      return yield* new FactoryEvidenceError({
        reason: "not_found",
        message: `Criterion ${input.criterionId} not found for request ${input.requestId}.`,
      });
    }

    const resolvedProjectId =
      expectedProjectId ?? input.projectId ?? TrimmedNonEmptyString.make("project:default");
    if (resolvedProjectId === "factory") {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: 'Waiver decision cannot be bound to the placeholder projectId "factory".',
      });
    }

    const decisionId = SteeringDecisionId.make(`waiver:${input.commandId}`);
    const card: SteeringDecisionCard = {
      decisionId,
      requestId: input.requestId,
      projectId: resolvedProjectId,
      stepId: criterion.scopeStepIds[0],
      sourceThreadId: input.sourceThreadId ?? ThreadId.make(input.requestId),
      title: input.title ?? TrimmedNonEmptyString.make(`Exception waiver for ${criterion.title}`),
      owner: actor,
      permittedActions: ["approve", "reject"],
      scopeStepIds: criterion.scopeStepIds,
      binding: {
        intentRevision: criterion.intentRevision,
        headRevision:
          input.headRevision !== undefined &&
          input.headRevision !== null &&
          input.headRevision.trim().length > 0
            ? TrimmedNonEmptyString.make(input.headRevision.trim())
            : null,
        build:
          input.build !== undefined && input.build !== null && input.build.trim().length > 0
            ? TrimmedNonEmptyString.make(input.build.trim())
            : null,
      },
      supersedes: null,
    };

    const opened = yield* decisions.value.open(card).pipe(
      Effect.mapError(
        (error) =>
          new FactoryEvidenceError({
            reason: "invalid_state",
            message: `Failed to open waiver decision ${decisionId}: ${error.message}`,
          }),
      ),
    );
    return { decisionId, duplicate: opened.duplicate, card };
  });

  const grantException: EvidenceRpc["Service"]["grantException"] = Effect.fn(
    "EvidenceRpc.grantException",
  )(function* (input, session) {
    if (Option.isNone(decisions)) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message:
          "SteeringDecisions service is unavailable; exception waivers fail closed without a verified decision record.",
      });
    }

    const { actor, expectedProjectId, projectRoles } = yield* resolveApproverAndProject(
      input.requestId,
      session,
    );

    const criteria = yield* verdicts
      .listCriteria(input.requestId)
      .pipe(Effect.mapError(mapVerdictError));
    const criterion = criteria.find((item) => item.criterionId === input.criterionId);
    if (criterion === undefined) {
      return yield* new FactoryEvidenceError({
        reason: "not_found",
        message: `Criterion ${input.criterionId} not found for request ${input.requestId}.`,
      });
    }

    // S1-09: Deterministic commandId-derived waiver decision ID; require a pre-approved
    // decision record bound to a real project (never self-open & self-approve in one call).
    const decisionId = SteeringDecisionId.make(`waiver:${input.commandId}`);
    const existingDecisionOpt = yield* decisions.value.get(decisionId).pipe(
      Effect.mapError(
        (error) =>
          new FactoryEvidenceError({
            reason: "invalid_state",
            message: `Failed to read waiver decision record ${decisionId}: ${error.message}`,
          }),
      ),
    );
    if (Option.isNone(existingDecisionOpt)) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: `Exception waiver requires a pre-approved SteeringDecision record (${decisionId}); single-call self-approval is not permitted.`,
      });
    }
    const existingDecision = existingDecisionOpt.value;
    let deciderAllowed: boolean;
    if (Option.isSome(projectRoles)) {
      deciderAllowed =
        existingDecision.decide !== null
          ? yield* projectRoles.value
              .canAccessRequest(
                existingDecision.decide.actor as SteeringAuthorId,
                input.requestId,
                "approve",
              )
              .pipe(
                Effect.mapError(
                  (error) =>
                    new FactoryEvidenceError({
                      reason: "not_permitted",
                      message: `Decision approver verification failed: ${error.message}`,
                    }),
                ),
              )
          : false;
    } else {
      deciderAllowed = existingDecision.card.owner === actor;
    }

    if (
      existingDecision.card.requestId !== input.requestId ||
      existingDecision.card.projectId === "factory" ||
      (expectedProjectId !== null && existingDecision.card.projectId !== expectedProjectId) ||
      existingDecision.action !== "approve" ||
      existingDecision.supersededBy !== null ||
      !deciderAllowed ||
      existingDecision.card.binding.intentRevision !== criterion.intentRevision ||
      existingDecision.decide === null ||
      existingDecision.decide.commandId === input.commandId
    ) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: `Pre-approved waiver decision ${decisionId} is invalid, superseded, bound to a placeholder project, or shares the same commandId as grantException.`,
      });
    }

    return yield* verdicts
      .grantException({
        commandId: input.commandId,
        requestId: input.requestId,
        runId: input.runId,
        criterionId: input.criterionId,
        actor,
        decisionId,
        headRevision: existingDecision.card.binding.headRevision,
        buildId: existingDecision.card.binding.build,
        rationale: input.rationale,
        alternativesConsidered: input.alternativesConsidered,
      })
      .pipe(Effect.mapError(mapVerdictError));
  });

  return EvidenceRpc.of({
    listArtifacts,
    getArtifact,
    getRunReport,
    openWaiverDecision,
    grantException,
  });
});

export const layer = Layer.effect(EvidenceRpc, make);
