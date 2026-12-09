// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import {
  ArtifactId,
  BackupId,
  FactoryRequestId,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import { type ERpcSession } from "../../e/ports/EGateways.ts";
import { ReadOnlyRecoveryGuardPort } from "../../e/ports/ReadOnlyRecoveryGuardPort.ts";
import {
  makeFakeDeletionHooksPort,
  makeFakeOrgRolePolicyPort,
  makeFakeReadOnlyRecoveryGuardPort,
} from "../../e/fakes/FakeEPorts.ts";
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
  scopes: ["orchestration:read"],
};

describe("ComplianceRpc", () => {
  it.effect("handles all 8 FACTORY_COMPLIANCE_WS_METHODS and enforces OrgRolePolicyPort", () => {
    const policy = makeFakeOrgRolePolicyPort();
    const proj = ProjectId.make("proj-compliance");
    policy.setActorRoles(proj, SteeringAuthorId.make("ops-admin"), ["operator"]);
    policy.setActorRoles(proj, SteeringAuthorId.make("pm-user"), ["pm"]);

    const hooks = makeFakeDeletionHooksPort({ derivedCountPerArtifact: 1 });
    const recovery = makeFakeReadOnlyRecoveryGuardPort();
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const audit = auditLogLayer.pipe(Layer.provide(sqlite));
    const retention = cascadingDeleterLayer.pipe(
      Layer.provide(Layer.mergeAll(sqlite, hooks.layer, audit)),
    );
    const rpc = complianceRpcLayer.pipe(
      Layer.provide(Layer.mergeAll(audit, retention, recovery.layer, policy.layer)),
    );
    const testLayer = Layer.mergeAll(sqlite, audit, retention, recovery.layer, policy.layer, rpc);

    return Effect.gen(function* () {
      yield* runComplianceMigrations();
      const service = yield* ComplianceRpc;
      const auditLog = yield* AuditLogPort;
      const recoveryGuard = yield* ReadOnlyRecoveryGuardPort;

      yield* auditLog.append({
        actorId: SteeringAuthorId.make("ops-admin"),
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

      // 4. createLegalHold + 5. requestArtifactDeletion (blocked) + 6. releaseLegalHold + delete
      const artId = ArtifactId.make("art-rpc-1");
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
});
