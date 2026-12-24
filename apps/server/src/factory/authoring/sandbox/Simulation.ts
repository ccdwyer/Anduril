import type { WorkflowGraphEdge, WorkflowNodeId } from "@t3tools/contracts/factoryAuthoring";
import type * as Schema from "effect/Schema";
import type { ExecuteDryRunInput } from "./DryRunSandboxPort.ts";
import { resolveBranch } from "../../interpreter/BranchRouting.ts";
import {
  MAX_FANOUT_BRANCHES,
  MAX_FANOUT_CONCURRENCY,
  MAX_WORKFLOW_NODES,
  isSupportedInstruction,
} from "../validator/WorkflowValidator.ts";

interface Visit {
  nodeId: WorkflowNodeId;
  detail?: string;
  error?: string;
}

// Only declarative routing happens here. The child receives a bounded itinerary, never sample data.
export function simulate({ definition, sampleInput }: ExecuteDryRunInput) {
  const visits: Visit[] = [];
  const nodes = new Map(definition.nodes.map((node) => [node.nodeId, node]));
  const outgoing = new Map<WorkflowNodeId, WorkflowGraphEdge[]>();
  const fail = (id: WorkflowNodeId, reason: string) => {
    const error = `Node "${id}": ${reason}`;
    const last = visits.at(-1);
    if (last) last.error = error;
    return error;
  };
  if (nodes.size !== definition.nodes.length || nodes.size > MAX_WORKFLOW_NODES)
    return {
      visits,
      error: fail(
        definition.entryNodeId,
        `Use unique node IDs and at most ${MAX_WORKFLOW_NODES} nodes.`,
      ),
    };
  for (const node of nodes.values()) {
    if (!isSupportedInstruction(node.kind))
      return {
        visits,
        error: fail(node.nodeId, "Unsupported instruction. Choose a supported workflow node."),
      };
  }
  for (const edge of definition.edges) {
    const edges = outgoing.get(edge.fromNodeId) ?? [];
    edges.push(edge);
    outgoing.set(edge.fromNodeId, edges);
  }
  const supplied =
    sampleInput && typeof sampleInput === "object" && !Array.isArray(sampleInput)
      ? (sampleInput as Schema.JsonObject).outputs
      : undefined;
  const fixtures =
    supplied && typeof supplied === "object" && !Array.isArray(supplied)
      ? (supplied as Schema.JsonObject)
      : {};
  const outputs: Record<string, Schema.Json> = Object.create(null);
  const defined = new Set<string>(nodes.keys());
  for (const [key, value] of Object.entries(fixtures)) {
    if (!defined.has(key)) outputs[key] = value;
  }

  const visited = new Set<WorkflowNodeId>();
  function walk(start: WorkflowNodeId, stop?: WorkflowNodeId): string | undefined {
    let id: WorkflowNodeId | undefined = start;
    while (id !== undefined && id !== stop) {
      const node = nodes.get(id);
      if (!node) return fail(id, "Target does not exist. Reconnect this route.");
      const visit: Visit = { nodeId: id };
      visits.push(visit);
      if (visited.has(id))
        return fail(
          id,
          "Cycle or repeated work. Remove the loop or converge at the matching join.",
        );
      visited.add(id);
      const edges: WorkflowGraphEdge[] = outgoing.get(id) ?? [];
      if (node.kind === "branch") {
        const route = resolveBranch(node, edges, { input: sampleInput, outputs });
        if ("error" in route) return fail(id, route.error);
        outputs[id] = { selectedTarget: route.target };
        visit.detail = `route=${route.target} via ${route.via}`;
        id = route.target;
        continue;
      }
      if (
        edges.some((edge) => edge.condition !== undefined) ||
        (node.kind !== "fanout" && edges.length > 1)
      )
        return fail(
          id,
          "Unsupported routing. Use a branch for conditions or a fanout for parallel work.",
        );
      if (node.kind === "fanout") {
        const { joinNodeId, maxBranches, maxConcurrency } = node.fanOutBounds;
        const join = nodes.get(joinNodeId);
        if (
          join?.kind !== "join" ||
          join.fanOutNodeId !== id ||
          !edges.length ||
          edges.length > maxBranches ||
          maxBranches > MAX_FANOUT_BRANCHES ||
          maxConcurrency < 1 ||
          maxConcurrency > Math.min(maxBranches, MAX_FANOUT_CONCURRENCY)
        )
          return fail(id, "Check the fanout bounds and matching join.");
        const missing = edges.find((edge) => !nodes.has(edge.toNodeId));
        if (missing)
          return fail(id, `Target "${missing.toNodeId}" does not exist. Reconnect this route.`);
        let firstError: string | undefined;
        for (const edge of edges) {
          const error = walk(edge.toNodeId, joinNodeId);
          if (error && join.joinPolicy === "fail_fast") return error;
          firstError ??= error;
        }
        if (firstError) return firstError;
        outputs[joinNodeId] = {
          fanOutNodeId: id,
          joinPolicy: join.joinPolicy ?? "all",
          branches: Object.fromEntries(
            edges.map((edge) => [edge.toNodeId, outputs[edge.toNodeId] ?? null]),
          ),
        };
        id = joinNodeId;
        continue;
      }
      if (node.kind === "join") {
        if (!Object.hasOwn(outputs, id)) return fail(id, "Reached a join outside its fanout.");
      } else if (Object.hasOwn(fixtures, id)) {
        outputs[id] = fixtures[id]!;
      }
      if (!edges.length && stop)
        return fail(id, `This path ends before join "${stop}". Connect it to the join.`);
      id = edges[0]?.toNodeId;
    }
    return undefined;
  }
  return { visits, error: walk(definition.entryNodeId) ?? null };
}
