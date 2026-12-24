// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic in-memory SHA-256 helpers for D test fakes.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  DryRunId,
  type DryRunFakeEffectReceipt,
  type DryRunReport,
  type DryRunStepTrace,
  type EditorRoleSummary,
  FactoryAuthoringError,
  type PublishedWorkflowRecord,
  type TrustedActionDescriptor,
  type TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionSummary,
  type WorkflowDefinitionV1,
  WorkflowDraftId,
  type WorkflowDraftRecord,
  type WorkflowGraphNode,
  type WorkflowNodeId,
  type WorkflowStructuralDiffEntry,
  type WorkflowValidationIssue,
  type WorkflowValidationResult,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  FactoryTemplateError,
  type ManagedPromptTemplateId,
  type PromptRunPin,
  type PromptTemplateVersionRecord,
} from "@t3tools/contracts/factoryPromptTemplates";
import type { FactoryProjectRole, ProjectAccessAction } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import { AuthoringAclPort, type CallerEditorAccess } from "../acl/AuthoringAclPort.ts";
import type { DRpcSession } from "../AuthoringGateways.ts";
import { DryRunSandboxPort } from "../sandbox/DryRunSandboxPort.ts";
import { PromptTemplateStorePort } from "../templates/PromptTemplateStorePort.ts";
import { TrustedActionRegistryPort } from "../registry/TrustedActionRegistryPort.ts";
import { WorkflowDefinitionStorePort } from "../registry/WorkflowDefinitionStorePort.ts";
import {
  WorkflowInterpreterPort,
  type InterpretedRunPin,
  type InterpretedRunRecord,
} from "../../interpreter/WorkflowInterpreterPort.ts";
import { WorkflowValidatorPort } from "../validator/WorkflowValidatorPort.ts";

import {
  canonicalizeJsonValue,
  canonicalDefinitionSha256,
  canonicalSerializeJson,
} from "../registry/CanonicalSerializer.ts";
export { canonicalDefinitionSha256, canonicalSerializeJson };

const sha256String = (text: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex") as Sha256Hex;

const renderYamlScalar = (value: unknown): string => {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  return JSON.stringify(String(value));
};

const renderCanonicalYaml = (value: unknown, indent = 0): string => {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value
      .map((item) => {
        if (item !== null && typeof item === "object") {
          const nested = renderCanonicalYaml(item, indent + 2);
          return `${pad}-\n${nested}`;
        }
        return `${pad}- ${renderYamlScalar(item)}`;
      })
      .join("\n");
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    return entries
      .map(([key, entry]) => {
        if (entry !== null && typeof entry === "object") {
          if (Array.isArray(entry) && entry.length === 0) {
            return `${pad}${key}: []`;
          }
          if (!Array.isArray(entry) && Object.keys(entry).length === 0) {
            return `${pad}${key}: {}`;
          }
          return `${pad}${key}:\n${renderCanonicalYaml(entry, indent + 2)}`;
        }
        return `${pad}${key}: ${renderYamlScalar(entry)}`;
      })
      .join("\n");
  }
  return `${pad}${renderYamlScalar(value)}`;
};

export const canonicalSerializeYaml = (definition: WorkflowDefinitionV1): string =>
  `${renderCanonicalYaml(canonicalizeJsonValue(definition))}\n`;

const ROLE_STRENGTH: Readonly<Record<FactoryProjectRole, number>> = {
  developer: 1,
  pm: 2,
  gate_approver: 3,
  workflow_admin: 3,
  operator: 4,
  owner: 5,
};

const jsonEqual = (a: unknown, b: unknown): boolean =>
  JSON.stringify(canonicalizeJsonValue(a)) === JSON.stringify(canonicalizeJsonValue(b));

/** Computes a deterministic structural diff between a base definition and a candidate definition. */
export const computeWorkflowStructuralDiff = (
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

  for (const [nodeId, baseNode] of baseNodes) {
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

  for (const [nodeId, nextNode] of candNodes) {
    if (!baseNodes.has(nodeId)) {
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

  for (const [edgeId, baseEdge] of baseEdges) {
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

  for (const [edgeId, nextEdge] of candEdges) {
    if (!baseEdges.has(edgeId)) {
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

const cloneDefinition = (definition: WorkflowDefinitionV1): WorkflowDefinitionV1 =>
  structuredClone(definition);

export interface FakeWorkflowDefinitionStoreHandle {
  readonly service: WorkflowDefinitionStorePort["Service"];
  readonly layer: Layer.Layer<WorkflowDefinitionStorePort>;
  readonly seedPublished: (
    definition: WorkflowDefinitionV1,
    options?: {
      readonly authorId?: SteeringAuthorId;
      readonly publishedAtMs?: number;
      readonly isActive?: boolean;
    },
  ) => PublishedWorkflowRecord;
  readonly rollbackLog: () => ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly workflowId: WorkflowDefId;
    readonly fromVersion: number;
    readonly toVersion: number;
    readonly reason: string;
    readonly authorId: SteeringAuthorId;
    readonly recordedAtMs: number;
  }>;
}

const makeResolveNow = (now?: () => number) =>
  Effect.fn("FakeDPorts.resolveNow")(function* (explicit?: number) {
    if (explicit !== undefined) return explicit;
    if (now) return now();
    return yield* Clock.currentTimeMillis;
  });

export function makeFakeWorkflowDefinitionStore(options?: {
  readonly now?: () => number;
}): FakeWorkflowDefinitionStoreHandle {
  let seq = 0;
  const resolveNow = makeResolveNow(options?.now);

  // Key: `${projectId}::${workflowId}` -> version -> immutable PublishedWorkflowRecord
  const publishedByWorkflow = new Map<string, Map<number, PublishedWorkflowRecord>>();
  // Key: `${projectId}::${workflowId}` -> active version number
  const activeVersionByWorkflow = new Map<string, number>();
  // Key: `${projectId}::${draftId}` -> WorkflowDraftRecord
  const draftsByKey = new Map<string, WorkflowDraftRecord>();
  const rollbacks: Array<{
    readonly projectId: ProjectId;
    readonly workflowId: WorkflowDefId;
    readonly fromVersion: number;
    readonly toVersion: number;
    readonly reason: string;
    readonly authorId: SteeringAuthorId;
    readonly recordedAtMs: number;
  }> = [];

  const workflowKey = (projectId: ProjectId, workflowId: WorkflowDefId) =>
    `${projectId}::${workflowId}`;
  const draftKey = (projectId: ProjectId, draftId: WorkflowDraftId) => `${projectId}::${draftId}`;

  const latestVersionOf = (projectId: ProjectId, workflowId: WorkflowDefId): number => {
    const versions = publishedByWorkflow.get(workflowKey(projectId, workflowId));
    if (!versions || versions.size === 0) return 0;
    return Math.max(...versions.keys());
  };

  const withActiveFlag = (
    projectId: ProjectId,
    record: PublishedWorkflowRecord,
  ): PublishedWorkflowRecord => {
    const active = activeVersionByWorkflow.get(
      workflowKey(projectId, record.definition.workflowId),
    );
    return {
      ...record,
      definition: cloneDefinition(record.definition),
      isActive: active === record.definition.version,
    };
  };

  const seedPublished = (
    definition: WorkflowDefinitionV1,
    seedOptions?: {
      readonly authorId?: SteeringAuthorId;
      readonly publishedAtMs?: number;
      readonly isActive?: boolean;
    },
  ): PublishedWorkflowRecord => {
    const key = workflowKey(definition.projectId, definition.workflowId);
    let versions = publishedByWorkflow.get(key);
    if (!versions) {
      versions = new Map();
      publishedByWorkflow.set(key, versions);
    }
    const frozen = cloneDefinition(definition);
    const record: PublishedWorkflowRecord = {
      definition: frozen,
      canonicalSha256: canonicalDefinitionSha256(frozen),
      publishedBy: seedOptions?.authorId ?? SteeringAuthorId.make("seed-admin"),
      publishedAtMs: seedOptions?.publishedAtMs ?? 1_700_000_000_000 + ++seq * 1_000,
      isActive: seedOptions?.isActive ?? true,
    };
    versions.set(frozen.version, record);
    if (seedOptions?.isActive ?? true) {
      activeVersionByWorkflow.set(key, frozen.version);
    }
    return withActiveFlag(definition.projectId, record);
  };

  const service = WorkflowDefinitionStorePort.of({
    getPublished: Effect.fn("FakeWorkflowDefinitionStore.getPublished")((projectId, workflowId) =>
      Effect.sync(() => {
        const key = workflowKey(projectId, workflowId);
        const active = activeVersionByWorkflow.get(key);
        if (active === undefined) return Option.none();
        const found = publishedByWorkflow.get(key)?.get(active);
        return found ? Option.some(withActiveFlag(projectId, found)) : Option.none();
      }),
    ),

    getVersion: Effect.fn("FakeWorkflowDefinitionStore.getVersion")(
      (projectId, workflowId, version) =>
        Effect.sync(() => {
          const found = publishedByWorkflow.get(workflowKey(projectId, workflowId))?.get(version);
          return found ? Option.some(withActiveFlag(projectId, found)) : Option.none();
        }),
    ),

    listVersions: Effect.fn("FakeWorkflowDefinitionStore.listVersions")((projectId, workflowId) =>
      Effect.sync(() => {
        const results: Array<PublishedWorkflowRecord> = [];
        for (const [key, versions] of publishedByWorkflow) {
          if (!key.startsWith(`${projectId}::`)) continue;
          if (workflowId !== undefined && key !== workflowKey(projectId, workflowId)) continue;
          for (const record of versions.values()) {
            results.push(withActiveFlag(projectId, record));
          }
        }
        results.sort((a, b) => {
          const byId = a.definition.workflowId.localeCompare(b.definition.workflowId);
          return byId !== 0 ? byId : a.definition.version - b.definition.version;
        });
        return results;
      }),
    ),

    listDefinitions: Effect.fn("FakeWorkflowDefinitionStore.listDefinitions")((projectId) =>
      Effect.sync(() => {
        const summaries: Array<WorkflowDefinitionSummary> = [];
        for (const [key, versions] of publishedByWorkflow) {
          if (!key.startsWith(`${projectId}::`) || versions.size === 0) continue;
          const latestVersion = Math.max(...versions.keys());
          const latestRecord = versions.get(latestVersion)!;
          const activeVersion = activeVersionByWorkflow.get(key) ?? null;
          const activeRecord = activeVersion !== null ? versions.get(activeVersion) : undefined;
          summaries.push({
            workflowId: latestRecord.definition.workflowId,
            projectId,
            name: activeRecord?.definition.name ?? latestRecord.definition.name ?? null,
            activeVersion,
            latestVersion,
            canonicalSha256: activeRecord?.canonicalSha256 ?? latestRecord.canonicalSha256,
            updatedAtMs: latestRecord.publishedAtMs,
          });
        }
        summaries.sort((a, b) => a.workflowId.localeCompare(b.workflowId));
        return summaries;
      }),
    ),

    listDrafts: Effect.fn("FakeWorkflowDefinitionStore.listDrafts")((projectId, workflowId) =>
      Effect.sync(() => {
        const drafts: Array<WorkflowDraftRecord> = [];
        for (const draft of draftsByKey.values()) {
          if (draft.projectId !== projectId) continue;
          if (workflowId !== undefined && draft.workflowId !== workflowId) continue;
          drafts.push({ ...draft, definition: cloneDefinition(draft.definition) });
        }
        drafts.sort((a, b) => a.draftId.localeCompare(b.draftId));
        return drafts;
      }),
    ),

    getDraft: Effect.fn("FakeWorkflowDefinitionStore.getDraft")((projectId, draftId) =>
      Effect.sync(() => {
        const found = draftsByKey.get(draftKey(projectId, draftId));
        return found
          ? Option.some({ ...found, definition: cloneDefinition(found.definition) })
          : Option.none();
      }),
    ),

    saveDraftCas: Effect.fn("FakeWorkflowDefinitionStore.saveDraftCas")(function* (input) {
      const nowMs = yield* resolveNow(input.nowMs);
      const workflowId = input.definition.workflowId;
      const currentLatestVersion = latestVersionOf(input.projectId, workflowId);
      const draftId = input.draftId ?? WorkflowDraftId.make(`draft-${workflowId}-${++seq}`);
      const existing = draftsByKey.get(draftKey(input.projectId, draftId));

      if (input.expectedBaseVersion !== currentLatestVersion) {
        const latestDef = publishedByWorkflow
          .get(workflowKey(input.projectId, workflowId))
          ?.get(currentLatestVersion)?.definition;
        const diffEntries = latestDef
          ? computeWorkflowStructuralDiff(latestDef, input.definition)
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
            ...(existing !== undefined ? { currentDraftRevision: existing.draftRevision } : {}),
            diffEntries: [...diffEntries],
          },
        });
      }

      if (
        existing !== undefined &&
        input.expectedDraftRevision !== undefined &&
        existing.draftRevision !== input.expectedDraftRevision
      ) {
        const diffEntries = computeWorkflowStructuralDiff(existing.definition, input.definition);
        return yield* new FactoryAuthoringError({
          reason: "draft_conflict",
          message: `Draft revision ${input.expectedDraftRevision} is stale; current draft revision is ${existing.draftRevision}.`,
          conflict: {
            draftId,
            expectedBaseVersion: input.expectedBaseVersion,
            currentLatestVersion,
            expectedDraftRevision: input.expectedDraftRevision,
            currentDraftRevision: existing.draftRevision,
            diffEntries: [...diffEntries],
          },
        });
      }

      const nextDraft: WorkflowDraftRecord = {
        draftId,
        workflowId,
        projectId: input.projectId,
        baseVersion: currentLatestVersion,
        draftRevision: existing ? existing.draftRevision + 1 : 1,
        definition: cloneDefinition({
          ...input.definition,
          projectId: input.projectId,
        }),
        updatedBy: input.authorId,
        updatedAtMs: nowMs,
      };
      draftsByKey.set(draftKey(input.projectId, draftId), nextDraft);
      return { ...nextDraft, definition: cloneDefinition(nextDraft.definition) };
    }),

    publishDraft: Effect.fn("FakeWorkflowDefinitionStore.publishDraft")(function* (input) {
      const nowMs = yield* resolveNow(input.nowMs);
      const draft = draftsByKey.get(draftKey(input.projectId, input.draftId));
      if (!draft) {
        return yield* new FactoryAuthoringError({
          reason: "not_found",
          message: `Draft ${input.draftId} not found in project ${input.projectId}.`,
        });
      }
      const key = workflowKey(input.projectId, draft.workflowId);
      const currentLatestVersion = latestVersionOf(input.projectId, draft.workflowId);
      if (
        input.expectedBaseVersion !== currentLatestVersion ||
        draft.baseVersion !== currentLatestVersion
      ) {
        const latestDef = publishedByWorkflow.get(key)?.get(currentLatestVersion)?.definition;
        const diffEntries = latestDef
          ? computeWorkflowStructuralDiff(latestDef, draft.definition)
          : [];
        return yield* new FactoryAuthoringError({
          reason: "draft_conflict",
          message: `Cannot publish draft ${input.draftId}: expected baseVersion ${input.expectedBaseVersion}, current latest is ${currentLatestVersion}.`,
          conflict: {
            draftId: draft.draftId,
            expectedBaseVersion: input.expectedBaseVersion,
            currentLatestVersion,
            currentDraftRevision: draft.draftRevision,
            diffEntries: [...diffEntries],
          },
        });
      }

      const nextVersion = currentLatestVersion + 1;
      let versions = publishedByWorkflow.get(key);
      if (!versions) {
        versions = new Map();
        publishedByWorkflow.set(key, versions);
      }
      if (versions.has(nextVersion)) {
        return yield* new FactoryAuthoringError({
          reason: "immutable_version",
          message: `Published workflow ${draft.workflowId}@${nextVersion} already exists and is immutable.`,
        });
      }

      const publishedDef: WorkflowDefinitionV1 = cloneDefinition({
        ...draft.definition,
        projectId: input.projectId,
        version: nextVersion,
      });
      const record: PublishedWorkflowRecord = {
        definition: publishedDef,
        canonicalSha256: canonicalDefinitionSha256(publishedDef),
        publishedBy: input.authorId,
        publishedAtMs: nowMs,
        isActive: true,
      };
      versions.set(nextVersion, record);
      activeVersionByWorkflow.set(key, nextVersion);
      return withActiveFlag(input.projectId, record);
    }),

    rollbackPointer: Effect.fn("FakeWorkflowDefinitionStore.rollbackPointer")(function* (input) {
      const nowMs = yield* resolveNow(input.nowMs);
      const key = workflowKey(input.projectId, input.workflowId);
      const versions = publishedByWorkflow.get(key);
      const target = versions?.get(input.targetVersion);
      if (!target) {
        return yield* new FactoryAuthoringError({
          reason: "not_found",
          message: `Published workflow ${input.workflowId}@${input.targetVersion} not found.`,
        });
      }
      const previousVersion = activeVersionByWorkflow.get(key);
      if (previousVersion === undefined || previousVersion !== input.expectedActiveVersion) {
        return yield* new FactoryAuthoringError({
          reason: "active_version_conflict",
          message:
            "The active workflow version changed. Compare against the current active version before retrying.",
        });
      }
      activeVersionByWorkflow.set(key, input.targetVersion);
      rollbacks.push({
        projectId: input.projectId,
        workflowId: input.workflowId,
        fromVersion: previousVersion,
        toVersion: input.targetVersion,
        reason: input.reason,
        authorId: input.authorId,
        recordedAtMs: nowMs,
      });
      return {
        active: withActiveFlag(input.projectId, target),
        previousVersion,
      };
    }),

    exportCanonical: Effect.fn("FakeWorkflowDefinitionStore.exportCanonical")(function* (input) {
      const found = publishedByWorkflow
        .get(workflowKey(input.projectId, input.workflowId))
        ?.get(input.version);
      if (!found) {
        return yield* new FactoryAuthoringError({
          reason: "not_found",
          message: `Published workflow ${input.workflowId}@${input.version} not found.`,
        });
      }
      const content =
        input.format === "yaml"
          ? canonicalSerializeYaml(found.definition)
          : canonicalSerializeJson(found.definition);
      return {
        workflowId: input.workflowId,
        version: input.version,
        format: input.format,
        content,
        canonicalSha256: found.canonicalSha256,
      };
    }),
  });

  return {
    service,
    layer: Layer.succeed(WorkflowDefinitionStorePort, service),
    seedPublished,
    rollbackLog: () => [...rollbacks],
  };
}

export interface FakePromptTemplateStoreHandle {
  readonly service: PromptTemplateStorePort["Service"];
  readonly layer: Layer.Layer<PromptTemplateStorePort>;
}

export function makeFakePromptTemplateStore(options?: {
  readonly now?: () => number;
}): FakePromptTemplateStoreHandle {
  const resolveNow = makeResolveNow(options?.now);

  // Key: `${projectId}::${templateId}` -> immutable ordered versions
  const versionsByTemplate = new Map<string, Array<PromptTemplateVersionRecord>>();
  // Key: runId -> immutable run pins
  const pinsByRun = new Map<string, ReadonlyArray<PromptRunPin>>();

  const tplKey = (projectId: ProjectId, templateId: ManagedPromptTemplateId) =>
    `${projectId}::${templateId}`;

  const service = PromptTemplateStorePort.of({
    listVersions: Effect.fn("FakePromptTemplateStore.listVersions")((projectId, templateId) =>
      Effect.sync(() => {
        const rows: Array<PromptTemplateVersionRecord> = [];
        for (const [key, versions] of versionsByTemplate) {
          if (!key.startsWith(`${projectId}::`)) continue;
          if (templateId !== undefined && key !== tplKey(projectId, templateId)) continue;
          rows.push(...versions);
        }
        rows.sort((a, b) => {
          const byId = a.templateId.localeCompare(b.templateId);
          return byId !== 0 ? byId : a.version - b.version;
        });
        return rows;
      }),
    ),

    getVersion: Effect.fn("FakePromptTemplateStore.getVersion")((projectId, templateId, version) =>
      Effect.sync(() => {
        const list = versionsByTemplate.get(tplKey(projectId, templateId));
        const found = list?.find((entry) => entry.version === version);
        return found ? Option.some(found) : Option.none();
      }),
    ),

    getLatestVersion: Effect.fn("FakePromptTemplateStore.getLatestVersion")(
      (projectId, templateId) =>
        Effect.sync(() => {
          const list = versionsByTemplate.get(tplKey(projectId, templateId));
          const latest = list && list.length > 0 ? list[list.length - 1] : undefined;
          return latest ? Option.some(latest) : Option.none();
        }),
    ),

    createVersion: Effect.fn("FakePromptTemplateStore.createVersion")(function* (input) {
      const nowMs = yield* resolveNow(input.nowMs);
      const body = input.body.trim();
      if (body.length === 0) {
        return yield* new FactoryTemplateError({
          reason: "invalid_input",
          message: "Prompt template body must be non-empty.",
        });
      }
      const key = tplKey(input.projectId, input.templateId);
      let list = versionsByTemplate.get(key);
      if (!list) {
        list = [];
        versionsByTemplate.set(key, list);
      }
      const current = list.at(-1);
      // Interpreter fixtures seed v1 directly. The editor starts from the built-in v1.
      const latest = current?.version ?? (input.expectedBaseVersion === undefined ? 0 : 1);
      if (input.expectedBaseVersion !== undefined && input.expectedBaseVersion !== latest) {
        if (
          current &&
          current.version === input.expectedBaseVersion + 1 &&
          current.authorId === input.authorId &&
          current.body === body &&
          current.note === input.note
        )
          return current;
        return yield* new FactoryTemplateError({
          reason: "version_conflict",
          message:
            "The template changed. Compare your edits with the latest version before saving.",
        });
      }
      const nextVersion = latest + 1;
      const record: PromptTemplateVersionRecord = {
        projectId: input.projectId,
        templateId: input.templateId,
        version: nextVersion,
        body,
        contentSha256: sha256String(body),
        authorId: input.authorId,
        createdAtMs: nowMs,
        ...(input.note !== undefined ? { note: input.note } : {}),
      };
      list.push(record);
      return record;
    }),

    pinForRun: Effect.fn("FakePromptTemplateStore.pinForRun")(function* (input) {
      const nowMs = yield* resolveNow(input.nowMs);
      const existing = pinsByRun.get(input.runId);
      if (existing) return existing;

      const pins: Array<PromptRunPin> = [];
      for (const spec of input.templateVersions) {
        const list = versionsByTemplate.get(tplKey(input.projectId, spec.templateId));
        const record = list?.find((entry) => entry.version === spec.version);
        if (!record) {
          return yield* new FactoryTemplateError({
            reason: "not_found",
            message: `Prompt template ${spec.templateId}@${spec.version} not found in project ${input.projectId}.`,
          });
        }
        pins.push({
          runId: input.runId,
          projectId: input.projectId,
          templateId: spec.templateId,
          version: spec.version,
          contentSha256: record.contentSha256,
          pinnedAtMs: nowMs,
        });
      }
      pinsByRun.set(input.runId, pins);
      return pins;
    }),

    getRunPins: Effect.fn("FakePromptTemplateStore.getRunPins")((runId) =>
      Effect.sync(() => {
        return pinsByRun.get(runId) ?? [];
      }),
    ),
  });

  return {
    service,
    layer: Layer.succeed(PromptTemplateStorePort, service),
  };
}

export interface FakeTrustedActionRegistryHandle {
  readonly service: TrustedActionRegistryPort["Service"];
  readonly layer: Layer.Layer<TrustedActionRegistryPort>;
}

export function makeFakeTrustedActionRegistry(options?: {
  readonly now?: () => number;
}): FakeTrustedActionRegistryHandle {
  const resolveNow = makeResolveNow(options?.now);

  // Key: `${actionId}::${contentSha256}` -> descriptor, plus index by actionId
  const byActionAndHash = new Map<string, TrustedActionDescriptor>();
  const byActionId = new Map<TrustedActionId, Array<TrustedActionDescriptor>>();

  const service = TrustedActionRegistryPort.of({
    register: Effect.fn("FakeTrustedActionRegistry.register")(function* (input) {
      const nowMs = yield* resolveNow(input.nowMs);
      const descriptor: TrustedActionDescriptor = {
        actionId: input.actionId,
        version: input.version,
        scriptRelPath: input.scriptRelPath,
        contentSha256: input.contentSha256,
        displayLabel: input.displayLabel,
        description: input.description ?? "",
        registeredAtMs: nowMs,
      };
      byActionAndHash.set(`${input.actionId}::${input.contentSha256}`, descriptor);
      const list = byActionId.get(input.actionId) ?? [];
      list.push(descriptor);
      byActionId.set(input.actionId, list);
      return descriptor;
    }),

    resolveVerified: Effect.fn("FakeTrustedActionRegistry.resolveVerified")(
      function* (actionId, contentSha256) {
        const exact = byActionAndHash.get(`${actionId}::${contentSha256}`);
        if (exact) return exact;
        const existing = byActionId.get(actionId);
        if (!existing || existing.length === 0) {
          return yield* new FactoryAuthoringError({
            reason: "not_found",
            message: `Trusted action ${actionId} is not registered.`,
          });
        }
        return yield* new FactoryAuthoringError({
          reason: "trusted_action_mismatch",
          message: `Trusted action ${actionId} SHA-256 ${contentSha256} does not match any approved script version.`,
        });
      },
    ),

    list: Effect.fn("FakeTrustedActionRegistry.list")(() =>
      Effect.sync(() => {
        return [...byActionAndHash.values()].sort((a, b) => {
          const byId = a.actionId.localeCompare(b.actionId);
          return byId !== 0 ? byId : a.version - b.version;
        });
      }),
    ),
  });

  return {
    service,
    layer: Layer.succeed(TrustedActionRegistryPort, service),
  };
}

const FORBIDDEN_INLINE_CODE_KEYS = new Set([
  "inlineCode",
  "inlineScript",
  "scriptSource",
  "scriptBody",
  "eval",
  "jsCode",
  "tsCode",
]);

const hasForbiddenInlineCodeKey = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some(hasForbiddenInlineCodeKey);
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_INLINE_CODE_KEYS.has(key)) return true;
      if (hasForbiddenInlineCodeKey(entry)) return true;
    }
  }
  return false;
};

export interface FakeWorkflowValidatorHandle {
  readonly service: WorkflowValidatorPort["Service"];
  readonly layer: Layer.Layer<WorkflowValidatorPort>;
}

export function makeFakeWorkflowValidator(deps?: {
  readonly trustedActionRegistry?: TrustedActionRegistryPort["Service"];
}): FakeWorkflowValidatorHandle {
  const service = WorkflowValidatorPort.of({
    validate: Effect.fn("FakeWorkflowValidator.validate")(function* (input) {
      const { definition, actorPermissions, baseDefinition } = input;
      const issues: Array<WorkflowValidationIssue> = [];
      const nodesById = new Map<WorkflowNodeId, WorkflowGraphNode>();
      const seenEdgeIds = new Set<string>();

      if (definition.extensions && hasForbiddenInlineCodeKey(definition.extensions)) {
        issues.push({
          severity: "error",
          code: "inline_code_forbidden",
          message: "Declarative workflow extensions must never embed inline executable code.",
        });
      }

      for (const node of definition.nodes) {
        if (nodesById.has(node.nodeId)) {
          issues.push({
            severity: "error",
            code: "duplicate_node_id",
            nodeId: node.nodeId,
            message: `Duplicate nodeId ${node.nodeId}.`,
          });
        } else {
          nodesById.set(node.nodeId, node);
        }
        if (node.extensions && hasForbiddenInlineCodeKey(node.extensions)) {
          issues.push({
            severity: "error",
            code: "inline_code_forbidden",
            nodeId: node.nodeId,
            message: `Node ${node.nodeId} contains forbidden inline code metadata.`,
          });
        }
        if (node.budget) {
          if (
            node.budget.maxTurns < 1 ||
            node.budget.maxDurationMs < 1 ||
            node.budget.maxCostUsd < 0
          ) {
            issues.push({
              severity: "error",
              code: "invalid_budget",
              nodeId: node.nodeId,
              message: `Node ${node.nodeId} has invalid budget limits.`,
            });
          }
        }
      }

      if (!nodesById.has(definition.entryNodeId)) {
        issues.push({
          severity: "error",
          code: "missing_entry_node",
          nodeId: definition.entryNodeId,
          message: `Entry node ${definition.entryNodeId} does not exist in graph.`,
        });
      }

      const outgoing = new Map<WorkflowNodeId, Array<WorkflowNodeId>>();
      for (const edge of definition.edges) {
        if (seenEdgeIds.has(edge.edgeId)) {
          issues.push({
            severity: "error",
            code: "duplicate_edge_id",
            edgeId: edge.edgeId,
            message: `Duplicate edgeId ${edge.edgeId}.`,
          });
        }
        seenEdgeIds.add(edge.edgeId);

        if (!nodesById.has(edge.fromNodeId) || !nodesById.has(edge.toNodeId)) {
          issues.push({
            severity: "error",
            code: "dangling_edge_ref",
            edgeId: edge.edgeId,
            message: `Edge ${edge.edgeId} references missing node (${edge.fromNodeId} -> ${edge.toNodeId}).`,
          });
          continue;
        }
        const targets = outgoing.get(edge.fromNodeId) ?? [];
        targets.push(edge.toNodeId);
        outgoing.set(edge.fromNodeId, targets);
      }

      // Reachability BFS from entryNodeId
      if (nodesById.has(definition.entryNodeId)) {
        const visited = new Set<WorkflowNodeId>([definition.entryNodeId]);
        const queue: Array<WorkflowNodeId> = [definition.entryNodeId];
        while (queue.length > 0) {
          const current = queue.shift()!;
          for (const next of outgoing.get(current) ?? []) {
            if (!visited.has(next)) {
              visited.add(next);
              queue.push(next);
            }
          }
        }
        for (const node of definition.nodes) {
          if (!visited.has(node.nodeId)) {
            issues.push({
              severity: "error",
              code: "unreachable_node",
              nodeId: node.nodeId,
              message: `Node ${node.nodeId} is unreachable from entryNodeId ${definition.entryNodeId}.`,
            });
          }
        }
      }

      // Cycle detection (3-color DFS)
      const color = new Map<WorkflowNodeId, "gray" | "black">();
      const dfs = (nodeId: WorkflowNodeId): boolean => {
        color.set(nodeId, "gray");
        for (const next of outgoing.get(nodeId) ?? []) {
          const nextColor = color.get(next);
          if (nextColor === "gray") {
            issues.push({
              severity: "error",
              code: "cycle_detected",
              nodeId: next,
              message: `Cycle detected involving node ${next}.`,
            });
            return true;
          }
          if (nextColor === undefined && dfs(next)) {
            return true;
          }
        }
        color.set(nodeId, "black");
        return false;
      };
      for (const node of definition.nodes) {
        if (!color.has(node.nodeId)) {
          dfs(node.nodeId);
        }
      }

      // Kind-specific static rules (D-4, D-5, D-6)
      for (const node of definition.nodes) {
        switch (node.kind) {
          case "step": {
            if (node.templateId !== undefined) {
              const pinnedVersion = definition.pinnedTemplates[node.templateId];
              if (pinnedVersion === undefined || pinnedVersion < 1) {
                issues.push({
                  severity: "error",
                  code: "dangling_template_ref",
                  nodeId: node.nodeId,
                  message: `Step ${node.nodeId} references template ${node.templateId} without a valid version in pinnedTemplates.`,
                });
              }
            }
            break;
          }
          case "fanout": {
            const { maxBranches, maxConcurrency, joinNodeId } = node.fanOutBounds;
            if (maxBranches < 1 || maxConcurrency < 1 || maxConcurrency > maxBranches) {
              issues.push({
                severity: "error",
                code: "unbounded_fanout",
                nodeId: node.nodeId,
                message: `FanOut ${node.nodeId} must have 1 <= maxConcurrency <= maxBranches.`,
              });
            }
            const joinNode = nodesById.get(joinNodeId);
            if (!joinNode || joinNode.kind !== "join" || joinNode.fanOutNodeId !== node.nodeId) {
              issues.push({
                severity: "error",
                code: "unmatched_join",
                nodeId: node.nodeId,
                message: `FanOut ${node.nodeId} joinNodeId ${joinNodeId} does not point to a matching join node.`,
              });
            }
            break;
          }
          case "join": {
            const fanOutNode = nodesById.get(node.fanOutNodeId);
            if (
              !fanOutNode ||
              fanOutNode.kind !== "fanout" ||
              fanOutNode.fanOutBounds.joinNodeId !== node.nodeId
            ) {
              issues.push({
                severity: "error",
                code: "unmatched_join",
                nodeId: node.nodeId,
                message: `Join ${node.nodeId} does not match a valid fanout node (${node.fanOutNodeId}).`,
              });
            }
            break;
          }
          case "call": {
            if (
              node.requiredPool === "interactive" &&
              node.childRequiresInteractiveSlot === true &&
              node.slotHandoff === "none"
            ) {
              issues.push({
                severity: "error",
                code: "interactive_slot_deadlock",
                nodeId: node.nodeId,
                message: `Call ${node.nodeId} holds an interactive slot while invoking an interactive child with slotHandoff="none"; use "release_before_call" or "transfer_to_child".`,
              });
            }
            break;
          }
          case "trusted_action": {
            if (deps?.trustedActionRegistry) {
              const verified = yield* deps.trustedActionRegistry
                .resolveVerified(node.trustedAction.actionId, node.trustedAction.contentSha256)
                .pipe(
                  Effect.map(() => ({ ok: true as const })),
                  Effect.catch((err) => Effect.succeed({ ok: false as const, err })),
                );
              if (!verified.ok) {
                issues.push({
                  severity: "error",
                  code:
                    verified.err.reason === "trusted_action_mismatch"
                      ? "trusted_action_hash_mismatch"
                      : "dangling_trusted_action_ref",
                  nodeId: node.nodeId,
                  message: verified.err.message,
                });
              }
            }
            break;
          }
          case "send_task":
          case "branch":
          case "approval_gate":
            break;
        }
      }

      // D-6 approval-gate removal/weakening ACL enforcement
      if (baseDefinition) {
        const diff = computeWorkflowStructuralDiff(baseDefinition, definition);
        const canRemoveGate = actorPermissions.includes("remove_approval_gate");
        if (!canRemoveGate) {
          for (const entry of diff) {
            if (entry.kind === "approval_gate_removed" || entry.kind === "approval_gate_weakened") {
              issues.push({
                severity: "error",
                code: "approval_gate_removal_forbidden",
                ...(entry.nodeId !== undefined ? { nodeId: entry.nodeId } : {}),
                message: `${entry.summary}; caller lacks remove_approval_gate permission.`,
              });
            }
          }
        }
      }

      const valid = issues.every((issue) => issue.severity !== "error");
      const result: WorkflowValidationResult = { valid, issues };
      return result;
    }),
  });

  return {
    service,
    layer: Layer.succeed(WorkflowValidatorPort, service),
  };
}

export interface FakeWorkflowInterpreterHandle {
  readonly service: WorkflowInterpreterPort["Service"];
  readonly layer: Layer.Layer<WorkflowInterpreterPort>;
}

export function makeFakeWorkflowInterpreter(deps: {
  readonly definitionStore: WorkflowDefinitionStorePort["Service"];
  readonly now?: () => number;
}): FakeWorkflowInterpreterHandle {
  let seq = 0;
  const resolveNow = makeResolveNow(deps.now);

  const runsById = new Map<FactoryRunId, InterpretedRunRecord>();
  const runIdByIdempotency = new Map<string, FactoryRunId>();

  const service = WorkflowInterpreterPort.of({
    startInterpretedRun: Effect.fn("FakeWorkflowInterpreter.startInterpretedRun")(
      function* (input) {
        const existingRunId = runIdByIdempotency.get(input.idempotencyKey);
        if (existingRunId) {
          const existing = runsById.get(existingRunId);
          if (existing) return existing;
        }
        const nowMs = yield* resolveNow(input.nowMs);
        const recordOpt =
          input.version !== undefined
            ? yield* deps.definitionStore.getVersion(
                input.projectId,
                input.workflowId,
                input.version,
              )
            : yield* deps.definitionStore.getPublished(input.projectId, input.workflowId);
        if (Option.isNone(recordOpt)) {
          return yield* new FactoryAuthoringError({
            reason: "not_found",
            message: `No published workflow found for ${input.workflowId}${input.version !== undefined ? `@${input.version}` : ""}.`,
          });
        }
        const published = recordOpt.value;
        const runId = FactoryRunId.make(`interp-run-${++seq}`);
        const pin: InterpretedRunPin = {
          runId,
          projectId: input.projectId,
          workflowId: published.definition.workflowId,
          version: published.definition.version,
          canonicalSha256: published.canonicalSha256,
          pinnedTemplates: { ...published.definition.pinnedTemplates },
          nodeIds: published.definition.nodes.map((node) => node.nodeId),
          pinnedAtMs: nowMs,
        };
        const run: InterpretedRunRecord = {
          runId,
          pin,
          status: "running",
          currentNodeId: published.definition.entryNodeId,
          completedNodeIds: [],
          idempotencyKey: input.idempotencyKey,
          startedAtMs: nowMs,
          updatedAtMs: nowMs,
          failureReason: null,
        };
        runsById.set(runId, run);
        runIdByIdempotency.set(input.idempotencyKey, runId);
        return run;
      },
    ),

    resumeRun: Effect.fn("FakeWorkflowInterpreter.resumeRun")(function* (runId) {
      const existing = runsById.get(runId);
      if (!existing) {
        return yield* new FactoryAuthoringError({
          reason: "not_found",
          message: `Interpreted run ${runId} not found.`,
        });
      }
      const nowMs = yield* resolveNow();
      // Always resolve the exact pinned version, never floating to the active pointer.
      const pinnedRecordOpt = yield* deps.definitionStore.getVersion(
        existing.pin.projectId,
        existing.pin.workflowId,
        existing.pin.version,
      );
      if (Option.isNone(pinnedRecordOpt)) {
        return yield* new FactoryAuthoringError({
          reason: "immutable_version",
          message: `Pinned workflow ${existing.pin.workflowId}@${existing.pin.version} is missing.`,
        });
      }
      const pinnedDef = pinnedRecordOpt.value.definition;
      const completed: InterpretedRunRecord = {
        ...existing,
        status: "completed",
        currentNodeId: null,
        completedNodeIds: pinnedDef.nodes.map((node) => node.nodeId),
        updatedAtMs: nowMs,
      };
      runsById.set(runId, completed);
      return completed;
    }),

    getRunNodePin: Effect.fn("FakeWorkflowInterpreter.getRunNodePin")((runId) =>
      Effect.sync(() => {
        const existing = runsById.get(runId);
        return existing ? Option.some(existing.pin) : Option.none();
      }),
    ),
  });

  return {
    service,
    layer: Layer.succeed(WorkflowInterpreterPort, service),
  };
}

export interface FakeDryRunSandboxHandle {
  readonly service: DryRunSandboxPort["Service"];
  readonly layer: Layer.Layer<DryRunSandboxPort>;
}

export function makeFakeDryRunSandbox(options?: {
  readonly now?: () => number;
}): FakeDryRunSandboxHandle {
  let seq = 0;
  const resolveNow = makeResolveNow(options?.now);

  const reports = new Map<DryRunId, { projectId: string; report: DryRunReport }>();
  const service = DryRunSandboxPort.of({
    getDraftReview: Effect.fn("FakeDryRunSandbox.getDraftReview")((projectId, id) =>
      Effect.sync(() => {
        const entry = reports.get(id);
        return entry?.projectId === projectId ? entry.report : undefined;
      }),
    ),
    executeDryRun: Effect.fn("FakeDryRunSandbox.executeDryRun")(function* (input) {
      const startedAtMs = yield* resolveNow(input.options?.nowMs);
      const dryRunId = DryRunId.make(`dryrun-${++seq}`);
      const nodesById = new Map(input.definition.nodes.map((node) => [node.nodeId, node]));
      if (!nodesById.has(input.definition.entryNodeId)) {
        return yield* new FactoryAuthoringError({
          reason: "dry_run_failed",
          message: `Entry node ${input.definition.entryNodeId} missing in dry run.`,
        });
      }

      const outgoing = new Map<WorkflowNodeId, Array<WorkflowNodeId>>();
      for (const edge of input.definition.edges) {
        const list = outgoing.get(edge.fromNodeId) ?? [];
        list.push(edge.toNodeId);
        outgoing.set(edge.fromNodeId, list);
      }

      const visited = new Set<WorkflowNodeId>();
      const queue: Array<WorkflowNodeId> = [input.definition.entryNodeId];
      const stepTraces: Array<DryRunStepTrace> = [];
      const fakeEffectReceipts: Array<DryRunFakeEffectReceipt> = [];
      let blockedEgressAttempts = 0;
      let receiptSeq = 0;

      while (queue.length > 0) {
        const nodeId = queue.shift()!;
        if (visited.has(nodeId)) continue;
        visited.add(nodeId);
        const node = nodesById.get(nodeId);
        if (!node) continue;

        stepTraces.push({
          seq: stepTraces.length + 1,
          nodeId: node.nodeId,
          nodeKind: node.kind,
          status: "completed",
          durationMs: 5,
          summary: `Sandboxed simulation of ${node.kind} node ${node.label}`,
          ...(node.budget
            ? {
                budgetUsed: {
                  turns: 1,
                  durationMs: 5,
                  costUsd: 0,
                },
              }
            : {}),
        });

        if (node.kind === "trusted_action" || node.kind === "send_task" || node.kind === "call") {
          fakeEffectReceipts.push({
            receiptId: `fake-rcpt-${dryRunId}-${++receiptSeq}`,
            nodeId: node.nodeId,
            effectKind: `fake_${node.kind}`,
            target:
              node.kind === "trusted_action"
                ? `${node.trustedAction.actionId}@${node.trustedAction.version}`
                : node.kind === "call"
                  ? `${node.callTarget.workflowName}@${node.callTarget.version}`
                  : `${node.taskTarget.workflowName}@${node.taskTarget.version}`,
            blockedExternalEgress: false,
            summary: `Intercepted ${node.kind} in dry-run sandbox using synthetic fake bindings.`,
          });
        }

        for (const next of outgoing.get(nodeId) ?? []) {
          if (!visited.has(next)) {
            queue.push(next);
          }
        }
      }

      for (const target of input.options?.simulatedEgressTargets ?? []) {
        blockedEgressAttempts += 1;
        fakeEffectReceipts.push({
          receiptId: `fake-egress-${dryRunId}-${++receiptSeq}`,
          nodeId: input.definition.entryNodeId,
          effectKind: "blocked_external_egress",
          target,
          blockedExternalEgress: true,
          summary: `Blocked outbound egress attempt to ${target} inside dry-run sandbox.`,
        });
      }

      const report: DryRunReport = {
        canonicalSha256: canonicalDefinitionSha256(input.definition),
        dryRunId,
        workflowId: input.definition.workflowId,
        draftOrVersion: input.draftOrVersion,
        status: "passed",
        stepTraces,
        fakeEffectReceipts,
        sandboxIsolationVerified: true,
        blockedEgressAttempts,
        startedAtMs,
        completedAtMs: startedAtMs + stepTraces.length * 5,
        failureMessage: null,
      };
      reports.set(dryRunId, { projectId: input.definition.projectId, report });
      return report;
    }),
  });

  return {
    service,
    layer: Layer.succeed(DryRunSandboxPort, service),
  };
}

export const FROZEN_EDITOR_ROLE_SUMMARIES: ReadonlyArray<EditorRoleSummary> = [
  {
    role: "pm",
    canViewEditor: false,
    canAuthorWorkflow: false,
    canPublishWorkflow: false,
    canRemoveApprovalGate: false,
    canEditPromptTemplates: false,
    canApproveGate: true,
    description:
      "Product manager: completes requests in chat and approves gates; zero editor access.",
  },
  {
    role: "developer",
    canViewEditor: false,
    canAuthorWorkflow: false,
    canPublishWorkflow: false,
    canRemoveApprovalGate: false,
    canEditPromptTemplates: false,
    canApproveGate: false,
    description: "Project developer: steers work and publishes previews; zero editor access.",
  },
  {
    role: "gate_approver",
    canViewEditor: false,
    canAuthorWorkflow: false,
    canPublishWorkflow: false,
    canRemoveApprovalGate: false,
    canEditPromptTemplates: false,
    canApproveGate: true,
    description:
      "Gate approver: authorized to approve workflow approval gates; zero editor access.",
  },
  {
    role: "workflow_admin",
    canViewEditor: true,
    canAuthorWorkflow: true,
    canPublishWorkflow: true,
    canRemoveApprovalGate: false,
    canEditPromptTemplates: true,
    canApproveGate: false,
    description:
      "Workflow administrator: authors/publishes workflows and prompt templates; cannot remove approval gates.",
  },
  {
    role: "operator",
    canViewEditor: true,
    canAuthorWorkflow: true,
    canPublishWorkflow: true,
    canRemoveApprovalGate: false,
    canEditPromptTemplates: true,
    canApproveGate: false,
    description:
      "Fleet operator: manages fleet and authors/publishes workflows; cannot remove approval gates.",
  },
  {
    role: "owner",
    canViewEditor: true,
    canAuthorWorkflow: true,
    canPublishWorkflow: true,
    canRemoveApprovalGate: true,
    canEditPromptTemplates: true,
    canApproveGate: true,
    description:
      "Project owner: full workflow authoring, template versioning, and approval-gate removal authority.",
  },
];

const canRolePerformAuthoringAction = (
  roles: ReadonlyArray<FactoryProjectRole>,
  globalOperator: boolean,
  action: Extract<
    ProjectAccessAction,
    "author_workflow" | "publish_workflow" | "remove_approval_gate" | "edit_prompt_templates"
  >,
): boolean => {
  if (globalOperator) return true;
  if (action === "remove_approval_gate") {
    return roles.includes("owner");
  }
  return roles.includes("workflow_admin") || roles.includes("operator") || roles.includes("owner");
};

export interface FakeAuthoringAclHandle {
  readonly service: AuthoringAclPort["Service"];
  readonly layer: Layer.Layer<AuthoringAclPort>;
  readonly registerActor: (input: {
    readonly subject: string;
    readonly actorId: SteeringAuthorId;
    readonly globalOperator?: boolean;
    readonly rolesByProject?: Readonly<Record<string, ReadonlyArray<FactoryProjectRole>>>;
  }) => void;
}

export function makeFakeAuthoringAcl(): FakeAuthoringAclHandle {
  const actorsBySubject = new Map<
    string,
    {
      readonly actorId: SteeringAuthorId;
      readonly globalOperator: boolean;
      readonly rolesByProject: Readonly<Record<string, ReadonlyArray<FactoryProjectRole>>>;
    }
  >();

  const assertAction = Effect.fn("FakeAuthoringAcl.assertAction")(function* (
    session: DRpcSession,
    projectId: ProjectId,
    action: Extract<
      ProjectAccessAction,
      "author_workflow" | "publish_workflow" | "remove_approval_gate" | "edit_prompt_templates"
    >,
  ) {
    const actor = actorsBySubject.get(session.subject);
    if (!actor) {
      return yield* new FactoryAuthoringError({
        reason: "authoring_forbidden",
        message: `Unknown caller ${session.subject} is not permitted to perform ${action}.`,
      });
    }
    const roles = actor.rolesByProject[projectId] ?? [];
    if (!canRolePerformAuthoringAction(roles, actor.globalOperator, action)) {
      return yield* new FactoryAuthoringError({
        reason:
          action === "remove_approval_gate"
            ? "approval_gate_removal_forbidden"
            : "authoring_forbidden",
        message: `Actor ${actor.actorId} lacks ${action} permission on project ${projectId}.`,
      });
    }
    return actor.actorId;
  });

  const service = AuthoringAclPort.of({
    assertCanAuthor: Effect.fn("FakeAuthoringAcl.assertCanAuthor")((session, projectId) =>
      assertAction(session, projectId, "author_workflow"),
    ),
    assertCanPublish: Effect.fn("FakeAuthoringAcl.assertCanPublish")((session, projectId) =>
      assertAction(session, projectId, "publish_workflow"),
    ),
    assertCanRemoveApprovalGate: Effect.fn("FakeAuthoringAcl.assertCanRemoveApprovalGate")(
      (session, projectId) => assertAction(session, projectId, "remove_approval_gate"),
    ),
    assertCanEditTemplates: Effect.fn("FakeAuthoringAcl.assertCanEditTemplates")(
      (session, projectId) => assertAction(session, projectId, "edit_prompt_templates"),
    ),
    getCallerEditorAccess: Effect.fn("FakeAuthoringAcl.getCallerEditorAccess")(
      (session, projectId) =>
        Effect.sync(() => {
          const actor = actorsBySubject.get(session.subject);
          if (!actor) {
            const denied: CallerEditorAccess = {
              actorId: null,
              roles: [],
              canViewEditor: false,
              canAuthorWorkflow: false,
              canPublishWorkflow: false,
              canRemoveApprovalGate: false,
              canEditPromptTemplates: false,
            };
            return denied;
          }
          const roles: ReadonlyArray<FactoryProjectRole> =
            projectId !== undefined
              ? (actor.rolesByProject[projectId] ?? [])
              : [...new Set(Object.values(actor.rolesByProject).flat())];
          const canAuthor = canRolePerformAuthoringAction(
            roles,
            actor.globalOperator,
            "author_workflow",
          );
          const canPublish = canRolePerformAuthoringAction(
            roles,
            actor.globalOperator,
            "publish_workflow",
          );
          const canRemoveGate = canRolePerformAuthoringAction(
            roles,
            actor.globalOperator,
            "remove_approval_gate",
          );
          const canEditTemplates = canRolePerformAuthoringAction(
            roles,
            actor.globalOperator,
            "edit_prompt_templates",
          );
          return {
            actorId: actor.actorId,
            roles,
            canViewEditor: canAuthor || canPublish || canEditTemplates,
            canAuthorWorkflow: canAuthor,
            canPublishWorkflow: canPublish,
            canRemoveApprovalGate: canRemoveGate,
            canEditPromptTemplates: canEditTemplates,
          };
        }),
    ),
    listEditorRoleSummaries: Effect.fn("FakeAuthoringAcl.listEditorRoleSummaries")(() =>
      Effect.succeed(FROZEN_EDITOR_ROLE_SUMMARIES),
    ),
  });

  return {
    service,
    layer: Layer.succeed(AuthoringAclPort, service),
    registerActor: (input) => {
      actorsBySubject.set(input.subject, {
        actorId: input.actorId,
        globalOperator: input.globalOperator ?? false,
        rolesByProject: input.rolesByProject ?? {},
      });
    },
  };
}
