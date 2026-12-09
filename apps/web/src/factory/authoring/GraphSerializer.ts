import {
  WorkflowDefinitionV1,
  type ProjectId,
  type WorkflowDefId,
  type WorkflowExportFormat,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowNodeId,
  type WorkflowNodeLayout,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export interface CanvasWorkflowNode {
  readonly nodeId: WorkflowNodeId;
  readonly position: WorkflowNodeLayout;
  readonly node: WorkflowGraphNode;
  /** True for opaque `trusted_action` refs (`editable: false`) per N13 / D-4. */
  readonly locked: boolean;
}

export interface CanvasWorkflowModel {
  readonly schemaVersion: 1;
  readonly workflowId: WorkflowDefId;
  readonly version: number;
  readonly projectId: ProjectId;
  readonly name?: string;
  readonly description?: string;
  readonly entryNodeId: WorkflowNodeId;
  readonly pinnedTemplates: Readonly<Record<string, number>>;
  readonly nodes: ReadonlyArray<CanvasWorkflowNode>;
  readonly edges: ReadonlyArray<WorkflowGraphEdge>;
  /** Preserves any layout entries that do not match an active nodeId so round-trips stay 100% lossless. */
  readonly orphanedLayout: Readonly<Record<string, WorkflowNodeLayout>>;
  readonly extensions?: Readonly<Record<string, Schema.Json>>;
}

export interface SemanticEquivalenceReport {
  readonly equivalent: boolean;
  readonly drifts: ReadonlyArray<string>;
}

const decodeWorkflowDefinitionV1 = Schema.decodeUnknownSync(WorkflowDefinitionV1);

function deepCloneJson<T>(value: T): T {
  return structuredClone(value);
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

function stableJsonString(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function renderYamlScalar(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  return JSON.stringify(String(value));
}

function renderCanonicalYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value
      .map((item) => {
        if (item !== null && typeof item === "object") {
          return `${pad}-\n${renderCanonicalYaml(item, indent + 2)}`;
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
}

/**
 * Loads a declarative `WorkflowDefinitionV1` into an interactive canvas model without dropping
 * unknown `extensions`, layout coordinates, immutable `nodeId`s, or opaque `trusted_action` refs.
 */
export function loadDefinitionToCanvas(definition: WorkflowDefinitionV1): CanvasWorkflowModel {
  const validated = decodeWorkflowDefinitionV1(definition);
  const activeNodeIds = new Set<string>(validated.nodes.map((node) => node.nodeId));

  const nodes: ReadonlyArray<CanvasWorkflowNode> = validated.nodes.map((node, index) => {
    const existingLayout = validated.layout[node.nodeId];
    const position: WorkflowNodeLayout = existingLayout
      ? { x: existingLayout.x, y: existingLayout.y }
      : { x: 80 + (index % 3) * 260, y: 80 + Math.floor(index / 3) * 160 };
    return {
      nodeId: node.nodeId,
      position,
      node: deepCloneJson(node),
      locked: node.kind === "trusted_action",
    };
  });

  const orphanedLayout: Record<string, WorkflowNodeLayout> = {};
  for (const [layoutNodeId, coords] of Object.entries(validated.layout)) {
    if (!activeNodeIds.has(layoutNodeId)) {
      orphanedLayout[layoutNodeId] = { x: coords.x, y: coords.y };
    }
  }

  return {
    schemaVersion: validated.schemaVersion,
    workflowId: validated.workflowId,
    version: validated.version,
    projectId: validated.projectId,
    ...(validated.name !== undefined ? { name: validated.name } : {}),
    ...(validated.description !== undefined ? { description: validated.description } : {}),
    entryNodeId: validated.entryNodeId,
    pinnedTemplates: { ...validated.pinnedTemplates },
    nodes,
    edges: validated.edges.map((edge) => deepCloneJson(edge)),
    orphanedLayout,
    ...(validated.extensions !== undefined
      ? { extensions: deepCloneJson(validated.extensions) }
      : {}),
  };
}

/**
 * Serializes a `CanvasWorkflowModel` back into a canonical, schema-verified `WorkflowDefinitionV1`.
 * Preserves 100% of unknown `extensions`, layout coordinates, immutable `nodeId`s, and opaque
 * `trusted_action` references (`actionId`, `version`, `contentSha256`, `editable: false`).
 */
export function serializeCanvasToDefinition(model: CanvasWorkflowModel): WorkflowDefinitionV1 {
  const layout: Record<string, WorkflowNodeLayout> = {};
  for (const canvasNode of model.nodes) {
    layout[canvasNode.nodeId] = {
      x: canvasNode.position.x,
      y: canvasNode.position.y,
    };
  }
  for (const [orphanId, coords] of Object.entries(model.orphanedLayout)) {
    if (!(orphanId in layout)) {
      layout[orphanId] = { x: coords.x, y: coords.y };
    }
  }

  const candidate = {
    schemaVersion: 1 as const,
    workflowId: model.workflowId,
    version: model.version,
    projectId: model.projectId,
    ...(model.name !== undefined ? { name: model.name } : {}),
    ...(model.description !== undefined ? { description: model.description } : {}),
    entryNodeId: model.entryNodeId,
    pinnedTemplates: { ...model.pinnedTemplates },
    nodes: model.nodes.map((canvasNode) => deepCloneJson(canvasNode.node)),
    edges: model.edges.map((edge) => deepCloneJson(edge)),
    layout,
    ...(model.extensions !== undefined ? { extensions: deepCloneJson(model.extensions) } : {}),
  };

  return decodeWorkflowDefinitionV1(candidate);
}

/** Moves a node on the canvas while keeping its semantics and unknown extensions untouched. */
export function updateCanvasNodePosition(
  model: CanvasWorkflowModel,
  nodeId: WorkflowNodeId,
  position: WorkflowNodeLayout,
): CanvasWorkflowModel {
  return {
    ...model,
    nodes: model.nodes.map((entry) =>
      entry.nodeId === nodeId
        ? {
            ...entry,
            position: { x: position.x, y: position.y },
          }
        : entry,
    ),
  };
}

/**
 * Updates a node on the canvas while enforcing immutable `nodeId`s and opaque non-editable
 * `trusted_action` refs (N13 / D-4).
 */
export function updateCanvasNode(
  model: CanvasWorkflowModel,
  nodeId: WorkflowNodeId,
  updater: (node: WorkflowGraphNode) => WorkflowGraphNode,
): CanvasWorkflowModel {
  const nextNodes = model.nodes.map((entry) => {
    if (entry.nodeId !== nodeId) return entry;
    const updated = updater(deepCloneJson(entry.node));
    if (updated.nodeId !== entry.nodeId) {
      throw new Error(
        `Node ID "${entry.nodeId}" is immutable within a workflow version and cannot be renamed to "${updated.nodeId}".`,
      );
    }
    if (entry.node.kind === "trusted_action") {
      if (
        updated.kind !== "trusted_action" ||
        updated.trustedAction.actionId !== entry.node.trustedAction.actionId ||
        updated.trustedAction.version !== entry.node.trustedAction.version ||
        updated.trustedAction.contentSha256 !== entry.node.trustedAction.contentSha256 ||
        updated.trustedAction.displayLabel !== entry.node.trustedAction.displayLabel ||
        updated.trustedAction.editable !== false
      ) {
        throw new Error(
          `Trusted action node "${entry.nodeId}" is opaque and non-editable (N13 / D-4).`,
        );
      }
    }
    return {
      ...entry,
      node: deepCloneJson(updated),
      locked: updated.kind === "trusted_action",
    };
  });

  return {
    ...model,
    nodes: nextNodes,
  };
}

/** Appends a new node and its canvas position to the model. */
export function addCanvasNode(
  model: CanvasWorkflowModel,
  node: WorkflowGraphNode,
  position: WorkflowNodeLayout,
): CanvasWorkflowModel {
  if (model.nodes.some((entry) => entry.nodeId === node.nodeId)) {
    throw new Error(`Node ID "${node.nodeId}" already exists in workflow "${model.workflowId}".`);
  }
  const cloned = deepCloneJson(node);
  return {
    ...model,
    nodes: [
      ...model.nodes,
      {
        nodeId: cloned.nodeId,
        position: { x: position.x, y: position.y },
        node: cloned,
        locked: cloned.kind === "trusted_action",
      },
    ],
  };
}

/**
 * Removes a node and its incident edges. Refuses to remove an `approval_gate` node unless the
 * caller holds `remove_approval_gate`, and refuses to remove the active `entryNodeId`.
 */
export function removeCanvasNode(
  model: CanvasWorkflowModel,
  nodeId: WorkflowNodeId,
  options?: { readonly canRemoveApprovalGate?: boolean },
): CanvasWorkflowModel {
  const target = model.nodes.find((entry) => entry.nodeId === nodeId);
  if (!target) return model;
  if (nodeId === model.entryNodeId) {
    throw new Error(`Cannot remove entry node "${nodeId}". Reassign the entry node first.`);
  }
  if (target.node.kind === "approval_gate" && options?.canRemoveApprovalGate !== true) {
    throw new Error(
      `Removing approval gate "${nodeId}" requires the "remove_approval_gate" permission.`,
    );
  }
  return {
    ...model,
    nodes: model.nodes.filter((entry) => entry.nodeId !== nodeId),
    edges: model.edges.filter((edge) => edge.fromNodeId !== nodeId && edge.toNodeId !== nodeId),
  };
}

/** Adds a directed edge to the canvas model. */
export function addCanvasEdge(
  model: CanvasWorkflowModel,
  edge: WorkflowGraphEdge,
): CanvasWorkflowModel {
  if (model.edges.some((existing) => existing.edgeId === edge.edgeId)) {
    throw new Error(`Edge ID "${edge.edgeId}" already exists in workflow "${model.workflowId}".`);
  }
  return {
    ...model,
    edges: [...model.edges, deepCloneJson(edge)],
  };
}

/** Removes an edge by `edgeId`. */
export function removeCanvasEdge(model: CanvasWorkflowModel, edgeId: string): CanvasWorkflowModel {
  return {
    ...model,
    edges: model.edges.filter((edge) => edge.edgeId !== edgeId),
  };
}

/** Canonical deterministic JSON representation used for semantic diffing and R21 checks. */
export function canonicalizeForSemanticDiff(definition: WorkflowDefinitionV1): string {
  return `${JSON.stringify(canonicalizeValue(definition), null, 2)}\n`;
}

/** Formats a `WorkflowDefinitionV1` into canonical JSON or YAML for export. */
export function formatDefinitionExport(
  definition: WorkflowDefinitionV1,
  format: WorkflowExportFormat,
): string {
  if (format === "json") {
    return canonicalizeForSemanticDiff(definition);
  }
  return `${renderCanonicalYaml(canonicalizeValue(definition))}\n`;
}

/**
 * Compares two `WorkflowDefinitionV1` values for 100% execution-semantics and lossless-metadata
 * equality (`R21` / `D-3` / `D-4`).
 */
export function computeSemanticEquivalence(
  left: WorkflowDefinitionV1,
  right: WorkflowDefinitionV1,
): SemanticEquivalenceReport {
  const drifts: Array<string> = [];

  if (left.schemaVersion !== right.schemaVersion) {
    drifts.push(`schemaVersion mismatch: ${left.schemaVersion} vs ${right.schemaVersion}`);
  }
  if (left.workflowId !== right.workflowId) {
    drifts.push(`workflowId mismatch: ${left.workflowId} vs ${right.workflowId}`);
  }
  if (left.version !== right.version) {
    drifts.push(`version mismatch: ${left.version} vs ${right.version}`);
  }
  if (left.projectId !== right.projectId) {
    drifts.push(`projectId mismatch: ${left.projectId} vs ${right.projectId}`);
  }
  if (left.entryNodeId !== right.entryNodeId) {
    drifts.push(`entryNodeId mismatch: ${left.entryNodeId} vs ${right.entryNodeId}`);
  }
  if (stableJsonString(left.pinnedTemplates) !== stableJsonString(right.pinnedTemplates)) {
    drifts.push("pinnedTemplates drifted across round-trip");
  }
  if (stableJsonString(left.extensions ?? null) !== stableJsonString(right.extensions ?? null)) {
    drifts.push("workflow-level extensions drifted across round-trip");
  }
  if (stableJsonString(left.layout) !== stableJsonString(right.layout)) {
    drifts.push("layout coordinates drifted across round-trip");
  }

  const leftNodeIds = left.nodes.map((node) => node.nodeId);
  const rightNodeIds = right.nodes.map((node) => node.nodeId);
  if (stableJsonString(leftNodeIds) !== stableJsonString(rightNodeIds)) {
    drifts.push(
      `nodeId set/order drifted: [${leftNodeIds.join(",")}] vs [${rightNodeIds.join(",")}]`,
    );
  }

  const rightNodesById = new Map(right.nodes.map((node) => [node.nodeId, node]));
  for (const leftNode of left.nodes) {
    const rightNode = rightNodesById.get(leftNode.nodeId);
    if (!rightNode) {
      drifts.push(`missing node "${leftNode.nodeId}" after round-trip`);
      continue;
    }
    if (leftNode.kind !== rightNode.kind) {
      drifts.push(`node "${leftNode.nodeId}" kind changed: ${leftNode.kind} vs ${rightNode.kind}`);
      continue;
    }
    if (leftNode.kind === "trusted_action" && rightNode.kind === "trusted_action") {
      if (
        leftNode.trustedAction.actionId !== rightNode.trustedAction.actionId ||
        leftNode.trustedAction.version !== rightNode.trustedAction.version ||
        leftNode.trustedAction.contentSha256 !== rightNode.trustedAction.contentSha256 ||
        leftNode.trustedAction.editable !== false ||
        rightNode.trustedAction.editable !== false
      ) {
        drifts.push(`opaque trusted_action ref drifted on node "${leftNode.nodeId}"`);
      }
    }
    if (stableJsonString(leftNode) !== stableJsonString(rightNode)) {
      drifts.push(`node "${leftNode.nodeId}" semantics or extensions drifted`);
    }
  }

  if (stableJsonString(left.edges) !== stableJsonString(right.edges)) {
    drifts.push("edges drifted across round-trip");
  }

  if (
    drifts.length === 0 &&
    canonicalizeForSemanticDiff(left) !== canonicalizeForSemanticDiff(right)
  ) {
    drifts.push("canonical serialized JSON differs across round-trip");
  }

  return {
    equivalent: drifts.length === 0,
    drifts,
  };
}
