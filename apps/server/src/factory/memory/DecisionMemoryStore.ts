// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 payload digests for memory audit log entries.
import * as NodeCrypto from "node:crypto";

import {
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import type { ArtifactId, Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  type DecisionConflictPair,
  type DecisionRetrievalResult,
  FactoryMemoryError,
  type MemoryProtectionLevel,
  type ScopedDecisionItem,
  type ScopedDecisionState,
} from "@t3tools/contracts/factoryMemory";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../org/policies/OrgRolePolicyPort.ts";
import {
  DecisionRetrievalPort,
  type RetrieveDecisionContextInput,
  type SetDecisionProtectionInput,
  type SetProjectMemoryEnabledResult,
} from "./DecisionRetrievalPort.ts";

const isFactoryMemoryError = Schema.is(FactoryMemoryError);

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const StringArrayJsonSchema = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeStringArrayJson = Schema.encodeEffect(StringArrayJsonSchema);
const decodeStringArrayJson = Schema.decodeUnknownEffect(StringArrayJsonSchema);

/** Roles allowed to read/manage `project_restricted` decision memory on a project. */
export const RESTRICTED_MEMORY_ROLES: ReadonlySet<FactoryProjectRole> = new Set<FactoryProjectRole>(
  ["owner", "operator", "workflow_admin"],
);

export const canAccessRestrictedMemory = (roles?: ReadonlyArray<FactoryProjectRole>): boolean =>
  roles !== undefined && roles.some((role) => RESTRICTED_MEMORY_ROLES.has(role));

const SAFE_FTS_TOKEN_REGEX =
  /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[_-][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*/gu;
const MAX_FTS_QUERY_TOKENS = 32;

/**
 * Converts untrusted query text into a strictly sanitized FTS5 `MATCH` expression.
 * Every extracted alphanumeric token is wrapped in double quotes so FTS5 operators (`AND`, `OR`,
 * `NOT`, `NEAR`, `*`, `:`, `^`, `(`, `)`) and SQL fragments can never escape query scope.
 * Returns `null` when no searchable tokens remain.
 */
export const buildSafeFts5MatchQuery = (rawQuery: string): string | null => {
  const matches = rawQuery.match(SAFE_FTS_TOKEN_REGEX);
  if (matches === null || matches.length === 0) return null;
  const deduped: Array<string> = [];
  const seen = new Set<string>();
  for (const token of matches) {
    const normalized = token.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    deduped.push(`"${token}"`);
    if (deduped.length >= MAX_FTS_QUERY_TOKENS) break;
  }
  return deduped.length > 0 ? deduped.join(" OR ") : null;
};

interface DecisionRow {
  readonly decision_id: string;
  readonly project_id: string;
  readonly owner_id: string;
  readonly rationale: string;
  readonly alternatives_json: string;
  readonly scope_keys_json: string;
  readonly source_thread_id: string;
  readonly intent_revision: number;
  readonly protection_level: MemoryProtectionLevel;
  readonly state: ScopedDecisionState;
  readonly superseded_by: string | null;
  readonly conflict_group_key: string | null;
  readonly artifact_ids_json: string;
  readonly decided_at_ms: number;
  readonly indexed_at_ms: number;
}

const CacheKeyTupleJson = Schema.fromJsonString(
  Schema.Tuple([
    Schema.String,
    Schema.String,
    Schema.Number,
    Schema.String,
    Schema.Array(Schema.String),
    Schema.NullOr(Schema.Number),
  ]),
);
const encodeCacheKeyTuple = Schema.encodeSync(CacheKeyTupleJson);

const DEFAULT_MEMORY_CACHE_MAX_ENTRIES = 512 as const;
const DEFAULT_MEMORY_CACHE_TTL_MS = 60_000 as const;

interface CacheEntry {
  readonly projectId: ProjectId;
  readonly decisionIds: ReadonlySet<SteeringDecisionId>;
  readonly revision: number;
  readonly cachedAtMs: number;
  readonly result: DecisionRetrievalResult;
}

export interface DecisionMemoryStoreOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
  /** Maximum number of cached query results (LRU eviction; default 512). */
  readonly maxCacheEntries?: number;
  /** Time-to-live for cached query results in milliseconds (default 60_000). */
  readonly cacheTtlMs?: number;
  /** Test hook invoked right after SQL rows are read and before cache insertion (for interleaving tests). */
  readonly onBeforeCacheSet?: () => Effect.Effect<void>;
}

export type DecisionMemoryStoreService = DecisionRetrievalPort["Service"] & {
  readonly indexDecisionWithArtifacts: (
    record: ScopedDecisionItem,
    artifactIds: ReadonlyArray<ArtifactId>,
  ) => Effect.Effect<ScopedDecisionItem, FactoryMemoryError>;
  readonly linkArtifactToDecision: (
    projectId: ProjectId,
    decisionId: SteeringDecisionId,
    artifactId: ArtifactId,
  ) => Effect.Effect<void, FactoryMemoryError>;
  readonly markSuperseded: (
    projectId: ProjectId,
    decisionId: SteeringDecisionId,
    supersededBy: SteeringDecisionId,
  ) => Effect.Effect<ScopedDecisionItem, FactoryMemoryError>;
  /** Synchronously invalidates cached query results (invoked by `MemoryPurger` on deletion). */
  readonly invalidateCache: (decisionId?: SteeringDecisionId, projectId?: ProjectId) => void;
  readonly getCacheSize: () => number;
};

/**
 * F-1 SQLite-backed project-scoped decision memory store implementing `DecisionRetrievalPort`.
 * Enforces SQL-level `project_id` isolation, safe FTS5 full-text search, role-gated restricted
 * memory, superseded exclusion, dual-conflict surfacing, per-project disable toggle without
 * deleting records, and atomic cache invalidation on purge.
 */
export class DecisionMemoryStore extends Context.Service<
  DecisionMemoryStore,
  DecisionMemoryStoreService
>()("t3/factory/memory/DecisionMemoryStore") {}

const mapStoreError =
  (operation: string, projectId?: ProjectId) =>
  (cause: unknown): FactoryMemoryError =>
    isFactoryMemoryError(cause)
      ? cause
      : new FactoryMemoryError({
          reason: "store",
          message: `${operation} failed.`,
          ...(projectId !== undefined ? { projectId } : {}),
        });

const rowToScopedDecision = Effect.fn("DecisionMemoryStore.rowToScopedDecision")(function* (
  row: DecisionRow,
): Effect.fn.Return<ScopedDecisionItem, FactoryMemoryError> {
  const projectId = ProjectId.make(row.project_id);
  const alternativesConsidered = yield* decodeStringArrayJson(row.alternatives_json).pipe(
    Effect.mapError(mapStoreError("Decode decision alternatives", projectId)),
  );
  const scopeKeys = yield* decodeStringArrayJson(row.scope_keys_json).pipe(
    Effect.mapError(mapStoreError("Decode decision scope keys", projectId)),
  );
  return {
    decisionId: SteeringDecisionId.make(row.decision_id),
    projectId,
    ownerId: SteeringAuthorId.make(row.owner_id),
    rationale: TrimmedNonEmptyString.make(row.rationale),
    alternativesConsidered: [...alternativesConsidered],
    scopeKeys: [...scopeKeys],
    sourceThreadId: ThreadId.make(row.source_thread_id),
    intentRevision: FactoryIntentRevision.make(row.intent_revision),
    protectionLevel: row.protection_level,
    state: row.state,
    supersededBy: row.superseded_by !== null ? SteeringDecisionId.make(row.superseded_by) : null,
    conflictGroupKey:
      row.conflict_group_key !== null ? TrimmedNonEmptyString.make(row.conflict_group_key) : null,
    decidedAtMs: NonNegativeInt.make(row.decided_at_ms),
  };
});

const buildConflictPairs = (
  allVisibleMatched: ReadonlyArray<ScopedDecisionItem>,
  returnedDecisions: ReadonlyArray<ScopedDecisionItem>,
): ReadonlyArray<DecisionConflictPair> => {
  const includedGroupKeys = new Set<string>();
  for (const item of returnedDecisions) {
    if (item.conflictGroupKey !== null) {
      includedGroupKeys.add(item.conflictGroupKey);
    }
  }
  if (includedGroupKeys.size === 0) return [];

  const byConflictGroup = new Map<string, Array<ScopedDecisionItem>>();
  for (const item of allVisibleMatched) {
    if (item.conflictGroupKey !== null && includedGroupKeys.has(item.conflictGroupKey)) {
      const group = byConflictGroup.get(item.conflictGroupKey) ?? [];
      group.push(item);
      byConflictGroup.set(item.conflictGroupKey, group);
    }
  }

  const conflicts: Array<DecisionConflictPair> = [];
  for (const [groupKey, competingDecisions] of [...byConflictGroup.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (competingDecisions.length >= 2) {
      const scopeUnion = [
        ...new Set(competingDecisions.flatMap((decision) => decision.scopeKeys)),
      ].toSorted((a, b) => a.localeCompare(b));
      conflicts.push({
        conflictGroupKey: TrimmedNonEmptyString.make(groupKey),
        scopeSummary: scopeUnion.join(", "),
        competingDecisions,
      });
    }
  }
  return conflicts;
};

export const makeDecisionMemoryStore = Effect.fn("DecisionMemoryStore.make")(function* (
  options: DecisionMemoryStoreOptions = {},
): Effect.fn.Return<DecisionMemoryStoreService, never, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const constructedOrgRolePolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);
  const queryCache = new Map<string, CacheEntry>();
  const projectGeneration = new Map<ProjectId, number>();
  let globalGeneration = 0;
  const maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_MEMORY_CACHE_MAX_ENTRIES);
  const cacheTtlMs = Math.max(1, options.cacheTtlMs ?? DEFAULT_MEMORY_CACHE_TTL_MS);

  const currentTimeMs = (): Effect.Effect<number> =>
    options.now !== undefined ? Effect.sync(options.now) : Clock.currentTimeMillis;

  const bumpProjectGeneration = (projectId: ProjectId): void => {
    projectGeneration.set(projectId, (projectGeneration.get(projectId) ?? 0) + 1);
  };

  const invalidateCache = (decisionId?: SteeringDecisionId, projectId?: ProjectId): void => {
    if (decisionId === undefined && projectId === undefined) {
      globalGeneration += 1;
      queryCache.clear();
      return;
    }
    if (projectId !== undefined) {
      bumpProjectGeneration(projectId);
      for (const [key, entry] of queryCache.entries()) {
        if (
          entry.projectId === projectId ||
          (decisionId !== undefined && entry.decisionIds.has(decisionId))
        ) {
          queryCache.delete(key);
        }
      }
      return;
    }
    // `decisionId` given without `projectId`: bump global generation & clear entire cache.
    globalGeneration += 1;
    queryCache.clear();
  };

  const getCacheSize = (): number => queryCache.size;

  const resolveOrgRolePolicy = Effect.fn("DecisionMemoryStore.resolveOrgRolePolicy")(function* () {
    return Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedOrgRolePolicy,
    );
  });

  const appendAuditIfPresent = Effect.fn("DecisionMemoryStore.appendAuditIfPresent")(
    function* (input: {
      readonly actorId: SteeringAuthorId;
      readonly projectId: ProjectId;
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
    },
  );

  const readProjectState = Effect.fn("DecisionMemoryStore.readProjectState")(function* (
    projectId: ProjectId,
  ) {
    const [row] = yield* sql<{ readonly enabled: number; readonly revision: number }>`
      SELECT COALESCE((SELECT retrieval_enabled FROM factory_memory_project_settings WHERE project_id = ${projectId}), 1) AS enabled,
        COALESCE((SELECT revision FROM factory_memory_revisions WHERE project_id = ${projectId}), 0) AS revision
    `.pipe(Effect.mapError(mapStoreError("Read project memory state", projectId)));
    return { enabled: row?.enabled === 1, revision: row?.revision ?? 0 };
  });

  const checkArtifactRetention = Effect.fn("DecisionMemoryStore.checkArtifactRetention")(function* (
    projectId: ProjectId,
    artifactIdsJson: string,
    scopeKeysJson: string,
  ) {
    const [deleted] = yield* sql`
      SELECT 1 FROM factory_memory_purge_log
      WHERE entity_kind = 'artifact' AND (project_id IS NULL OR project_id = ${projectId})
        AND entity_id IN (SELECT value FROM json_each(${artifactIdsJson}) UNION ALL SELECT value FROM json_each(${scopeKeysJson}))
      LIMIT 1
    `;
    if (deleted)
      return yield* new FactoryMemoryError({
        reason: "invalid_input",
        projectId,
        message: "A purged artifact cannot be linked to decision memory.",
      });
  });

  const upsertDecisionInternal = Effect.fn("DecisionMemoryStore.upsertDecisionInternal")(function* (
    record: ScopedDecisionItem,
    artifactIdsOverride?: ReadonlyArray<ArtifactId>,
  ): Effect.fn.Return<ScopedDecisionItem, FactoryMemoryError> {
    const normalizedState: ScopedDecisionState =
      record.supersededBy !== null ? "superseded" : record.state;
    const normalizedRecord: ScopedDecisionItem = {
      ...record,
      state: normalizedState,
    };

    const indexedAtMs = yield* currentTimeMs();
    const alternativesJson = yield* encodeStringArrayJson(
      normalizedRecord.alternativesConsidered,
    ).pipe(Effect.mapError(mapStoreError("Encode decision alternatives", record.projectId)));
    const scopeKeysJson = yield* encodeStringArrayJson(normalizedRecord.scopeKeys).pipe(
      Effect.mapError(mapStoreError("Encode decision scope keys", record.projectId)),
    );

    const alternativesText = normalizedRecord.alternativesConsidered.join(" ");
    const scopeKeysText = normalizedRecord.scopeKeys.join(" ");
    const conflictText = normalizedRecord.conflictGroupKey ?? "";

    const persistedRecord = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // R2-S4-06: Refuse re-indexing any decision that has already been purged.
          const [purgedRow] = yield* sql<{ readonly purge_id: string }>`
            SELECT purge_id
            FROM factory_memory_purge_log
            WHERE entity_kind = 'decision'
              AND entity_id = ${normalizedRecord.decisionId}
              AND (purged_row_count > 0 OR project_id IS NULL OR project_id = ${record.projectId})
            LIMIT 1
          `;
          if (purgedRow !== undefined) {
            return yield* new FactoryMemoryError({
              reason: "invalid_input",
              projectId: normalizedRecord.projectId,
              message: `Decision ${normalizedRecord.decisionId} was previously purged and cannot be re-indexed.`,
            });
          }

          const [existingRow] = yield* sql<DecisionRow>`
            SELECT *
            FROM factory_memory_decisions
            WHERE decision_id = ${normalizedRecord.decisionId}
            LIMIT 1
          `;

          // S4-16: project_id is immutable on upsert; refuse cross-project re-homing.
          if (existingRow !== undefined && existingRow.project_id !== normalizedRecord.projectId) {
            return yield* new FactoryMemoryError({
              reason: "project_boundary_violation",
              projectId: normalizedRecord.projectId,
              message: "A decision cannot move between projects.",
            });
          }

          if (
            existingRow &&
            (existingRow.source_thread_id !== record.sourceThreadId ||
              existingRow.intent_revision > record.intentRevision)
          ) {
            return yield* new FactoryMemoryError({
              reason: "invalid_input",
              projectId: record.projectId,
              message: "A decision cannot change its source thread or move to an older revision.",
            });
          }
          if (existingRow?.state === "superseded" && normalizedState === "current") {
            return yield* rowToScopedDecision(existingRow);
          }
          if (existingRow === undefined) {
            const [invalidPredecessor] = yield* sql`SELECT 1 FROM factory_memory_decisions
              WHERE superseded_by = ${record.decisionId}
                AND (project_id <> ${record.projectId} OR intent_revision > ${record.intentRevision})
              LIMIT 1`;
            if (invalidPredecessor)
              return yield* new FactoryMemoryError({
                reason: "invalid_input",
                projectId: record.projectId,
                message: "The replacement does not match its predecessor's project and revision.",
              });
          }
          if (record.supersededBy !== null) {
            // Steering can retire the original before the successor has a receipt.
            const [replacement] = yield* sql<DecisionRow>`SELECT * FROM factory_memory_decisions
              WHERE decision_id = ${record.supersededBy}`;
            if (
              record.supersededBy === record.decisionId ||
              (existingRow?.superseded_by && existingRow.superseded_by !== record.supersededBy) ||
              (replacement &&
                (replacement.project_id !== record.projectId ||
                  replacement.intent_revision < record.intentRevision ||
                  replacement.state !== "current"))
            ) {
              return yield* new FactoryMemoryError({
                reason: "invalid_input",
                projectId: record.projectId,
                message:
                  "The replacement must be a current decision in this project at the same or a later revision.",
              });
            }
          }

          let artifactIdsJson: string;
          if (artifactIdsOverride !== undefined) {
            const uniqueArtifactIds = [...new Set(artifactIdsOverride)].toSorted((a, b) =>
              a.localeCompare(b),
            );
            artifactIdsJson = yield* encodeStringArrayJson(uniqueArtifactIds).pipe(
              Effect.mapError(mapStoreError("Encode decision artifact IDs", record.projectId)),
            );
          } else {
            artifactIdsJson = existingRow?.artifact_ids_json ?? "[]";
          }

          yield* checkArtifactRetention(record.projectId, artifactIdsJson, scopeKeysJson);
          yield* sql`
            INSERT INTO factory_memory_decisions (
              decision_id,
              project_id,
              owner_id,
              rationale,
              alternatives_json,
              scope_keys_json,
              source_thread_id,
              intent_revision,
              protection_level,
              state,
              superseded_by,
              conflict_group_key,
              artifact_ids_json,
              decided_at_ms,
              indexed_at_ms
            ) VALUES (
              ${normalizedRecord.decisionId},
              ${normalizedRecord.projectId},
              ${normalizedRecord.ownerId},
              ${normalizedRecord.rationale},
              ${alternativesJson},
              ${scopeKeysJson},
              ${normalizedRecord.sourceThreadId},
              ${normalizedRecord.intentRevision},
              ${normalizedRecord.protectionLevel},
              ${normalizedRecord.state},
              ${normalizedRecord.supersededBy},
              ${normalizedRecord.conflictGroupKey},
              ${artifactIdsJson},
              ${normalizedRecord.decidedAtMs},
              ${indexedAtMs}
            )
            ON CONFLICT (decision_id) DO UPDATE SET
              owner_id = excluded.owner_id,
              rationale = excluded.rationale,
              alternatives_json = excluded.alternatives_json,
              scope_keys_json = excluded.scope_keys_json,
              source_thread_id = excluded.source_thread_id,
              intent_revision = excluded.intent_revision,
              -- R2-S4-21: Preserve admin-configured protection_level on re-index conflict.
              protection_level = factory_memory_decisions.protection_level,
              superseded_by = COALESCE(
                factory_memory_decisions.superseded_by,
                excluded.superseded_by
              ),
              state = CASE
                WHEN factory_memory_decisions.state = 'superseded'
                  OR factory_memory_decisions.superseded_by IS NOT NULL
                  OR excluded.superseded_by IS NOT NULL
                  THEN 'superseded'
                ELSE excluded.state
              END,
              conflict_group_key = excluded.conflict_group_key,
              artifact_ids_json = excluded.artifact_ids_json,
              decided_at_ms = excluded.decided_at_ms,
              indexed_at_ms = excluded.indexed_at_ms
          `;

          // Normalize FTS5 row with clean space-joined alternatives & scope keys.
          yield* sql`
            DELETE FROM factory_memory_fts
            WHERE decision_id = ${normalizedRecord.decisionId}
          `;
          yield* sql`
            INSERT INTO factory_memory_fts (
              decision_id,
              project_id,
              rationale,
              alternatives_text,
              scope_keys_text,
              conflict_group_key
            ) VALUES (
              ${normalizedRecord.decisionId},
              ${normalizedRecord.projectId},
              ${normalizedRecord.rationale},
              ${alternativesText},
              ${scopeKeysText},
              ${conflictText}
            )
          `;

          const effectiveProtectionLevel: MemoryProtectionLevel =
            existingRow !== undefined
              ? existingRow.protection_level
              : normalizedRecord.protectionLevel;
          const effectiveSupersededBy =
            existingRow?.superseded_by !== null && existingRow?.superseded_by !== undefined
              ? SteeringDecisionId.make(existingRow.superseded_by)
              : normalizedRecord.supersededBy;
          const effectiveState: ScopedDecisionState =
            existingRow?.state === "superseded" || effectiveSupersededBy !== null
              ? "superseded"
              : normalizedRecord.state;

          return {
            ...normalizedRecord,
            protectionLevel: effectiveProtectionLevel,
            state: effectiveState,
            supersededBy: effectiveSupersededBy,
          } satisfies ScopedDecisionItem;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Index decision in memory store", record.projectId)));

    invalidateCache(persistedRecord.decisionId, persistedRecord.projectId);
    return persistedRecord;
  });

  const indexDecision: DecisionRetrievalPort["Service"]["indexDecision"] = Effect.fn(
    "DecisionMemoryStore.indexDecision",
  )(function* (record) {
    return yield* upsertDecisionInternal(record);
  });

  const indexDecisionWithArtifacts: DecisionMemoryStoreService["indexDecisionWithArtifacts"] =
    Effect.fn("DecisionMemoryStore.indexDecisionWithArtifacts")(function* (record, artifactIds) {
      return yield* upsertDecisionInternal(record, artifactIds);
    });

  const linkArtifactToDecision: DecisionMemoryStoreService["linkArtifactToDecision"] = Effect.fn(
    "DecisionMemoryStore.linkArtifactToDecision",
  )(function* (projectId, decisionId, artifactId) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{ readonly artifact_ids_json: string }>`
            SELECT artifact_ids_json
            FROM factory_memory_decisions
            WHERE decision_id = ${decisionId} AND project_id = ${projectId}
            LIMIT 1
          `;
          if (row === undefined) {
            return yield* new FactoryMemoryError({
              reason: "not_found",
              projectId,
              message: `Decision ${decisionId} not found in project ${projectId}.`,
            });
          }
          const existing = yield* decodeStringArrayJson(row.artifact_ids_json).pipe(
            Effect.mapError(mapStoreError("Decode decision artifact IDs", projectId)),
          );
          const next = [...new Set([...existing, artifactId])].toSorted((a, b) =>
            a.localeCompare(b),
          );
          const nextJson = yield* encodeStringArrayJson(next).pipe(
            Effect.mapError(mapStoreError("Encode decision artifact IDs", projectId)),
          );
          yield* checkArtifactRetention(projectId, nextJson, "[]");
          yield* sql`
            UPDATE factory_memory_decisions
            SET artifact_ids_json = ${nextJson}
            WHERE decision_id = ${decisionId} AND project_id = ${projectId}
          `;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Link artifact to decision", projectId)));

    invalidateCache(decisionId, projectId);
  });

  const markSuperseded: DecisionMemoryStoreService["markSuperseded"] = Effect.fn(
    "DecisionMemoryStore.markSuperseded",
  )(function* (projectId, decisionId, supersededBy) {
    const [existing] = yield* sql<DecisionRow>`
      SELECT
        decision_id, project_id, owner_id, rationale, alternatives_json, scope_keys_json,
        source_thread_id, intent_revision, protection_level, state, superseded_by,
        conflict_group_key, artifact_ids_json, decided_at_ms, indexed_at_ms
      FROM factory_memory_decisions
      WHERE decision_id = ${decisionId} AND project_id = ${projectId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Load decision for supersession", projectId)));

    if (existing === undefined) {
      return yield* new FactoryMemoryError({
        reason: "not_found",
        projectId,
        message: `Decision ${decisionId} not found in project ${projectId}.`,
      });
    }

    const item = yield* rowToScopedDecision(existing);
    return yield* upsertDecisionInternal({
      ...item,
      state: "superseded",
      supersededBy,
    });
  });

  const setProjectEnabled: DecisionRetrievalPort["Service"]["setProjectEnabled"] = Effect.fn(
    "DecisionMemoryStore.setProjectEnabled",
  )(function* (projectId, enabled, actorId) {
    const orgRolePolicyOpt = yield* resolveOrgRolePolicy();
    if (Option.isSome(orgRolePolicyOpt)) {
      // R2-S4-14: Require explicit actorId when OrgRolePolicyPort is mounted.
      if (actorId === undefined || actorId.trim().length === 0) {
        return yield* new FactoryMemoryError({
          reason: "not_permitted",
          projectId,
          message: `Explicit actorId is required to change memory retrieval settings for project ${projectId}.`,
        });
      }
      const auth = yield* orgRolePolicyOpt.value
        .authorize({ actorId, projectId, action: "read_request" })
        .pipe(Effect.mapError(mapStoreError("Authorize project memory toggle", projectId)));
      if (!auth.allowed || !canAccessRestrictedMemory(auth.matchedRoles)) {
        return yield* new FactoryMemoryError({
          reason: "not_permitted",
          projectId,
          message: `Actor ${actorId} lacks permission to change memory retrieval settings for project ${projectId}.`,
        });
      }
    }

    const updatedAtMs = yield* currentTimeMs();
    const enabledInt = enabled ? 1 : 0;
    const updatedBy = actorId ?? null;

    yield* sql`
      INSERT INTO factory_memory_project_settings (
        project_id, retrieval_enabled, updated_by, updated_at_ms
      ) VALUES (
        ${projectId}, ${enabledInt}, ${updatedBy}, ${updatedAtMs}
      )
      ON CONFLICT (project_id) DO UPDATE SET
        retrieval_enabled = excluded.retrieval_enabled,
        updated_by = excluded.updated_by,
        updated_at_ms = excluded.updated_at_ms
    `.pipe(Effect.mapError(mapStoreError("Update project memory retrieval setting", projectId)));

    yield* appendAuditIfPresent({
      actorId: actorId ?? SteeringAuthorId.make("system:memory-toggle"),
      projectId,
      entityId: projectId,
      summary: `${enabled ? "Enabled" : "Disabled"} decision memory retrieval for project ${projectId}`,
      payloadText: `memory_retrieval_toggle|${projectId}|${enabled ? "enabled" : "disabled"}|${actorId ?? "system"}|${updatedAtMs}`,
      createdAtMs: updatedAtMs,
    });

    invalidateCache(undefined, projectId);
    return {
      projectId,
      enabled,
      updatedAtMs,
    } satisfies SetProjectMemoryEnabledResult;
  });

  const setProtection: DecisionRetrievalPort["Service"]["setProtection"] = Effect.fn(
    "DecisionMemoryStore.setProtection",
  )(function* (input: SetDecisionProtectionInput) {
    const orgRolePolicyOpt = yield* resolveOrgRolePolicy();
    if (Option.isSome(orgRolePolicyOpt)) {
      const auth = yield* orgRolePolicyOpt.value
        .authorize({
          actorId: input.actorId,
          projectId: input.projectId,
          action: "read_request",
        })
        .pipe(Effect.mapError(mapStoreError("Authorize protection level change", input.projectId)));
      if (!auth.allowed || !canAccessRestrictedMemory(auth.matchedRoles)) {
        return yield* new FactoryMemoryError({
          reason: "not_permitted",
          projectId: input.projectId,
          message: `Actor ${input.actorId} lacks permission to change memory protection on project ${input.projectId}.`,
        });
      }
    } else if (!canAccessRestrictedMemory(input.actorRoles)) {
      return yield* new FactoryMemoryError({
        reason: "not_permitted",
        projectId: input.projectId,
        message: `Actor ${input.actorId} lacks owner, operator, or workflow_admin role to change memory protection.`,
      });
    }

    const [existing] = yield* sql<DecisionRow>`
      SELECT
        decision_id, project_id, owner_id, rationale, alternatives_json, scope_keys_json,
        source_thread_id, intent_revision, protection_level, state, superseded_by,
        conflict_group_key, artifact_ids_json, decided_at_ms, indexed_at_ms
      FROM factory_memory_decisions
      WHERE decision_id = ${input.decisionId} AND project_id = ${input.projectId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Load decision for protection update", input.projectId)));

    if (existing === undefined) {
      return yield* new FactoryMemoryError({
        reason: "not_found",
        projectId: input.projectId,
        message: `Decision ${input.decisionId} not found in project ${input.projectId}.`,
      });
    }

    yield* sql`
      UPDATE factory_memory_decisions
      SET protection_level = ${input.level}
      WHERE decision_id = ${input.decisionId} AND project_id = ${input.projectId}
    `.pipe(Effect.mapError(mapStoreError("Update decision protection level", input.projectId)));

    const updatedAtMs = yield* currentTimeMs();
    yield* appendAuditIfPresent({
      actorId: input.actorId,
      projectId: input.projectId,
      entityId: input.decisionId,
      summary: `Changed decision ${input.decisionId} memory protection from ${existing.protection_level} to ${input.level}`,
      payloadText: `memory_protection_change|${input.projectId}|${input.decisionId}|${existing.protection_level}|${input.level}|${input.actorId}|${updatedAtMs}`,
      createdAtMs: updatedAtMs,
    });

    invalidateCache(input.decisionId, input.projectId);
    const updated = yield* rowToScopedDecision({
      ...existing,
      protection_level: input.level,
    });
    return updated;
  });

  const getDecision: DecisionRetrievalPort["Service"]["getDecision"] = Effect.fn(
    "DecisionMemoryStore.getDecision",
  )(function* (projectId, decisionId) {
    const [row] = yield* sql<DecisionRow>`
      SELECT
        decision_id, project_id, owner_id, rationale, alternatives_json, scope_keys_json,
        source_thread_id, intent_revision, protection_level, state, superseded_by,
        conflict_group_key, artifact_ids_json, decided_at_ms, indexed_at_ms
      FROM factory_memory_decisions
      WHERE decision_id = ${decisionId} AND project_id = ${projectId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Get decision from memory store", projectId)));

    if (row === undefined) return Option.none();
    return Option.some(yield* rowToScopedDecision(row));
  });

  const retrieveForContext: DecisionRetrievalPort["Service"]["retrieveForContext"] = Effect.fn(
    "DecisionMemoryStore.retrieveForContext",
  )(function* (input: RetrieveDecisionContextInput) {
    // Consult optional OrgRolePolicyPort so outsiders with no project role get 0 decisions and
    // restricted memory is strictly gated on server-verified project roles.
    let allowRestricted: boolean;
    const orgRolePolicyOpt = yield* resolveOrgRolePolicy();
    if (Option.isSome(orgRolePolicyOpt)) {
      const auth = yield* orgRolePolicyOpt.value
        .authorize({
          actorId: input.actorId,
          projectId: input.projectId,
          action: "read_request",
        })
        .pipe(Effect.mapError(mapStoreError("Authorize decision memory read", input.projectId)));
      if (!auth.allowed) {
        return {
          projectId: input.projectId,
          currentDecisions: [],
          conflicts: [],
          retrievalEnabled: true,
        } satisfies DecisionRetrievalResult;
      }
      allowRestricted = canAccessRestrictedMemory(auth.matchedRoles);
    } else {
      allowRestricted = canAccessRestrictedMemory(input.actorRoles);
    }

    const normalizedScopeKeys =
      input.scopeKeys !== undefined && input.scopeKeys.length > 0
        ? [...new Set(input.scopeKeys)].toSorted((a, b) => a.localeCompare(b))
        : [];
    const trimmedQuery = input.query !== undefined ? input.query.trim() : "";

    // S4-15: Snapshot generation counters BEFORE SQL read & use collision-free JSON tuple key.
    const startGlobalGen = globalGeneration;
    const startProjectGen = projectGeneration.get(input.projectId) ?? 0;
    const nowMs = yield* currentTimeMs();

    const cacheKey = encodeCacheKeyTuple([
      input.projectId,
      input.actorId,
      allowRestricted ? 1 : 0,
      trimmedQuery,
      normalizedScopeKeys,
      input.limit ?? null,
    ]);
    const snapshot = yield* readProjectState(input.projectId);
    if (!snapshot.enabled) {
      return {
        projectId: input.projectId,
        currentDecisions: [],
        conflicts: [],
        retrievalEnabled: false,
      } satisfies DecisionRetrievalResult;
    }

    const cached = queryCache.get(cacheKey);
    if (cached !== undefined) {
      if (cached.revision === snapshot.revision && nowMs - cached.cachedAtMs < cacheTtlMs) {
        // Refresh LRU recency.
        queryCache.delete(cacheKey);
        queryCache.set(cacheKey, cached);
        return cached.result;
      }
      queryCache.delete(cacheKey);
    }

    let rows: ReadonlyArray<DecisionRow>;
    if (trimmedQuery.length > 0) {
      const safeMatch = buildSafeFts5MatchQuery(trimmedQuery);
      if (safeMatch === null) {
        rows = [];
      } else if (allowRestricted) {
        rows = yield* sql<DecisionRow>`
          SELECT
            d.decision_id, d.project_id, d.owner_id, d.rationale, d.alternatives_json,
            d.scope_keys_json, d.source_thread_id, d.intent_revision, d.protection_level,
            d.state, d.superseded_by, d.conflict_group_key, d.artifact_ids_json,
            d.decided_at_ms, d.indexed_at_ms
          FROM factory_memory_decisions d
          INNER JOIN factory_memory_fts f
            ON f.decision_id = d.decision_id
           AND f.project_id = d.project_id
          WHERE d.project_id = ${input.projectId}
            AND d.state = 'current'
            AND d.superseded_by IS NULL
            AND factory_memory_fts MATCH ${safeMatch}
          ORDER BY f.rank ASC, d.decided_at_ms ASC, d.decision_id ASC
        `.pipe(Effect.mapError(mapStoreError("FTS5 decision retrieval", input.projectId)));
      } else {
        rows = yield* sql<DecisionRow>`
          SELECT
            d.decision_id, d.project_id, d.owner_id, d.rationale, d.alternatives_json,
            d.scope_keys_json, d.source_thread_id, d.intent_revision, d.protection_level,
            d.state, d.superseded_by, d.conflict_group_key, d.artifact_ids_json,
            d.decided_at_ms, d.indexed_at_ms
          FROM factory_memory_decisions d
          INNER JOIN factory_memory_fts f
            ON f.decision_id = d.decision_id
           AND f.project_id = d.project_id
          WHERE d.project_id = ${input.projectId}
            AND d.state = 'current'
            AND d.superseded_by IS NULL
            AND d.protection_level = 'project_standard'
            AND factory_memory_fts MATCH ${safeMatch}
          ORDER BY f.rank ASC, d.decided_at_ms ASC, d.decision_id ASC
        `.pipe(
          Effect.mapError(mapStoreError("FTS5 standard-only decision retrieval", input.projectId)),
        );
      }
    } else if (allowRestricted) {
      rows = yield* sql<DecisionRow>`
        SELECT
          decision_id, project_id, owner_id, rationale, alternatives_json, scope_keys_json,
          source_thread_id, intent_revision, protection_level, state, superseded_by,
          conflict_group_key, artifact_ids_json, decided_at_ms, indexed_at_ms
        FROM factory_memory_decisions
        WHERE project_id = ${input.projectId}
          AND state = 'current'
          AND superseded_by IS NULL
        ORDER BY decided_at_ms ASC, decision_id ASC
      `.pipe(Effect.mapError(mapStoreError("Scoped decision retrieval", input.projectId)));
    } else {
      rows = yield* sql<DecisionRow>`
        SELECT
          decision_id, project_id, owner_id, rationale, alternatives_json, scope_keys_json,
          source_thread_id, intent_revision, protection_level, state, superseded_by,
          conflict_group_key, artifact_ids_json, decided_at_ms, indexed_at_ms
        FROM factory_memory_decisions
        WHERE project_id = ${input.projectId}
          AND state = 'current'
          AND superseded_by IS NULL
          AND protection_level = 'project_standard'
        ORDER BY decided_at_ms ASC, decision_id ASC
      `.pipe(
        Effect.mapError(mapStoreError("Scoped standard-only decision retrieval", input.projectId)),
      );
    }

    const scopeFilter = normalizedScopeKeys.length > 0 ? new Set(normalizedScopeKeys) : undefined;
    const matched: Array<ScopedDecisionItem> = [];
    for (const row of rows) {
      const item = yield* rowToScopedDecision(row);
      if (scopeFilter !== undefined && !item.scopeKeys.some((key) => scopeFilter.has(key))) {
        continue;
      }
      matched.push(item);
    }

    const limited = input.limit !== undefined ? matched.slice(0, input.limit) : matched;
    // A text hit on one side of a conflict must not imply that it was settled.
    let competitors = matched;
    const groups = [
      ...new Set(
        limited.flatMap((item) => (item.conflictGroupKey === null ? [] : [item.conflictGroupKey])),
      ),
    ];
    if (trimmedQuery && groups.length > 0) {
      const keys = yield* encodeStringArrayJson(groups).pipe(
        Effect.mapError(mapStoreError("Encode conflict groups", input.projectId)),
      );
      const related = yield* sql<DecisionRow>`
        SELECT * FROM factory_memory_decisions
        WHERE project_id = ${input.projectId} AND state = 'current' AND superseded_by IS NULL
          AND (${allowRestricted ? 1 : 0} = 1 OR protection_level = 'project_standard')
          AND conflict_group_key IN (SELECT value FROM json_each(${keys}))
        ORDER BY decided_at_ms ASC, decision_id ASC
      `.pipe(Effect.mapError(mapStoreError("Read competing decisions", input.projectId)));
      competitors = [];
      for (const row of related) {
        const item = yield* rowToScopedDecision(row);
        if (!scopeFilter || item.scopeKeys.some((key) => scopeFilter.has(key)))
          competitors.push(item);
      }
    }
    const conflicts = buildConflictPairs(competitors, limited);

    const result: DecisionRetrievalResult = {
      projectId: input.projectId,
      currentDecisions: limited,
      conflicts,
      retrievalEnabled: true,
    };

    if (options.onBeforeCacheSet !== undefined) {
      yield* options.onBeforeCacheSet();
    }

    if (Option.isSome(orgRolePolicyOpt)) {
      const current = yield* orgRolePolicyOpt.value
        .authorize({
          actorId: input.actorId,
          projectId: input.projectId,
          action: "read_request",
        })
        .pipe(Effect.mapError(mapStoreError("Recheck decision memory access", input.projectId)));
      if (
        !current.allowed ||
        (allowRestricted && !canAccessRestrictedMemory(current.matchedRoles))
      ) {
        return yield* new FactoryMemoryError({
          reason: "not_permitted",
          projectId: input.projectId,
          message: "Project access changed. Refresh to check your current permissions.",
        });
      }
    }
    const cachedAtMs = yield* currentTimeMs();
    const latest = yield* readProjectState(input.projectId);
    if (
      !latest.enabled ||
      latest.revision !== snapshot.revision ||
      globalGeneration !== startGlobalGen ||
      (projectGeneration.get(input.projectId) ?? 0) !== startProjectGen
    ) {
      return yield* new FactoryMemoryError({
        reason: "store",
        projectId: input.projectId,
        message: "Decision memory changed during retrieval. Refresh to see current decisions.",
      });
    }
    const cachedDecisionIds = new Set<SteeringDecisionId>([
      ...limited.map((item) => item.decisionId),
      ...conflicts.flatMap((pair) => pair.competingDecisions.map((item) => item.decisionId)),
    ]);
    if (queryCache.has(cacheKey)) {
      queryCache.delete(cacheKey);
    }
    while (queryCache.size >= maxCacheEntries) {
      const oldestKey = queryCache.keys().next().value;
      if (oldestKey === undefined) break;
      queryCache.delete(oldestKey);
    }
    queryCache.set(cacheKey, {
      projectId: input.projectId,
      decisionIds: cachedDecisionIds,
      revision: snapshot.revision,
      cachedAtMs,
      result,
    });

    return result;
  });

  return DecisionMemoryStore.of({
    retrieveForContext,
    indexDecision,
    setProjectEnabled,
    setProtection,
    getDecision,
    indexDecisionWithArtifacts,
    linkArtifactToDecision,
    markSuperseded,
    invalidateCache,
    getCacheSize,
  });
});

export const layerWith = (
  options?: DecisionMemoryStoreOptions,
): Layer.Layer<DecisionMemoryStore | DecisionRetrievalPort, never, SqlClient.SqlClient> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const store = yield* makeDecisionMemoryStore(options);
      const port = DecisionRetrievalPort.of({
        retrieveForContext: store.retrieveForContext,
        indexDecision: store.indexDecision,
        setProjectEnabled: store.setProjectEnabled,
        setProtection: store.setProtection,
        getDecision: store.getDecision,
      });
      return Context.make(DecisionMemoryStore, store).pipe(
        Context.add(DecisionRetrievalPort, port),
      );
    }),
  );

export const layer: Layer.Layer<
  DecisionMemoryStore | DecisionRetrievalPort,
  never,
  SqlClient.SqlClient
> = layerWith();
