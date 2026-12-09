// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import { BackupId, FactoryRequestId, ProjectId, SteeringAuthorId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import { EHttpGateway, type ERpcSession } from "../../e/ports/EGateways.ts";
import { ReadOnlyRecoveryGuardPort } from "../../e/ports/ReadOnlyRecoveryGuardPort.ts";
import { makeFakeProjectRoleStore } from "../../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import {
  makeFakeOrgRolePolicyPort,
  makeFakeReadOnlyRecoveryGuardPort,
} from "../../e/fakes/FakeEPorts.ts";
import { layer as auditLogLayer } from "./AuditLogStore.ts";
import { runComplianceMigrations } from "./ComplianceMigrations.ts";
import { layer as opsHttpHandlerLayer } from "./OpsHttpHandler.ts";

const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const SESSION_AUTHORIZED: ERpcSession = {
  subject: "ops-reader",
  scopes: ["orchestration:read"],
};

const SESSION_OUTSIDER: ERpcSession = {
  subject: "outsider",
  scopes: ["orchestration:read"],
};

describe("OpsHttpHandler", () => {
  it.effect(
    "serves GET /api/factory/ops/audit/export and GET /api/factory/ops/health/recovery cleanly",
    () => {
      const policy = makeFakeOrgRolePolicyPort();
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
      const proj = ProjectId.make("proj-http");
      const opsReader = SteeringAuthorId.make("ops-reader");
      policy.setActorRoles(proj, opsReader, ["operator"]);
      roles.registerPrincipal({ subject: "ops-reader", actorId: opsReader, displayName: "Ops" });

      const recovery = makeFakeReadOnlyRecoveryGuardPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const httpGateway = opsHttpHandlerLayer.pipe(
        Layer.provide(Layer.mergeAll(audit, recovery.layer, policy.layer, rolesLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        audit,
        recovery.layer,
        policy.layer,
        rolesLayer,
        httpGateway,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* roles.service.setRole({ projectId: proj, actorId: opsReader, role: "operator" });
        const gateway = yield* EHttpGateway;
        const auditLog = yield* AuditLogPort;
        const guard = yield* ReadOnlyRecoveryGuardPort;

        yield* auditLog.append({
          actorId: SteeringAuthorId.make("ops-reader"),
          projectId: proj,
          category: "restore",
          entityId: "bkp-1",
          summary: "Restored snapshot",
          payloadSha256: sha("restore-1"),
        });

        // Unauthorized caller receives 403
        const denied = yield* gateway.exportAuditLog({
          projectId: proj,
          category: null,
          sinceMs: null,
          untilMs: null,
          format: "ndjson",
          session: SESSION_OUTSIDER,
        });
        assert.strictEqual(denied._tag, "Error");
        if (denied._tag === "Error") {
          assert.strictEqual(denied.status, 403);
        }

        // Authorized caller receives NDJSON export with digest and valid hash chain
        const exported = yield* gateway.exportAuditLog({
          projectId: proj,
          category: "restore",
          sinceMs: null,
          untilMs: null,
          format: "ndjson",
          session: SESSION_AUTHORIZED,
        });
        assert.strictEqual(exported._tag, "Ok");
        if (exported._tag === "Ok") {
          assert.strictEqual(exported.contentType, "application/x-ndjson; charset=utf-8");
          assert.strictEqual(exported.filename, "factory-audit-export.ndjson");
          assert.isTrue(exported.chainValid);
          assert.strictEqual(exported.digestSha256, sha(exported.content));
        }

        // Recovery health reports normal initially (http.ts returns 200)
        const normalHealth = yield* gateway.getRecoveryHealth({ session: SESSION_AUTHORIZED });
        assert.strictEqual(normalHealth._tag, "Ok");
        if (normalHealth._tag === "Ok") {
          assert.strictEqual(normalHealth.recovery.mode, "normal");
        }

        // After entering read_only_recovery, health returns mode="read_only_recovery" (http.ts returns 503)
        const pendingReq = FactoryRequestId.make("req-pending-1");
        yield* roles.service.bindRequestProject(pendingReq, proj);
        yield* guard.enterReadOnlyRecovery({
          backupId: BackupId.make("bkp-1"),
          pendingRequestIds: [pendingReq],
        });
        const recoveryHealth = yield* gateway.getRecoveryHealth({ session: SESSION_AUTHORIZED });
        assert.strictEqual(recoveryHealth._tag, "Ok");
        if (recoveryHealth._tag === "Ok") {
          assert.strictEqual(recoveryHealth.recovery.mode, "read_only_recovery");
          assert.deepStrictEqual(recoveryHealth.recovery.pendingReconciliationRequestIds, [
            pendingReq,
          ]);
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "S3-02: never leaks cross-project audit rows over HTTP when projectId is omitted",
    () => {
      const policy = makeFakeOrgRolePolicyPort();
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
      const projA = ProjectId.make("proj-http-a");
      const projB = ProjectId.make("proj-http-b");
      const pmA = SteeringAuthorId.make("pm-http-a");
      policy.setActorRoles(projA, pmA, ["pm"]);
      roles.registerPrincipal({ subject: "pm-http-a", actorId: pmA, displayName: "PM A" });

      const recovery = makeFakeReadOnlyRecoveryGuardPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const httpGateway = opsHttpHandlerLayer.pipe(
        Layer.provide(Layer.mergeAll(audit, recovery.layer, policy.layer, rolesLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        audit,
        recovery.layer,
        policy.layer,
        rolesLayer,
        httpGateway,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* roles.service.setRole({ projectId: projA, actorId: pmA, role: "pm" });
        const gateway = yield* EHttpGateway;
        const auditLog = yield* AuditLogPort;

        yield* auditLog.append({
          actorId: pmA,
          projectId: projA,
          category: "command",
          entityId: "req-a",
          summary: "Alpha visible",
          payloadSha256: sha("http-a"),
        });
        yield* auditLog.append({
          actorId: SteeringAuthorId.make("ops-b"),
          projectId: projB,
          category: "command",
          entityId: "req-b",
          summary: "Beta confidential",
          payloadSha256: sha("http-b"),
        });

        // PM of A omitting projectId gets ONLY A rows
        const res = yield* gateway.exportAuditLog({
          projectId: null,
          category: null,
          sinceMs: null,
          untilMs: null,
          format: "ndjson",
          session: { subject: "pm-http-a", scopes: ["orchestration:read"] },
        });
        assert.strictEqual(res._tag, "Ok");
        if (res._tag === "Ok") {
          assert.include(res.content, "Alpha visible");
          assert.notInclude(res.content, "Beta confidential");
        }

        // Unresolved outsider omitting projectId gets 403
        const outsiderRes = yield* gateway.exportAuditLog({
          projectId: null,
          category: null,
          sinceMs: null,
          untilMs: null,
          format: "ndjson",
          session: SESSION_OUTSIDER,
        });
        assert.strictEqual(outsiderRes._tag, "Error");
        if (outsiderRes._tag === "Error") {
          assert.strictEqual(outsiderRes.status, 403);
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "R4 (S3-01 HTTP twin): rejects MCP_CLIENT_SUBJECT with 403 and redacts/filters recovery status for non-operators",
    () => {
      const policy = makeFakeOrgRolePolicyPort();
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
      const projA = ProjectId.make("proj-rec-a");
      const projB = ProjectId.make("proj-rec-b");
      const opA = SteeringAuthorId.make("op-rec-a");
      const viewerA = SteeringAuthorId.make("viewer-rec-a");
      const globalOp = SteeringAuthorId.make("global-rec-op");

      policy.setActorRoles(projA, opA, ["operator"]);
      policy.setActorRoles(projA, viewerA, ["developer"]);
      roles.registerPrincipal({ subject: "op-rec-a", actorId: opA, displayName: "Op A" });
      roles.registerPrincipal({
        subject: "viewer-rec-a",
        actorId: viewerA,
        displayName: "Viewer A",
      });
      roles.registerPrincipal({
        subject: "global-rec-op",
        actorId: globalOp,
        displayName: "Global Op",
        globalOperator: true,
      });

      const recovery = makeFakeReadOnlyRecoveryGuardPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const httpGateway = opsHttpHandlerLayer.pipe(
        Layer.provide(Layer.mergeAll(audit, recovery.layer, policy.layer, rolesLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        audit,
        recovery.layer,
        policy.layer,
        rolesLayer,
        httpGateway,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* roles.service.setRole({ projectId: projA, actorId: opA, role: "operator" });
        yield* roles.service.setRole({ projectId: projA, actorId: viewerA, role: "developer" });

        const reqA = FactoryRequestId.make("req-rec-a");
        const reqB = FactoryRequestId.make("req-rec-b");
        yield* roles.service.bindRequestProject(reqA, projA);
        yield* roles.service.bindRequestProject(reqB, projB);

        const gateway = yield* EHttpGateway;
        const guard = yield* ReadOnlyRecoveryGuardPort;

        yield* guard.enterReadOnlyRecovery({
          backupId: BackupId.make("bkp-secret-1"),
          pendingRequestIds: [reqA, reqB],
          missingBlobCount: 3,
        });

        // 1. MCP session is rejected with 403.
        const mcpRes = yield* gateway.getRecoveryHealth({
          session: { subject: MCP_CLIENT_SUBJECT, scopes: ["orchestration:read"] },
        });
        assert.strictEqual(mcpRes._tag, "Error");
        if (mcpRes._tag === "Error") {
          assert.strictEqual(mcpRes.status, 403);
        }

        // 2. Non-operator / viewer receives only mode with pending request IDs and details redacted.
        const viewerRes = yield* gateway.getRecoveryHealth({
          session: { subject: "viewer-rec-a", scopes: ["orchestration:read"] },
        });
        assert.strictEqual(viewerRes._tag, "Ok");
        if (viewerRes._tag === "Ok") {
          assert.strictEqual(viewerRes.recovery.mode, "read_only_recovery");
          assert.deepStrictEqual(viewerRes.recovery.pendingReconciliationRequestIds, []);
          assert.isNull(viewerRes.recovery.restoredFromBackupId);
          assert.strictEqual(viewerRes.recovery.missingBlobCount, 0);
        }

        // 3. Project A operator sees ONLY reqA, never reqB or backup details.
        const opARes = yield* gateway.getRecoveryHealth({
          session: { subject: "op-rec-a", scopes: ["orchestration:read"] },
        });
        assert.strictEqual(opARes._tag, "Ok");
        if (opARes._tag === "Ok") {
          assert.strictEqual(opARes.recovery.mode, "read_only_recovery");
          assert.deepStrictEqual(opARes.recovery.pendingReconciliationRequestIds, [reqA]);
          assert.isNull(opARes.recovery.restoredFromBackupId);
        }

        // 4. Global operator sees all pending request IDs and full recovery metadata.
        const globalRes = yield* gateway.getRecoveryHealth({
          session: { subject: "global-rec-op", scopes: ["orchestration:read"] },
        });
        assert.strictEqual(globalRes._tag, "Ok");
        if (globalRes._tag === "Ok") {
          assert.strictEqual(globalRes.recovery.mode, "read_only_recovery");
          assert.deepStrictEqual(globalRes.recovery.pendingReconciliationRequestIds, [reqA, reqB]);
          assert.strictEqual(
            globalRes.recovery.restoredFromBackupId,
            BackupId.make("bkp-secret-1"),
          );
          assert.strictEqual(globalRes.recovery.missingBlobCount, 3);
        }
      }).pipe(Effect.provide(testLayer));
    },
  );
});
