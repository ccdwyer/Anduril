import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort } from "./AuditLogPort.ts";
import {
  EHttpGateway,
  type EHttpAuditExportInput,
  type EHttpAuditExportResult,
  type EHttpRecoveryHealthInput,
  type EHttpRecoveryHealthResult,
  type ERpcSession,
} from "../OpsGateways.ts";
import { OrgRolePolicyPort } from "../../org/policies/OrgRolePolicyPort.ts";
import { ReadOnlyRecoveryGuardPort } from "../backup/ReadOnlyRecoveryGuardPort.ts";
import { exportAuditLog } from "./AuditLogStore.ts";

/**
 * Live Milestone E Builder 2 HTTP gateway implementing:
 * - `GET /api/factory/ops/audit/export` (`exportAuditLog`)
 * - `GET /api/factory/ops/health/recovery` (`getRecoveryHealth` — `http.ts` returns HTTP 503 when
 *   `recovery.mode === "read_only_recovery"`, HTTP 200 when `"normal"`).
 */
const make = Effect.gen(function* () {
  const auditLog = yield* AuditLogPort;
  const recoveryGuard = yield* ReadOnlyRecoveryGuardPort;
  const constructedPolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);

  // The whole session goes to resolveActor, as on the WebSocket path: its sessionId carries the
  // identity-provider proof and the session binding. With a role store mounted, a refusal or a
  // missing principal never falls back to the subject, which could name anyone's actor.
  const resolveSessionPrincipal = Effect.fn("OpsHttpHandler.resolveSessionPrincipal")(function* (
    projectRolesOpt: Option.Option<ProjectRolePort["Service"]>,
    session: ERpcSession,
  ) {
    if (Option.isNone(projectRolesOpt)) {
      return { ok: true as const, principal: Option.none<ProjectPrincipal>() };
    }
    return yield* projectRolesOpt.value.resolveActor(session).pipe(
      Effect.match({
        onSuccess: (principal) =>
          Option.isSome(principal)
            ? { ok: true as const, principal }
            : {
                ok: false as const,
                error: {
                  _tag: "Error" as const,
                  status: 403,
                  code: "not_permitted",
                  message: "Authenticated session is not mapped to a registered project principal.",
                },
              },
        onFailure: (err) => ({
          ok: false as const,
          error: {
            _tag: "Error" as const,
            status: err.reason === "not_permitted" ? 403 : 500,
            code: err.reason === "not_permitted" ? "not_permitted" : "store",
            message: err.message,
          },
        }),
      }),
    );
  });

  const handleExportAuditLog: EHttpGateway["Service"]["exportAuditLog"] = Effect.fn(
    "OpsHttpHandler.exportAuditLog",
  )(function* (input: EHttpAuditExportInput): Effect.fn.Return<EHttpAuditExportResult> {
    if (input.session.subject === MCP_CLIENT_SUBJECT) {
      return {
        _tag: "Error" as const,
        status: 403,
        code: "not_permitted",
        message: "MCP sessions are not permitted to export factory audit logs.",
      };
    }

    const policyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedPolicy,
    );
    if (Option.isNone(policyOpt)) {
      return {
        _tag: "Error" as const,
        status: 403,
        code: "not_permitted",
        message: "Audit export refused: OrgRolePolicyPort is unavailable (fail-closed).",
      };
    }

    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    const resolved = yield* resolveSessionPrincipal(projectRolesOpt, input.session);
    if (!resolved.ok) return resolved.error;
    const principalOpt = resolved.principal;

    const subject = input.session.subject.trim();
    const actorId = Option.isSome(principalOpt)
      ? principalOpt.value.actorId
      : SteeringAuthorId.make(subject.length > 0 ? subject : "system:unknown");

    let allowedProjectIds: ReadonlyArray<ProjectId> | undefined;

    if (input.projectId !== null) {
      if (!(Option.isSome(principalOpt) && principalOpt.value.globalOperator)) {
        const decision = yield* policyOpt.value
          .authorize({
            actorId,
            projectId: input.projectId,
            action: "read_request",
          })
          .pipe(
            Effect.catch((err) =>
              Effect.succeed({
                allowed: false,
                matchedRoles: [],
                reason: err.message,
              }),
            ),
          );
        if (!decision.allowed) {
          return {
            _tag: "Error" as const,
            status: 403,
            code: "not_permitted",
            message:
              decision.reason ??
              `Actor ${actorId} is not permitted to export audit log for project ${input.projectId}.`,
          };
        }
      }
    } else if (!(Option.isSome(principalOpt) && principalOpt.value.globalOperator)) {
      if (Option.isNone(principalOpt)) {
        return {
          _tag: "Error" as const,
          status: 403,
          code: "not_permitted",
          message:
            "Organization-wide audit export without projectId requires globalOperator or a resolved project-scoped principal.",
        };
      }
      const permitted: Array<ProjectId> = [];
      for (const rawProjectId of Object.keys(principalOpt.value.rolesByProject)) {
        const pid = ProjectId.make(rawProjectId);
        const decision = yield* policyOpt.value
          .authorize({
            actorId,
            projectId: pid,
            action: "read_request",
          })
          .pipe(
            Effect.orElseSucceed(() => ({
              allowed: false,
              matchedRoles: [],
              reason: "Authorization check failed",
            })),
          );
        if (decision.allowed) {
          permitted.push(pid);
        }
      }
      if (permitted.length === 0) {
        return {
          _tag: "Error" as const,
          status: 403,
          code: "not_permitted",
          message: `Actor ${actorId} holds read_request on no projects for audit export.`,
        };
      }
      allowedProjectIds = permitted;
    }

    return yield* exportAuditLog({
      filter: {
        ...(input.projectId !== null ? { projectId: input.projectId } : {}),
        ...(allowedProjectIds !== undefined ? { allowedProjectIds } : {}),
        ...(input.category !== null ? { category: input.category } : {}),
        ...(input.sinceMs !== null ? { sinceMs: input.sinceMs } : {}),
        ...(input.untilMs !== null ? { untilMs: input.untilMs } : {}),
      },
      format: input.format,
    }).pipe(
      Effect.provideService(AuditLogPort, auditLog),
      Effect.map((result): EHttpAuditExportResult => ({
        _tag: "Ok",
        contentType:
          result.format === "ndjson"
            ? "application/x-ndjson; charset=utf-8"
            : "application/json; charset=utf-8",
        content: result.content,
        filename: `factory-audit-export.${result.format}`,
        digestSha256: result.digestSha256,
        chainValid: result.chainValid,
      })),
      Effect.catch((err) =>
        Effect.succeed<EHttpAuditExportResult>({
          _tag: "Error",
          status: err.reason === "invalid_input" ? 400 : 500,
          code: err.reason,
          message: err.message,
        }),
      ),
    );
  });

  const resolveProjectForRecoveryRequest = Effect.fn(
    "OpsHttpHandler.resolveProjectForRecoveryRequest",
  )(function* (requestId: FactoryRequestId) {
    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (Option.isSome(projectRolesOpt)) {
      const bound = yield* projectRolesOpt.value
        .getProjectForRequest(requestId)
        .pipe(Effect.orElseSucceed(() => Option.none<ProjectId>()));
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
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
      if (hasMapTable !== undefined) {
        const [row] = yield* sql<{ readonly project_id: string }>`
          SELECT project_id FROM factory_request_project_map WHERE request_id = ${requestId} LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly project_id: string }>));
        if (row !== undefined && row.project_id.trim().length > 0) {
          return Option.some(ProjectId.make(row.project_id.trim()));
        }
      }
    }
    return Option.none<ProjectId>();
  });

  const handleGetRecoveryHealth: EHttpGateway["Service"]["getRecoveryHealth"] = Effect.fn(
    "OpsHttpHandler.getRecoveryHealth",
  )(function* (input: EHttpRecoveryHealthInput): Effect.fn.Return<EHttpRecoveryHealthResult> {
    // R4 (S3-01 HTTP twin): Reject MCP sessions with 403 and strip/filter recovery details for non-operators.
    if (input.session.subject === MCP_CLIENT_SUBJECT) {
      return {
        _tag: "Error" as const,
        status: 403,
        code: "not_permitted",
        message: "MCP sessions are not permitted to inspect factory recovery health.",
      };
    }

    const recoveryResult = yield* recoveryGuard.getRecoveryStatus().pipe(
      Effect.map((recovery) => ({ ok: true as const, recovery })),
      Effect.catch((err) =>
        Effect.succeed({
          ok: false as const,
          error: {
            _tag: "Error" as const,
            status: 500,
            code: err.reason,
            message: err.message,
          } satisfies EHttpRecoveryHealthResult,
        }),
      ),
    );
    if (!recoveryResult.ok) {
      return recoveryResult.error;
    }
    const recovery = recoveryResult.recovery;

    const redactedRecovery = {
      mode: recovery.mode,
      restoredFromBackupId: null,
      pendingReconciliationRequestIds: [] as ReadonlyArray<FactoryRequestId>,
      missingBlobCount: 0,
    };

    const policyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedPolicy,
    );
    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    const resolved = yield* resolveSessionPrincipal(projectRolesOpt, input.session);
    if (!resolved.ok) return resolved.error;
    const principalOpt = resolved.principal;

    if (Option.isSome(principalOpt) && principalOpt.value.globalOperator) {
      return { _tag: "Ok" as const, recovery };
    }

    if (Option.isNone(policyOpt)) {
      return { _tag: "Ok" as const, recovery: redactedRecovery };
    }

    const subject = input.session.subject.trim();
    const actorId = Option.isSome(principalOpt)
      ? principalOpt.value.actorId
      : SteeringAuthorId.make(subject.length > 0 ? subject : "system:unknown");

    const isOwnerOrOperatorOnProject = Effect.fn("OpsHttpHandler.isOwnerOrOperatorOnProject")(
      function* (projectId: ProjectId) {
        if (Option.isSome(principalOpt)) {
          const directRoles = principalOpt.value.rolesByProject[projectId] ?? [];
          if (!directRoles.includes("owner") && !directRoles.includes("operator")) {
            return false;
          }
        }
        const decision = yield* policyOpt.value
          .authorize({
            actorId,
            projectId,
            action: "manage_fleet",
          })
          .pipe(
            Effect.orElseSucceed(() => ({
              allowed: false,
              matchedRoles: [] as ReadonlyArray<string>,
            })),
          );
        return (
          decision.allowed &&
          decision.matchedRoles.some((role) => role === "owner" || role === "operator")
        );
      },
    );

    if (recovery.pendingReconciliationRequestIds.length > 0) {
      const authorizedPending: Array<FactoryRequestId> = [];
      for (const reqId of recovery.pendingReconciliationRequestIds) {
        const projectOpt = yield* resolveProjectForRecoveryRequest(reqId);
        if (Option.isNone(projectOpt)) continue;
        if (yield* isOwnerOrOperatorOnProject(projectOpt.value)) {
          authorizedPending.push(reqId);
        }
      }
      if (authorizedPending.length === recovery.pendingReconciliationRequestIds.length) {
        return { _tag: "Ok" as const, recovery };
      }
      if (authorizedPending.length > 0) {
        return {
          _tag: "Ok" as const,
          recovery: {
            mode: recovery.mode,
            restoredFromBackupId: null,
            pendingReconciliationRequestIds: authorizedPending,
            missingBlobCount: 0,
          },
        };
      }
      return { _tag: "Ok" as const, recovery: redactedRecovery };
    }

    if (Option.isSome(principalOpt)) {
      for (const rawProjectId of Object.keys(principalOpt.value.rolesByProject)) {
        if (yield* isOwnerOrOperatorOnProject(ProjectId.make(rawProjectId))) {
          return { _tag: "Ok" as const, recovery };
        }
      }
    }

    return { _tag: "Ok" as const, recovery: redactedRecovery };
  });

  return EHttpGateway.of({
    exportAuditLog: handleExportAuditLog,
    getRecoveryHealth: handleGetRecoveryHealth,
  });
});

export const layer: Layer.Layer<EHttpGateway, never, AuditLogPort | ReadOnlyRecoveryGuardPort> =
  Layer.effect(EHttpGateway, make);
