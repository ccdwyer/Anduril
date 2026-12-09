// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import { BackupId, FactoryRequestId, ProjectId, SteeringAuthorId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
      const proj = ProjectId.make("proj-http");
      policy.setActorRoles(proj, SteeringAuthorId.make("ops-reader"), ["operator"]);

      const recovery = makeFakeReadOnlyRecoveryGuardPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const httpGateway = opsHttpHandlerLayer.pipe(
        Layer.provide(Layer.mergeAll(audit, recovery.layer, policy.layer)),
      );
      const testLayer = Layer.mergeAll(sqlite, audit, recovery.layer, policy.layer, httpGateway);

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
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
});
