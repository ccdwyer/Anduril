import {
  FactoryComplianceError,
  LegalHoldId,
  type ProjectAccessAction,
  type ProjectId,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { AuditLogPort, type AuditLogPortError } from "../../e/ports/AuditLogPort.ts";
import { type ERpcGateway, type ERpcSession } from "../../e/ports/EGateways.ts";
import { OrgRolePolicyPort } from "../../e/ports/OrgRolePolicyPort.ts";
import {
  ReadOnlyRecoveryGuardPort,
  type ReadOnlyRecoveryGuardPortError,
} from "../../e/ports/ReadOnlyRecoveryGuardPort.ts";
import {
  RetentionDeletionPort,
  type RetentionDeletionPortError,
} from "../../e/ports/RetentionDeletionPort.ts";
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

  const authorizeProjectAction = Effect.fn("ComplianceRpc.authorizeProjectAction")(function* (
    session: ERpcSession,
    projectId: ProjectId | undefined,
    action: ProjectAccessAction,
  ) {
    if (projectId === undefined) return;
    const policyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedPolicy,
    );
    if (Option.isNone(policyOpt)) return;
    const decision = yield* policyOpt.value
      .authorize({
        actorId: actorIdFromSession(session),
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
  });

  const queryAuditLog: ComplianceRpcService["queryAuditLog"] = Effect.fn(
    "ComplianceRpc.queryAuditLog",
  )(function* (input, session) {
    yield* authorizeProjectAction(session, input.projectId, "read_request");
    const events = yield* auditLog
      .query({
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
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
    yield* authorizeProjectAction(session, input.projectId, "read_request");
    return yield* exportAuditLog({
      filter: {
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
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
    yield* authorizeProjectAction(session, input.policy.projectId, "manage_fleet");
    const policy = yield* retention
      .setRetentionPolicy(input.policy)
      .pipe(Effect.mapError(mapRetentionError));
    return { policy };
  });

  const requestArtifactDeletion: ComplianceRpcService["requestArtifactDeletion"] = Effect.fn(
    "ComplianceRpc.requestArtifactDeletion",
  )(function* (input, session) {
    yield* authorizeProjectAction(session, input.projectId, "manage_fleet");
    return yield* retention
      .deleteArtifactCascade({
        projectId: input.projectId,
        artifactId: input.artifactId,
        actorId: actorIdFromSession(session),
        reason: input.reason,
      })
      .pipe(Effect.mapError(mapRetentionError));
  });

  const createLegalHold: ComplianceRpcService["createLegalHold"] = Effect.fn(
    "ComplianceRpc.createLegalHold",
  )(function* (input, session) {
    yield* authorizeProjectAction(session, input.projectId, "manage_fleet");
    const hold = yield* retention
      .placeLegalHold({
        projectId: input.projectId,
        targetKind: input.targetKind,
        targetId: input.targetId,
        ownerId: actorIdFromSession(session),
        reason: input.reason,
      })
      .pipe(Effect.mapError(mapRetentionError));
    return { hold };
  });

  const releaseLegalHold: ComplianceRpcService["releaseLegalHold"] = Effect.fn(
    "ComplianceRpc.releaseLegalHold",
  )(function* (input, session) {
    yield* authorizeProjectAction(session, input.projectId, "manage_fleet");
    const hold = yield* retention
      .releaseLegalHold({
        projectId: input.projectId,
        holdId: input.holdId,
        actorId: actorIdFromSession(session),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      })
      .pipe(Effect.mapError(mapRetentionError));
    return { hold };
  });

  const getRecoveryStatus: ComplianceRpcService["getRecoveryStatus"] = Effect.fn(
    "ComplianceRpc.getRecoveryStatus",
  )(function* () {
    const recovery = yield* recoveryGuard
      .getRecoveryStatus()
      .pipe(Effect.mapError(mapRecoveryError));
    return { recovery };
  });

  const markManualReconciliationComplete: ComplianceRpcService["markManualReconciliationComplete"] =
    Effect.fn("ComplianceRpc.markManualReconciliationComplete")(function* (input, session) {
      const reconciledAtMs = yield* Clock.currentTimeMillis;
      const recovery = yield* recoveryGuard
        .reconcileRequestManual({
          requestId: input.requestId,
          actorId: actorIdFromSession(session),
          note: input.note,
          reconciledAtMs,
        })
        .pipe(Effect.mapError(mapRecoveryError));
      return {
        requestId: input.requestId,
        recovery,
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
