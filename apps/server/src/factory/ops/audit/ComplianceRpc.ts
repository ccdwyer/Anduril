import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  type CoordinatorRecoveryMode,
  FactoryComplianceError,
  LegalHoldId,
} from "@t3tools/contracts/factoryCompliance";
import type { ProjectAccessAction } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort, type AuditLogPortError } from "./AuditLogPort.ts";
import { type ERpcGateway, type ERpcSession } from "../OpsGateways.ts";
import { OrgRolePolicyPort } from "../../org/policies/OrgRolePolicyPort.ts";
import {
  ReadOnlyRecoveryGuardPort,
  type ReadOnlyRecoveryGuardPortError,
} from "../backup/ReadOnlyRecoveryGuardPort.ts";
import {
  RetentionDeletionPort,
  type RetentionDeletionPortError,
} from "../retention/RetentionDeletionPort.ts";
import { RetentionPolicyActor } from "../retention/CascadingDeleter.ts";
import { exportAuditLog } from "./AuditLogStore.ts";

export type ComplianceRpcService = Pick<
  ERpcGateway["Service"],
  | "queryAuditLog"
  | "exportAuditLog"
  | "setRetentionPolicy"
  | "requestArtifactDeletion"
  | "createLegalHold"
  | "releaseLegalHold"
  | "getRecoveryStatus"
  | "markManualReconciliationComplete"
>;

/**
 * Live Milestone E Builder 2 compliance WS RPC service implementing all 8
 * `FACTORY_COMPLIANCE_WS_METHODS` for Wave 2 wiring into `ERpcGateway`.
 */
export class ComplianceRpc extends Context.Service<ComplianceRpc, ComplianceRpcService>()(
  "t3/factory/ops/audit/ComplianceRpc",
) {}

const actorIdFromSession = (session: ERpcSession): SteeringAuthorId => {
  const subject = session.subject.trim();
  return SteeringAuthorId.make(subject.length > 0 ? subject : "system:unknown");
};

const mapAuditError = (error: AuditLogPortError): FactoryComplianceError =>
  new FactoryComplianceError({
    reason: error.reason,
    message: error.message,
  });

const mapRetentionError = (error: RetentionDeletionPortError): FactoryComplianceError =>
  new FactoryComplianceError({
    reason: error.reason,
    message: error.message,
    ...(error.holdId !== undefined ? { holdId: LegalHoldId.make(error.holdId) } : {}),
  });

const mapRecoveryError = (error: ReadOnlyRecoveryGuardPortError): FactoryComplianceError =>
  new FactoryComplianceError({
    reason: error.reason,
    message: error.message,
  });

const make = Effect.gen(function* () {
  const auditLog = yield* AuditLogPort;
  const retention = yield* RetentionDeletionPort;
  const recoveryGuard = yield* ReadOnlyRecoveryGuardPort;
  const constructedPolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);

  const rejectMcpSession = (session: ERpcSession) =>
    session.subject === MCP_CLIENT_SUBJECT
      ? Effect.fail(
          new FactoryComplianceError({
            reason: "not_permitted",
            message: "MCP sessions are not permitted to access compliance or recovery endpoints.",
          }),
        )
      : Effect.void;

  const requirePolicy = Effect.fn("ComplianceRpc.requirePolicy")(function* () {
    const policyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedPolicy,
    );
    if (Option.isNone(policyOpt)) {
      return yield* new FactoryComplianceError({
        reason: "not_permitted",
        message: "Compliance operation refused: OrgRolePolicyPort is unavailable (fail-closed).",
      });
    }
    return policyOpt.value;
  });

  const resolvePrincipal = Effect.fn("ComplianceRpc.resolvePrincipal")(function* (
    session: ERpcSession,
  ) {
    const rolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (Option.isNone(rolesOpt)) return Option.none();
    const principal = yield* rolesOpt.value.resolveActor(session).pipe(
      Effect.mapError(
        (err) =>
          new FactoryComplianceError({
            reason: err.reason === "not_permitted" ? "not_permitted" : "store",
            message: err.message,
          }),
      ),
    );
    // With a role store mounted, the subject is never an actor: a session name could match anyone's actor ID.
    if (Option.isNone(principal)) {
      return yield* new FactoryComplianceError({
        reason: "not_permitted",
        message: "Authenticated session is not mapped to a registered project principal.",
      });
    }
    return principal;
  });

  const resolveProjectForRequest = Effect.fn("ComplianceRpc.resolveProjectForRequest")(function* (
    requestId: FactoryRequestId,
  ) {
    const rolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (Option.isSome(rolesOpt)) {
      const bound = yield* rolesOpt.value.getProjectForRequest(requestId).pipe(
        Effect.mapError(
          (err) =>
            new FactoryComplianceError({
              reason: "store",
              message: err.message,
            }),
        ),
      );
      if (Option.isSome(bound)) return bound;
    }

    const sqlOpt = Option.orElse(
      yield* Effect.serviceOption(SqlClient.SqlClient),
      () => constructedSql,
    );
    if (Option.isSome(sqlOpt)) {
      const sql = sqlOpt.value;
      const [hasMapTable] = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_request_project_map'
      `.pipe(
        Effect.mapError(
          (cause) =>
            new FactoryComplianceError({
              reason: "store",
              message: `Failed checking request project map table: ${String(cause)}`,
            }),
        ),
      );
      if (hasMapTable !== undefined) {
        const [row] = yield* sql<{ readonly project_id: string }>`
          SELECT project_id
          FROM factory_request_project_map
          WHERE request_id = ${requestId}
          LIMIT 1
        `.pipe(
          Effect.mapError(
            (cause) =>
              new FactoryComplianceError({
                reason: "store",
                message: `Failed resolving project for request ${requestId}: ${String(cause)}`,
              }),
          ),
        );
        if (row !== undefined) {
          return Option.some(ProjectId.make(row.project_id));
        }
      }
    }

    return Option.none<ProjectId>();
  });

  const authorizeProjectAction = Effect.fn("ComplianceRpc.authorizeProjectAction")(function* (
    session: ERpcSession,
    projectId: ProjectId,
    action: ProjectAccessAction,
  ) {
    yield* rejectMcpSession(session);
    const policy = yield* requirePolicy();
    const principalOpt = yield* resolvePrincipal(session);
    if (Option.isSome(principalOpt) && principalOpt.value.globalOperator) {
      return principalOpt.value.actorId;
    }
    const actorId = Option.isSome(principalOpt)
      ? principalOpt.value.actorId
      : actorIdFromSession(session);
    const decision = yield* policy
      .authorize({
        actorId,
        projectId,
        action,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new FactoryComplianceError({
              reason: err.reason === "not_permitted" ? "not_permitted" : "store",
              message: err.message,
            }),
        ),
      );
    if (!decision.allowed) {
      return yield* new FactoryComplianceError({
        reason: "not_permitted",
        message:
          decision.reason ??
          `Actor ${session.subject} is not permitted to perform ${action} on ${projectId}.`,
      });
    }
    return actorId;
  });

  const resolveAuditReadScope = Effect.fn("ComplianceRpc.resolveAuditReadScope")(function* (
    session: ERpcSession,
    requestedProjectId: ProjectId | undefined,
  ): Effect.fn.Return<
    { readonly projectId?: ProjectId; readonly allowedProjectIds?: ReadonlyArray<ProjectId> },
    FactoryComplianceError
  > {
    yield* rejectMcpSession(session);
    const policy = yield* requirePolicy();
    const principalOpt = yield* resolvePrincipal(session);
    const actorId = Option.isSome(principalOpt)
      ? principalOpt.value.actorId
      : actorIdFromSession(session);

    if (requestedProjectId !== undefined) {
      if (!(Option.isSome(principalOpt) && principalOpt.value.globalOperator)) {
        const decision = yield* policy
          .authorize({
            actorId,
            projectId: requestedProjectId,
            action: "read_request",
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryComplianceError({
                  reason: err.reason === "not_permitted" ? "not_permitted" : "store",
                  message: err.message,
                }),
            ),
          );
        if (!decision.allowed) {
          return yield* new FactoryComplianceError({
            reason: "not_permitted",
            message:
              decision.reason ??
              `Actor ${session.subject} is not permitted to read audit log for ${requestedProjectId}.`,
          });
        }
      }
      return { projectId: requestedProjectId };
    }

    if (Option.isSome(principalOpt) && principalOpt.value.globalOperator) {
      return {};
    }

    if (Option.isNone(principalOpt)) {
      return yield* new FactoryComplianceError({
        reason: "not_permitted",
        message:
          "Audit query/export without projectId requires globalOperator or a resolved project-scoped principal.",
      });
    }

    const permittedProjects: Array<ProjectId> = [];
    for (const rawProjectId of Object.keys(principalOpt.value.rolesByProject)) {
      const pid = ProjectId.make(rawProjectId);
      const decision = yield* policy
        .authorize({
          actorId,
          projectId: pid,
          action: "read_request",
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new FactoryComplianceError({
                reason: err.reason === "not_permitted" ? "not_permitted" : "store",
                message: err.message,
              }),
          ),
        );
      if (decision.allowed) {
        permittedProjects.push(pid);
      }
    }

    if (permittedProjects.length === 0) {
      return yield* new FactoryComplianceError({
        reason: "not_permitted",
        message: `Actor ${actorId} holds read_request on no projects.`,
      });
    }

    return { allowedProjectIds: permittedProjects };
  });

  const isOwnerOrOperatorOnProject = Effect.fn("ComplianceRpc.isOwnerOrOperatorOnProject")(
    function* (session: ERpcSession, projectId: ProjectId) {
      const policy = yield* requirePolicy();
      const principalOpt = yield* resolvePrincipal(session);
      if (Option.isSome(principalOpt) && principalOpt.value.globalOperator) {
        return true;
      }
      const actorId = Option.isSome(principalOpt)
        ? principalOpt.value.actorId
        : actorIdFromSession(session);
      if (Option.isSome(principalOpt)) {
        const directRoles = principalOpt.value.rolesByProject[projectId] ?? [];
        if (!directRoles.includes("owner") && !directRoles.includes("operator")) {
          return false;
        }
      }
      const decision = yield* policy
        .authorize({
          actorId,
          projectId,
          action: "manage_fleet",
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new FactoryComplianceError({
                reason: err.reason === "not_permitted" ? "not_permitted" : "store",
                message: err.message,
              }),
          ),
        );
      return (
        decision.allowed &&
        decision.matchedRoles.some((role) => role === "owner" || role === "operator")
      );
    },
  );

  const queryAuditLog: ComplianceRpcService["queryAuditLog"] = Effect.fn(
    "ComplianceRpc.queryAuditLog",
  )(function* (input, session) {
    const scope = yield* resolveAuditReadScope(session, input.projectId);
    const events = yield* auditLog
      .query({
        ...(scope.projectId !== undefined ? { projectId: scope.projectId } : {}),
        ...(scope.allowedProjectIds !== undefined
          ? { allowedProjectIds: scope.allowedProjectIds }
          : {}),
        ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.entityId !== undefined ? { entityId: input.entityId } : {}),
        ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
        ...(input.untilMs !== undefined ? { untilMs: input.untilMs } : {}),
        ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      })
      .pipe(Effect.mapError(mapAuditError));
    const verification = yield* auditLog.verifyHashChain().pipe(Effect.mapError(mapAuditError));
    return {
      events: [...events],
      chainValid: verification.valid,
    };
  });

  const exportAuditLogMethod: ComplianceRpcService["exportAuditLog"] = Effect.fn(
    "ComplianceRpc.exportAuditLog",
  )(function* (input, session) {
    const scope = yield* resolveAuditReadScope(session, input.projectId);
    return yield* exportAuditLog({
      filter: {
        ...(scope.projectId !== undefined ? { projectId: scope.projectId } : {}),
        ...(scope.allowedProjectIds !== undefined
          ? { allowedProjectIds: scope.allowedProjectIds }
          : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
        ...(input.untilMs !== undefined ? { untilMs: input.untilMs } : {}),
      },
      format: input.format ?? "ndjson",
    }).pipe(Effect.provideService(AuditLogPort, auditLog), Effect.mapError(mapAuditError));
  });

  const setRetentionPolicy: ComplianceRpcService["setRetentionPolicy"] = Effect.fn(
    "ComplianceRpc.setRetentionPolicy",
  )(function* (input, session) {
    const actorId = yield* authorizeProjectAction(session, input.policy.projectId, "manage_fleet");
    const policy = yield* Effect.provideService(
      retention.setRetentionPolicy(input.policy),
      RetentionPolicyActor,
      actorId,
    ).pipe(Effect.mapError(mapRetentionError));
    return { policy };
  });

  const requestArtifactDeletion: ComplianceRpcService["requestArtifactDeletion"] = Effect.fn(
    "ComplianceRpc.requestArtifactDeletion",
  )(function* (input, session) {
    const actorId = yield* authorizeProjectAction(session, input.projectId, "manage_fleet");
    return yield* retention
      .deleteArtifactCascade({
        projectId: input.projectId,
        artifactId: input.artifactId,
        actorId,
        reason: input.reason,
      })
      .pipe(Effect.mapError(mapRetentionError));
  });

  const createLegalHold: ComplianceRpcService["createLegalHold"] = Effect.fn(
    "ComplianceRpc.createLegalHold",
  )(function* (input, session) {
    const actorId = yield* authorizeProjectAction(session, input.projectId, "manage_fleet");
    const hold = yield* retention
      .placeLegalHold({
        projectId: input.projectId,
        targetKind: input.targetKind,
        targetId: input.targetId,
        ownerId: actorId,
        reason: input.reason,
      })
      .pipe(Effect.mapError(mapRetentionError));
    return { hold };
  });

  const releaseLegalHold: ComplianceRpcService["releaseLegalHold"] = Effect.fn(
    "ComplianceRpc.releaseLegalHold",
  )(function* (input, session) {
    const actorId = yield* authorizeProjectAction(session, input.projectId, "manage_fleet");
    const hold = yield* retention
      .releaseLegalHold({
        projectId: input.projectId,
        holdId: input.holdId,
        actorId,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      })
      .pipe(Effect.mapError(mapRetentionError));
    return { hold };
  });

  const redactedRecovery = (
    recovery: CoordinatorRecoveryMode,
    pendingReconciliationRequestIds: ReadonlyArray<FactoryRequestId>,
  ) => ({
    mode: recovery.mode,
    restoredFromBackupId: null,
    pendingReconciliationRequestIds,
    missingBlobCount: 0,
  });

  const projectRecoveryStatus = Effect.fn("ComplianceRpc.projectRecoveryStatus")(function* (
    recovery: CoordinatorRecoveryMode,
    session: ERpcSession,
  ) {
    const visiblePending: Array<FactoryRequestId> = [];
    for (const reqId of recovery.pendingReconciliationRequestIds) {
      const projectOpt = yield* resolveProjectForRequest(reqId);
      if (
        Option.isSome(projectOpt) &&
        (yield* isOwnerOrOperatorOnProject(session, projectOpt.value))
      ) {
        visiblePending.push(reqId);
      }
    }
    return visiblePending.length === recovery.pendingReconciliationRequestIds.length
      ? recovery
      : redactedRecovery(recovery, visiblePending);
  });

  const getRecoveryStatus: ComplianceRpcService["getRecoveryStatus"] = Effect.fn(
    "ComplianceRpc.getRecoveryStatus",
  )(function* (_input, session) {
    yield* rejectMcpSession(session);
    yield* requirePolicy();
    const principalOpt = yield* resolvePrincipal(session);
    const recovery = yield* recoveryGuard
      .getRecoveryStatus()
      .pipe(Effect.mapError(mapRecoveryError));

    if (Option.isSome(principalOpt) && principalOpt.value.globalOperator) {
      return { recovery };
    }

    if (recovery.pendingReconciliationRequestIds.length > 0) {
      const visible = yield* projectRecoveryStatus(recovery, session);
      if (visible.pendingReconciliationRequestIds.length === 0) {
        return yield* new FactoryComplianceError({
          reason: "not_permitted",
          message: `Actor ${session.subject} is not permitted to inspect recovery reconciliation status.`,
        });
      }
      return { recovery: visible };
    }

    if (Option.isSome(principalOpt)) {
      let hasAnyAdminProject = false;
      for (const rawProjectId of Object.keys(principalOpt.value.rolesByProject)) {
        const allowed = yield* isOwnerOrOperatorOnProject(session, ProjectId.make(rawProjectId));
        if (allowed) {
          hasAnyAdminProject = true;
          break;
        }
      }
      if (!hasAnyAdminProject) {
        return yield* new FactoryComplianceError({
          reason: "not_permitted",
          message: `Actor ${session.subject} requires owner/operator or globalOperator to inspect recovery status.`,
        });
      }
      return { recovery };
    }

    return yield* new FactoryComplianceError({
      reason: "not_permitted",
      message: `Actor ${session.subject} cannot be resolved as owner/operator or globalOperator for recovery status.`,
    });
  });

  const markManualReconciliationComplete: ComplianceRpcService["markManualReconciliationComplete"] =
    Effect.fn("ComplianceRpc.markManualReconciliationComplete")(function* (input, session) {
      yield* rejectMcpSession(session);
      yield* requirePolicy();
      const principalOpt = yield* resolvePrincipal(session);
      const actorId = Option.isSome(principalOpt)
        ? principalOpt.value.actorId
        : actorIdFromSession(session);

      if (!(Option.isSome(principalOpt) && principalOpt.value.globalOperator)) {
        const projectOpt = yield* resolveProjectForRequest(input.requestId);
        if (Option.isNone(projectOpt)) {
          return yield* new FactoryComplianceError({
            reason: "not_permitted",
            message: `Cannot resolve project for request ${input.requestId}; manual F4 reconciliation requires owner/operator on the request's project or globalOperator.`,
          });
        }
        const allowed = yield* isOwnerOrOperatorOnProject(session, projectOpt.value);
        if (!allowed) {
          return yield* new FactoryComplianceError({
            reason: "not_permitted",
            message: `Actor ${session.subject} requires owner or operator role on project ${projectOpt.value} to complete manual F4 reconciliation for ${input.requestId}.`,
          });
        }
      }

      const reconciledAtMs = yield* Clock.currentTimeMillis;
      const recovery = yield* recoveryGuard
        .reconcileRequestManual({
          requestId: input.requestId,
          actorId,
          note: input.note,
          reconciledAtMs,
        })
        .pipe(Effect.mapError(mapRecoveryError));
      return {
        requestId: input.requestId,
        recovery:
          Option.isSome(principalOpt) && principalOpt.value.globalOperator
            ? recovery
            : yield* projectRecoveryStatus(recovery, session).pipe(
                // Reconciliation committed. A failed visibility lookup must not suggest retrying it.
                Effect.orElseSucceed(() => redactedRecovery(recovery, [])),
              ),
        reconciledAtMs,
      };
    });

  return ComplianceRpc.of({
    queryAuditLog,
    exportAuditLog: exportAuditLogMethod,
    setRetentionPolicy,
    requestArtifactDeletion,
    createLegalHold,
    releaseLegalHold,
    getRecoveryStatus,
    markManualReconciliationComplete,
  });
});

export const layer: Layer.Layer<
  ComplianceRpc,
  never,
  AuditLogPort | RetentionDeletionPort | ReadOnlyRecoveryGuardPort
> = Layer.effect(ComplianceRpc, make);
