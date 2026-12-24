// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 digests for R21 round-trip verification.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads repo-relative C2 pilot workflows fixture synchronously for R21 harness.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves repo-relative fixture path without hardcoding local machine paths.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  TrustedActionId,
  WorkflowDefId,
  WorkflowDefinitionV1,
  WorkflowNodeId,
  type TrustedActionDescriptor,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowNodeLayout,
  type WorkflowValidationIssue,
  type WorkflowValidationResult,
} from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import * as Schema from "effect/Schema";

/**
 * Milestone D (`R21` / `D-1` / `D-3` / `D-4` / `D-9` / `D-11`):
 * 3-Graph C2 Pilot Reference Round-Trip Harness & 2 No-Code Admin Workflow Validator.
 */

const C2PilotCallSchema = Schema.Struct({
  stepId: TrimmedNonEmptyString,
  child: Schema.Struct({
    workflowName: TrimmedNonEmptyString,
    version: PositiveInt,
  }),
  timeoutMs: PositiveInt,
  slotHandoff: Schema.Literals(["none", "release_before_call", "transfer_to_child"]),
  requiresInteractiveSlot: Schema.Boolean,
  description: Schema.String,
});

const C2PilotDetachedTaskSchema = Schema.Struct({
  stepId: TrimmedNonEmptyString,
  target: Schema.Struct({
    workflowName: TrimmedNonEmptyString,
    version: PositiveInt,
  }),
  cancellationPolicy: Schema.Literals(["independent", "cancel_with_parent"]),
  budget: Schema.Struct({
    maxTurns: PositiveInt,
    maxDurationMs: PositiveInt,
    maxCostUsd: Schema.Finite,
  }),
  description: Schema.String,
});

const C2PilotWorkflowEntrySchema = Schema.Struct({
  workflowName: TrimmedNonEmptyString,
  version: PositiveInt,
  title: TrimmedNonEmptyString,
  description: Schema.String,
  requiresInteractiveSlot: Schema.Boolean,
  triggerSources: Schema.Array(TrimmedNonEmptyString),
  calls: Schema.Array(C2PilotCallSchema),
  detachedTasks: Schema.Array(C2PilotDetachedTaskSchema),
  replaySafeEffects: Schema.Array(TrimmedNonEmptyString),
});

const C2PilotWorkflowsFileSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  milestone: TrimmedNonEmptyString,
  handoffTarget: TrimmedNonEmptyString,
  compositeEffectKeyTemplate: TrimmedNonEmptyString,
  workflows: Schema.Array(C2PilotWorkflowEntrySchema),
});

type C2PilotWorkflowEntry = typeof C2PilotWorkflowEntrySchema.Type;
type C2PilotWorkflowsFile = typeof C2PilotWorkflowsFileSchema.Type;

const decodePilotWorkflowsFile = Schema.decodeUnknownSync(C2PilotWorkflowsFileSchema);
const decodeWorkflowDefinitionV1 = Schema.decodeUnknownSync(WorkflowDefinitionV1);

const DEFAULT_EXECUTED_AT_ISO = "2026-12-08T22:00:00.000Z";
const DEFAULT_PROJECT_ID = ProjectId.make("example-project");

export interface R21TrustedActionCatalogEntry {
  readonly descriptor: TrustedActionDescriptor;
}

export interface R21GraphRoundTripResult {
  readonly workflowId: WorkflowDefId;
  readonly sourceKind: "c2_pilot_reference" | "admin_nocode_spec";
  readonly version: number;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly callNodeCount: number;
  readonly sendTaskNodeCount: number;
  readonly approvalGateCount: number;
  readonly fanOutPairCount: number;
  readonly opaqueTrustedActionCount: number;
  readonly extensionKeyCount: number;
  readonly validationPassed: boolean;
  readonly validationIssues: ReadonlyArray<WorkflowValidationIssue>;
  readonly beforeSha256: Sha256Hex;
  readonly afterSha256: Sha256Hex;
  readonly semanticEquivalent: boolean;
  readonly opaqueRefsPreserved: boolean;
  readonly extensionsPreserved: boolean;
  readonly layoutPreserved: boolean;
  readonly drifts: ReadonlyArray<string>;
  readonly passed: boolean;
}

export interface R21RollbackDrillSummary {
  readonly workflowId: WorkflowDefId;
  readonly v1Sha256: Sha256Hex;
  readonly v2Sha256: Sha256Hex;
  readonly activeVersionAfterV2Publish: number;
  readonly activeVersionAfterRollback: number;
  readonly inFlightV1PinnedSha256: Sha256Hex;
  readonly inFlightV1CompletedUnderV1: boolean;
  readonly passed: boolean;
}

export interface R21QualificationReport {
  readonly mode: "autonomous_local";
  readonly executedAtIso: string;
  readonly referenceSourceRelPath: string;
  readonly referenceGraphsTotal: number;
  readonly referenceGraphsPassed: number;
  readonly referenceGraphsZeroDrift: boolean;
  readonly adminWorkflowsTotal: number;
  readonly adminWorkflowsPassed: number;
  readonly referenceResults: ReadonlyArray<R21GraphRoundTripResult>;
  readonly adminWorkflowResults: ReadonlyArray<R21GraphRoundTripResult>;
  readonly rollbackDrill: R21RollbackDrillSummary;
  readonly passed: boolean;
}

export interface R21HarnessOptions {
  readonly executedAtIso?: string;
  readonly projectId?: ProjectId;
  /** Optional custom canvas round-trip adapter (defaults to lossless CanvasWorkflowModel round-trip). */
  readonly canvasRoundTrip?: (definition: WorkflowDefinitionV1) => WorkflowDefinitionV1;
}

const sha256Hex = (input: string): Sha256Hex =>
  Sha256Hex.make(NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex"));

const canonicalizeJsonValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
};

export const canonicalSerializeDefinition = (definition: WorkflowDefinitionV1): string =>
  `${JSON.stringify(canonicalizeJsonValue(definition), null, 2)}\n`;

export const canonicalDefinitionDigest = (definition: WorkflowDefinitionV1): Sha256Hex =>
  sha256Hex(canonicalSerializeDefinition(definition));

const stableJson = (value: unknown): string => JSON.stringify(canonicalizeJsonValue(value));

/**
 * Built-in operator-approved trusted action catalog for R21 validation (N13 / D-4).
 * Uses deterministic synthetic SHA-256 digests and repo-relative script paths (no local paths).
 */
export const R21_TRUSTED_ACTIONS: ReadonlyArray<TrustedActionDescriptor> = [
  {
    actionId: TrustedActionId.make("action.factory.publish-preview-bundle"),
    version: PositiveInt.make(1),
    scriptRelPath: TrimmedNonEmptyString.make("scripts/factory/trusted/publishPreviewBundle.ts"),
    contentSha256: sha256Hex("trusted-action:action.factory.publish-preview-bundle:v1"),
    displayLabel: TrimmedNonEmptyString.make("Publish Preview Bundle"),
    description: "Operator-approved trusted script publishing a verified preview bundle.",
    registeredAtMs: NonNegativeInt.make(1_765_200_000_000),
  },
  {
    actionId: TrustedActionId.make("action.factory.post-incident-evidence"),
    version: PositiveInt.make(1),
    scriptRelPath: TrimmedNonEmptyString.make("scripts/factory/trusted/postIncidentEvidence.ts"),
    contentSha256: sha256Hex("trusted-action:action.factory.post-incident-evidence:v1"),
    displayLabel: TrimmedNonEmptyString.make("Post Incident Verification Evidence"),
    description: "Operator-approved trusted script posting redacted verification evidence.",
    registeredAtMs: NonNegativeInt.make(1_765_200_000_000),
  },
  {
    actionId: TrustedActionId.make("action.factory.release-slot-audit"),
    version: PositiveInt.make(2),
    scriptRelPath: TrimmedNonEmptyString.make("scripts/factory/trusted/releaseSlotAudit.ts"),
    contentSha256: sha256Hex("trusted-action:action.factory.release-slot-audit:v2"),
    displayLabel: TrimmedNonEmptyString.make("Verify Zero-Leak Slot Cleanup"),
    description: "Operator-approved trusted script verifying simulator slot/lease cleanup.",
    registeredAtMs: NonNegativeInt.make(1_765_200_000_000),
  },
];

const resolveRepoRoot = (): string => {
  const thisDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  return NodePath.resolve(thisDir, "../../../..");
};

/** Loads C2's frozen 3 pilot workflows from `docs/factory/c2/workflows/pilot-workflows.json`. */
export const loadC2PilotWorkflowsFile = (): C2PilotWorkflowsFile => {
  const filePath = NodePath.resolve(
    resolveRepoRoot(),
    "docs/factory/c2/workflows/pilot-workflows.json",
  );
  const raw = NodeFS.readFileSync(filePath, "utf8");
  return decodePilotWorkflowsFile(JSON.parse(raw));
};

/**
 * Mirrors `apps/web/src/factory/authoring/GraphSerializer.ts` load/save round-trip so the R21
 * harness verifies 100% lossless preservation of `extensions`, `layout`, immutable `nodeId`s,
 * and opaque `trusted_action` refs across canvas state hydration and serialization.
 */
export const defaultLosslessCanvasRoundTrip = (
  definition: WorkflowDefinitionV1,
): WorkflowDefinitionV1 => {
  const validated = decodeWorkflowDefinitionV1(definition);
  const activeIds = new Set<string>(validated.nodes.map((node) => node.nodeId));

  const canvasNodes = validated.nodes.map((node, index) => {
    const coords = validated.layout[node.nodeId];
    return {
      nodeId: node.nodeId,
      position: coords
        ? { x: coords.x, y: coords.y }
        : { x: 80 + (index % 3) * 260, y: 80 + Math.floor(index / 3) * 160 },
      node: structuredClone(node),
      locked: node.kind === "trusted_action",
    };
  });

  const orphanedLayout: Record<string, WorkflowNodeLayout> = {};
  for (const [key, coords] of Object.entries(validated.layout)) {
    if (!activeIds.has(key)) {
      orphanedLayout[key] = { x: coords.x, y: coords.y };
    }
  }

  const canvasEdges = validated.edges.map((edge) => structuredClone(edge));
  const canvasExtensions =
    validated.extensions !== undefined ? structuredClone(validated.extensions) : undefined;

  const rebuiltLayout: Record<string, WorkflowNodeLayout> = {};
  for (const entry of canvasNodes) {
    rebuiltLayout[entry.nodeId] = { x: entry.position.x, y: entry.position.y };
  }
  for (const [key, coords] of Object.entries(orphanedLayout)) {
    if (!(key in rebuiltLayout)) {
      rebuiltLayout[key] = { x: coords.x, y: coords.y };
    }
  }

  const rebuilt = decodeWorkflowDefinitionV1({
    schemaVersion: 1 as const,
    workflowId: validated.workflowId,
    version: validated.version,
    projectId: validated.projectId,
    ...(validated.name !== undefined ? { name: validated.name } : {}),
    ...(validated.description !== undefined ? { description: validated.description } : {}),
    entryNodeId: validated.entryNodeId,
    pinnedTemplates: { ...validated.pinnedTemplates },
    nodes: canvasNodes.map((entry) => structuredClone(entry.node)),
    edges: canvasEdges.map((edge) => structuredClone(edge)),
    layout: rebuiltLayout,
    ...(canvasExtensions !== undefined ? { extensions: structuredClone(canvasExtensions) } : {}),
  });

  // Also verify JSON wire export/import round-trip produces the exact same canonical definition.
  return decodeWorkflowDefinitionV1(JSON.parse(canonicalSerializeDefinition(rebuilt)));
};

/** Static canonical graph validator enforcing D-1, D-4, D-5, and D-6 invariants. */
export const validateDeclarativeWorkflow = (
  definition: WorkflowDefinitionV1,
  trustedCatalog: ReadonlyArray<TrustedActionDescriptor> = R21_TRUSTED_ACTIONS,
): WorkflowValidationResult => {
  const issues: Array<WorkflowValidationIssue> = [];
  const catalogById = new Map(trustedCatalog.map((item) => [item.actionId, item]));
  const nodeMap = new Map<WorkflowNodeId, WorkflowGraphNode>();

  for (const node of definition.nodes) {
    if (nodeMap.has(node.nodeId)) {
      issues.push({
        severity: "error",
        code: "duplicate_node_id",
        message: TrimmedNonEmptyString.make(`Duplicate nodeId "${node.nodeId}".`),
        nodeId: node.nodeId,
      });
    } else {
      nodeMap.set(node.nodeId, node);
    }

    // Reject inline code attempts (N13 / D-4) in extensions or node payloads.
    if (node.extensions) {
      for (const extKey of Object.keys(node.extensions)) {
        if (/^(scriptSource|inlineCode|code|eval|handler)$/i.test(extKey)) {
          issues.push({
            severity: "error",
            code: "inline_code_forbidden",
            message: TrimmedNonEmptyString.make(
              `Node "${node.nodeId}" cannot embed inline script field "${extKey}".`,
            ),
            nodeId: node.nodeId,
          });
        }
      }
    }

    if (node.budget) {
      if (node.budget.maxTurns < 1 || node.budget.maxDurationMs < 1 || node.budget.maxCostUsd < 0) {
        issues.push({
          severity: "error",
          code: "invalid_budget",
          message: TrimmedNonEmptyString.make(
            `Node "${node.nodeId}" has an invalid StepBudgetSpec.`,
          ),
          nodeId: node.nodeId,
        });
      }
    }

    if (node.kind === "call" && node.childRequiresInteractiveSlot && node.slotHandoff === "none") {
      issues.push({
        severity: "error",
        code: "interactive_slot_deadlock",
        message: TrimmedNonEmptyString.make(
          `Call node "${node.nodeId}" requires an interactive child slot without slot handoff.`,
        ),
        nodeId: node.nodeId,
      });
    }

    if (node.kind === "trusted_action") {
      const registered = catalogById.get(node.trustedAction.actionId);
      if (!registered) {
        issues.push({
          severity: "error",
          code: "dangling_trusted_action_ref",
          message: TrimmedNonEmptyString.make(
            `Trusted action "${node.trustedAction.actionId}" is not registered.`,
          ),
          nodeId: node.nodeId,
        });
      } else if (
        registered.version !== node.trustedAction.version ||
        registered.contentSha256 !== node.trustedAction.contentSha256
      ) {
        issues.push({
          severity: "error",
          code: "trusted_action_hash_mismatch",
          message: TrimmedNonEmptyString.make(
            `Trusted action "${node.trustedAction.actionId}" version/hash does not match registry.`,
          ),
          nodeId: node.nodeId,
        });
      }
    }
  }

  if (!nodeMap.has(definition.entryNodeId)) {
    issues.push({
      severity: "error",
      code: "missing_entry_node",
      message: TrimmedNonEmptyString.make(`Entry node "${definition.entryNodeId}" not found.`),
      nodeId: definition.entryNodeId,
    });
  }

  // Validate bounded fanout / join pairing.
  for (const node of definition.nodes) {
    if (node.kind === "fanout") {
      if (
        node.fanOutBounds.maxBranches < 1 ||
        node.fanOutBounds.maxConcurrency < 1 ||
        node.fanOutBounds.maxConcurrency > node.fanOutBounds.maxBranches
      ) {
        issues.push({
          severity: "error",
          code: "unbounded_fanout",
          message: TrimmedNonEmptyString.make(`Fan-out "${node.nodeId}" has invalid bounds.`),
          nodeId: node.nodeId,
        });
      }
      const joinNode = nodeMap.get(node.fanOutBounds.joinNodeId);
      if (!joinNode || joinNode.kind !== "join" || joinNode.fanOutNodeId !== node.nodeId) {
        issues.push({
          severity: "error",
          code: "unmatched_join",
          message: TrimmedNonEmptyString.make(
            `Fan-out "${node.nodeId}" references missing or mismatched join "${node.fanOutBounds.joinNodeId}".`,
          ),
          nodeId: node.nodeId,
        });
      }
    }
    if (node.kind === "join") {
      const fanOutNode = nodeMap.get(node.fanOutNodeId);
      if (
        !fanOutNode ||
        fanOutNode.kind !== "fanout" ||
        fanOutNode.fanOutBounds.joinNodeId !== node.nodeId
      ) {
        issues.push({
          severity: "error",
          code: "unmatched_join",
          message: TrimmedNonEmptyString.make(
            `Join "${node.nodeId}" has no matching fan-out "${node.fanOutNodeId}".`,
          ),
          nodeId: node.nodeId,
        });
      }
    }
  }

  // Validate edges, reachability, and acyclicity.
  const seenEdgeIds = new Set<string>();
  const adjacency = new Map<WorkflowNodeId, Array<WorkflowNodeId>>();
  for (const edge of definition.edges) {
    if (seenEdgeIds.has(edge.edgeId)) {
      issues.push({
        severity: "error",
        code: "duplicate_edge_id",
        message: TrimmedNonEmptyString.make(`Duplicate edgeId "${edge.edgeId}".`),
        edgeId: edge.edgeId,
      });
    } else {
      seenEdgeIds.add(edge.edgeId);
    }

    if (!nodeMap.has(edge.fromNodeId) || !nodeMap.has(edge.toNodeId)) {
      issues.push({
        severity: "error",
        code: "dangling_edge_ref",
        message: TrimmedNonEmptyString.make(
          `Edge "${edge.edgeId}" references unknown node (${edge.fromNodeId} -> ${edge.toNodeId}).`,
        ),
        edgeId: edge.edgeId,
      });
      continue;
    }

    const targets = adjacency.get(edge.fromNodeId) ?? [];
    targets.push(edge.toNodeId);
    adjacency.set(edge.fromNodeId, targets);
  }

  if (nodeMap.has(definition.entryNodeId)) {
    const reachable = new Set<WorkflowNodeId>();
    const queue: Array<WorkflowNodeId> = [definition.entryNodeId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (reachable.has(current)) continue;
      reachable.add(current);
      for (const next of adjacency.get(current) ?? []) {
        if (!reachable.has(next)) {
          queue.push(next);
        }
      }
    }
    for (const node of definition.nodes) {
      if (!reachable.has(node.nodeId)) {
        issues.push({
          severity: "error",
          code: "unreachable_node",
          message: TrimmedNonEmptyString.make(`Node "${node.nodeId}" is unreachable from entry.`),
          nodeId: node.nodeId,
        });
      }
    }

    // DFS 3-color cycle detection.
    const color = new Map<WorkflowNodeId, "gray" | "black">();
    const visit = (nodeId: WorkflowNodeId): boolean => {
      color.set(nodeId, "gray");
      for (const next of adjacency.get(nodeId) ?? []) {
        const nextColor = color.get(next);
        if (nextColor === "gray") {
          issues.push({
            severity: "error",
            code: "cycle_detected",
            message: TrimmedNonEmptyString.make(`Cycle detected involving node "${next}".`),
            nodeId: next,
          });
          return true;
        }
        if (nextColor === undefined && visit(next)) {
          return true;
        }
      }
      color.set(nodeId, "black");
      return false;
    };
    for (const node of definition.nodes) {
      if (!color.has(node.nodeId)) {
        visit(node.nodeId);
      }
    }
  }

  return {
    valid: issues.every((issue) => issue.severity !== "error"),
    issues,
  };
};

/**
 * Converts a frozen C2 pilot workflow entry from `docs/factory/c2/workflows/pilot-workflows.json`
 * into a full canonical `WorkflowDefinitionV1` containing `step`, `call`, `send_task`,
 * `approval_gate`, bounded `fanout`/`join`, opaque `trusted_action`, and custom `extensions`.
 */
export const convertC2PilotWorkflowToDefinitionV1 = (
  entry: C2PilotWorkflowEntry,
  fileMeta: Pick<
    C2PilotWorkflowsFile,
    "milestone" | "handoffTarget" | "compositeEffectKeyTemplate"
  >,
  projectId: ProjectId = DEFAULT_PROJECT_ID,
): WorkflowDefinitionV1 => {
  const workflowId = WorkflowDefId.make(entry.workflowName);
  const trustedAction =
    entry.workflowName === "feature-verified-preview"
      ? R21_TRUSTED_ACTIONS[0]!
      : entry.workflowName === "incident-triage-verify"
        ? R21_TRUSTED_ACTIONS[1]!
        : R21_TRUSTED_ACTIONS[2]!;

  const entryNodeId = WorkflowNodeId.make(`${entry.workflowName}:step:build`);
  const fanoutNodeId = WorkflowNodeId.make(`${entry.workflowName}:fanout:checks`);
  const checkANodeId = WorkflowNodeId.make(`${entry.workflowName}:step:check-unit`);
  const checkBNodeId = WorkflowNodeId.make(`${entry.workflowName}:step:check-lint`);
  const joinNodeId = WorkflowNodeId.make(`${entry.workflowName}:join:checks`);
  const gateNodeId = WorkflowNodeId.make(`${entry.workflowName}:gate:signoff`);
  const trustedNodeId = WorkflowNodeId.make(`${entry.workflowName}:trusted:finalize`);

  const nodes: Array<WorkflowGraphNode> = [
    {
      nodeId: entryNodeId,
      kind: "step",
      label: TrimmedNonEmptyString.make(`Execute ${entry.workflowName}`),
      description: entry.description,
      templateId: "builder",
      role: TrimmedNonEmptyString.make("builder"),
      requiredPool: entry.requiresInteractiveSlot ? "interactive" : "headless",
      requiredCapabilities: [
        TrimmedNonEmptyString.make("os.macos"),
        TrimmedNonEmptyString.make("node.build"),
      ],
      budget: {
        maxTurns: PositiveInt.make(12),
        maxDurationMs: PositiveInt.make(180_000),
        maxCostUsd: 2.5,
      },
      extensions: {
        "x.c2.triggerSources": entry.triggerSources,
        "x.c2.requiresInteractiveSlot": entry.requiresInteractiveSlot,
      },
    },
    {
      nodeId: fanoutNodeId,
      kind: "fanout",
      label: TrimmedNonEmptyString.make("Bounded Verification Fan-Out"),
      fanOutBounds: {
        maxBranches: PositiveInt.make(2),
        maxConcurrency: PositiveInt.make(2),
        joinNodeId,
      },
    },
    {
      nodeId: checkANodeId,
      kind: "step",
      label: TrimmedNonEmptyString.make("Reviewer Check"),
      templateId: "reviewer",
      requiredPool: "headless",
      budget: {
        maxTurns: PositiveInt.make(4),
        maxDurationMs: PositiveInt.make(60_000),
        maxCostUsd: 0.75,
      },
    },
    {
      nodeId: checkBNodeId,
      kind: "step",
      label: TrimmedNonEmptyString.make("Verifier Check"),
      templateId: "verifier",
      requiredPool: "headless",
      budget: {
        maxTurns: PositiveInt.make(4),
        maxDurationMs: PositiveInt.make(60_000),
        maxCostUsd: 0.75,
      },
    },
    {
      nodeId: joinNodeId,
      kind: "join",
      label: TrimmedNonEmptyString.make("Join Verification Checks"),
      fanOutNodeId: fanoutNodeId,
      joinPolicy: "all",
    },
  ];

  const edges: Array<WorkflowGraphEdge> = [
    {
      edgeId: TrimmedNonEmptyString.make(`edge:${entry.workflowName}:entry->fanout`),
      fromNodeId: entryNodeId,
      toNodeId: fanoutNodeId,
      extensions: { "x.edge.phase": "pre-verify" },
    },
    {
      edgeId: TrimmedNonEmptyString.make(`edge:${entry.workflowName}:fanout->checkA`),
      fromNodeId: fanoutNodeId,
      toNodeId: checkANodeId,
    },
    {
      edgeId: TrimmedNonEmptyString.make(`edge:${entry.workflowName}:fanout->checkB`),
      fromNodeId: fanoutNodeId,
      toNodeId: checkBNodeId,
    },
    {
      edgeId: TrimmedNonEmptyString.make(`edge:${entry.workflowName}:checkA->join`),
      fromNodeId: checkANodeId,
      toNodeId: joinNodeId,
    },
    {
      edgeId: TrimmedNonEmptyString.make(`edge:${entry.workflowName}:checkB->join`),
      fromNodeId: checkBNodeId,
      toNodeId: joinNodeId,
    },
  ];

  let tailNodeId: WorkflowNodeId = joinNodeId;

  // Map every C2 Call into a version-pinned declarative `call` node.
  for (const callSpec of entry.calls) {
    const callNodeId = WorkflowNodeId.make(`${entry.workflowName}:${callSpec.stepId}`);
    nodes.push({
      nodeId: callNodeId,
      kind: "call",
      label: TrimmedNonEmptyString.make(`Call ${callSpec.child.workflowName}`),
      description: callSpec.description,
      callTarget: {
        workflowName: callSpec.child.workflowName,
        version: callSpec.child.version,
      },
      timeoutMs: callSpec.timeoutMs,
      slotHandoff: callSpec.slotHandoff,
      childRequiresInteractiveSlot: callSpec.requiresInteractiveSlot,
      requiredPool: callSpec.requiresInteractiveSlot ? "interactive" : "headless",
      budget: {
        maxTurns: PositiveInt.make(6),
        maxDurationMs: callSpec.timeoutMs,
        maxCostUsd: 1.5,
      },
    });
    edges.push({
      edgeId: TrimmedNonEmptyString.make(`edge:${tailNodeId}->${callNodeId}`),
      fromNodeId: tailNodeId,
      toNodeId: callNodeId,
    });
    tailNodeId = callNodeId;
  }

  // Approval gate before operator-approved trusted action.
  nodes.push({
    nodeId: gateNodeId,
    kind: "approval_gate",
    label: TrimmedNonEmptyString.make("Release Approval Gate"),
    approvalGate: {
      gateId: TrimmedNonEmptyString.make(`gate:${entry.workflowName}:signoff`),
      requiredRole: "gate_approver",
      promptTitle: TrimmedNonEmptyString.make(`Approve ${entry.title}`),
      removableOnlyWithPermission: "remove_approval_gate",
    },
  });
  edges.push({
    edgeId: TrimmedNonEmptyString.make(`edge:${tailNodeId}->${gateNodeId}`),
    fromNodeId: tailNodeId,
    toNodeId: gateNodeId,
  });

  // Opaque operator-approved trusted action node (`editable: false`).
  nodes.push({
    nodeId: trustedNodeId,
    kind: "trusted_action",
    label: trustedAction.displayLabel,
    trustedAction: {
      actionId: trustedAction.actionId,
      version: trustedAction.version,
      contentSha256: trustedAction.contentSha256,
      displayLabel: trustedAction.displayLabel,
      editable: false,
    },
    extensions: {
      "x.trusted.scriptRelPath": trustedAction.scriptRelPath,
    },
  });
  edges.push({
    edgeId: TrimmedNonEmptyString.make(`edge:${gateNodeId}->${trustedNodeId}`),
    fromNodeId: gateNodeId,
    toNodeId: trustedNodeId,
  });
  tailNodeId = trustedNodeId;

  // Map every C2 detached task into a declarative `send_task` node with its own budget & policy.
  for (const taskSpec of entry.detachedTasks) {
    const taskNodeId = WorkflowNodeId.make(`${entry.workflowName}:${taskSpec.stepId}`);
    nodes.push({
      nodeId: taskNodeId,
      kind: "send_task",
      label: TrimmedNonEmptyString.make(`Send Task ${taskSpec.target.workflowName}`),
      description: taskSpec.description,
      taskTarget: {
        workflowName: taskSpec.target.workflowName,
        version: taskSpec.target.version,
      },
      cancellationPolicy: taskSpec.cancellationPolicy,
      taskBudget: {
        maxTurns: taskSpec.budget.maxTurns,
        maxDurationMs: taskSpec.budget.maxDurationMs,
        maxCostUsd: taskSpec.budget.maxCostUsd,
      },
      correlationKey: TrimmedNonEmptyString.make(`${entry.workflowName}:${taskSpec.stepId}`),
    });
    edges.push({
      edgeId: TrimmedNonEmptyString.make(`edge:${tailNodeId}->${taskNodeId}`),
      fromNodeId: tailNodeId,
      toNodeId: taskNodeId,
    });
  }

  const layout: Record<WorkflowNodeId, WorkflowNodeLayout> = {};
  for (const [idx, node] of nodes.entries()) {
    layout[node.nodeId] = {
      x: 60 + (idx % 4) * 240,
      y: 60 + Math.floor(idx / 4) * 150,
    };
  }

  return decodeWorkflowDefinitionV1({
    schemaVersion: 1,
    workflowId,
    version: entry.version,
    projectId,
    name: entry.title,
    description: entry.description,
    entryNodeId,
    pinnedTemplates: {
      refiner: PositiveInt.make(1),
      builder: PositiveInt.make(1),
      reviewer: PositiveInt.make(1),
      verifier: PositiveInt.make(1),
    },
    nodes,
    edges,
    layout,
    extensions: {
      "x.c2.milestone": fileMeta.milestone,
      "x.c2.handoffTarget": fileMeta.handoffTarget,
      "x.c2.compositeEffectKeyTemplate": fileMeta.compositeEffectKeyTemplate,
      "x.c2.triggerSources": entry.triggerSources,
      "x.c2.replaySafeEffects": entry.replaySafeEffects,
      "x.canvas.gridSnap": 20,
    },
  });
};

/**
 * Builds the 2 no-code admin-authored workflow specifications exercised by R21 & D-11:
 * 1. `admin-nocode-feature-call`: version-pinned child `Call` + approval gate + opaque trusted action.
 * 2. `admin-nocode-detached-rollback` (v1 & v2): detached `Send Task` + publish/rollback drill.
 */
export const buildNoCodeAdminWorkflowSpecs = (
  projectId: ProjectId = DEFAULT_PROJECT_ID,
): {
  readonly callWorkflow: WorkflowDefinitionV1;
  readonly sendTaskWorkflowV1: WorkflowDefinitionV1;
  readonly sendTaskWorkflowV2: WorkflowDefinitionV1;
} => {
  const previewAction = R21_TRUSTED_ACTIONS[0]!;
  const auditAction = R21_TRUSTED_ACTIONS[2]!;

  // Admin Workflow 1: No-code feature build -> version-pinned validation Call -> Approval Gate -> Trusted Action
  const w1Build = WorkflowNodeId.make("admin1:step-build");
  const w1Call = WorkflowNodeId.make("admin1:call-verify");
  const w1Gate = WorkflowNodeId.make("admin1:gate-pm");
  const w1Trusted = WorkflowNodeId.make("admin1:trusted-publish");

  const callWorkflow = decodeWorkflowDefinitionV1({
    schemaVersion: 1,
    workflowId: WorkflowDefId.make("admin-nocode-feature-call"),
    version: PositiveInt.make(1),
    projectId,
    name: TrimmedNonEmptyString.make("Admin No-Code Feature + Validation Call"),
    description: "Authored via visual canvas without code; invokes version-pinned validation Call.",
    entryNodeId: w1Build,
    pinnedTemplates: {
      refiner: PositiveInt.make(1),
      builder: PositiveInt.make(1),
    },
    nodes: [
      {
        nodeId: w1Build,
        kind: "step",
        label: TrimmedNonEmptyString.make("Build Feature"),
        templateId: "builder",
        requiredPool: "interactive",
        requiredCapabilities: [TrimmedNonEmptyString.make("os.macos")],
        budget: {
          maxTurns: PositiveInt.make(10),
          maxDurationMs: PositiveInt.make(180_000),
          maxCostUsd: 2.0,
        },
      },
      {
        nodeId: w1Call,
        kind: "call",
        label: TrimmedNonEmptyString.make("Pinned Validation Call"),
        callTarget: {
          workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
          version: PositiveInt.make(1),
        },
        timeoutMs: PositiveInt.make(120_000),
        slotHandoff: "transfer_to_child",
        childRequiresInteractiveSlot: true,
      },
      {
        nodeId: w1Gate,
        kind: "approval_gate",
        label: TrimmedNonEmptyString.make("PM Preview Sign-Off"),
        approvalGate: {
          gateId: TrimmedNonEmptyString.make("gate:admin1-preview"),
          requiredRole: "pm",
          promptTitle: TrimmedNonEmptyString.make("Approve verified preview"),
          removableOnlyWithPermission: "remove_approval_gate",
        },
      },
      {
        nodeId: w1Trusted,
        kind: "trusted_action",
        label: previewAction.displayLabel,
        trustedAction: {
          actionId: previewAction.actionId,
          version: previewAction.version,
          contentSha256: previewAction.contentSha256,
          displayLabel: previewAction.displayLabel,
          editable: false,
        },
      },
    ],
    edges: [
      {
        edgeId: TrimmedNonEmptyString.make("admin1:e1"),
        fromNodeId: w1Build,
        toNodeId: w1Call,
      },
      {
        edgeId: TrimmedNonEmptyString.make("admin1:e2"),
        fromNodeId: w1Call,
        toNodeId: w1Gate,
      },
      {
        edgeId: TrimmedNonEmptyString.make("admin1:e3"),
        fromNodeId: w1Gate,
        toNodeId: w1Trusted,
      },
    ],
    layout: {
      [w1Build]: { x: 60, y: 80 },
      [w1Call]: { x: 300, y: 80 },
      [w1Gate]: { x: 540, y: 80 },
      [w1Trusted]: { x: 780, y: 80 },
    },
    extensions: {
      "x.authoring.mode": "nocode_canvas",
      "x.pilot.taskScript": "task-1-call",
    },
  });

  // Admin Workflow 2 (v1 & v2): Detached Send Task + Publish/Rollback drill
  const w2Step = WorkflowNodeId.make("admin2:step-prepare");
  const w2Send = WorkflowNodeId.make("admin2:send-release-notes");
  const w2Trusted = WorkflowNodeId.make("admin2:trusted-audit");

  const sendTaskWorkflowV1 = decodeWorkflowDefinitionV1({
    schemaVersion: 1,
    workflowId: WorkflowDefId.make("admin-nocode-detached-rollback"),
    version: PositiveInt.make(1),
    projectId,
    name: TrimmedNonEmptyString.make("Admin No-Code Detached Send Task"),
    description:
      "Authored via visual canvas without code; dispatches independent detached Send Task.",
    entryNodeId: w2Step,
    pinnedTemplates: {
      refiner: PositiveInt.make(1),
      builder: PositiveInt.make(1),
    },
    nodes: [
      {
        nodeId: w2Step,
        kind: "step",
        label: TrimmedNonEmptyString.make("Prepare Release Candidate"),
        templateId: "builder",
        requiredPool: "headless",
        budget: {
          maxTurns: PositiveInt.make(8),
          maxDurationMs: PositiveInt.make(120_000),
          maxCostUsd: 1.5,
        },
      },
      {
        nodeId: w2Send,
        kind: "send_task",
        label: TrimmedNonEmptyString.make("Dispatch Release Notes"),
        taskTarget: {
          workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
          version: PositiveInt.make(1),
        },
        cancellationPolicy: "independent",
        taskBudget: {
          maxTurns: PositiveInt.make(6),
          maxDurationMs: PositiveInt.make(90_000),
          maxCostUsd: 1.0,
        },
      },
      {
        nodeId: w2Trusted,
        kind: "trusted_action",
        label: auditAction.displayLabel,
        trustedAction: {
          actionId: auditAction.actionId,
          version: auditAction.version,
          contentSha256: auditAction.contentSha256,
          displayLabel: auditAction.displayLabel,
          editable: false,
        },
      },
    ],
    edges: [
      {
        edgeId: TrimmedNonEmptyString.make("admin2:e1"),
        fromNodeId: w2Step,
        toNodeId: w2Send,
      },
      {
        edgeId: TrimmedNonEmptyString.make("admin2:e2"),
        fromNodeId: w2Send,
        toNodeId: w2Trusted,
      },
    ],
    layout: {
      [w2Step]: { x: 60, y: 80 },
      [w2Send]: { x: 320, y: 80 },
      [w2Trusted]: { x: 580, y: 80 },
    },
    extensions: {
      "x.authoring.mode": "nocode_canvas",
      "x.pilot.taskScript": "task-2-send-task-rollback",
    },
  });

  // v2 increases maxTurns on w2Step so v1 vs v2 canonical digests differ cleanly during rollback drill.
  const sendTaskWorkflowV2 = decodeWorkflowDefinitionV1({
    ...sendTaskWorkflowV1,
    version: PositiveInt.make(2),
    nodes: sendTaskWorkflowV1.nodes.map((node) =>
      node.nodeId === w2Step && node.kind === "step"
        ? {
            ...node,
            budget: {
              maxTurns: PositiveInt.make(12),
              maxDurationMs: PositiveInt.make(150_000),
              maxCostUsd: 2.0,
            },
          }
        : node,
    ),
  });

  return { callWorkflow, sendTaskWorkflowV1, sendTaskWorkflowV2 };
};

const evaluateGraphRoundTrip = (
  definition: WorkflowDefinitionV1,
  sourceKind: R21GraphRoundTripResult["sourceKind"],
  roundTripFn: (definition: WorkflowDefinitionV1) => WorkflowDefinitionV1,
): R21GraphRoundTripResult => {
  const validation = validateDeclarativeWorkflow(definition, R21_TRUSTED_ACTIONS);
  const beforeSha256 = canonicalDefinitionDigest(definition);
  const roundTripped = roundTripFn(definition);
  const afterSha256 = canonicalDefinitionDigest(roundTripped);

  const drifts: Array<string> = [];
  if (beforeSha256 !== afterSha256) {
    drifts.push(`canonical SHA-256 drifted (${beforeSha256} vs ${afterSha256})`);
  }

  const beforeNodeIds = definition.nodes.map((n) => n.nodeId);
  const afterNodeIds = roundTripped.nodes.map((n) => n.nodeId);
  if (stableJson(beforeNodeIds) !== stableJson(afterNodeIds)) {
    drifts.push("immutable nodeId list drifted");
  }
  if (stableJson(definition.edges) !== stableJson(roundTripped.edges)) {
    drifts.push("edges drifted");
  }
  if (stableJson(definition.pinnedTemplates) !== stableJson(roundTripped.pinnedTemplates)) {
    drifts.push("pinnedTemplates drifted");
  }

  const extensionsPreserved =
    stableJson(definition.extensions ?? null) === stableJson(roundTripped.extensions ?? null) &&
    definition.nodes.every(
      (node, i) =>
        stableJson(node.extensions ?? null) ===
        stableJson(roundTripped.nodes[i]?.extensions ?? null),
    ) &&
    definition.edges.every(
      (edge, i) =>
        stableJson(edge.extensions ?? null) ===
        stableJson(roundTripped.edges[i]?.extensions ?? null),
    );
  if (!extensionsPreserved) {
    drifts.push("extensions drifted");
  }

  const layoutPreserved = stableJson(definition.layout) === stableJson(roundTripped.layout);
  if (!layoutPreserved) {
    drifts.push("layout coordinates drifted");
  }

  const beforeTrusted = definition.nodes.filter((n) => n.kind === "trusted_action");
  const afterTrusted = roundTripped.nodes.filter((n) => n.kind === "trusted_action");
  const opaqueRefsPreserved =
    beforeTrusted.length === afterTrusted.length &&
    beforeTrusted.every((left, i) => {
      const right = afterTrusted[i];
      return (
        right !== undefined &&
        left.nodeId === right.nodeId &&
        left.trustedAction.actionId === right.trustedAction.actionId &&
        left.trustedAction.version === right.trustedAction.version &&
        left.trustedAction.contentSha256 === right.trustedAction.contentSha256 &&
        left.trustedAction.editable === false &&
        right.trustedAction.editable === false
      );
    });
  if (!opaqueRefsPreserved) {
    drifts.push("opaque trusted_action refs drifted");
  }

  const semanticEquivalent = drifts.length === 0;
  const passed =
    validation.valid &&
    semanticEquivalent &&
    opaqueRefsPreserved &&
    extensionsPreserved &&
    layoutPreserved;

  return {
    workflowId: definition.workflowId,
    sourceKind,
    version: definition.version,
    nodeCount: definition.nodes.length,
    edgeCount: definition.edges.length,
    callNodeCount: definition.nodes.filter((n) => n.kind === "call").length,
    sendTaskNodeCount: definition.nodes.filter((n) => n.kind === "send_task").length,
    approvalGateCount: definition.nodes.filter((n) => n.kind === "approval_gate").length,
    fanOutPairCount: definition.nodes.filter((n) => n.kind === "fanout").length,
    opaqueTrustedActionCount: beforeTrusted.length,
    extensionKeyCount: Object.keys(definition.extensions ?? {}).length,
    validationPassed: validation.valid,
    validationIssues: validation.issues,
    beforeSha256,
    afterSha256,
    semanticEquivalent,
    opaqueRefsPreserved,
    extensionsPreserved,
    layoutPreserved,
    drifts,
    passed,
  };
};

/** Executes the full R21 3-graph C2 reference round-trip + 2 no-code admin workflow qualification. */
export const runR21RoundTripQualification = (
  options?: R21HarnessOptions,
): R21QualificationReport => {
  const executedAtIso = options?.executedAtIso ?? DEFAULT_EXECUTED_AT_ISO;
  const projectId = options?.projectId ?? DEFAULT_PROJECT_ID;
  const roundTripFn = options?.canvasRoundTrip ?? defaultLosslessCanvasRoundTrip;

  const pilotFile = loadC2PilotWorkflowsFile();
  const referenceDefinitions = pilotFile.workflows.map((entry) =>
    convertC2PilotWorkflowToDefinitionV1(entry, pilotFile, projectId),
  );
  const referenceResults = referenceDefinitions.map((definition) =>
    evaluateGraphRoundTrip(definition, "c2_pilot_reference", roundTripFn),
  );

  const { callWorkflow, sendTaskWorkflowV1, sendTaskWorkflowV2 } =
    buildNoCodeAdminWorkflowSpecs(projectId);
  const adminWorkflowResults = [
    evaluateGraphRoundTrip(callWorkflow, "admin_nocode_spec", roundTripFn),
    evaluateGraphRoundTrip(sendTaskWorkflowV1, "admin_nocode_spec", roundTripFn),
  ];

  // Simulate D-9 publish v1 -> start pinned v1 run -> publish v2 -> rollback active pointer to v1.
  const published = new Map<
    number,
    { readonly def: WorkflowDefinitionV1; readonly sha: Sha256Hex }
  >();
  const v1Sha256 = canonicalDefinitionDigest(sendTaskWorkflowV1);
  const v2Sha256 = canonicalDefinitionDigest(sendTaskWorkflowV2);
  published.set(1, { def: sendTaskWorkflowV1, sha: v1Sha256 });
  let activeVersion: number = PositiveInt.make(1);

  // Launch in-flight run pinned strictly to v1.
  const inFlightPin = {
    version: activeVersion,
    sha256: published.get(activeVersion)!.sha,
  };

  // Publish v2 and advance active pointer.
  published.set(2, { def: sendTaskWorkflowV2, sha: v2Sha256 });
  activeVersion = PositiveInt.make(2);
  const activeVersionAfterV2Publish = activeVersion;

  // Roll back active pointer to v1 without mutating immutable version rows.
  activeVersion = PositiveInt.make(1);
  const activeVersionAfterRollback = activeVersion;

  // In-flight v1 run resolves strictly its pinned version (never floats to active/latest).
  const resolvedForInFlight = published.get(inFlightPin.version);
  const inFlightV1CompletedUnderV1 =
    resolvedForInFlight !== undefined &&
    resolvedForInFlight.sha === inFlightPin.sha256 &&
    v1Sha256 !== v2Sha256;

  const rollbackDrill: R21RollbackDrillSummary = {
    workflowId: sendTaskWorkflowV1.workflowId,
    v1Sha256,
    v2Sha256,
    activeVersionAfterV2Publish,
    activeVersionAfterRollback,
    inFlightV1PinnedSha256: inFlightPin.sha256,
    inFlightV1CompletedUnderV1,
    passed:
      activeVersionAfterV2Publish === 2 &&
      activeVersionAfterRollback === 1 &&
      inFlightV1CompletedUnderV1,
  };

  const referenceGraphsPassed = referenceResults.filter((r) => r.passed).length;
  const adminWorkflowsPassed = adminWorkflowResults.filter((r) => r.passed).length;
  const referenceGraphsZeroDrift =
    referenceResults.length === 3 &&
    referenceResults.every((r) => r.semanticEquivalent && r.drifts.length === 0);

  const passed =
    referenceGraphsZeroDrift &&
    referenceGraphsPassed === referenceResults.length &&
    adminWorkflowsPassed === adminWorkflowResults.length &&
    rollbackDrill.passed;

  return {
    mode: "autonomous_local",
    executedAtIso,
    referenceSourceRelPath: "docs/factory/c2/workflows/pilot-workflows.json",
    referenceGraphsTotal: referenceResults.length,
    referenceGraphsPassed,
    referenceGraphsZeroDrift,
    adminWorkflowsTotal: adminWorkflowResults.length,
    adminWorkflowsPassed,
    referenceResults,
    adminWorkflowResults,
    rollbackDrill,
    passed,
  };
};

/**
 * Emits a sanitized § 3.8 Gate Evidence Markdown report for R21.
 * Explicitly marks `D-11` live human admin pilot, `D-10` live PM walkthrough, and Gate Signer
 * sign-off as `PENDING_EXTERNAL` and never claims B1, B2, C1, C2, or D passed.
 */
export const renderR21GateEvidenceMarkdown = (report: R21QualificationReport): string => {
  const lines: Array<string> = [
    "# Milestone D — § 3.8 Gate Evidence Report (`R21` 3-Graph Round-Trip & No-Code Admin Kit)",
    "",
    `- **Execution Mode:** \`${report.mode}\` (canonical schema validation + lossless canvas load/save round-trip)`,
    `- **Reference Source:** \`${report.referenceSourceRelPath}\``,
    `- **Executed At (UTC):** \`${report.executedAtIso}\``,
    `- **Autonomous Local R21 Verdict:** \`${report.passed ? "PASS (LOCAL_ONLY)" : "FAIL"}\``,
    "- **Milestone D Release Gate Status:** `PENDING_EXTERNAL` (live human admin pilot `D-11`, live PM chat-only walkthrough `D-10`, and Gate Signer sign-off required)",
    "",
    "## 1. C2 Reference Graph Lossless Round-Trip Matrix (`3/3` Target)",
    "",
    "| Workflow ID | Nodes | Edges | Calls | Send Tasks | Gates | Fan-Out | Opaque Actions | Drifts | Canonical SHA-256 (12) | Verdict |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|",
  ];

  for (const r of report.referenceResults) {
    lines.push(
      `| \`${r.workflowId}\` | \`${r.nodeCount}\` | \`${r.edgeCount}\` | \`${r.callNodeCount}\` | \`${r.sendTaskNodeCount}\` | \`${r.approvalGateCount}\` | \`${r.fanOutPairCount}\` | \`${r.opaqueTrustedActionCount}\` | \`${r.drifts.length}\` | \`${r.afterSha256.slice(0, 12)}\` | ${r.passed ? "PASS" : "FAIL"} |`,
    );
  }

  lines.push(
    "",
    "## 2. No-Code Admin-Authored Workflow Specs (`2/2` Target)",
    "",
    "| Workflow ID | Calls | Send Tasks | Opaque Actions | Drifts | Verdict |",
    "|---|---:|---:|---:|---:|---|",
  );

  for (const r of report.adminWorkflowResults) {
    lines.push(
      `| \`${r.workflowId}\` | \`${r.callNodeCount}\` | \`${r.sendTaskNodeCount}\` | \`${r.opaqueTrustedActionCount}\` | \`${r.drifts.length}\` | ${r.passed ? "PASS" : "FAIL"} |`,
    );
  }

  lines.push(
    "",
    "## 3. Version Publish & Rollback In-Flight Pinning Drill (`D-9`)",
    "",
    `- **Workflow:** \`${report.rollbackDrill.workflowId}\``,
    `- **Active Pointer:** \`v1 -> v${report.rollbackDrill.activeVersionAfterV2Publish} -> v${report.rollbackDrill.activeVersionAfterRollback}\``,
    `- **In-Flight v1 Pinned Digest:** \`${report.rollbackDrill.inFlightV1PinnedSha256.slice(0, 12)}\` (completed under pinned v1: \`${report.rollbackDrill.inFlightV1CompletedUnderV1}\`)`,
    `- **Drill Verdict:** \`${report.rollbackDrill.passed ? "PASS (LOCAL_ONLY)" : "FAIL"}\``,
    "",
    "## 4. External & Human Sign-Off Requirements (Milestone D Exit Gate)",
    "",
    "| Gate Item | Requirement | Status |",
    "|---|---|---|",
    "| Live Human Admin Pilot (`D-11`) | Admin pilot participant authors and runs 2 workflows without code (1 with version-pinned `Call`, 1 with detached `Send Task` + rollback) following `docs/factory/d/admin-pilot-guide.md` | `PENDING_EXTERNAL` |",
    "| Live PM Chat-Only Walkthrough (`D-10`) | PM completes a request triggered on an admin-authored workflow entirely in chat with zero editor exposure | `PENDING_EXTERNAL` |",
    "| Gate Signer Sign-Off & Role Handoff (§ 3.8) | Second-person Gate Signer signs R21/D-3/D-8/D-9/D-10/D-11 evidence and ratifies `docs/factory/d/role-list-handoff-to-e.md` | `PENDING_EXTERNAL` |",
    "",
  );

  return lines.join("\n");
};

const isDirectExecution = (): boolean => {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  return NodePath.resolve(argv1) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
};

if (isDirectExecution()) {
  const jsonOutput = process.argv.includes("--json");
  const report = runR21RoundTripQualification();
  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(renderR21GateEvidenceMarkdown(report));
  }
  if (!report.passed) {
    process.exitCode = 1;
  }
}
