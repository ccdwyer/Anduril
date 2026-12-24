// oxlint-disable-next-line effecttsgo/node-builtin-import -- Generates unique purge audit identifiers and SHA-256 digests.
import * as NodeCrypto from "node:crypto";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { FactoryMemoryError } from "@t3tools/contracts/factoryMemory";
import { SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import {
  MemoryDeletionSubscriberPort,
  type MemoryPurgeArtifactInput,
  type MemoryPurgeDecisionInput,
  type MemoryPurgeResult,
} from "./MemoryDeletionSubscriberPort.ts";
import { DecisionMemoryStore } from "./DecisionMemoryStore.ts";

const isFactoryMemoryError = Schema.is(FactoryMemoryError);

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const mapPurgeError =
  (operation: string, projectId: ProjectId | null) =>
  (cause: unknown): FactoryMemoryError =>
    isFactoryMemoryError(cause)
      ? cause
      : new FactoryMemoryError({
          reason: "store",
          message: `${operation} failed. Refresh before retrying.`,
          ...(projectId !== null ? { projectId } : {}),
        });

export interface MemoryPurgerOptions {
  /** Optional explicit cache invalidator (in addition to ambient `DecisionMemoryStore` if present). */
  readonly invalidateCache?: (decisionId?: SteeringDecisionId, projectId?: ProjectId) => void;
}

/**
 * F-2 SQLite-backed implementation of `MemoryDeletionSubscriberPort`.
 * Atomically deletes decision memory rows AND derived FTS5 index entries inside a SQLite
 * transaction, synchronously invalidates any cached query results, and writes an immutable purge
 * audit entry to `factory_memory_purge_log`.
 */
export const makeMemoryPurger = Effect.fn("MemoryPurger.make")(function* (
  options: MemoryPurgerOptions = {},
): Effect.fn.Return<MemoryDeletionSubscriberPort["Service"], never, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const constructedMemoryStore = yield* Effect.serviceOption(DecisionMemoryStore);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

  const appendAuditIfPresent = Effect.fn("MemoryPurger.appendAuditIfPresent")(function* (input: {
    readonly actorId: MemoryPurgeDecisionInput["actorId"];
    readonly projectId: ProjectId | null;
    readonly entityId: string;
    readonly summary: string;
    readonly payloadText: string;
    readonly createdAtMs: number;
  }) {
    const auditLogOpt = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (Option.isNone(auditLogOpt)) return;
    yield* auditLogOpt.value
      .append({
        actorId: input.actorId,
        projectId: input.projectId,
        category: "retention",
        entityId: input.entityId,
        summary: input.summary,
        payloadSha256: sha256Hex(input.payloadText),
        createdAtMs: input.createdAtMs,
      })
      .pipe(Effect.ignore);
  });

  const invalidateAllCaches = Effect.fn("MemoryPurger.invalidateAllCaches")(function* (
    decisionId?: SteeringDecisionId,
    projectId?: ProjectId,
  ) {
    options.invalidateCache?.(decisionId, projectId);
    const storeOpt = Option.orElse(
      yield* Effect.serviceOption(DecisionMemoryStore),
      () => constructedMemoryStore,
    );
    if (Option.isSome(storeOpt)) {
      storeOpt.value.invalidateCache(decisionId, projectId);
    }
  });

  const enableSecureDeleteAndOptimizeFts = Effect.fn(
    "MemoryPurger.enableSecureDeleteAndOptimizeFts",
  )(function* () {
    yield* sql`PRAGMA secure_delete = ON`.pipe(Effect.ignore);
    yield* sql`INSERT INTO factory_memory_fts(factory_memory_fts, rank) VALUES ('secure-delete', 1)`.pipe(
      Effect.ignore,
    );
    yield* sql`INSERT INTO factory_memory_fts(factory_memory_fts) VALUES ('optimize')`.pipe(
      Effect.ignore,
    );
  });

  // Retention can call the subscriber directly, bypassing the RPC's preflight.
  const checkHolds = Effect.fn("MemoryPurger.checkHolds")(function* (
    kind: "artifact" | "decision",
    id: string,
    projectId: ProjectId | null,
  ) {
    const [table] =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_legal_holds'`;
    if (!table) return;
    const [hold] = yield* sql`SELECT 1 FROM factory_legal_holds
      WHERE target_kind = ${kind} AND target_id = ${id} AND released_at_ms IS NULL
      LIMIT 1`;
    if (hold)
      return yield* new FactoryMemoryError({
        reason: "legal_hold_active",
        ...(projectId === null ? {} : { projectId }),
        message: "A legal hold prevents this purge. Contact the retention administrator.",
      });
  });

  const purgeDecision: MemoryDeletionSubscriberPort["Service"]["purgeDecision"] = Effect.fn(
    "MemoryPurger.purgeDecision",
  )(function* (input: MemoryPurgeDecisionInput) {
    const trimmedReason = input.reason.trim();
    if (trimmedReason.length === 0) {
      return yield* new FactoryMemoryError({
        reason: "invalid_input",
        message: "Purge reason must be non-empty.",
        ...(input.projectId !== null ? { projectId: input.projectId } : {}),
      });
    }

    // S4-24: Ensure SQLite secure_delete is enabled before deleting sensitive text.
    yield* sql`PRAGMA secure_delete = ON`.pipe(Effect.ignore);

    const txResult = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [existing] = yield* sql<{ readonly project_id: string }>`
            SELECT project_id
            FROM factory_memory_decisions
            WHERE decision_id = ${input.decisionId}
            LIMIT 1
          `;

          if (
            existing !== undefined &&
            input.projectId !== null &&
            existing.project_id !== input.projectId
          ) {
            return yield* new FactoryMemoryError({
              reason: "project_boundary_violation",
              projectId: input.projectId,
              message: `Decision ${input.decisionId} does not belong to project ${input.projectId}.`,
            });
          }

          yield* checkHolds("decision", input.decisionId, input.projectId);
          const [decisionCountRow] = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM factory_memory_decisions
            WHERE decision_id = ${input.decisionId}
          `;
          const [ftsCountRow] = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM factory_memory_fts
            WHERE decision_id = ${input.decisionId}
          `;

          const purgedCount = (decisionCountRow?.count ?? 0) + (ftsCountRow?.count ?? 0);

          yield* sql`
            DELETE FROM factory_memory_decisions
            WHERE decision_id = ${input.decisionId}
          `;
          yield* sql`
            DELETE FROM factory_memory_fts
            WHERE decision_id = ${input.decisionId}
          `;

          const effectiveProjectId =
            existing !== undefined ? ProjectId.make(existing.project_id) : input.projectId;
          const purgeId = `purge:dec:${input.decisionId}:${NodeCrypto.randomUUID()}`;

          yield* sql`
            INSERT INTO factory_memory_purge_log (
              purge_id,
              entity_kind,
              entity_id,
              project_id,
              actor_id,
              reason,
              purged_row_count,
              purged_at_ms
            ) VALUES (
              ${purgeId},
              'decision',
              ${input.decisionId},
              ${effectiveProjectId},
              ${input.actorId},
              ${trimmedReason},
              ${purgedCount},
              ${input.deletedAtMs}
            )
          `;

          return { purgedCount, effectiveProjectId };
        }),
      )
      .pipe(Effect.mapError(mapPurgeError("Purge decision from memory store", input.projectId)));

    yield* enableSecureDeleteAndOptimizeFts();
    yield* invalidateAllCaches(input.decisionId, txResult.effectiveProjectId ?? undefined);
    yield* appendAuditIfPresent({
      actorId: input.actorId,
      projectId: txResult.effectiveProjectId,
      entityId: input.decisionId,
      summary: `Purged decision ${input.decisionId} from memory (${txResult.purgedCount} rows removed)`,
      payloadText: `memory_purge_decision|${txResult.effectiveProjectId ?? "global"}|${input.decisionId}|${input.actorId}|${trimmedReason}|${txResult.purgedCount}|${input.deletedAtMs}`,
      createdAtMs: input.deletedAtMs,
    });

    return {
      purged: txResult.purgedCount > 0,
      purgedCount: txResult.purgedCount,
      purgedAtMs: input.deletedAtMs,
    } satisfies MemoryPurgeResult;
  });

  const purgeArtifact: MemoryDeletionSubscriberPort["Service"]["purgeArtifact"] = Effect.fn(
    "MemoryPurger.purgeArtifact",
  )(function* (input: MemoryPurgeArtifactInput) {
    const trimmedReason = input.reason.trim();
    if (trimmedReason.length === 0) {
      return yield* new FactoryMemoryError({
        reason: "invalid_input",
        message: "Purge reason must be non-empty.",
        ...(input.projectId !== null ? { projectId: input.projectId } : {}),
      });
    }

    yield* sql`PRAGMA secure_delete = ON`.pipe(Effect.ignore);

    const txResult = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* checkHolds("artifact", input.artifactId, input.projectId);
          const matchingRows =
            input.projectId !== null
              ? yield* sql<{ readonly decision_id: string; readonly project_id: string }>`
                  SELECT decision_id, project_id
                  FROM factory_memory_decisions
                  WHERE project_id = ${input.projectId}
                    AND (
                      EXISTS (
                        SELECT 1 FROM json_each(artifact_ids_json) WHERE value = ${input.artifactId}
                      )
                      OR EXISTS (
                        SELECT 1 FROM json_each(scope_keys_json) WHERE value = ${input.artifactId}
                      )
                    )
                `
              : yield* sql<{ readonly decision_id: string; readonly project_id: string }>`
                  SELECT decision_id, project_id
                  FROM factory_memory_decisions
                  WHERE EXISTS (
                    SELECT 1 FROM json_each(artifact_ids_json) WHERE value = ${input.artifactId}
                  )
                  OR EXISTS (
                    SELECT 1 FROM json_each(scope_keys_json) WHERE value = ${input.artifactId}
                  )
                `;

          let purgedCount = 0;
          const purgedTargets: Array<{
            readonly decisionId: SteeringDecisionId;
            readonly projectId: ProjectId;
          }> = [];

          for (const row of matchingRows) {
            const decisionId = SteeringDecisionId.make(row.decision_id);
            const projectId = ProjectId.make(row.project_id);

            yield* checkHolds("decision", decisionId, projectId);
            const [ftsCountRow] = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count
              FROM factory_memory_fts
              WHERE decision_id = ${decisionId}
            `;

            yield* sql`
              DELETE FROM factory_memory_decisions
              WHERE decision_id = ${decisionId}
            `;
            yield* sql`
              DELETE FROM factory_memory_fts
              WHERE decision_id = ${decisionId}
            `;

            const decisionPurgedRows = 1 + (ftsCountRow?.count ?? 0);
            purgedCount += decisionPurgedRows;
            purgedTargets.push({ decisionId, projectId });

            // R3-B-04: Also record each artifact-purged decisionId with entity_kind = 'decision'
            // so DecisionMemoryStore.indexDecision NEVER re-indexes decisions purged via artifact deletion.
            const decisionPurgeId = `purge:art-dec:${input.artifactId}:${decisionId}:${NodeCrypto.randomUUID()}`;
            yield* sql`
              INSERT INTO factory_memory_purge_log (
                purge_id,
                entity_kind,
                entity_id,
                project_id,
                actor_id,
                reason,
                purged_row_count,
                purged_at_ms
              ) VALUES (
                ${decisionPurgeId},
                'decision',
                ${decisionId},
                ${projectId},
                ${input.actorId},
                ${trimmedReason},
                ${decisionPurgedRows},
                ${input.deletedAtMs}
              )
            `;
          }

          const purgeId = `purge:art:${input.artifactId}:${NodeCrypto.randomUUID()}`;
          yield* sql`
            INSERT INTO factory_memory_purge_log (
              purge_id,
              entity_kind,
              entity_id,
              project_id,
              actor_id,
              reason,
              purged_row_count,
              purged_at_ms
            ) VALUES (
              ${purgeId},
              'artifact',
              ${input.artifactId},
              ${input.projectId},
              ${input.actorId},
              ${trimmedReason},
              ${purgedCount},
              ${input.deletedAtMs}
            )
          `;

          return { purgedCount, purgedTargets };
        }),
      )
      .pipe(
        Effect.mapError(mapPurgeError("Purge artifact-linked memory entries", input.projectId)),
      );

    yield* enableSecureDeleteAndOptimizeFts();

    for (const target of txResult.purgedTargets) {
      yield* invalidateAllCaches(target.decisionId, target.projectId);
    }
    if (txResult.purgedTargets.length === 0 && input.projectId !== null) {
      yield* invalidateAllCaches(undefined, input.projectId);
    }

    yield* appendAuditIfPresent({
      actorId: input.actorId,
      projectId: input.projectId ?? txResult.purgedTargets[0]?.projectId ?? null,
      entityId: input.artifactId,
      summary: `Purged artifact-linked decision memory for ${input.artifactId} (${txResult.purgedCount} rows removed)`,
      payloadText: `memory_purge_artifact|${input.projectId ?? "global"}|${input.artifactId}|${input.actorId}|${trimmedReason}|${txResult.purgedCount}|${input.deletedAtMs}`,
      createdAtMs: input.deletedAtMs,
    });

    return {
      purged: txResult.purgedCount > 0,
      purgedCount: txResult.purgedCount,
      purgedAtMs: input.deletedAtMs,
    } satisfies MemoryPurgeResult;
  });

  return MemoryDeletionSubscriberPort.of({
    purgeDecision,
    purgeArtifact,
  });
});

export const layerWith = (
  options?: MemoryPurgerOptions,
): Layer.Layer<MemoryDeletionSubscriberPort, never, SqlClient.SqlClient> =>
  Layer.effect(MemoryDeletionSubscriberPort, makeMemoryPurger(options));

export const layer: Layer.Layer<MemoryDeletionSubscriberPort, never, SqlClient.SqlClient> =
  layerWith();
