import {
  type FactoryProjectRole,
  type ManagedPromptTemplateId,
  type WorkflowDefinitionV1,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowNodeId,
  type WorkflowValidationIssue,
  type WorkflowValidationResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { PromptTemplateStorePort } from "../../d/ports/PromptTemplateStorePort.ts";
import { TrustedActionRegistryPort } from "../../d/ports/TrustedActionRegistryPort.ts";
import { WorkflowValidatorPort } from "../../d/ports/WorkflowValidatorPort.ts";

/** Hard static bounds on declarative `fanout` nodes (`D-5`). */
export const MAX_FANOUT_BRANCHES = 32;
export const MAX_FANOUT_CONCURRENCY = 16;

/** Hard static bounds on workflow graph size and nesting depth (`R2-S3-22`). */
const MAX_WORKFLOW_NODES = 128;
const MAX_GRAPH_DEPTH = 128;
const MAX_INLINE_SCAN_DEPTH = 128;

/** Hard static budget ceilings (`S3-24`). */
const MAX_NODE_BUDGET_TURNS = 1_000;
const MAX_NODE_BUDGET_DURATION_MS = 86_400_000;
const MAX_NODE_BUDGET_COST_USD = 1_000;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const MANAGED_TEMPLATE_IDS = new Set<string>([
  "refiner",
  "builder",
  "steering-classifier",
  "reviewer",
  "verifier",
  "planner",
]);

// S3-10: Strict role hierarchy: owner > gate_approver > operator > workflow_admin > developer > pm
// workflow_admin MUST be strictly weaker than gate_approver.
const ROLE_STRENGTH: Readonly<Record<FactoryProjectRole, number>> = {
  pm: 1,
  developer: 2,
  workflow_admin: 3,
  operator: 4,
  gate_approver: 5,
  owner: 6,
};

const VALID_IDENTIFIER_PATH_RE = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/;
const VALID_NUMBER_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;

const isValidExpressionAtom = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  if (trimmed === "true" || trimmed === "false" || trimmed === "null") return true;
  if (VALID_NUMBER_LITERAL_RE.test(trimmed)) return Number.isFinite(Number(trimmed));
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const quote = trimmed[0]!;
    const inner = trimmed.slice(1, -1);
    return !inner.includes(quote) && !inner.includes("\n") && !inner.includes("\r");
  }
  return VALID_IDENTIFIER_PATH_RE.test(trimmed);
};

const COMPARISON_OPERATORS = ["===", "!==", "==", "!=", ">=", "<=", ">", "<"] as const;

/**
 * Validates declarative branch `conditionExpr` against the runtime expression grammar (`S3-24`).
 * Returns an error description if invalid, or `null` when valid.
 */
const validateBranchExpressionSyntax = (expr: string): string | null => {
  const trimmed = expr.trim();
  if (trimmed.length === 0) {
    return "Expression must be non-empty.";
  }
  const orParts = trimmed.split("||");
  for (const orPart of orParts) {
    if (orPart.trim().length === 0) {
      return `Empty operand around '||' in expression "${expr}".`;
    }
    const andParts = orPart.split("&&");
    for (const andPart of andParts) {
      let clause = andPart.trim();
      if (clause.length === 0) {
        return `Empty operand around '&&' in expression "${expr}".`;
      }
      while (clause.startsWith("!") && !clause.startsWith("!=")) {
        clause = clause.slice(1).trim();
        if (clause.length === 0) {
          return `Dangling negation '!' in expression "${expr}".`;
        }
      }
      let matchedOp: (typeof COMPARISON_OPERATORS)[number] | null = null;
      let opIdx = -1;
      for (const op of COMPARISON_OPERATORS) {
        const idx = clause.indexOf(op);
        if (idx !== -1) {
          matchedOp = op;
          opIdx = idx;
          break;
        }
      }
      if (matchedOp !== null) {
        const left = clause.slice(0, opIdx).trim();
        const right = clause.slice(opIdx + matchedOp.length).trim();
        if (!isValidExpressionAtom(left) || !isValidExpressionAtom(right)) {
          return `Invalid comparison "${clause}" in expression "${expr}".`;
        }
      } else if (!isValidExpressionAtom(clause)) {
        return `Invalid expression atom "${clause}" in expression "${expr}".`;
      }
    }
  }
  return null;
};

const FORBIDDEN_INLINE_CODE_KEYS = new Set<string>([
  "inlineCode",
  "inlineScript",
  "scriptSource",
  "scriptBody",
  "sourceCode",
  "code",
  "eval",
  "functionBody",
  "jsCode",
  "tsCode",
  "handlerCode",
  "execCode",
  "moduleSource",
]);

const FORBIDDEN_INLINE_CODE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bnew\s+Function\s*\(/,
  /\beval\s*\(/,
  /\bdata:(?:text|application)\/javascript\b/i,
  /\bimport\s*\(/,
  /\brequire\s*\(\s*["'`]/,
];

const findForbiddenInlineCode = (rootValue: unknown, rootPath: string): string | null => {
  const seen = new WeakSet<object>();
  const stack: Array<{ readonly value: unknown; readonly path: string; readonly depth: number }> = [
    { value: rootValue, path: rootPath, depth: 0 },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.depth > MAX_INLINE_SCAN_DEPTH) {
      return `Maximum object nesting depth (${MAX_INLINE_SCAN_DEPTH}) exceeded at ${frame.path}`;
    }
    const { value, path, depth } = frame;
    if (typeof value === "string") {
      for (const pattern of FORBIDDEN_INLINE_CODE_PATTERNS) {
        if (pattern.test(value)) {
          return `Executable code pattern detected at ${path}`;
        }
      }
      continue;
    }
    if (value !== null && typeof value === "object") {
      if (seen.has(value)) continue;
      seen.add(value);
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i -= 1) {
          stack.push({ value: value[i], path: `${path}[${i}]`, depth: depth + 1 });
        }
      } else {
        const entries = Object.entries(value as Record<string, unknown>);
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const [key, entry] = entries[i]!;
          if (FORBIDDEN_INLINE_CODE_KEYS.has(key)) {
            return `Forbidden inline-code key "${key}" at ${path}.${key}`;
          }
          stack.push({ value: entry, path: `${path}.${key}`, depth: depth + 1 });
        }
      }
    }
  }
  return null;
};

const isManagedTemplateId = (id: string): id is ManagedPromptTemplateId =>
  MANAGED_TEMPLATE_IDS.has(id);

const hasPathWithoutNode = (
  entryNodeId: WorkflowNodeId,
  outgoing: ReadonlyMap<WorkflowNodeId, ReadonlyArray<WorkflowNodeId>>,
  nodesById: ReadonlyMap<WorkflowNodeId, WorkflowGraphNode>,
  excludedNodeId: WorkflowNodeId,
): boolean => {
  if (!nodesById.has(entryNodeId) || entryNodeId === excludedNodeId) return false;
  const visited = new Set<WorkflowNodeId>([entryNodeId]);
  const queue: Array<WorkflowNodeId> = [entryNodeId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = outgoing.get(current) ?? [];
    if (neighbors.length === 0) {
      // Reached a terminal sink without touching `excludedNodeId`.
      return true;
    }
    for (const next of neighbors) {
      if (next === excludedNodeId || visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return false;
};

const canReachTarget = (
  startNodeId: WorkflowNodeId,
  targetNodeId: WorkflowNodeId,
  outgoing: ReadonlyMap<WorkflowNodeId, ReadonlyArray<WorkflowNodeId>>,
  excludedNodeId?: WorkflowNodeId,
): boolean => {
  if (startNodeId === excludedNodeId) return false;
  if (startNodeId === targetNodeId) return true;
  const visited = new Set<WorkflowNodeId>([startNodeId]);
  const queue: Array<WorkflowNodeId> = [startNodeId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of outgoing.get(current) ?? []) {
      if (next === excludedNodeId) continue;
      if (next === targetNodeId) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
};

const buildAdjacency = (
  definition: WorkflowDefinitionV1,
): {
  readonly nodesById: Map<WorkflowNodeId, WorkflowGraphNode>;
  readonly outgoing: Map<WorkflowNodeId, Array<WorkflowNodeId>>;
  readonly outgoingEdges: Map<WorkflowNodeId, Array<WorkflowGraphEdge>>;
} => {
  const nodesById = new Map<WorkflowNodeId, WorkflowGraphNode>();
  for (const node of definition.nodes) {
    if (!nodesById.has(node.nodeId)) {
      nodesById.set(node.nodeId, node);
    }
  }
  const outgoing = new Map<WorkflowNodeId, Array<WorkflowNodeId>>();
  const outgoingEdges = new Map<WorkflowNodeId, Array<WorkflowGraphEdge>>();
  for (const edge of definition.edges) {
    if (!nodesById.has(edge.fromNodeId) || !nodesById.has(edge.toNodeId)) continue;
    const targets = outgoing.get(edge.fromNodeId) ?? [];
    if (!targets.includes(edge.toNodeId)) {
      targets.push(edge.toNodeId);
    }
    outgoing.set(edge.fromNodeId, targets);

    const edges = outgoingEdges.get(edge.fromNodeId) ?? [];
    edges.push(edge);
    outgoingEdges.set(edge.fromNodeId, edges);
  }
  // S3-10: Treat branch.defaultEdgeTarget as an explicit outgoing edge in ALL graph analyses.
  for (const node of nodesById.values()) {
    if (
      node.kind === "branch" &&
      node.defaultEdgeTarget !== undefined &&
      nodesById.has(node.defaultEdgeTarget)
    ) {
      const targets = outgoing.get(node.nodeId) ?? [];
      if (!targets.includes(node.defaultEdgeTarget)) {
        targets.push(node.defaultEdgeTarget);
        outgoing.set(node.nodeId, targets);
      }
    }
  }
  return { nodesById, outgoing, outgoingEdges };
};

/**
 * Live `D-1 / D-4 / D-5 / D-6` static graph validator implementing `WorkflowValidatorPort`.
 * Optionally resolves `TrustedActionRegistryPort` and `PromptTemplateStorePort` from Effect
 * Context when wired in Wave 2 or integration tests.
 */
const makeWorkflowValidator = Effect.gen(function* () {
  const trustedActionRegistryOpt = yield* Effect.serviceOption(TrustedActionRegistryPort);
  const promptTemplateStoreOpt = yield* Effect.serviceOption(PromptTemplateStorePort);

  const validate: WorkflowValidatorPort["Service"]["validate"] = Effect.fn(
    "WorkflowValidator.validate",
  )(function* (input) {
    const { definition, actorPermissions, baseDefinition } = input;
    const issues: Array<WorkflowValidationIssue> = [];
    const nodesById = new Map<WorkflowNodeId, WorkflowGraphNode>();
    const seenEdgeIds = new Set<string>();

    // 1. Definition-level inline code prohibition (N13 / D-4)
    if (definition.extensions !== undefined) {
      const inlineHit = findForbiddenInlineCode(definition.extensions, "definition.extensions");
      if (inlineHit !== null) {
        issues.push({
          severity: "error",
          code: "inline_code_forbidden",
          message: `Declarative workflows must never embed inline code (${inlineHit}).`,
        });
      }
    }

    // 2. Validate pinnedTemplates entries (known managed templates + valid positive versions)
    for (const [templateKey, version] of Object.entries(definition.pinnedTemplates)) {
      if (!isManagedTemplateId(templateKey)) {
        issues.push({
          severity: "error",
          code: "dangling_template_ref",
          message: `Unknown managed prompt template "${templateKey}" in pinnedTemplates.`,
        });
        continue;
      }
      if (!Number.isInteger(version) || version < 1) {
        issues.push({
          severity: "error",
          code: "dangling_template_ref",
          message: `Pinned template "${templateKey}" must specify a positive integer version (got ${String(version)}).`,
        });
        continue;
      }
      if (Option.isSome(promptTemplateStoreOpt) && version > 1) {
        const storedOpt = yield* promptTemplateStoreOpt.value
          .getVersion(definition.projectId, templateKey, version)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(storedOpt)) {
          issues.push({
            severity: "error",
            code: "dangling_template_ref",
            message: `Pinned template "${templateKey}@${version}" does not exist in project ${definition.projectId}.`,
          });
        }
      }
    }

    // 3. Node count cap (R2-S3-22), uniqueness, budgets, and per-node inline code inspection
    if (definition.nodes.length > MAX_WORKFLOW_NODES) {
      issues.push({
        severity: "error",
        code: "invalid_node_config",
        message: `Workflow ${definition.workflowId} has ${definition.nodes.length} nodes, exceeding maximum allowed limit of ${MAX_WORKFLOW_NODES}.`,
      });
    }

    for (const node of definition.nodes) {
      if (nodesById.has(node.nodeId)) {
        issues.push({
          severity: "error",
          code: "duplicate_node_id",
          nodeId: node.nodeId,
          message: `Duplicate nodeId "${node.nodeId}" in workflow ${definition.workflowId}.`,
        });
      } else {
        nodesById.set(node.nodeId, node);
      }

      if (node.extensions !== undefined) {
        const inlineHit = findForbiddenInlineCode(
          node.extensions,
          `nodes[${node.nodeId}].extensions`,
        );
        if (inlineHit !== null) {
          issues.push({
            severity: "error",
            code: "inline_code_forbidden",
            nodeId: node.nodeId,
            message: `Node "${node.nodeId}" attempts to pass inline code (${inlineHit}).`,
          });
        }
      }

      // Inspect arbitrary extra keys that might sneak through unvalidated payloads on node config.
      const extraNodeHit = findForbiddenInlineCode(
        Object.fromEntries(
          Object.entries(node as unknown as Record<string, unknown>).filter(
            ([key]) => key !== "extensions" && key !== "description" && key !== "label",
          ),
        ),
        `nodes[${node.nodeId}]`,
      );
      if (extraNodeHit !== null) {
        issues.push({
          severity: "error",
          code: "inline_code_forbidden",
          nodeId: node.nodeId,
          message: `Node "${node.nodeId}" configuration contains forbidden inline code (${extraNodeHit}).`,
        });
      }

      if (node.budget !== undefined) {
        if (
          !Number.isInteger(node.budget.maxTurns) ||
          node.budget.maxTurns < 1 ||
          node.budget.maxTurns > MAX_NODE_BUDGET_TURNS ||
          !Number.isInteger(node.budget.maxDurationMs) ||
          node.budget.maxDurationMs < 1 ||
          node.budget.maxDurationMs > MAX_NODE_BUDGET_DURATION_MS ||
          !Number.isFinite(node.budget.maxCostUsd) ||
          node.budget.maxCostUsd < 0 ||
          node.budget.maxCostUsd > MAX_NODE_BUDGET_COST_USD
        ) {
          issues.push({
            severity: "error",
            code: "invalid_budget",
            nodeId: node.nodeId,
            message: `Node "${node.nodeId}" has invalid budget limits (requires 1 <= maxTurns <= ${MAX_NODE_BUDGET_TURNS}, 1 <= maxDurationMs <= ${MAX_NODE_BUDGET_DURATION_MS}, 0 <= maxCostUsd <= ${MAX_NODE_BUDGET_COST_USD}).`,
          });
        }
      }
    }

    // 4. Entry node validation
    if (definition.nodes.length === 0 || !nodesById.has(definition.entryNodeId)) {
      issues.push({
        severity: "error",
        code: "missing_entry_node",
        nodeId: definition.entryNodeId,
        message: `Entry node "${definition.entryNodeId}" does not exist in workflow ${definition.workflowId}.`,
      });
    }

    // 5. Edges: duplicate edge IDs, inline code in edge extensions, dangling refs, adjacency
    const outgoing = new Map<WorkflowNodeId, Array<WorkflowNodeId>>();
    const outgoingEdges = new Map<WorkflowNodeId, Array<WorkflowGraphEdge>>();

    for (const edge of definition.edges) {
      if (seenEdgeIds.has(edge.edgeId)) {
        issues.push({
          severity: "error",
          code: "duplicate_edge_id",
          edgeId: edge.edgeId,
          message: `Duplicate edgeId "${edge.edgeId}".`,
        });
      }
      seenEdgeIds.add(edge.edgeId);

      if (edge.extensions !== undefined) {
        const inlineHit = findForbiddenInlineCode(
          edge.extensions,
          `edges[${edge.edgeId}].extensions`,
        );
        if (inlineHit !== null) {
          issues.push({
            severity: "error",
            code: "inline_code_forbidden",
            edgeId: edge.edgeId,
            message: `Edge "${edge.edgeId}" contains forbidden inline code (${inlineHit}).`,
          });
        }
      }

      if (!nodesById.has(edge.fromNodeId) || !nodesById.has(edge.toNodeId)) {
        issues.push({
          severity: "error",
          code: "dangling_edge_ref",
          edgeId: edge.edgeId,
          message: `Edge "${edge.edgeId}" references unknown node (${edge.fromNodeId} -> ${edge.toNodeId}).`,
        });
        continue;
      }

      const targets = outgoing.get(edge.fromNodeId) ?? [];
      if (!targets.includes(edge.toNodeId)) {
        targets.push(edge.toNodeId);
      }
      outgoing.set(edge.fromNodeId, targets);

      const edges = outgoingEdges.get(edge.fromNodeId) ?? [];
      edges.push(edge);
      outgoingEdges.set(edge.fromNodeId, edges);
    }

    // S3-10: Treat branch.defaultEdgeTarget as an explicit outgoing edge in ALL reachability, cycle, and gate analyses!
    for (const node of nodesById.values()) {
      if (
        node.kind === "branch" &&
        node.defaultEdgeTarget !== undefined &&
        nodesById.has(node.defaultEdgeTarget)
      ) {
        const targets = outgoing.get(node.nodeId) ?? [];
        if (!targets.includes(node.defaultEdgeTarget)) {
          targets.push(node.defaultEdgeTarget);
          outgoing.set(node.nodeId, targets);
        }
      }
    }

    // 6. Reachability BFS from entryNodeId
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
      for (const node of nodesById.values()) {
        if (!visited.has(node.nodeId)) {
          issues.push({
            severity: "error",
            code: "unreachable_node",
            nodeId: node.nodeId,
            message: `Node "${node.nodeId}" is unreachable from entryNodeId "${definition.entryNodeId}".`,
          });
        }
      }
    }

    // 7. Iterative 3-color DFS cycle detection with explicit stack & depth cap (R2-S3-22)
    const color = new Map<WorkflowNodeId, "gray" | "black">();
    const reportedCycleNodes = new Set<WorkflowNodeId>();
    let depthLimitReported = false;

    for (const startNodeId of nodesById.keys()) {
      if (color.has(startNodeId)) continue;
      const stack: Array<{ readonly nodeId: WorkflowNodeId; nextIdx: number }> = [
        { nodeId: startNodeId, nextIdx: 0 },
      ];
      color.set(startNodeId, "gray");

      while (stack.length > 0) {
        const top = stack[stack.length - 1]!;
        const neighbors = outgoing.get(top.nodeId) ?? [];
        if (top.nextIdx >= neighbors.length) {
          color.set(top.nodeId, "black");
          stack.pop();
          continue;
        }
        const next = neighbors[top.nextIdx]!;
        top.nextIdx += 1;
        const nextColor = color.get(next);
        if (nextColor === "gray") {
          if (!reportedCycleNodes.has(next)) {
            reportedCycleNodes.add(next);
            issues.push({
              severity: "error",
              code: "cycle_detected",
              nodeId: next,
              message: `Cycle detected in workflow graph involving node "${next}" (edge ${top.nodeId} -> ${next}).`,
            });
          }
        } else if (nextColor === undefined) {
          if (stack.length >= MAX_GRAPH_DEPTH) {
            if (!depthLimitReported) {
              depthLimitReported = true;
              issues.push({
                severity: "error",
                code: "invalid_node_config",
                nodeId: next,
                message: `Workflow graph exceeds maximum allowed depth (${MAX_GRAPH_DEPTH}) at node "${next}".`,
              });
            }
            continue;
          }
          color.set(next, "gray");
          stack.push({ nodeId: next, nextIdx: 0 });
        }
      }
    }

    // Track 1:1 fanout <-> join pairing to reject duplicate ownership
    const joinClaimedByFanout = new Map<WorkflowNodeId, WorkflowNodeId>();
    const fanoutClaimedByJoin = new Map<WorkflowNodeId, WorkflowNodeId>();

    // 8. Node-kind specific static checks (D-4, D-5, D-6)
    for (const node of nodesById.values()) {
      switch (node.kind) {
        case "step": {
          if (node.templateId !== undefined) {
            if (!isManagedTemplateId(node.templateId)) {
              issues.push({
                severity: "error",
                code: "dangling_template_ref",
                nodeId: node.nodeId,
                message: `Step "${node.nodeId}" references unknown prompt template "${node.templateId}".`,
              });
            } else {
              const pinnedVersion = definition.pinnedTemplates[node.templateId];
              if (
                pinnedVersion === undefined ||
                !Number.isInteger(pinnedVersion) ||
                pinnedVersion < 1
              ) {
                issues.push({
                  severity: "error",
                  code: "dangling_template_ref",
                  nodeId: node.nodeId,
                  message: `Step "${node.nodeId}" references template "${node.templateId}" without a valid positive version in pinnedTemplates.`,
                });
              }
            }
          }
          break;
        }

        case "fanout": {
          const bounds = node.fanOutBounds as WorkflowGraphNode extends never
            ? never
            : typeof node.fanOutBounds | undefined;
          if (
            bounds === undefined ||
            typeof bounds !== "object" ||
            !Number.isInteger(bounds.maxBranches) ||
            !Number.isInteger(bounds.maxConcurrency) ||
            typeof bounds.joinNodeId !== "string" ||
            bounds.joinNodeId.trim().length === 0
          ) {
            issues.push({
              severity: "error",
              code: "unbounded_fanout",
              nodeId: node.nodeId,
              message: `FanOut "${node.nodeId}" is missing required fanOutBounds (maxBranches, maxConcurrency, joinNodeId).`,
            });
            break;
          }

          const { maxBranches, maxConcurrency, joinNodeId } = bounds;
          if (
            maxBranches < 1 ||
            maxBranches > MAX_FANOUT_BRANCHES ||
            maxConcurrency < 1 ||
            maxConcurrency > MAX_FANOUT_CONCURRENCY ||
            maxConcurrency > maxBranches
          ) {
            issues.push({
              severity: "error",
              code: "unbounded_fanout",
              nodeId: node.nodeId,
              message: `FanOut "${node.nodeId}" exceeds allowed bounds (got maxBranches=${maxBranches}, maxConcurrency=${maxConcurrency}; allowed 1..${MAX_FANOUT_BRANCHES} branches, 1..${MAX_FANOUT_CONCURRENCY} concurrency, maxConcurrency <= maxBranches).`,
            });
          }

          const branchTargets = outgoing.get(node.nodeId) ?? [];
          if (branchTargets.length === 0) {
            issues.push({
              severity: "error",
              code: "unbounded_fanout",
              nodeId: node.nodeId,
              message: `FanOut "${node.nodeId}" must declare at least one outgoing branch edge.`,
            });
          } else if (branchTargets.length > maxBranches) {
            issues.push({
              severity: "error",
              code: "unbounded_fanout",
              nodeId: node.nodeId,
              message: `FanOut "${node.nodeId}" declares ${branchTargets.length} outgoing branches, exceeding maxBranches=${maxBranches}.`,
            });
          }

          const joinNode = nodesById.get(joinNodeId);
          if (
            joinNode === undefined ||
            joinNode.kind !== "join" ||
            joinNode.fanOutNodeId !== node.nodeId
          ) {
            issues.push({
              severity: "error",
              code: "unmatched_join",
              nodeId: node.nodeId,
              message: `FanOut "${node.nodeId}" joinNodeId "${joinNodeId}" does not point to a matching join node.`,
            });
          } else {
            const priorOwner = joinClaimedByFanout.get(joinNodeId);
            if (priorOwner !== undefined && priorOwner !== node.nodeId) {
              issues.push({
                severity: "error",
                code: "unmatched_join",
                nodeId: node.nodeId,
                message: `Join "${joinNodeId}" is already paired with fanout "${priorOwner}" and cannot also be paired with "${node.nodeId}".`,
              });
            } else {
              joinClaimedByFanout.set(joinNodeId, node.nodeId);
            }

            // Ensure every branch leaving the fanout can converge at its matching join.
            for (const branchEntry of branchTargets) {
              if (!canReachTarget(branchEntry, joinNodeId, outgoing)) {
                issues.push({
                  severity: "error",
                  code: "unmatched_join",
                  nodeId: branchEntry,
                  message: `Branch entry "${branchEntry}" from fanout "${node.nodeId}" does not converge to matching join "${joinNodeId}".`,
                });
              }
            }
          }
          break;
        }

        case "join": {
          const fanOutNode = nodesById.get(node.fanOutNodeId);
          if (
            fanOutNode === undefined ||
            fanOutNode.kind !== "fanout" ||
            fanOutNode.fanOutBounds?.joinNodeId !== node.nodeId
          ) {
            issues.push({
              severity: "error",
              code: "unmatched_join",
              nodeId: node.nodeId,
              message: `Join "${node.nodeId}" references "${node.fanOutNodeId}", which is not a matching fanout node.`,
            });
          } else {
            const priorJoin = fanoutClaimedByJoin.get(node.fanOutNodeId);
            if (priorJoin !== undefined && priorJoin !== node.nodeId) {
              issues.push({
                severity: "error",
                code: "unmatched_join",
                nodeId: node.nodeId,
                message: `FanOut "${node.fanOutNodeId}" is already joined by "${priorJoin}".`,
              });
            } else {
              fanoutClaimedByJoin.set(node.fanOutNodeId, node.nodeId);
            }
          }
          break;
        }

        case "call": {
          if (!Number.isInteger(node.timeoutMs) || node.timeoutMs < 1) {
            issues.push({
              severity: "error",
              code: "invalid_node_config",
              nodeId: node.nodeId,
              message: `Call "${node.nodeId}" must have a positive timeoutMs.`,
            });
          }
          if (!Number.isInteger(node.callTarget.version) || node.callTarget.version < 1) {
            issues.push({
              severity: "error",
              code: "invalid_node_config",
              nodeId: node.nodeId,
              message: `Call "${node.nodeId}" must pin a positive child workflow version.`,
            });
          }
          // S3-24: Reject direct self-recursion against BOTH current definition.version AND the next version to be assigned on publish!
          const nextAssignedVersion = input.expectedNextVersion ?? definition.version + 1;
          if (
            node.callTarget.workflowName === definition.workflowId &&
            (node.callTarget.version === definition.version ||
              node.callTarget.version === nextAssignedVersion)
          ) {
            issues.push({
              severity: "error",
              code: "cycle_detected",
              nodeId: node.nodeId,
              message: `Call "${node.nodeId}" recursively invokes ${definition.workflowId}@${node.callTarget.version} without bound.`,
            });
          }
          // Reject interactive slot deadlock when parent holds an interactive slot across an interactive child call.
          const parentHoldsInteractive =
            node.requiredPool === "interactive" || node.extensions?.holdsInteractiveSlot === true;
          if (
            parentHoldsInteractive &&
            node.childRequiresInteractiveSlot === true &&
            node.slotHandoff !== "release_before_call" &&
            node.slotHandoff !== "transfer_to_child"
          ) {
            issues.push({
              severity: "error",
              code: "interactive_slot_deadlock",
              nodeId: node.nodeId,
              message: `Call "${node.nodeId}" holds an interactive slot across an interactive child call without slotHandoff ("release_before_call" | "transfer_to_child").`,
            });
          }
          break;
        }

        case "send_task": {
          if (!Number.isInteger(node.taskTarget.version) || node.taskTarget.version < 1) {
            issues.push({
              severity: "error",
              code: "invalid_node_config",
              nodeId: node.nodeId,
              message: `SendTask "${node.nodeId}" must pin a positive target workflow version.`,
            });
          }
          if (
            (node.taskBudget.maxTurns !== undefined &&
              (!Number.isInteger(node.taskBudget.maxTurns) ||
                node.taskBudget.maxTurns < 1 ||
                node.taskBudget.maxTurns > MAX_NODE_BUDGET_TURNS)) ||
            (node.taskBudget.maxDurationMs !== undefined &&
              (!Number.isInteger(node.taskBudget.maxDurationMs) ||
                node.taskBudget.maxDurationMs < 1 ||
                node.taskBudget.maxDurationMs > MAX_NODE_BUDGET_DURATION_MS)) ||
            (node.taskBudget.maxCostUsd !== undefined &&
              (!Number.isFinite(node.taskBudget.maxCostUsd) ||
                node.taskBudget.maxCostUsd < 0 ||
                node.taskBudget.maxCostUsd > MAX_NODE_BUDGET_COST_USD))
          ) {
            issues.push({
              severity: "error",
              code: "invalid_budget",
              nodeId: node.nodeId,
              message: `SendTask "${node.nodeId}" has invalid taskBudget limits (exceeds ceiling or non-positive).`,
            });
          }
          break;
        }

        case "branch": {
          // S3-24: Validate branch conditionExpr using the real declarative expression grammar.
          const syntaxError = validateBranchExpressionSyntax(node.conditionExpr);
          if (syntaxError !== null) {
            issues.push({
              severity: "error",
              code: "invalid_node_config",
              nodeId: node.nodeId,
              message: `Branch "${node.nodeId}" has invalid conditionExpr: ${syntaxError}`,
            });
          }
          if (node.defaultEdgeTarget !== undefined && !nodesById.has(node.defaultEdgeTarget)) {
            issues.push({
              severity: "error",
              code: "dangling_edge_ref",
              nodeId: node.nodeId,
              message: `Branch "${node.nodeId}" defaultEdgeTarget "${node.defaultEdgeTarget}" does not exist.`,
            });
          }
          const branchEdges = outgoingEdges.get(node.nodeId) ?? [];
          if (branchEdges.length === 0 && node.defaultEdgeTarget === undefined) {
            issues.push({
              severity: "error",
              code: "invalid_node_config",
              nodeId: node.nodeId,
              message: `Branch "${node.nodeId}" has no outgoing edges or defaultEdgeTarget.`,
            });
          }
          break;
        }

        case "approval_gate": {
          if (node.approvalGate.removableOnlyWithPermission !== "remove_approval_gate") {
            issues.push({
              severity: "error",
              code: "invalid_node_config",
              nodeId: node.nodeId,
              message: `Approval gate "${node.nodeId}" must enforce removableOnlyWithPermission="remove_approval_gate".`,
            });
          }
          break;
        }

        case "trusted_action": {
          if (node.trustedAction.editable !== false) {
            issues.push({
              severity: "error",
              code: "invalid_node_config",
              nodeId: node.nodeId,
              message: `Trusted action "${node.nodeId}" must be non-editable (editable: false).`,
            });
          }
          if (!SHA256_HEX_RE.test(node.trustedAction.contentSha256)) {
            issues.push({
              severity: "error",
              code: "trusted_action_hash_mismatch",
              nodeId: node.nodeId,
              message: `Trusted action "${node.nodeId}" has malformed contentSha256 "${node.trustedAction.contentSha256}".`,
            });
            break;
          }
          if (Option.isSome(trustedActionRegistryOpt)) {
            const verification = yield* trustedActionRegistryOpt.value
              .resolveVerified(node.trustedAction.actionId, node.trustedAction.contentSha256)
              .pipe(
                Effect.map((descriptor) => ({ ok: true as const, descriptor })),
                Effect.catch((err) => Effect.succeed({ ok: false as const, err })),
              );
            if (!verification.ok) {
              issues.push({
                severity: "error",
                code:
                  verification.err.reason === "trusted_action_mismatch"
                    ? "trusted_action_hash_mismatch"
                    : "dangling_trusted_action_ref",
                nodeId: node.nodeId,
                message: verification.err.message,
              });
            } else if (verification.descriptor.version !== node.trustedAction.version) {
              issues.push({
                severity: "error",
                code: "trusted_action_hash_mismatch",
                nodeId: node.nodeId,
                message: `Trusted action "${node.nodeId}" references version ${node.trustedAction.version}, but verified digest belongs to version ${verification.descriptor.version}.`,
              });
            }
          }
          break;
        }
      }
    }

    // 9. D-6 Approval-gate removal / weakening / structural bypass guard
    if (baseDefinition !== undefined && baseDefinition !== null) {
      const canRemoveGate = actorPermissions.includes("remove_approval_gate");
      if (!canRemoveGate) {
        const baseAdj = buildAdjacency(baseDefinition);
        for (const baseNode of baseDefinition.nodes) {
          if (baseNode.kind !== "approval_gate") continue;
          const nextNode = nodesById.get(baseNode.nodeId);
          if (nextNode === undefined) {
            issues.push({
              severity: "error",
              code: "approval_gate_removal_forbidden",
              nodeId: baseNode.nodeId,
              message: `Approval gate "${baseNode.nodeId}" was removed, but actor lacks remove_approval_gate permission.`,
            });
            continue;
          }
          if (nextNode.kind !== "approval_gate") {
            issues.push({
              severity: "error",
              code: "approval_gate_removal_forbidden",
              nodeId: baseNode.nodeId,
              message: `Approval gate "${baseNode.nodeId}" was replaced with "${nextNode.kind}", but actor lacks remove_approval_gate permission.`,
            });
            continue;
          }
          if (
            ROLE_STRENGTH[nextNode.approvalGate.requiredRole] <
            ROLE_STRENGTH[baseNode.approvalGate.requiredRole]
          ) {
            issues.push({
              severity: "error",
              code: "approval_gate_removal_forbidden",
              nodeId: baseNode.nodeId,
              message: `Approval gate "${baseNode.nodeId}" was weakened from role "${baseNode.approvalGate.requiredRole}" to "${nextNode.approvalGate.requiredRole}", but actor lacks remove_approval_gate permission.`,
            });
            continue;
          }
          // Check structural bypass: if gate dominated all terminal paths in base, it must remain un-bypassable.
          const wasMandatoryInBase = !hasPathWithoutNode(
            baseDefinition.entryNodeId,
            baseAdj.outgoing,
            baseAdj.nodesById,
            baseNode.nodeId,
          );
          if (wasMandatoryInBase && nodesById.has(definition.entryNodeId)) {
            const bypassableNow = hasPathWithoutNode(
              definition.entryNodeId,
              outgoing,
              nodesById,
              baseNode.nodeId,
            );
            if (bypassableNow) {
              issues.push({
                severity: "error",
                code: "approval_gate_removal_forbidden",
                nodeId: baseNode.nodeId,
                message: `Approval gate "${baseNode.nodeId}" was structurally bypassed by a new path to completion, but actor lacks remove_approval_gate permission.`,
              });
              continue;
            }
          }

          // S3-10: Check gate dominance over protected steps — rewiring a gate to run AFTER a previously protected step is forbidden!
          if (nodesById.has(definition.entryNodeId)) {
            for (const protectedNode of baseDefinition.nodes) {
              if (
                protectedNode.nodeId === baseNode.nodeId ||
                !nodesById.has(protectedNode.nodeId)
              ) {
                continue;
              }
              const reachableInBase = canReachTarget(
                baseDefinition.entryNodeId,
                protectedNode.nodeId,
                baseAdj.outgoing,
              );
              const dominatedInBase =
                reachableInBase &&
                !canReachTarget(
                  baseDefinition.entryNodeId,
                  protectedNode.nodeId,
                  baseAdj.outgoing,
                  baseNode.nodeId,
                );
              if (
                dominatedInBase &&
                canReachTarget(
                  definition.entryNodeId,
                  protectedNode.nodeId,
                  outgoing,
                  baseNode.nodeId,
                )
              ) {
                issues.push({
                  severity: "error",
                  code: "approval_gate_removal_forbidden",
                  nodeId: baseNode.nodeId,
                  message: `Approval gate "${baseNode.nodeId}" no longer dominates protected node "${protectedNode.nodeId}", but actor lacks remove_approval_gate permission.`,
                });
                break;
              }
            }
          }
        }
      }
    }

    const valid = issues.every((issue) => issue.severity !== "error");
    const result: WorkflowValidationResult = { valid, issues };
    return result;
  });

  return WorkflowValidatorPort.of({ validate });
});

/** Live `WorkflowValidatorPort` layer for Wave 2 `DRuntime.ts` wiring. */
export const layer = Layer.effect(WorkflowValidatorPort, makeWorkflowValidator);
