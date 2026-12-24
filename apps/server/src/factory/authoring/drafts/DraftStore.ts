import { STRICT_ROLE_STRENGTH as ROLE_STRENGTH } from "../../roles/GatePolicy.ts";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAuthoringError,
  WorkflowDefId,
  WorkflowDefinitionV1,
  WorkflowDraftId,
  type WorkflowDraftRecord,
  type WorkflowStructuralDiffEntry,
} from "@t3tools/contracts/factoryAuthoring";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { SaveDraftCasInput } from "../registry/WorkflowDefinitionStorePort.ts";
import { canonicalizeJsonValue, canonicalSerializeJson } from "../registry/CanonicalSerializer.ts";

const isAuthoringError = Schema.is(FactoryAuthoringError);
const decodeWorkflowDefinitionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WorkflowDefinitionV1),
);

const buildEffectiveOutgoing = (
  definition: WorkflowDefinitionV1,
): {
  readonly nodesById: ReadonlyMap<string, WorkflowDefinitionV1["nodes"][number]>;
  readonly outgoing: ReadonlyMap<string, ReadonlyArray<string>>;
} => {
  const nodesById = new Map<string, WorkflowDefinitionV1["nodes"][number]>();
  for (const node of definition.nodes) {
    if (!nodesById.has(node.nodeId)) {
      nodesById.set(node.nodeId, node);
    }
  }
  const outgoing = new Map<string, Array<string>>();
  const addTarget = (fromId: string, toId: string) => {
    if (!nodesById.has(fromId) || !nodesById.has(toId)) return;
    const list = outgoing.get(fromId) ?? [];
    if (!list.includes(toId)) {
      list.push(toId);
      outgoing.set(fromId, list);
    }
  };
  for (const edge of definition.edges) {
    addTarget(edge.fromNodeId, edge.toNodeId);
  }
  for (const node of nodesById.values()) {
    if (node.kind === "branch" && node.defaultEdgeTarget !== undefined) {
      addTarget(node.nodeId, node.defaultEdgeTarget);
    }
  }
  return { nodesById, outgoing };
};

const canReachTarget = (
  startId: string,
  targetId: string,
  outgoing: ReadonlyMap<string, ReadonlyArray<string>>,
  excludedId?: string,
): boolean => {
  if (startId === excludedId) return false;
  if (startId === targetId) return true;
  const visited = new Set<string>([startId]);
  const queue: Array<string> = [startId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of outgoing.get(current) ?? []) {
      if (next === excludedId) continue;
      if (next === targetId) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
};

const hasTerminalPathWithout = (
  entryId: string,
  outgoing: ReadonlyMap<string, ReadonlyArray<string>>,
  nodesById: ReadonlyMap<string, unknown>,
  excludedId: string,
): boolean => {
  if (!nodesById.has(entryId) || entryId === excludedId) return false;
  const visited = new Set<string>([entryId]);
  const queue: Array<string> = [entryId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = outgoing.get(current) ?? [];
    if (neighbors.length === 0) return true;
    for (const next of neighbors) {
      if (next === excludedId || visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return false;
};

const jsonEqual = (a: unknown, b: unknown): boolean =>
  JSON.stringify(canonicalizeJsonValue(a)) === JSON.stringify(canonicalizeJsonValue(b));

/**
 * Computes a deterministic structural diff between a base `WorkflowDefinitionV1` and a candidate
 * definition, capturing added/removed/modified nodes, edges, budgets, pinned templates, metadata,
 * and approval-gate removals or weakenings (`D-6`, `D-7`).
 */
export const computeStructuralDiff = (
  base: WorkflowDefinitionV1,
  candidate: WorkflowDefinitionV1,
): ReadonlyArray<WorkflowStructuralDiffEntry> => {
  const entries: Array<WorkflowStructuralDiffEntry> = [];

  if (base.entryNodeId !== candidate.entryNodeId) {
    entries.push({
      kind: "entry_node_changed",
      path: "entryNodeId",
      summary: `Entry node changed from ${base.entryNodeId} to ${candidate.entryNodeId}`,
      before: base.entryNodeId,
      after: candidate.entryNodeId,
    });
  }

  const baseNodes = new Map(base.nodes.map((node) => [node.nodeId, node]));
  const candNodes = new Map(candidate.nodes.map((node) => [node.nodeId, node]));

  for (const nodeId of [...baseNodes.keys()].sort((a, b) => a.localeCompare(b))) {
    const baseNode = baseNodes.get(nodeId)!;
    const nextNode = candNodes.get(nodeId);
    if (nextNode === undefined) {
      entries.push({
        kind: baseNode.kind === "approval_gate" ? "approval_gate_removed" : "node_removed",
        path: `nodes[${nodeId}]`,
        nodeId,
        summary:
          baseNode.kind === "approval_gate"
            ? `Approval gate node ${nodeId} removed`
            : `Node ${nodeId} removed`,
        before: baseNode as unknown as Schema.Json,
      });
      continue;
    }

    if (baseNode.kind === "approval_gate") {
      if (nextNode.kind !== "approval_gate") {
        entries.push({
          kind: "approval_gate_removed",
          path: `nodes[${nodeId}]`,
          nodeId,
          summary: `Approval gate node ${nodeId} replaced by ${nextNode.kind}`,
          before: baseNode as unknown as Schema.Json,
          after: nextNode as unknown as Schema.Json,
        });
      } else if (
        ROLE_STRENGTH[nextNode.approvalGate.requiredRole] <
        ROLE_STRENGTH[baseNode.approvalGate.requiredRole]
      ) {
        entries.push({
          kind: "approval_gate_weakened",
          path: `nodes[${nodeId}].approvalGate.requiredRole`,
          nodeId,
          summary: `Approval gate ${nodeId} weakened from ${baseNode.approvalGate.requiredRole} to ${nextNode.approvalGate.requiredRole}`,
          before: baseNode.approvalGate.requiredRole,
          after: nextNode.approvalGate.requiredRole,
        });
      } else {
        // S3-10: Check structural bypass & dominance regression (including branch.defaultEdgeTarget).
        const baseAdj = buildEffectiveOutgoing(base);
        const candAdj = buildEffectiveOutgoing(candidate);
        const wasMandatory = !hasTerminalPathWithout(
          base.entryNodeId,
          baseAdj.outgoing,
          baseAdj.nodesById,
          nodeId,
        );
        const bypassedNow =
          wasMandatory &&
          hasTerminalPathWithout(
            candidate.entryNodeId,
            candAdj.outgoing,
            candAdj.nodesById,
            nodeId,
          );
        let lostDominatedStep: string | null = null;
        if (!bypassedNow) {
          for (const protectedNode of base.nodes) {
            if (protectedNode.nodeId === nodeId || !candNodes.has(protectedNode.nodeId)) continue;
            const reachableInBase = canReachTarget(
              base.entryNodeId,
              protectedNode.nodeId,
              baseAdj.outgoing,
            );
            const dominatedInBase =
              reachableInBase &&
              !canReachTarget(base.entryNodeId, protectedNode.nodeId, baseAdj.outgoing, nodeId);
            if (
              dominatedInBase &&
              canReachTarget(candidate.entryNodeId, protectedNode.nodeId, candAdj.outgoing, nodeId)
            ) {
              lostDominatedStep = protectedNode.nodeId;
              break;
            }
          }
        }
        if (bypassedNow || lostDominatedStep !== null) {
          entries.push({
            kind: "approval_gate_weakened",
            path: `nodes[${nodeId}]`,
            nodeId,
            summary: bypassedNow
              ? `Approval gate ${nodeId} bypassed by a path to completion`
              : `Approval gate ${nodeId} no longer dominates protected node ${lostDominatedStep}`,
          });
        }
      }
    }

    if (!jsonEqual(baseNode.budget, nextNode.budget)) {
      entries.push({
        kind: "budget_modified",
        path: `nodes[${nodeId}].budget`,
        nodeId,
        summary: `Budget modified on node ${nodeId}`,
        before: (baseNode.budget ?? null) as Schema.Json,
        after: (nextNode.budget ?? null) as Schema.Json,
      });
    }

    if (
      baseNode.kind === "send_task" &&
      nextNode.kind === "send_task" &&
      !jsonEqual(baseNode.taskBudget, nextNode.taskBudget)
    ) {
      entries.push({
        kind: "budget_modified",
        path: `nodes[${nodeId}].taskBudget`,
        nodeId,
        summary: `Task budget modified on send_task node ${nodeId}`,
        before: baseNode.taskBudget as unknown as Schema.Json,
        after: nextNode.taskBudget as unknown as Schema.Json,
      });
    }

    if (!jsonEqual(baseNode, nextNode)) {
      entries.push({
        kind: "node_modified",
        path: `nodes[${nodeId}]`,
        nodeId,
        summary: `Node ${nodeId} modified`,
        before: baseNode as unknown as Schema.Json,
        after: nextNode as unknown as Schema.Json,
      });
    }
  }

  for (const nodeId of [...candNodes.keys()].sort((a, b) => a.localeCompare(b))) {
    if (!baseNodes.has(nodeId)) {
      const nextNode = candNodes.get(nodeId)!;
      entries.push({
        kind: "node_added",
        path: `nodes[${nodeId}]`,
        nodeId,
        summary: `Node ${nodeId} (${nextNode.kind}) added`,
        after: nextNode as unknown as Schema.Json,
      });
    }
  }

  const baseEdges = new Map(base.edges.map((edge) => [edge.edgeId, edge]));
  const candEdges = new Map(candidate.edges.map((edge) => [edge.edgeId, edge]));

  for (const edgeId of [...baseEdges.keys()].sort((a, b) => a.localeCompare(b))) {
    const baseEdge = baseEdges.get(edgeId)!;
    const nextEdge = candEdges.get(edgeId);
    if (nextEdge === undefined) {
      entries.push({
        kind: "edge_removed",
        path: `edges[${edgeId}]`,
        edgeId,
        summary: `Edge ${edgeId} removed`,
        before: baseEdge as unknown as Schema.Json,
      });
    } else if (!jsonEqual(baseEdge, nextEdge)) {
      entries.push({
        kind: "edge_modified",
        path: `edges[${edgeId}]`,
        edgeId,
        summary: `Edge ${edgeId} modified`,
        before: baseEdge as unknown as Schema.Json,
        after: nextEdge as unknown as Schema.Json,
      });
    }
  }

  for (const edgeId of [...candEdges.keys()].sort((a, b) => a.localeCompare(b))) {
    if (!baseEdges.has(edgeId)) {
      const nextEdge = candEdges.get(edgeId)!;
      entries.push({
        kind: "edge_added",
        path: `edges[${edgeId}]`,
        edgeId,
        summary: `Edge ${edgeId} added`,
        after: nextEdge as unknown as Schema.Json,
      });
    }
  }

  const templateKeys = new Set([
    ...Object.keys(base.pinnedTemplates),
    ...Object.keys(candidate.pinnedTemplates),
  ]);
  for (const key of [...templateKeys].sort()) {
    if (base.pinnedTemplates[key] !== candidate.pinnedTemplates[key]) {
      entries.push({
        kind: "template_pin_modified",
        path: `pinnedTemplates.${key}`,
        summary: `Template pin ${key} changed from ${String(base.pinnedTemplates[key] ?? "none")} to ${String(candidate.pinnedTemplates[key] ?? "none")}`,
        before: (base.pinnedTemplates[key] ?? null) as Schema.Json,
        after: (candidate.pinnedTemplates[key] ?? null) as Schema.Json,
      });
    }
  }

  if (
    base.name !== candidate.name ||
    base.description !== candidate.description ||
    !jsonEqual(base.extensions, candidate.extensions)
  ) {
    entries.push({
      kind: "metadata_modified",
      path: "metadata",
      summary: "Workflow metadata or extensions modified",
    });
  }

  return entries;
};

/** Returns all approval-gate removal or weakening entries from a structural diff (`D-6`). */
export const findApprovalGateRegressions = (
  diff: ReadonlyArray<WorkflowStructuralDiffEntry>,
): ReadonlyArray<WorkflowStructuralDiffEntry> =>
  diff.filter(
    (entry) => entry.kind === "approval_gate_removed" || entry.kind === "approval_gate_weakened",
  );

export interface DraftStoreOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

interface DraftRow {
  readonly project_id: string;
  readonly draft_id: string;
  readonly workflow_id: string;
  readonly base_version: number;
  readonly draft_revision: number;
  readonly definition_json: string;
  readonly updated_by: string;
  readonly updated_at_ms: number;
}

interface PublishedJsonRow {
  readonly version: number;
  readonly canonical_json: string;
}

const mapDraftStoreError =
  (operation: string) =>
  (cause: unknown): FactoryAuthoringError =>
    isAuthoringError(cause)
      ? cause
      : new FactoryAuthoringError({
          reason: "store",
          message: `${operation} failed: ${String(cause)}`,
        });

/**
 * D-7 SQLite optimistic-concurrency draft store.
 * Every save executes inside a `BEGIN IMMEDIATE` transaction (`sql.withTransaction`), verifying
 * `expectedBaseVersion === currentLatestVersion` and `expectedDraftRevision === currentRevision`
 * before writing so concurrent admins never overwrite each other.
 */
export class DraftStore extends Context.Service<
  DraftStore,
  {
    readonly listDrafts: (
      projectId: ProjectId,
      workflowId?: WorkflowDefId,
    ) => Effect.Effect<ReadonlyArray<WorkflowDraftRecord>, FactoryAuthoringError>;
    readonly getDraft: (
      projectId: ProjectId,
      draftId: WorkflowDraftId,
    ) => Effect.Effect<Option.Option<WorkflowDraftRecord>, FactoryAuthoringError>;
    readonly saveDraftCas: (
      input: SaveDraftCasInput,
    ) => Effect.Effect<WorkflowDraftRecord, FactoryAuthoringError>;
  }
>()("t3/factory/authoring/drafts/DraftStore") {}

const make = Effect.fn("DraftStore.make")(function* (options: DraftStoreOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  let draftSeq = 0;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const decodeDraftRow = Effect.fn("DraftStore.decodeDraftRow")(function* (row: DraftRow) {
    const definition = yield* decodeWorkflowDefinitionJson(row.definition_json).pipe(
      Effect.mapError(
        (cause) =>
          new FactoryAuthoringError({
            reason: "store",
            message: `Corrupt workflow draft JSON for ${row.draft_id}: ${String(cause)}`,
          }),
      ),
    );
    if (definition.projectId !== row.project_id || definition.workflowId !== row.workflow_id) {
      return yield* new FactoryAuthoringError({
        reason: "store",
        message: `Stored workflow identity mismatch for draft ${row.draft_id}. Ask the project owner to check the saved draft.`,
      });
    }
    const record: WorkflowDraftRecord = {
      draftId: WorkflowDraftId.make(row.draft_id),
      workflowId: WorkflowDefId.make(row.workflow_id),
      projectId: ProjectId.make(row.project_id),
      baseVersion: row.base_version,
      draftRevision: row.draft_revision,
      definition,
      updatedBy: SteeringAuthorId.make(row.updated_by),
      updatedAtMs: row.updated_at_ms,
    };
    return record;
  });

  const listDrafts: DraftStore["Service"]["listDrafts"] = Effect.fn("DraftStore.listDrafts")(
    function* (projectId, workflowId) {
      const rows =
        workflowId === undefined
          ? yield* sql<DraftRow>`
              SELECT project_id, draft_id, workflow_id, base_version, draft_revision,
                     definition_json, updated_by, updated_at_ms
              FROM factory_workflow_drafts
              WHERE project_id = ${projectId}
              ORDER BY draft_id ASC
            `.pipe(Effect.mapError(mapDraftStoreError("List workflow drafts")))
          : yield* sql<DraftRow>`
              SELECT project_id, draft_id, workflow_id, base_version, draft_revision,
                     definition_json, updated_by, updated_at_ms
              FROM factory_workflow_drafts
              WHERE project_id = ${projectId} AND workflow_id = ${workflowId}
              ORDER BY draft_id ASC
            `.pipe(Effect.mapError(mapDraftStoreError("List workflow drafts")));

      return yield* Effect.forEach(rows, decodeDraftRow);
    },
  );

  const getDraft: DraftStore["Service"]["getDraft"] = Effect.fn("DraftStore.getDraft")(
    function* (projectId, draftId) {
      const rows = yield* sql<DraftRow>`
        SELECT project_id, draft_id, workflow_id, base_version, draft_revision,
               definition_json, updated_by, updated_at_ms
        FROM factory_workflow_drafts
        WHERE project_id = ${projectId} AND draft_id = ${draftId}
        LIMIT 1
      `.pipe(Effect.mapError(mapDraftStoreError("Get workflow draft")));

      if (rows[0] === undefined) return Option.none();
      return Option.some(yield* decodeDraftRow(rows[0]));
    },
  );

  const saveDraftCas: DraftStore["Service"]["saveDraftCas"] = Effect.fn("DraftStore.saveDraftCas")(
    function* (input) {
      if (input.definition.projectId !== input.projectId) {
        return yield* new FactoryAuthoringError({
          reason: "invalid_input",
          message: "The draft definition belongs to a different project.",
        });
      }
      if (!Number.isSafeInteger(input.expectedBaseVersion) || input.expectedBaseVersion < 0) {
        return yield* new FactoryAuthoringError({
          reason: "invalid_input",
          message: `expectedBaseVersion must be a non-negative integer; received ${input.expectedBaseVersion}.`,
        });
      }
      if (
        input.expectedDraftRevision !== undefined &&
        (!Number.isSafeInteger(input.expectedDraftRevision) || input.expectedDraftRevision < 0)
      ) {
        return yield* new FactoryAuthoringError({
          reason: "invalid_input",
          message: `expectedDraftRevision must be a non-negative integer; received ${input.expectedDraftRevision}.`,
        });
      }

      const nowMs = yield* currentTimeMs(input.nowMs);
      const workflowId = input.definition.workflowId;
      const draftId =
        input.draftId ?? WorkflowDraftId.make(`draft-${workflowId}-${nowMs}-${++draftSeq}`);

      // `sql.withTransaction` uses `BEGIN IMMEDIATE` in SQLite so the read + CAS + write is atomic.
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const latestRows = yield* sql<PublishedJsonRow>`
              SELECT version, canonical_json
              FROM factory_workflow_definitions
              WHERE project_id = ${input.projectId} AND workflow_id = ${workflowId}
              ORDER BY version DESC
              LIMIT 1
            `;
            const currentLatestVersion = latestRows[0]?.version ?? 0;

            const existingRows = yield* sql<DraftRow>`
              SELECT project_id, draft_id, workflow_id, base_version, draft_revision,
                     definition_json, updated_by, updated_at_ms
              FROM factory_workflow_drafts
              WHERE project_id = ${input.projectId} AND draft_id = ${draftId}
              LIMIT 1
            `;
            const existing =
              existingRows[0] !== undefined ? yield* decodeDraftRow(existingRows[0]) : undefined;

            if (existing !== undefined && existing.workflowId !== workflowId) {
              return yield* new FactoryAuthoringError({
                reason: "invalid_input",
                message: `Draft ${draftId} belongs to workflow ${existing.workflowId}, not ${workflowId}.`,
              });
            }

            if (input.expectedBaseVersion !== currentLatestVersion) {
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
              const diffEntries = latestDef
                ? computeStructuralDiff(latestDef, input.definition)
                : existing
                  ? computeStructuralDiff(existing.definition, input.definition)
                  : [];
              return yield* new FactoryAuthoringError({
                reason: "draft_conflict",
                message: `Draft baseVersion ${input.expectedBaseVersion} is stale; current latest published version is ${currentLatestVersion}.`,
                conflict: {
                  draftId,
                  expectedBaseVersion: input.expectedBaseVersion,
                  currentLatestVersion,
                  ...(input.expectedDraftRevision !== undefined
                    ? { expectedDraftRevision: input.expectedDraftRevision }
                    : {}),
                  ...(existing !== undefined
                    ? { currentDraftRevision: existing.draftRevision }
                    : {}),
                  diffEntries: [...diffEntries],
                },
              });
            }

            if (existing !== undefined) {
              if (existing.draftRevision !== input.expectedDraftRevision) {
                const diffEntries = computeStructuralDiff(existing.definition, input.definition);
                return yield* new FactoryAuthoringError({
                  reason: "draft_conflict",
                  message: `Draft revision ${input.expectedDraftRevision ?? 0} is stale; current draft revision is ${existing.draftRevision}.`,
                  conflict: {
                    draftId,
                    expectedBaseVersion: input.expectedBaseVersion,
                    currentLatestVersion,
                    expectedDraftRevision: input.expectedDraftRevision ?? 0,
                    currentDraftRevision: existing.draftRevision,
                    diffEntries: [...diffEntries],
                  },
                });
              }
            } else if (
              input.expectedDraftRevision !== undefined &&
              input.expectedDraftRevision > 0
            ) {
              return yield* new FactoryAuthoringError({
                reason: "draft_conflict",
                message: `Draft ${draftId} does not exist, but caller expected draftRevision ${input.expectedDraftRevision}.`,
                conflict: {
                  draftId,
                  expectedBaseVersion: input.expectedBaseVersion,
                  currentLatestVersion,
                  expectedDraftRevision: input.expectedDraftRevision,
                  currentDraftRevision: 0,
                  diffEntries: [],
                },
              });
            }

            const normalizedDef: WorkflowDefinitionV1 = {
              ...input.definition,
              projectId: input.projectId,
            };
            const nextRevision = existing !== undefined ? existing.draftRevision + 1 : 1;
            const definitionJson = canonicalSerializeJson(normalizedDef);

            yield* sql`
              INSERT INTO factory_workflow_drafts (
                project_id, draft_id, workflow_id, base_version, draft_revision,
                definition_json, updated_by, updated_at_ms
              ) VALUES (
                ${input.projectId}, ${draftId}, ${workflowId}, ${currentLatestVersion},
                ${nextRevision}, ${definitionJson}, ${input.authorId}, ${nowMs}
              )
              ON CONFLICT (project_id, draft_id) DO UPDATE SET
                base_version = excluded.base_version,
                draft_revision = excluded.draft_revision,
                definition_json = excluded.definition_json,
                updated_by = excluded.updated_by,
                updated_at_ms = excluded.updated_at_ms
            `;

            const saved: WorkflowDraftRecord = {
              draftId,
              workflowId,
              projectId: input.projectId,
              baseVersion: currentLatestVersion,
              draftRevision: nextRevision,
              definition: normalizedDef,
              updatedBy: input.authorId,
              updatedAtMs: nowMs,
            };
            return saved;
          }),
        )
        .pipe(Effect.mapError(mapDraftStoreError("Save workflow draft CAS")));
    },
  );

  return DraftStore.of({
    listDrafts,
    getDraft,
    saveDraftCas,
  });
});

export const layerWith = (
  options?: DraftStoreOptions,
): Layer.Layer<DraftStore, never, SqlClient.SqlClient> => Layer.effect(DraftStore, make(options));

export const layer: Layer.Layer<DraftStore, never, SqlClient.SqlClient> = layerWith();
