import {
  FactoryAuthoringError,
  ProjectId,
  type PublishedWorkflowRecord,
  type Sha256Hex,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  WorkflowDefId,
  type WorkflowDefinitionSummary,
  WorkflowDefinitionV1,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { WorkflowDefinitionStorePort } from "../../d/ports/WorkflowDefinitionStorePort.ts";
import { computeStructuralDiff, DraftStore } from "../drafts/DraftStore.ts";
import {
  canonicalDefinitionSha256,
  canonicalSerialize,
  canonicalSerializeJson,
} from "./CanonicalSerializer.ts";

const isAuthoringError = Schema.is(FactoryAuthoringError);
const decodeWorkflowDefinitionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WorkflowDefinitionV1),
);
const encodeStringArrayJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

export interface PointerAuditEntry {
  readonly auditId: number;
  readonly projectId: ProjectId;
  readonly workflowId: WorkflowDefId;
  readonly eventKind: "publish" | "rollback";
  readonly fromVersion: number | null;
  readonly toVersion: number;
  readonly reason: string;
  readonly actorId: SteeringAuthorId;
  readonly recordedAtMs: number;
}

export interface WorkflowDefinitionStoreOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

interface DefinitionJoinRow {
  readonly project_id: string;
  readonly workflow_id: string;
  readonly version: number;
  readonly name: string | null;
  readonly canonical_json: string;
  readonly canonical_sha256: string;
  readonly published_by: string;
  readonly published_at_ms: number;
  readonly active_version: number | null;
}

interface DraftRow {
  readonly draft_id: string;
  readonly workflow_id: string;
  readonly base_version: number;
  readonly draft_revision: number;
  readonly definition_json: string;
}

interface PointerAuditRow {
  readonly audit_id: number;
  readonly project_id: string;
  readonly workflow_id: string;
  readonly event_kind: "publish" | "rollback";
  readonly from_version: number | null;
  readonly to_version: number;
  readonly reason: string;
  readonly actor_id: string;
  readonly recorded_at_ms: number;
}

const isImmutableUniqueConstraint = (cause: unknown): boolean => {
  const text = String(cause);
  return (
    text.includes("UNIQUE constraint failed") || text.includes("PRIMARY KEY constraint failed")
  );
};

const mapStoreError =
  (operation: string) =>
  (cause: unknown): FactoryAuthoringError => {
    if (isAuthoringError(cause)) return cause;
    if (isImmutableUniqueConstraint(cause)) {
      return new FactoryAuthoringError({
        reason: "immutable_version",
        message: `${operation} conflicted with an existing immutable workflow version.`,
      });
    }
    return new FactoryAuthoringError({
      reason: "store",
      message: `${operation} failed: ${String(cause)}`,
    });
  };

/**
 * D-1 / D-7 / D-9 SQLite-backed workflow definition store.
 * Published rows in `factory_workflow_definitions` are strictly immutable (append-only; UPDATE &
 * DELETE blocked by SQLite triggers). Publishing v2 or rolling back to v1 updates only the active
 * pointer and appends an audit entry so in-flight v1 runs finish untouched.
 */
export class WorkflowDefinitionStore extends Context.Service<
  WorkflowDefinitionStore,
  WorkflowDefinitionStorePort["Service"] & {
    readonly listPointerAudit: (
      projectId: ProjectId,
      workflowId: WorkflowDefId,
    ) => Effect.Effect<ReadonlyArray<PointerAuditEntry>, FactoryAuthoringError>;
  }
>()("t3/factory/authoring/registry/WorkflowDefinitionStore") {}

const make = Effect.fn("WorkflowDefinitionStore.make")(function* (
  options: WorkflowDefinitionStoreOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const draftStore = yield* DraftStore;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const decodeDefinitionRow = Effect.fn("WorkflowDefinitionStore.decodeDefinitionRow")(function* (
    row: DefinitionJoinRow,
  ) {
    const definition = yield* decodeWorkflowDefinitionJson(row.canonical_json).pipe(
      Effect.mapError(
        (cause) =>
          new FactoryAuthoringError({
            reason: "store",
            message: `Corrupt published workflow JSON for ${row.workflow_id}@${row.version}: ${String(cause)}`,
          }),
      ),
    );
    const record: PublishedWorkflowRecord = {
      definition,
      canonicalSha256: row.canonical_sha256 as Sha256Hex,
      publishedBy: SteeringAuthorId.make(row.published_by),
      publishedAtMs: row.published_at_ms,
      isActive: row.active_version === row.version,
    };
    return record;
  });

  const getPublished: WorkflowDefinitionStorePort["Service"]["getPublished"] = Effect.fn(
    "WorkflowDefinitionStore.getPublished",
  )(function* (projectId, workflowId) {
    const rows = yield* sql<DefinitionJoinRow>`
      SELECT
        d.project_id,
        d.workflow_id,
        d.version,
        d.name,
        d.canonical_json,
        d.canonical_sha256,
        d.published_by,
        d.published_at_ms,
        p.active_version
      FROM factory_workflow_published_pointers p
      INNER JOIN factory_workflow_definitions d
        ON d.project_id = p.project_id
       AND d.workflow_id = p.workflow_id
       AND d.version = p.active_version
      WHERE p.project_id = ${projectId} AND p.workflow_id = ${workflowId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Get published workflow")));

    if (rows[0] === undefined) return Option.none();
    return Option.some(yield* decodeDefinitionRow(rows[0]));
  });

  const getVersion: WorkflowDefinitionStorePort["Service"]["getVersion"] = Effect.fn(
    "WorkflowDefinitionStore.getVersion",
  )(function* (projectId, workflowId, version) {
    const rows = yield* sql<DefinitionJoinRow>`
      SELECT
        d.project_id,
        d.workflow_id,
        d.version,
        d.name,
        d.canonical_json,
        d.canonical_sha256,
        d.published_by,
        d.published_at_ms,
        p.active_version
      FROM factory_workflow_definitions d
      LEFT JOIN factory_workflow_published_pointers p
        ON p.project_id = d.project_id
       AND p.workflow_id = d.workflow_id
      WHERE d.project_id = ${projectId}
        AND d.workflow_id = ${workflowId}
        AND d.version = ${version}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Get workflow version")));

    if (rows[0] === undefined) return Option.none();
    return Option.some(yield* decodeDefinitionRow(rows[0]));
  });

  const listVersions: WorkflowDefinitionStorePort["Service"]["listVersions"] = Effect.fn(
    "WorkflowDefinitionStore.listVersions",
  )(function* (projectId, workflowId) {
    const rows =
      workflowId === undefined
        ? yield* sql<DefinitionJoinRow>`
            SELECT
              d.project_id,
              d.workflow_id,
              d.version,
              d.name,
              d.canonical_json,
              d.canonical_sha256,
              d.published_by,
              d.published_at_ms,
              p.active_version
            FROM factory_workflow_definitions d
            LEFT JOIN factory_workflow_published_pointers p
              ON p.project_id = d.project_id
             AND p.workflow_id = d.workflow_id
            WHERE d.project_id = ${projectId}
            ORDER BY d.workflow_id ASC, d.version ASC
          `.pipe(Effect.mapError(mapStoreError("List workflow versions")))
        : yield* sql<DefinitionJoinRow>`
            SELECT
              d.project_id,
              d.workflow_id,
              d.version,
              d.name,
              d.canonical_json,
              d.canonical_sha256,
              d.published_by,
              d.published_at_ms,
              p.active_version
            FROM factory_workflow_definitions d
            LEFT JOIN factory_workflow_published_pointers p
              ON p.project_id = d.project_id
             AND p.workflow_id = d.workflow_id
            WHERE d.project_id = ${projectId} AND d.workflow_id = ${workflowId}
            ORDER BY d.version ASC
          `.pipe(Effect.mapError(mapStoreError("List workflow versions")));

    return yield* Effect.forEach(rows, decodeDefinitionRow);
  });

  const listDefinitions: WorkflowDefinitionStorePort["Service"]["listDefinitions"] = Effect.fn(
    "WorkflowDefinitionStore.listDefinitions",
  )(function* (projectId) {
    const rows = yield* sql<{
      readonly workflow_id: string;
      readonly version: number;
      readonly name: string | null;
      readonly canonical_sha256: string;
      readonly published_at_ms: number;
      readonly active_version: number | null;
    }>`
      SELECT
        d.workflow_id,
        d.version,
        d.name,
        d.canonical_sha256,
        d.published_at_ms,
        p.active_version
      FROM factory_workflow_definitions d
      LEFT JOIN factory_workflow_published_pointers p
        ON p.project_id = d.project_id
       AND p.workflow_id = d.workflow_id
      WHERE d.project_id = ${projectId}
      ORDER BY d.workflow_id ASC, d.version ASC
    `.pipe(Effect.mapError(mapStoreError("List workflow definitions")));

    const grouped = new Map<
      string,
      {
        latestVersion: number;
        latestName: string | null;
        latestSha: Sha256Hex;
        latestUpdatedAtMs: number;
        activeVersion: number | null;
        activeName: string | null;
        activeSha: Sha256Hex | null;
      }
    >();

    for (const row of rows) {
      const sha = row.canonical_sha256 as Sha256Hex;
      const existing = grouped.get(row.workflow_id);
      if (existing === undefined) {
        grouped.set(row.workflow_id, {
          latestVersion: row.version,
          latestName: row.name,
          latestSha: sha,
          latestUpdatedAtMs: row.published_at_ms,
          activeVersion: row.active_version,
          activeName: row.active_version === row.version ? row.name : null,
          activeSha: row.active_version === row.version ? sha : null,
        });
      } else {
        if (row.version >= existing.latestVersion) {
          existing.latestVersion = row.version;
          existing.latestName = row.name;
          existing.latestSha = sha;
          existing.latestUpdatedAtMs = row.published_at_ms;
        }
        if (row.active_version === row.version) {
          existing.activeVersion = row.active_version;
          existing.activeName = row.name;
          existing.activeSha = sha;
        }
      }
    }

    const summaries: Array<WorkflowDefinitionSummary> = [];
    for (const [workflowId, info] of grouped.entries()) {
      const chosenName = info.activeName ?? info.latestName;
      summaries.push({
        workflowId: WorkflowDefId.make(workflowId),
        projectId,
        name: chosenName !== null ? TrimmedNonEmptyString.make(chosenName) : null,
        activeVersion: info.activeVersion,
        latestVersion: info.latestVersion,
        canonicalSha256: info.activeSha ?? info.latestSha,
        updatedAtMs: info.latestUpdatedAtMs,
      });
    }
    summaries.sort((a, b) => a.workflowId.localeCompare(b.workflowId));
    return summaries;
  });

  const publishDraft: WorkflowDefinitionStorePort["Service"]["publishDraft"] = Effect.fn(
    "WorkflowDefinitionStore.publishDraft",
  )(function* (input) {
    const nowMs = yield* currentTimeMs(input.nowMs);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const draftRows = yield* sql<DraftRow>`
            SELECT draft_id, workflow_id, base_version, draft_revision, definition_json
            FROM factory_workflow_drafts
            WHERE project_id = ${input.projectId} AND draft_id = ${input.draftId}
            LIMIT 1
          `;
          const draftRow = draftRows[0];
          if (draftRow === undefined) {
            return yield* new FactoryAuthoringError({
              reason: "not_found",
              message: `Draft ${input.draftId} not found in project ${input.projectId}.`,
            });
          }

          const draftDef = yield* decodeWorkflowDefinitionJson(draftRow.definition_json).pipe(
            Effect.mapError(
              (cause) =>
                new FactoryAuthoringError({
                  reason: "store",
                  message: `Corrupt workflow draft JSON for ${input.draftId}: ${String(cause)}`,
                }),
            ),
          );
          const workflowId = WorkflowDefId.make(draftRow.workflow_id);

          const latestRows = yield* sql<{
            readonly version: number;
            readonly canonical_json: string;
          }>`
            SELECT version, canonical_json
            FROM factory_workflow_definitions
            WHERE project_id = ${input.projectId} AND workflow_id = ${workflowId}
            ORDER BY version DESC
            LIMIT 1
          `;
          const currentLatestVersion = latestRows[0]?.version ?? 0;

          // S3-08: Reject publish if draft changed between validation and commit transaction (TOCTOU guard).
          if (
            input.expectedDraftRevision !== undefined &&
            draftRow.draft_revision !== input.expectedDraftRevision
          ) {
            return yield* new FactoryAuthoringError({
              reason: "draft_conflict",
              message: `Cannot publish draft ${input.draftId}: draft revision changed from validated revision ${input.expectedDraftRevision} to ${draftRow.draft_revision}.`,
              conflict: {
                draftId: input.draftId,
                expectedBaseVersion: input.expectedBaseVersion,
                currentLatestVersion,
                expectedDraftRevision: input.expectedDraftRevision,
                currentDraftRevision: draftRow.draft_revision,
                diffEntries: [],
              },
            });
          }

          if (input.expectedCanonicalSha256 !== undefined) {
            const actualDraftSha = canonicalDefinitionSha256(draftDef);
            if (actualDraftSha !== input.expectedCanonicalSha256) {
              return yield* new FactoryAuthoringError({
                reason: "draft_conflict",
                message: `Cannot publish draft ${input.draftId}: draft content changed after validation (expected SHA-256 ${input.expectedCanonicalSha256}, found ${actualDraftSha}).`,
                conflict: {
                  draftId: input.draftId,
                  expectedBaseVersion: input.expectedBaseVersion,
                  currentLatestVersion,
                  ...(input.expectedDraftRevision !== undefined
                    ? { expectedDraftRevision: input.expectedDraftRevision }
                    : {}),
                  currentDraftRevision: draftRow.draft_revision,
                  diffEntries: [],
                },
              });
            }
          }

          if (
            input.expectedBaseVersion !== currentLatestVersion ||
            draftRow.base_version !== currentLatestVersion
          ) {
            const latestDef =
              latestRows[0] !== undefined
                ? yield* decodeWorkflowDefinitionJson(latestRows[0].canonical_json).pipe(
                    Effect.mapError(
                      (cause) =>
                        new FactoryAuthoringError({
                          reason: "store",
                          message: `Corrupt published workflow JSON for ${workflowId}@${currentLatestVersion}: ${String(cause)}`,
                        }),
                    ),
                  )
                : undefined;
            const diffEntries = latestDef ? computeStructuralDiff(latestDef, draftDef) : [];
            return yield* new FactoryAuthoringError({
              reason: "draft_conflict",
              message: `Cannot publish draft ${input.draftId}: expected baseVersion ${input.expectedBaseVersion}, draft baseVersion ${draftRow.base_version}, current latest is ${currentLatestVersion}.`,
              conflict: {
                draftId: input.draftId,
                expectedBaseVersion: input.expectedBaseVersion,
                currentLatestVersion,
                currentDraftRevision: draftRow.draft_revision,
                diffEntries: [...diffEntries],
              },
            });
          }

          const nextVersion = currentLatestVersion + 1;
          const publishedDef: WorkflowDefinitionV1 = {
            ...draftDef,
            projectId: input.projectId,
            workflowId,
            version: nextVersion,
          };
          const canonicalJson = canonicalSerializeJson(publishedDef);
          const canonicalSha256 = canonicalDefinitionSha256(publishedDef);
          const nodeIdsJson = yield* encodeStringArrayJson(
            publishedDef.nodes.map((node) => node.nodeId),
          );
          const defName = publishedDef.name ?? null;

          // Append-only INSERT; UPDATE/DELETE on published rows is forbidden by SQLite triggers.
          yield* sql`
            INSERT INTO factory_workflow_definitions (
              project_id, workflow_id, version, name, canonical_json, canonical_sha256,
              node_ids_json, published_by, published_at_ms
            ) VALUES (
              ${input.projectId}, ${workflowId}, ${nextVersion}, ${defName}, ${canonicalJson},
              ${canonicalSha256}, ${nodeIdsJson}, ${input.authorId}, ${nowMs}
            )
          `;

          const prevPointerRows = yield* sql<{ readonly active_version: number }>`
            SELECT active_version
            FROM factory_workflow_published_pointers
            WHERE project_id = ${input.projectId} AND workflow_id = ${workflowId}
            LIMIT 1
          `;
          const fromVersion = prevPointerRows[0]?.active_version ?? null;

          yield* sql`
            INSERT INTO factory_workflow_published_pointers (
              project_id, workflow_id, active_version, updated_by, updated_at_ms
            ) VALUES (
              ${input.projectId}, ${workflowId}, ${nextVersion}, ${input.authorId}, ${nowMs}
            )
            ON CONFLICT (project_id, workflow_id) DO UPDATE SET
              active_version = excluded.active_version,
              updated_by = excluded.updated_by,
              updated_at_ms = excluded.updated_at_ms
          `;

          yield* sql`
            INSERT INTO factory_workflow_pointer_audit (
              project_id, workflow_id, event_kind, from_version, to_version,
              reason, actor_id, recorded_at_ms
            ) VALUES (
              ${input.projectId}, ${workflowId}, 'publish', ${fromVersion}, ${nextVersion},
              ${`Published draft ${input.draftId}`}, ${input.authorId}, ${nowMs}
            )
          `;

          const record: PublishedWorkflowRecord = {
            definition: publishedDef,
            canonicalSha256,
            publishedBy: input.authorId,
            publishedAtMs: nowMs,
            isActive: true,
          };
          return record;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Publish workflow draft")));
  });

  const rollbackPointer: WorkflowDefinitionStorePort["Service"]["rollbackPointer"] = Effect.fn(
    "WorkflowDefinitionStore.rollbackPointer",
  )(function* (input) {
    const reason = input.reason.trim();
    if (reason.length === 0) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message: "Rollback reason must be non-empty.",
      });
    }
    const nowMs = yield* currentTimeMs(input.nowMs);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const targetRows = yield* sql<DefinitionJoinRow>`
            SELECT
              d.project_id,
              d.workflow_id,
              d.version,
              d.name,
              d.canonical_json,
              d.canonical_sha256,
              d.published_by,
              d.published_at_ms,
              p.active_version
            FROM factory_workflow_definitions d
            LEFT JOIN factory_workflow_published_pointers p
              ON p.project_id = d.project_id
             AND p.workflow_id = d.workflow_id
            WHERE d.project_id = ${input.projectId}
              AND d.workflow_id = ${input.workflowId}
              AND d.version = ${input.targetVersion}
            LIMIT 1
          `;
          const targetRow = targetRows[0];
          if (targetRow === undefined) {
            return yield* new FactoryAuthoringError({
              reason: "not_found",
              message: `Published workflow ${input.workflowId}@${input.targetVersion} not found.`,
            });
          }

          const previousVersion = targetRow.active_version ?? input.targetVersion;

          yield* sql`
            INSERT INTO factory_workflow_published_pointers (
              project_id, workflow_id, active_version, updated_by, updated_at_ms
            ) VALUES (
              ${input.projectId}, ${input.workflowId}, ${input.targetVersion}, ${input.authorId}, ${nowMs}
            )
            ON CONFLICT (project_id, workflow_id) DO UPDATE SET
              active_version = excluded.active_version,
              updated_by = excluded.updated_by,
              updated_at_ms = excluded.updated_at_ms
          `;

          yield* sql`
            INSERT INTO factory_workflow_pointer_audit (
              project_id, workflow_id, event_kind, from_version, to_version,
              reason, actor_id, recorded_at_ms
            ) VALUES (
              ${input.projectId}, ${input.workflowId}, 'rollback', ${previousVersion},
              ${input.targetVersion}, ${reason}, ${input.authorId}, ${nowMs}
            )
          `;

          const activeRecord = yield* decodeDefinitionRow({
            ...targetRow,
            active_version: input.targetVersion,
          });
          return {
            active: activeRecord,
            previousVersion,
          };
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Rollback workflow pointer")));
  });

  const exportCanonical: WorkflowDefinitionStorePort["Service"]["exportCanonical"] = Effect.fn(
    "WorkflowDefinitionStore.exportCanonical",
  )(function* (input) {
    const versionOpt = yield* getVersion(input.projectId, input.workflowId, input.version);
    if (Option.isNone(versionOpt)) {
      return yield* new FactoryAuthoringError({
        reason: "not_found",
        message: `Published workflow ${input.workflowId}@${input.version} not found.`,
      });
    }
    const record = versionOpt.value;
    const content = canonicalSerialize(record.definition, input.format);
    const computedSha = canonicalDefinitionSha256(record.definition);
    if (computedSha !== record.canonicalSha256) {
      return yield* new FactoryAuthoringError({
        reason: "store",
        message: `Stored canonical digest mismatch for ${input.workflowId}@${input.version}.`,
      });
    }
    return {
      workflowId: input.workflowId,
      version: input.version,
      format: input.format,
      content,
      canonicalSha256: record.canonicalSha256,
    };
  });

  const listPointerAudit: WorkflowDefinitionStore["Service"]["listPointerAudit"] = Effect.fn(
    "WorkflowDefinitionStore.listPointerAudit",
  )(function* (projectId, workflowId) {
    const rows = yield* sql<PointerAuditRow>`
      SELECT audit_id, project_id, workflow_id, event_kind, from_version, to_version,
             reason, actor_id, recorded_at_ms
      FROM factory_workflow_pointer_audit
      WHERE project_id = ${projectId} AND workflow_id = ${workflowId}
      ORDER BY audit_id ASC
    `.pipe(Effect.mapError(mapStoreError("List pointer audit")));

    return rows.map((row) => ({
      auditId: row.audit_id,
      projectId: ProjectId.make(row.project_id),
      workflowId: WorkflowDefId.make(row.workflow_id),
      eventKind: row.event_kind,
      fromVersion: row.from_version,
      toVersion: row.to_version,
      reason: row.reason,
      actorId: SteeringAuthorId.make(row.actor_id),
      recordedAtMs: row.recorded_at_ms,
    }));
  });

  return WorkflowDefinitionStore.of({
    getPublished,
    getVersion,
    listVersions,
    listDefinitions,
    listDrafts: draftStore.listDrafts,
    getDraft: draftStore.getDraft,
    saveDraftCas: draftStore.saveDraftCas,
    publishDraft,
    rollbackPointer,
    exportCanonical,
    listPointerAudit,
  });
});

export const layerWith = (
  options?: WorkflowDefinitionStoreOptions,
): Layer.Layer<
  WorkflowDefinitionStore | WorkflowDefinitionStorePort,
  never,
  SqlClient.SqlClient | DraftStore
> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const store = yield* make(options);
      const port = WorkflowDefinitionStorePort.of({
        getPublished: store.getPublished,
        getVersion: store.getVersion,
        listVersions: store.listVersions,
        listDefinitions: store.listDefinitions,
        listDrafts: store.listDrafts,
        getDraft: store.getDraft,
        saveDraftCas: store.saveDraftCas,
        publishDraft: store.publishDraft,
        rollbackPointer: store.rollbackPointer,
        exportCanonical: store.exportCanonical,
      });
      return Context.make(WorkflowDefinitionStore, store).pipe(
        Context.add(WorkflowDefinitionStorePort, port),
      );
    }),
  );

export const layer: Layer.Layer<
  WorkflowDefinitionStore | WorkflowDefinitionStorePort,
  never,
  SqlClient.SqlClient | DraftStore
> = layerWith();
