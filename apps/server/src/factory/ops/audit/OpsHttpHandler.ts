import { ProjectId, SteeringAuthorId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import {
  EHttpGateway,
  type EHttpAuditExportInput,
  type EHttpAuditExportResult,
  type EHttpRecoveryHealthInput,
  type EHttpRecoveryHealthResult,
} from "../../e/ports/EGateways.ts";
import { OrgRolePolicyPort } from "../../e/ports/OrgRolePolicyPort.ts";
import { ReadOnlyRecoveryGuardPort } from "../../e/ports/ReadOnlyRecoveryGuardPort.ts";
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
    const principalOpt = Option.isSome(projectRolesOpt)
      ? yield* projectRolesOpt.value
          .resolveActor({
            subject: input.session.subject,
            scopes: input.session.scopes,
          })
          .pipe(Effect.orElseSucceed(() => Option.none()))
      : Option.none();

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

  const handleGetRecoveryHealth: EHttpGateway["Service"]["getRecoveryHealth"] = Effect.fn(
    "OpsHttpHandler.getRecoveryHealth",
  )(function* (_input: EHttpRecoveryHealthInput): Effect.fn.Return<EHttpRecoveryHealthResult> {
    return yield* recoveryGuard.getRecoveryStatus().pipe(
      Effect.map((recovery): EHttpRecoveryHealthResult => ({
        _tag: "Ok",
        recovery,
      })),
      Effect.catch((err) =>
        Effect.succeed<EHttpRecoveryHealthResult>({
          _tag: "Error",
          status: 500,
          code: err.reason,
          message: err.message,
        }),
      ),
    );
  });

  return EHttpGateway.of({
    exportAuditLog: handleExportAuditLog,
    getRecoveryHealth: handleGetRecoveryHealth,
  });
});

export const layer: Layer.Layer<EHttpGateway, never, AuditLogPort | ReadOnlyRecoveryGuardPort> =
  Layer.effect(EHttpGateway, make);
