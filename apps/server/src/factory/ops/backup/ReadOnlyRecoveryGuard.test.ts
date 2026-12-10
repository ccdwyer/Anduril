import { BackupId, FactoryRequestId, SteeringAuthorId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import { ReadOnlyRecoveryGuardPort } from "../../e/ports/ReadOnlyRecoveryGuardPort.ts";
import { layer as auditLogLayer } from "../audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../audit/ComplianceMigrations.ts";
import {
  layer as recoveryGuardLayer,
  ReadOnlyRecoveryReconciler,
  reconcilerLayer,
} from "./ReadOnlyRecoveryGuard.ts";

describe("ReadOnlyRecoveryGuard", () => {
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
      }).pipe(Effect.provide(testLayer));
    },
  );
});
