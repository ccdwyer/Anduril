// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { BackupId } from "@t3tools/contracts/factoryCompliance";
import { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort } from "./AuditLogPort.ts";
import { type ERpcSession } from "../OpsGateways.ts";
import { ReadOnlyRecoveryGuardPort } from "../backup/ReadOnlyRecoveryGuardPort.ts";
import {
  makeFakeBlobStorageBackendPort,
  makeFakeDeletionHooksPort,
  makeFakeOrgRolePolicyPort,
  makeFakeReadOnlyRecoveryGuardPort,
} from "../fakes/FakeOpsPorts.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import { layer as cascadingDeleterLayer } from "../retention/CascadingDeleter.ts";
import { layer as auditLogLayer } from "./AuditLogStore.ts";
import { runComplianceMigrations } from "./ComplianceMigrations.ts";
import { ComplianceRpc, layer as complianceRpcLayer } from "./ComplianceRpc.ts";

const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const OPERATOR_SESSION: ERpcSession = {
  subject: "ops-admin",
  scopes: ["orchestration:read", "orchestration:operate"],
};

const PM_SESSION: ERpcSession = {
  subject: "pm-user",
  scopes: ["orchestration:read", "orchestration:operate"],
};

const DEV_SESSION: ERpcSession = {
  subject: "dev-user",
  scopes: ["orchestration:read", "orchestration:operate"],
};

const CROSS_PROJECT_OPERATOR_SESSION: ERpcSession = {
  subject: "ops-other-project",
  scopes: ["orchestration:read", "orchestration:operate"],
};

const GLOBAL_OPERATOR_SESSION: ERpcSession = {
  subject: "global-ops",
  scopes: ["orchestration:read", "orchestration:operate"],
};

const MCP_SESSION: ERpcSession = {
  subject: MCP_CLIENT_SUBJECT,
  scopes: ["orchestration:read", "orchestration:operate"],
};

describe("ComplianceRpc", () => {
  it.effect("handles all 8 FACTORY_COMPLIANCE_WS_METHODS and enforces OrgRolePolicyPort", () => {
    const policy = makeFakeOrgRolePolicyPort();
    const roles = makeFakeProjectRoleStore();
    const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
    const proj = ProjectId.make("proj-compliance");
    const opsActor = SteeringAuthorId.make("ops-admin");
    const pmActor = SteeringAuthorId.make("pm-user");

    policy.setActorRoles(proj, opsActor, ["operator"]);
    policy.setActorRoles(proj, pmActor, ["pm"]);
    roles.registerPrincipal({
      subject: "ops-admin",
      actorId: opsActor,
      displayName: "Ops Admin",
    });
    roles.registerPrincipal({
      subject: "pm-user",
      actorId: pmActor,
      displayName: "PM User",
    });

    const blobs = makeFakeBlobStorageBackendPort();
    const hooks = makeFakeDeletionHooksPort({ derivedCountPerArtifact: 1 });
    const recovery = makeFakeReadOnlyRecoveryGuardPort();
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const audit = auditLogLayer.pipe(Layer.provide(sqlite));
    const retention = cascadingDeleterLayer.pipe(
      Layer.provide(Layer.mergeAll(sqlite, blobs.layer, hooks.layer, audit, rolesLayer)),
    );
    const rpc = complianceRpcLayer.pipe(
      Layer.provide(Layer.mergeAll(audit, retention, recovery.layer, policy.layer, rolesLayer)),
    );
    const testLayer = Layer.mergeAll(
      sqlite,
      blobs.layer,
      audit,
      retention,
      recovery.layer,
      policy.layer,
      rolesLayer,
      rpc,
    );

    return Effect.gen(function* () {
      yield* runComplianceMigrations();
      yield* runFactoryEvidenceMigrations();
      yield* roles.service.setRole({ projectId: proj, actorId: opsActor, role: "operator" });
      yield* roles.service.setRole({ projectId: proj, actorId: pmActor, role: "pm" });
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ComplianceRpc;
      const auditLog = yield* AuditLogPort;
      const recoveryGuard = yield* ReadOnlyRecoveryGuardPort;

      yield* auditLog.append({
        actorId: opsActor,
        projectId: proj,
        category: "command",
        entityId: "req-100",
        summary: "Created request",
        payloadSha256: sha("cmd-100"),
      });

      // 1. queryAuditLog
      const queried = yield* service.queryAuditLog({ projectId: proj }, OPERATOR_SESSION);
      assert.isTrue(queried.chainValid);
      assert.strictEqual(queried.events.length, 1);

      // 2. exportAuditLog
      const exported = yield* service.exportAuditLog(
        { projectId: proj, format: "ndjson" },
        OPERATOR_SESSION,
      );
      assert.isTrue(exported.chainValid);
      assert.strictEqual(exported.eventCount, 1);

      // 3. setRetentionPolicy — PM denied, operator allowed
      const pmDenied = yield* Effect.exit(
        service.setRetentionPolicy(
          {
            policy: {
              projectId: proj,
              ambientSnapshotRetentionDays: 5,
              artifactRetentionDays: 30,
              auditRetentionDays: 365,
            },
          },
          PM_SESSION,
        ),
      );
      assert.isTrue(Exit.isFailure(pmDenied));

      const policyRes = yield* service.setRetentionPolicy(
        {
          policy: {
            projectId: proj,
            ambientSnapshotRetentionDays: 5,
            artifactRetentionDays: 30,
            auditRetentionDays: 365,
          },
        },
        OPERATOR_SESSION,
      );
      assert.strictEqual(policyRes.policy.ambientSnapshotRetentionDays, 5);

      // R2-S3-16: Retention policy audit event MUST record the real operator actor, not system:retention-policy.
      const retentionAudits = yield* auditLog.query({ projectId: proj, category: "retention" });
      assert.isTrue(
        retentionAudits.some(
          (e) => e.actorId === opsActor && e.summary.includes("Set retention policy"),
        ),
      );

      // 4. createLegalHold + 5. requestArtifactDeletion (blocked) + 6. releaseLegalHold + delete
      const artId = ArtifactId.make("art-rpc-1");
      const artReqId = FactoryRequestId.make("req-art-rpc-1");
      const artSha = sha("art-rpc-1-bytes");
      yield* roles.service.bindRequestProject(artReqId, proj);
      yield* blobs.service.putBlob(artSha, new Uint8Array([1, 2, 3]));
      yield* sql`
        INSERT INTO factory_evidence_artifacts (
          artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
          head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
          kind, mime_type, bytes, rel_path, recorded_at_ms
        ) VALUES (
          ${artId}, ${artReqId}, 'run-rpc-1', 'step-1', 'att-1', 'crit-1', 'b-1',
          'rev-1', 'tc-1', ${artSha}, 1, '["pm-user"]', 'screenshot', 'image/png',
          3, ${artSha}, 1000
        )
      `;
      const createdHold = yield* service.createLegalHold(
        {
          projectId: proj,
          targetKind: "artifact",
          targetId: TrimmedNonEmptyString.make(artId),
          reason: TrimmedNonEmptyString.make("Compliance hold"),
        },
        OPERATOR_SESSION,
      );
      const blockedDel = yield* service.requestArtifactDeletion(
        {
          projectId: proj,
          artifactId: artId,
          reason: TrimmedNonEmptyString.make("Purge"),
        },
        OPERATOR_SESSION,
      );
      assert.isFalse(blockedDel.deleted);
      assert.strictEqual(blockedDel.blockedByHoldId, createdHold.hold.holdId);

      yield* service.releaseLegalHold(
        {
          projectId: proj,
          holdId: createdHold.hold.holdId,
          reason: TrimmedNonEmptyString.make("Hold ended"),
        },
        OPERATOR_SESSION,
      );
      const okDel = yield* service.requestArtifactDeletion(
        {
          projectId: proj,
          artifactId: artId,
          reason: TrimmedNonEmptyString.make("Purge"),
        },
        OPERATOR_SESSION,
      );
      assert.isTrue(okDel.deleted);
      assert.strictEqual(okDel.purgedDerivedCount, 1);

      // 7. getRecoveryStatus + 8. markManualReconciliationComplete
      const reqId = FactoryRequestId.make("req-recover-1");
      yield* roles.service.bindRequestProject(reqId, proj);
      yield* recoveryGuard.enterReadOnlyRecovery({
        backupId: BackupId.make("bkp-2026-01"),
        pendingRequestIds: [reqId],
      });
      const statusBefore = yield* service.getRecoveryStatus({}, OPERATOR_SESSION);
      assert.strictEqual(statusBefore.recovery.mode, "read_only_recovery");
      assert.deepStrictEqual(statusBefore.recovery.pendingReconciliationRequestIds, [reqId]);

      const reconciled = yield* service.markManualReconciliationComplete(
        {
          requestId: reqId,
          note: TrimmedNonEmptyString.make("Verified downstream state manually"),
        },
        OPERATOR_SESSION,
      );
      assert.strictEqual(reconciled.recovery.mode, "normal");
      assert.deepStrictEqual(reconciled.recovery.pendingReconciliationRequestIds, []);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect(
    "S3-01: refuses PM, developer, MCP token, and cross-project operator on F4 manual reconciliation and getRecoveryStatus",
    () => {
      const policy = makeFakeOrgRolePolicyPort();
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
      const projA = ProjectId.make("proj-a");
      const projB = ProjectId.make("proj-b");
      const opsA = SteeringAuthorId.make("ops-admin");
      const pmA = SteeringAuthorId.make("pm-user");
      const devA = SteeringAuthorId.make("dev-user");
      const opsB = SteeringAuthorId.make("ops-other-project");
      const globalOps = SteeringAuthorId.make("global-ops");

      policy.setActorRoles(projA, opsA, ["operator"]);
      policy.setActorRoles(projA, pmA, ["pm"]);
      policy.setActorRoles(projA, devA, ["developer"]);
      policy.setActorRoles(projB, opsB, ["operator"]);
      roles.registerPrincipal({ subject: "ops-admin", actorId: opsA, displayName: "Ops A" });
      roles.registerPrincipal({ subject: "pm-user", actorId: pmA, displayName: "PM A" });
      roles.registerPrincipal({ subject: "dev-user", actorId: devA, displayName: "Dev A" });
      roles.registerPrincipal({
        subject: "ops-other-project",
        actorId: opsB,
        displayName: "Ops B",
      });
      roles.registerPrincipal({
        subject: "global-ops",
        actorId: globalOps,
        displayName: "Global Ops",
        globalOperator: true,
      });

      const recovery = makeFakeReadOnlyRecoveryGuardPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const retention = cascadingDeleterLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, audit, rolesLayer)),
      );
      const rpc = complianceRpcLayer.pipe(
        Layer.provide(Layer.mergeAll(audit, retention, recovery.layer, policy.layer, rolesLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        audit,
        retention,
        recovery.layer,
        policy.layer,
        rolesLayer,
        rpc,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* roles.service.setRole({ projectId: projA, actorId: opsA, role: "operator" });
        yield* roles.service.setRole({ projectId: projA, actorId: pmA, role: "pm" });
        yield* roles.service.setRole({ projectId: projA, actorId: devA, role: "developer" });
        yield* roles.service.setRole({ projectId: projB, actorId: opsB, role: "operator" });
        const service = yield* ComplianceRpc;
        const recoveryGuard = yield* ReadOnlyRecoveryGuardPort;

        const reqA = FactoryRequestId.make("req-a-pending");
        yield* roles.service.bindRequestProject(reqA, projA);
        yield* recoveryGuard.enterReadOnlyRecovery({
          backupId: BackupId.make("bkp-s3-01"),
          pendingRequestIds: [reqA],
        });

        for (const deniedSession of [
          PM_SESSION,
          DEV_SESSION,
          MCP_SESSION,
          CROSS_PROJECT_OPERATOR_SESSION,
        ]) {
          const statusExit = yield* Effect.exit(service.getRecoveryStatus({}, deniedSession));
          assert.isTrue(Exit.isFailure(statusExit));

          const reconcileExit = yield* Effect.exit(
            service.markManualReconciliationComplete(
              {
                requestId: reqA,
                note: TrimmedNonEmptyString.make("Unauthorized attempt"),
              },
              deniedSession,
            ),
          );
          assert.isTrue(Exit.isFailure(reconcileExit));
        }

        // Mode MUST still be read_only_recovery after all unauthorized attempts
        const stillLocked = yield* recoveryGuard.getRecoveryStatus();
        assert.strictEqual(stillLocked.mode, "read_only_recovery");
        assert.deepStrictEqual(stillLocked.pendingReconciliationRequestIds, [reqA]);

        // Global operator succeeds and lifts read_only_recovery
        const lifted = yield* service.markManualReconciliationComplete(
          {
            requestId: reqA,
            note: TrimmedNonEmptyString.make("Verified by global operator"),
          },
          GLOBAL_OPERATOR_SESSION,
        );
        assert.strictEqual(lifted.recovery.mode, "normal");

        const reqB = FactoryRequestId.make("req-b-private");
        const nextA = FactoryRequestId.make("req-a-next");
        yield* roles.service.bindRequestProject(reqB, projB);
        yield* roles.service.bindRequestProject(nextA, projA);
        yield* recoveryGuard.enterReadOnlyRecovery({
          backupId: BackupId.make("bkp-mixed"),
          pendingRequestIds: [reqA, reqB, nextA],
          missingBlobCount: 3,
          enteredAtMs: 1000,
        });
        const before = yield* service.getRecoveryStatus({}, OPERATOR_SESSION);
        const reconcileA = (requestId: FactoryRequestId) =>
          service.markManualReconciliationComplete(
            { requestId, note: TrimmedNonEmptyString.make("Checked A") },
            OPERATOR_SESSION,
          );
        const first = yield* reconcileA(reqA);
        const last = yield* reconcileA(nextA);
        for (const [result, ids] of [
          [first, [nextA]],
          [last, []],
          [before, [reqA, nextA]],
        ] as const) {
          assert.deepStrictEqual(result.recovery.pendingReconciliationRequestIds, ids);
          assert.strictEqual(result.recovery.mode, "read_only_recovery");
          assert.isNull(result.recovery.restoredFromBackupId);
          assert.strictEqual(result.recovery.missingBlobCount, 0);
          assert.isUndefined(result.recovery.enteredAtMs);
        }
        const global = yield* service.getRecoveryStatus({}, GLOBAL_OPERATOR_SESSION);
        assert.deepStrictEqual(global.recovery.pendingReconciliationRequestIds, [reqB]);
        assert.strictEqual(global.recovery.restoredFromBackupId, "bkp-mixed");
        assert.strictEqual(global.recovery.missingBlobCount, 3);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "S3-02: constrains audit query and export without projectId to authorized projects and fails closed without policy port",
    () => {
      const policy = makeFakeOrgRolePolicyPort();
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
      const projA = ProjectId.make("proj-audit-a");
      const projB = ProjectId.make("proj-audit-b");
      const pmA = SteeringAuthorId.make("pm-user");
      const globalOps = SteeringAuthorId.make("global-ops");

      policy.setActorRoles(projA, pmA, ["pm"]);
      roles.registerPrincipal({ subject: "pm-user", actorId: pmA, displayName: "PM A" });
      roles.registerPrincipal({
        subject: "global-ops",
        actorId: globalOps,
        displayName: "Global Ops",
        globalOperator: true,
      });

      const recovery = makeFakeReadOnlyRecoveryGuardPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const retention = cascadingDeleterLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, audit, rolesLayer)),
      );
      const rpc = complianceRpcLayer.pipe(
        Layer.provide(Layer.mergeAll(audit, retention, recovery.layer, policy.layer, rolesLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        audit,
        retention,
        recovery.layer,
        policy.layer,
        rolesLayer,
        rpc,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* roles.service.setRole({ projectId: projA, actorId: pmA, role: "pm" });
        const service = yield* ComplianceRpc;
        const auditLog = yield* AuditLogPort;

        yield* auditLog.append({
          actorId: pmA,
          projectId: projA,
          category: "command",
          entityId: "req-a",
          summary: "Project A event",
          payloadSha256: sha("evt-a"),
        });
        yield* auditLog.append({
          actorId: globalOps,
          projectId: projB,
          category: "command",
          entityId: "req-b",
          summary: "Project B secret event",
          payloadSha256: sha("evt-b"),
        });
        yield* auditLog.append({
          actorId: globalOps,
          projectId: null,
          category: "restore",
          entityId: "bkp-sys",
          summary: "System event",
          payloadSha256: sha("evt-sys"),
        });

        // PM of project A omitting projectId sees ONLY project A rows (no project B, no null-project rows)
        const pmQuery = yield* service.queryAuditLog({}, PM_SESSION);
        assert.deepStrictEqual(
          pmQuery.events.map((e) => e.projectId),
          [projA],
        );

        const pmExport = yield* service.exportAuditLog({ format: "json" }, PM_SESSION);
        assert.strictEqual(pmExport.eventCount, 1);
        assert.notInclude(pmExport.content, "Project B secret event");

        // Global operator omitting projectId sees all 3 rows
        const globalQuery = yield* service.queryAuditLog({}, GLOBAL_OPERATOR_SESSION);
        assert.strictEqual(globalQuery.events.length, 3);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect("S3-02: fails closed when OrgRolePolicyPort is absent", () => {
    const recovery = makeFakeReadOnlyRecoveryGuardPort();
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const audit = auditLogLayer.pipe(Layer.provide(sqlite));
    const retention = cascadingDeleterLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, audit)));
    const rpcNoPolicy = complianceRpcLayer.pipe(
      Layer.provide(Layer.mergeAll(audit, retention, recovery.layer)),
    );
    return Effect.gen(function* () {
      yield* runComplianceMigrations();
      const unguarded = yield* ComplianceRpc;
      const noPolicyExit = yield* Effect.exit(
        unguarded.queryAuditLog({ projectId: ProjectId.make("proj-audit-a") }, PM_SESSION),
      );
      assert.isTrue(Exit.isFailure(noPolicyExit));
    }).pipe(Effect.provide(Layer.mergeAll(sqlite, audit, retention, recovery.layer, rpcNoPolicy)));
  });
});
