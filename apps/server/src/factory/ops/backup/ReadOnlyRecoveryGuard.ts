// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 digests for restore audit events.
import * as NodeCrypto from "node:crypto";

import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  BackupId,
  type CoordinatorRecoveryMode,
  type RecoveryModeKind,
} from "@t3tools/contracts/factoryCompliance";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AuditLogPort } from "../audit/AuditLogPort.ts";
import {
  type EnterReadOnlyRecoveryInput,
  ReadOnlyRecoveryGuardPort,
  ReadOnlyRecoveryGuardPortError,
  type ReconcileRequestManualInput,
} from "./ReadOnlyRecoveryGuardPort.ts";

const SYSTEM_RECOVERY_ACTOR = SteeringAuthorId.make("system:restore-recovery");

const sha256Hex = (input: string): string =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const isRecoveryError = Schema.is(ReadOnlyRecoveryGuardPortError);

const storeError = (cause: unknown): ReadOnlyRecoveryGuardPortError =>
  isRecoveryError(cause)
    ? cause
    : new ReadOnlyRecoveryGuardPortError({
        reason: "store",
        message: `ReadOnlyRecoveryGuard SQLite error: ${String(cause)}`,
      });

interface RecoveryStateRow {
  readonly mode: RecoveryModeKind;
  readonly restored_from_backup_id: string | null;
  readonly missing_blob_count: number;
  readonly entered_at_ms: number | null;
}

interface PendingEffectRow {
  readonly request_id: string;
  readonly effect_key: string;
  readonly backup_id: string;
  readonly readback_capable: number;
  readonly created_at_ms: number;
}

export interface PostSnapshotEffectEntry {
  readonly requestId: FactoryRequestId;
  readonly effectKey: string;
  readonly readbackCapable: boolean;
}

export interface ReadbackProbeOutcome {
  readonly reconciled: boolean;
  readonly status: "confirmed_sent" | "confirmed_not_sent" | "indeterminate";
  readonly note: string;
}

export interface ReadbackReconciliationSummary {
  readonly reconciledEffectKeys: ReadonlyArray<string>;
  readonly skippedNonReadbackEffectKeys: ReadonlyArray<string>;
  readonly indeterminateEffectKeys: ReadonlyArray<string>;
  readonly recovery: CoordinatorRecoveryMode;
}

export class ReadOnlyRecoveryReconciler extends Context.Service<
  ReadOnlyRecoveryReconciler,
  {
    readonly enqueuePostSnapshotEffects: (input: {
      readonly backupId: BackupId;
      readonly effects: ReadonlyArray<PostSnapshotEffectEntry>;
      readonly missingBlobCount?: number;
      readonly enteredAtMs?: number;
    }) => Effect.Effect<CoordinatorRecoveryMode, ReadOnlyRecoveryGuardPortError>;
    readonly reconcileReadbackCapable: (
      probe: (
        requestId: FactoryRequestId,
        effectKey: string,
      ) => Effect.Effect<ReadbackProbeOutcome, ReadOnlyRecoveryGuardPortError>,
      nowMs?: number,
    ) => Effect.Effect<ReadbackReconciliationSummary, ReadOnlyRecoveryGuardPortError>;
  }
>()("t3/factory/ops/backup/ReadOnlyRecoveryGuard/ReadOnlyRecoveryReconciler") {}

const makeInternal = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const constructedAudit = yield* Effect.serviceOption(AuditLogPort);

  const appendRestoreAudit = Effect.fn("ReadOnlyRecoveryGuard.appendRestoreAudit")(function* (
    actorId: SteeringAuthorId,
    entityId: string,
    summary: string,
    nowMs: number,
  ) {
    const auditOpt = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAudit,
    );
    if (Option.isNone(auditOpt)) return;
    yield* auditOpt.value
      .append({
        actorId,
        projectId: null,
        category: "restore",
        entityId,
        summary,
        payloadSha256: sha256Hex(`${actorId}|${entityId}|${summary}|${nowMs}`),
        createdAtMs: nowMs,
      })
      .pipe(Effect.mapError(storeError));
  });

  const loadStatus = Effect.fn("ReadOnlyRecoveryGuard.loadStatus")(function* (): Effect.fn.Return<
    CoordinatorRecoveryMode,
    unknown
  > {
    const [stateRow] = yield* sql<RecoveryStateRow>`
        SELECT mode, restored_from_backup_id, missing_blob_count, entered_at_ms
        FROM factory_restore_recovery_state
        WHERE singleton_id = 1
      `;

    if (stateRow === undefined) {
      return {
        mode: "normal",
        restoredFromBackupId: null,
        pendingReconciliationRequestIds: [],
        missingBlobCount: 0,
        enteredAtMs: null,
      };
    }

    const pendingRows = yield* sql<{ readonly request_id: string }>`
        SELECT DISTINCT request_id
        FROM factory_restore_reconciliation_queue
        WHERE status = 'pending'
        ORDER BY request_id ASC
      `;

    return {
      mode: stateRow.mode,
      restoredFromBackupId:
        stateRow.restored_from_backup_id === null
          ? null
          : BackupId.make(stateRow.restored_from_backup_id),
      pendingReconciliationRequestIds: pendingRows.map((row) =>
        FactoryRequestId.make(row.request_id),
      ),
      missingBlobCount: stateRow.missing_blob_count,
      enteredAtMs: stateRow.entered_at_ms,
    };
  }, Effect.mapError(storeError));

  const recomputeModeIfClear = Effect.fn("ReadOnlyRecoveryGuard.recomputeModeIfClear")(function* (
    nowMs: number,
  ) {
    const [stateRow] = yield* sql<RecoveryStateRow>`
        SELECT mode, restored_from_backup_id, missing_blob_count, entered_at_ms
        FROM factory_restore_recovery_state
        WHERE singleton_id = 1
      `;
    if (stateRow === undefined) return;

    const [pendingCount] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM factory_restore_reconciliation_queue
        WHERE status = 'pending'
      `;

    let unreconciledNonTerminalEffects = 0;
    const [hasEffectsTable] = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_steering_effects'
      `;
    if (hasEffectsTable !== undefined) {
      const [unreconciledRow] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM factory_steering_effects e
        WHERE e.state NOT IN ('confirmed', 'reconciled', 'aborted', 'cancelled', 'succeeded', 'failed')
          AND NOT EXISTS (
            SELECT 1
            FROM factory_restore_reconciliation_queue q
            WHERE q.request_id = e.request_id
              AND (q.effect_key = e.effect_key OR q.status = 'reconciled_manual')
              AND q.status IN ('reconciled_readback', 'reconciled_manual')
          )
      `;
      unreconciledNonTerminalEffects = unreconciledRow?.count ?? 0;
    }

    if (
      (pendingCount?.count ?? 0) === 0 &&
      stateRow.missing_blob_count === 0 &&
      unreconciledNonTerminalEffects === 0
    ) {
      yield* sql`
          UPDATE factory_restore_recovery_state
          SET mode = 'normal', updated_at_ms = ${nowMs}
          WHERE singleton_id = 1
        `;
    }
  }, Effect.mapError(storeError));

  const enterReadOnlyRecovery: ReadOnlyRecoveryGuardPort["Service"]["enterReadOnlyRecovery"] =
    Effect.fn("ReadOnlyRecoveryGuard.enterReadOnlyRecovery")(function* (
      input: EnterReadOnlyRecoveryInput,
    ) {
      const enteredAtMs = input.enteredAtMs ?? (yield* Clock.currentTimeMillis);
      const missingBlobCount = input.missingBlobCount ?? 0;
      const uniqueRequestIds = [...new Set(input.pendingRequestIds)];

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO factory_restore_recovery_state (
                singleton_id,
                mode,
                restored_from_backup_id,
                missing_blob_count,
                entered_at_ms,
                updated_at_ms
              ) VALUES (
                1,
                'read_only_recovery',
                ${input.backupId},
                ${missingBlobCount},
                ${enteredAtMs},
                ${enteredAtMs}
              )
              ON CONFLICT(singleton_id) DO UPDATE SET
                mode = 'read_only_recovery',
                restored_from_backup_id = excluded.restored_from_backup_id,
                missing_blob_count = CASE
                  WHEN restored_from_backup_id = excluded.restored_from_backup_id
                    AND ${input.missingBlobCount ?? null} IS NULL THEN missing_blob_count
                  ELSE excluded.missing_blob_count END,
                entered_at_ms = excluded.entered_at_ms,
                updated_at_ms = excluded.updated_at_ms
            `;

            for (const requestId of uniqueRequestIds) {
              yield* sql`
                INSERT INTO factory_restore_reconciliation_queue (
                  request_id,
                  effect_key,
                  backup_id,
                  readback_capable,
                  status,
                  created_at_ms
                ) VALUES (
                  ${requestId},
                  ${`restore-pending:${requestId}`},
                  ${input.backupId},
                  0,
                  'pending',
                  ${enteredAtMs}
                )
                ON CONFLICT(request_id, effect_key) DO UPDATE SET
                  backup_id = excluded.backup_id,
                  readback_capable = 0,
                  status = 'pending',
                  created_at_ms = MAX(created_at_ms + 1, excluded.created_at_ms),
                  reconciled_by = NULL,
                  reconciliation_note = NULL,
                  reconciled_at_ms = NULL
              `;
            }
          }),
        )
        .pipe(Effect.mapError(storeError));

      yield* appendRestoreAudit(
        SYSTEM_RECOVERY_ACTOR,
        input.backupId,
        `Entered read_only_recovery from backup ${input.backupId} (pendingRequests=${uniqueRequestIds.length}, missingBlobs=${missingBlobCount}).`,
        enteredAtMs,
      );

      return yield* loadStatus();
    });

  const enqueuePostSnapshotEffects: ReadOnlyRecoveryReconciler["Service"]["enqueuePostSnapshotEffects"] =
    Effect.fn("ReadOnlyRecoveryGuard.enqueuePostSnapshotEffects")(function* (input) {
      const enteredAtMs = input.enteredAtMs ?? (yield* Clock.currentTimeMillis);
      const missingBlobCount = input.missingBlobCount ?? 0;

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO factory_restore_recovery_state (
                singleton_id,
                mode,
                restored_from_backup_id,
                missing_blob_count,
                entered_at_ms,
                updated_at_ms
              ) VALUES (
                1,
                'read_only_recovery',
                ${input.backupId},
                ${missingBlobCount},
                ${enteredAtMs},
                ${enteredAtMs}
              )
              ON CONFLICT(singleton_id) DO UPDATE SET
                mode = 'read_only_recovery',
                restored_from_backup_id = excluded.restored_from_backup_id,
                missing_blob_count = CASE
                  WHEN restored_from_backup_id = excluded.restored_from_backup_id
                    AND ${input.missingBlobCount ?? null} IS NULL THEN missing_blob_count
                  ELSE excluded.missing_blob_count END,
                entered_at_ms = excluded.entered_at_ms,
                updated_at_ms = excluded.updated_at_ms
            `;

            for (const entry of input.effects) {
              yield* sql`
                INSERT INTO factory_restore_reconciliation_queue (
                  request_id,
                  effect_key,
                  backup_id,
                  readback_capable,
                  status,
                  created_at_ms
                ) VALUES (
                  ${entry.requestId},
                  ${entry.effectKey},
                  ${input.backupId},
                  ${entry.readbackCapable ? 1 : 0},
                  'pending',
                  ${enteredAtMs}
                )
                ON CONFLICT(request_id, effect_key) DO UPDATE SET
                  backup_id = excluded.backup_id,
                  readback_capable = CASE WHEN status = 'pending'
                    THEN MIN(readback_capable, excluded.readback_capable)
                    ELSE excluded.readback_capable END,
                  status = 'pending',
                  created_at_ms = MAX(created_at_ms + 1, excluded.created_at_ms),
                  reconciled_by = NULL,
                  reconciliation_note = NULL,
                  reconciled_at_ms = NULL
              `;
            }
          }),
        )
        .pipe(Effect.mapError(storeError));

      yield* appendRestoreAudit(
        SYSTEM_RECOVERY_ACTOR,
        input.backupId,
        `Enqueued ${input.effects.length} post-snapshot effect(s) into read_only_recovery for backup ${input.backupId}.`,
        enteredAtMs,
      );

      return yield* loadStatus();
    });

  const reconcileReadbackCapable: ReadOnlyRecoveryReconciler["Service"]["reconcileReadbackCapable"] =
    Effect.fn("ReadOnlyRecoveryGuard.reconcileReadbackCapable")(function* (probe, nowMsInput) {
      const nowMs = nowMsInput ?? (yield* Clock.currentTimeMillis);
      const pendingRows = yield* sql<PendingEffectRow>`
        SELECT request_id, effect_key, backup_id, readback_capable, created_at_ms
        FROM factory_restore_reconciliation_queue
        WHERE status = 'pending'
        ORDER BY request_id ASC, effect_key ASC
      `.pipe(Effect.mapError(storeError));

      // Remote probes must finish outside the transaction that commits their receipts and audit.
      const observations: Array<{ row: PendingEffectRow; outcome: ReadbackProbeOutcome | null }> =
        [];
      for (const row of pendingRows) {
        const outcome =
          row.readback_capable === 0
            ? null
            : yield* probe(FactoryRequestId.make(row.request_id), row.effect_key);
        observations.push({ row, outcome });
      }
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const reconciledEffectKeys: Array<string> = [];
            const skippedNonReadbackEffectKeys: Array<string> = [];
            const indeterminateEffectKeys: Array<string> = [];
            for (const { row, outcome } of observations) {
              if (!outcome) {
                skippedNonReadbackEffectKeys.push(row.effect_key);
                continue;
              }
              // Re-enqueue advances created_at_ms even on a clock tie so an older probe cannot unlock it.
              if (outcome.reconciled && outcome.status !== "indeterminate") {
                const updated = yield* sql`
                    UPDATE factory_restore_reconciliation_queue
                    SET status = 'reconciled_readback',
                        reconciled_by = ${SYSTEM_RECOVERY_ACTOR},
                        reconciliation_note = ${`${outcome.status}: ${outcome.note}`},
                reconciled_at_ms = ${nowMs}
            WHERE request_id = ${row.request_id}
              AND effect_key = ${row.effect_key}
              AND status = 'pending' AND readback_capable = 1
              AND backup_id = ${row.backup_id} AND created_at_ms = ${row.created_at_ms}
            RETURNING effect_key
          `.pipe(Effect.mapError(storeError));
                if (updated.length === 1) reconciledEffectKeys.push(row.effect_key);
                else indeterminateEffectKeys.push(row.effect_key);
              } else {
                indeterminateEffectKeys.push(row.effect_key);
              }
            }

            yield* recomputeModeIfClear(nowMs);
            const recovery = yield* loadStatus();

            if (reconciledEffectKeys.length > 0) {
              yield* appendRestoreAudit(
                SYSTEM_RECOVERY_ACTOR,
                recovery.restoredFromBackupId ?? "restore",
                `Readback reconciliation resolved ${reconciledEffectKeys.length} effect(s); ${skippedNonReadbackEffectKeys.length} non-readback effect(s) remain locked read-only.`,
                nowMs,
              );
            }

            return {
              reconciledEffectKeys,
              skippedNonReadbackEffectKeys,
              indeterminateEffectKeys,
              recovery,
            } satisfies ReadbackReconciliationSummary;
          }),
        )
        .pipe(Effect.mapError(storeError));
    });

  const assertWriteAllowed: ReadOnlyRecoveryGuardPort["Service"]["assertWriteAllowed"] = Effect.fn(
    "ReadOnlyRecoveryGuard.assertWriteAllowed",
  )(function* (requestId: FactoryRequestId) {
    const status = yield* loadStatus();
    if (status.mode === "normal") {
      return { allowed: true, mode: "normal" as const, reason: null };
    }
    const isPending = status.pendingReconciliationRequestIds.includes(requestId);
    const reason = isPending
      ? `Request ${requestId} is locked in read-only recovery for backup ${status.restoredFromBackupId ?? "unknown"}. Check downstream receipts before retrying. Record a manual reconciliation note for effects without readback.`
      : status.missingBlobCount > 0
        ? `Coordinator is in read-only recovery with ${status.missingBlobCount} missing blob(s). Restore and verify the missing files before resuming writes.`
        : status.pendingReconciliationRequestIds.length > 0
          ? `Coordinator is read-only. Reconcile ${status.pendingReconciliationRequestIds.length} pending request(s) before resuming writes.`
          : "Coordinator is read-only. Run reconciliation and check for unresolved effects before resuming writes.";
    return { allowed: false, mode: "read_only_recovery" as const, reason };
  });

  const reconcileRequestManual: ReadOnlyRecoveryGuardPort["Service"]["reconcileRequestManual"] =
    Effect.fn("ReadOnlyRecoveryGuard.reconcileRequestManual")(
      function* (input: ReconcileRequestManualInput) {
        const note = input.note.trim();
        if (note.length === 0) {
          return yield* new ReadOnlyRecoveryGuardPortError({
            reason: "invalid_input",
            message: "Manual reconciliation requires a non-empty operator note.",
          });
        }

        const reconciledAtMs = input.reconciledAtMs ?? (yield* Clock.currentTimeMillis);
        const pendingForRequest = yield* sql<{ readonly effect_key: string }>`
          UPDATE factory_restore_reconciliation_queue
          SET status = 'reconciled_manual',
              reconciled_by = ${input.actorId},
              reconciliation_note = ${note},
              reconciled_at_ms = ${reconciledAtMs}
          WHERE request_id = ${input.requestId}
            AND status = 'pending'
          RETURNING effect_key
        `;

        if (pendingForRequest.length === 0) {
          return yield* new ReadOnlyRecoveryGuardPortError({
            reason: "not_found",
            message: `Request ${input.requestId} is not pending post-restore reconciliation.`,
          });
        }

        yield* recomputeModeIfClear(reconciledAtMs);
        const recovery = yield* loadStatus();

        yield* appendRestoreAudit(
          input.actorId,
          input.requestId,
          `Manual post-restore reconciliation completed for ${input.requestId} (${pendingForRequest.length} effect(s)): ${note} -> mode=${recovery.mode}`,
          reconciledAtMs,
        );

        return recovery;
      },
      sql.withTransaction,
      Effect.mapError(storeError),
    );

  return {
    guard: ReadOnlyRecoveryGuardPort.of({
      getRecoveryStatus: loadStatus,
      assertWriteAllowed,
      enterReadOnlyRecovery,
      reconcileRequestManual,
    }),
    reconciler: ReadOnlyRecoveryReconciler.of({
      enqueuePostSnapshotEffects,
      reconcileReadbackCapable,
    }),
  };
});

const make = Effect.map(makeInternal, (pair) => pair.guard);

const makeReconciler = Effect.map(makeInternal, (pair) => pair.reconciler);

export const layer: Layer.Layer<ReadOnlyRecoveryGuardPort, never, SqlClient.SqlClient> =
  Layer.effect(ReadOnlyRecoveryGuardPort, make);

export const reconcilerLayer: Layer.Layer<ReadOnlyRecoveryReconciler, never, SqlClient.SqlClient> =
  Layer.effect(ReadOnlyRecoveryReconciler, makeReconciler);
