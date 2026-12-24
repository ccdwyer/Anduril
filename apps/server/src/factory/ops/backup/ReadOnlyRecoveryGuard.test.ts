import { FactoryRequestId } from "@t3tools/contracts/factory";
import { BackupId } from "@t3tools/contracts/factoryCompliance";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { AuditLogPort } from "../audit/AuditLogPort.ts";
import { ReadOnlyRecoveryGuardPort } from "./ReadOnlyRecoveryGuardPort.ts";
import { layer as auditLogLayer } from "../audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../audit/ComplianceMigrations.ts";
import {
  layer as recoveryGuardLayer,
  ReadOnlyRecoveryReconciler,
  reconcilerLayer,
} from "./ReadOnlyRecoveryGuard.ts";

describe("ReadOnlyRecoveryGuard", () => {
  it.effect.each(["manual", "readback"] as const)(
    "keeps recovery locked until reconciliation is audited (%s)",
    (method) => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provideMerge(sqlite));
      const services = Layer.mergeAll(recoveryGuardLayer, reconcilerLayer).pipe(
        Layer.provideMerge(audit),
      );
      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        const sql = yield* SqlClient.SqlClient;
        const guard = yield* ReadOnlyRecoveryGuardPort;
        const reconciler = yield* ReadOnlyRecoveryReconciler;
        const auditLog = yield* AuditLogPort;
        const requestId = FactoryRequestId.make("req-audit");
        yield* reconciler.enqueuePostSnapshotEffects({
          backupId: BackupId.make("backup-audit"),
          effects: [{ requestId, effectKey: "revert:42", readbackCapable: method === "readback" }],
        });
        yield* sql`CREATE TRIGGER reject_audit BEFORE INSERT ON factory_audit_log
          BEGIN SELECT RAISE(ABORT, 'audit failed'); END`;
        const reconcile =
          method === "manual"
            ? guard.reconcileRequestManual({
                requestId,
                actorId: SteeringAuthorId.make("operator"),
                note: "checked receipt",
              })
            : reconciler
                .reconcileReadbackCapable(() =>
                  Effect.succeed({
                    reconciled: true,
                    status: "confirmed_sent",
                    note: "checked receipt",
                  }),
                )
                .pipe(Effect.map((res) => res.recovery));
        const failure = yield* Effect.flip(reconcile);
        assert.strictEqual(failure.reason, "store");
        assert.isFalse((yield* guard.assertWriteAllowed(requestId)).allowed);
        assert.deepStrictEqual((yield* guard.getRecoveryStatus()).pendingReconciliationRequestIds, [
          requestId,
        ]);
        yield* sql`DROP TRIGGER reject_audit`;
        assert.strictEqual((yield* reconcile).mode, "normal");
        assert.lengthOf(yield* auditLog.query({ category: "restore" }), 2);
        assert.isTrue((yield* auditLog.verifyHashChain()).valid);
      }).pipe(Effect.provide(services));
    },
  );

  it.effect.each(["same tick", "manual lock", "manual first", "missing blobs"] as const)(
    "preserves recovery barriers when re-enqueuing effects (%s)",
    (variant) => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const services = Layer.mergeAll(recoveryGuardLayer, reconcilerLayer).pipe(
        Layer.provideMerge(sqlite),
      );
      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        const guard = yield* ReadOnlyRecoveryGuardPort;
        const reconciler = yield* ReadOnlyRecoveryReconciler;
        const requestId = FactoryRequestId.make("req-rollback");
        const backupId = BackupId.make("backup-retry");
        const effectKey = variant.startsWith("manual")
          ? `restore-pending:${requestId}`
          : "pr_merge:42";
        const batch = {
          backupId,
          effects: [{ requestId, effectKey, readbackCapable: true }],
          enteredAtMs: 1000,
        };
        if (variant === "missing blobs") {
          yield* guard.enterReadOnlyRecovery({
            backupId,
            pendingRequestIds: [],
            missingBlobCount: 2,
          });
        }
        if (variant === "manual first") {
          yield* guard.enterReadOnlyRecovery({ backupId, pendingRequestIds: [requestId] });
        }
        yield* reconciler.enqueuePostSnapshotEffects(batch);
        if (variant === "manual lock") {
          yield* guard.enterReadOnlyRecovery({ backupId, pendingRequestIds: [requestId] });
        }
        const result = yield* reconciler.reconcileReadbackCapable(() =>
          Effect.gen(function* () {
            if (variant === "same tick") yield* reconciler.enqueuePostSnapshotEffects(batch);
            return { reconciled: true, status: "confirmed_sent" as const, note: "earlier receipt" };
          }),
        );
        assert.isFalse((yield* guard.assertWriteAllowed(requestId)).allowed);
        if (variant === "missing blobs") {
          assert.strictEqual(result.recovery.missingBlobCount, 2);
          assert.deepStrictEqual(result.reconciledEffectKeys, [effectKey]);
        } else {
          assert.deepStrictEqual(result.reconciledEffectKeys, []);
          assert.deepStrictEqual(result.recovery.pendingReconciliationRequestIds, [requestId]);
        }
      }).pipe(Effect.provide(services));
    },
  );

  it.effect(
    "enforces F4 read_only_recovery, auto-reconciles only readback-capable effects, and keeps non-readback requests locked until manual reconciliation",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const guardLayer = recoveryGuardLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, audit)));
      const recLayer = reconcilerLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, audit)));
      const testLayer = Layer.mergeAll(sqlite, audit, guardLayer, recLayer);

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        const guard = yield* ReadOnlyRecoveryGuardPort;
        const reconciler = yield* ReadOnlyRecoveryReconciler;
        const auditLog = yield* AuditLogPort;

        const reqReadback = FactoryRequestId.make("req-pr-readback");
        const reqNoReadback = FactoryRequestId.make("req-webhook-no-readback");
        const backupId = BackupId.make("bkp-f4-001");

        // Starts in normal mode
        const initial = yield* guard.getRecoveryStatus();
        assert.strictEqual(initial.mode, "normal");
        assert.isTrue((yield* guard.assertWriteAllowed(reqReadback)).allowed);

        // Enqueue one readback-capable effect and one non-readback effect
        const entered = yield* reconciler.enqueuePostSnapshotEffects({
          backupId,
          effects: [
            { requestId: reqReadback, effectKey: "pr_create:req-1", readbackCapable: true },
            {
              requestId: reqNoReadback,
              effectKey: "webhook_send:req-2",
              readbackCapable: false,
            },
          ],
          enteredAtMs: 1_000,
        });
        assert.strictEqual(entered.mode, "read_only_recovery");
        assert.strictEqual(entered.restoredFromBackupId, backupId);
        assert.deepStrictEqual(entered.pendingReconciliationRequestIds, [
          reqReadback,
          reqNoReadback,
        ]);

        // Both requests are strictly blocked from issuing writes/effects
        assert.isFalse((yield* guard.assertWriteAllowed(reqReadback)).allowed);
        assert.isFalse((yield* guard.assertWriteAllowed(reqNoReadback)).allowed);

        // Run readback reconciliation -> readback-capable resolves, non-readback stays locked!
        const readbackRes = yield* reconciler.reconcileReadbackCapable(
          (_requestId, effectKey) =>
            Effect.succeed({
              reconciled: true,
              status: "confirmed_sent",
              note: `Verified ${effectKey} exists remotely via readback API`,
            }),
          2_000,
        );
        assert.deepStrictEqual(readbackRes.reconciledEffectKeys, ["pr_create:req-1"]);
        assert.deepStrictEqual(readbackRes.skippedNonReadbackEffectKeys, ["webhook_send:req-2"]);
        assert.strictEqual(readbackRes.recovery.mode, "read_only_recovery");
        assert.deepStrictEqual(readbackRes.recovery.pendingReconciliationRequestIds, [
          reqNoReadback,
        ]);

        // Coordinator STILL read-only until non-readback request is manually reconciled
        assert.isFalse((yield* guard.assertWriteAllowed(reqNoReadback)).allowed);

        // Empty note is refused
        const emptyNoteExit = yield* Effect.exit(
          guard.reconcileRequestManual({
            requestId: reqNoReadback,
            actorId: SteeringAuthorId.make("ops-1"),
            note: "   ",
          }),
        );
        assert.isTrue(Exit.isFailure(emptyNoteExit));

        // Explicit manual reconciliation clears the remaining lock and returns to normal mode
        const afterManual = yield* guard.reconcileRequestManual({
          requestId: reqNoReadback,
          actorId: SteeringAuthorId.make("ops-1"),
          note: "Confirmed with downstream webhook owner that delivery occurred once",
          reconciledAtMs: 3_000,
        });
        assert.strictEqual(afterManual.mode, "normal");
        assert.deepStrictEqual(afterManual.pendingReconciliationRequestIds, []);
        assert.isTrue((yield* guard.assertWriteAllowed(reqNoReadback)).allowed);

        // Full audit trail recorded with valid hash chain
        const restoreEvents = yield* auditLog.query({ category: "restore" });
        assert.strictEqual(restoreEvents.length, 3);
        assert.isTrue((yield* auditLog.verifyHashChain()).valid);

        const effect = {
          requestId: reqReadback,
          effectKey: "pr_create:req-1",
          readbackCapable: true,
        };
        yield* reconciler.enqueuePostSnapshotEffects({
          backupId,
          effects: [effect],
          enteredAtMs: 4000,
        });
        const stale = yield* reconciler.reconcileReadbackCapable(
          () =>
            Effect.gen(function* () {
              yield* reconciler.enqueuePostSnapshotEffects({
                backupId: BackupId.make("new-backup"),
                effects: [effect],
                enteredAtMs: 5000,
              });
              return {
                reconciled: true,
                status: "confirmed_sent" as const,
                note: "Earlier receipt",
              };
            }),
          4500,
        );
        assert.deepStrictEqual(stale.reconciledEffectKeys, []);
        assert.deepStrictEqual(stale.indeterminateEffectKeys, [effect.effectKey]);
        assert.isFalse((yield* guard.assertWriteAllowed(reqReadback)).allowed);
      }).pipe(Effect.provide(testLayer));
    },
  );
});
