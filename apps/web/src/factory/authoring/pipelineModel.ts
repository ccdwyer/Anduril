import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { WorkflowNodeId, type WorkflowGraphEdge } from "@t3tools/contracts/factoryAuthoring";

import {
  addCanvasNode,
  updateCanvasNode,
  type CanvasWorkflowModel,
  type CanvasWorkflowNode,
} from "./GraphSerializer";
import { branchDefaults, nextFreePosition } from "./WorkflowCanvasLayout";

type Id = WorkflowNodeId;
export interface Lane {
  blocked?: "invalid" | "unreachable" | "routing";
  first: CanvasWorkflowNode;
  steps: CanvasWorkflowNode[];
  routes: Array<
    Pick<WorkflowGraphEdge, "fromNodeId" | "toNodeId" | "condition"> & { fallback?: boolean }
  >;
}

export function laneTitle(entry: CanvasWorkflowNode) {
  const title = entry.node.extensions?.factoryLaneName;
  return typeof title === "string" && title.trim() ? title : undefined;
}

// Linear steps form a pipeline. A join, approval, tool or route always keeps its
// own boundary, even when importing a graph that predates named lanes.
export function pipelineLanes(model: CanvasWorkflowModel) {
  const outgoing = new Map<Id, Lane["routes"]>();
  const incoming = new Map<Id, number>();
  const entries = new Map(model.nodes.map((entry) => [entry.nodeId, entry]));
  for (const edge of [
    ...model.edges,
    ...branchDefaults(model).map((route) => ({ ...route, fallback: true })),
  ]) {
    const group = outgoing.get(edge.fromNodeId) ?? [];
    group.push(edge);
    outgoing.set(edge.fromNodeId, group);
    incoming.set(edge.toNodeId, (incoming.get(edge.toNodeId) ?? 0) + 1);
  }
  const invalid =
    entries.size !== model.nodes.length ||
    !entries.has(model.entryNodeId) ||
    new Set(model.edges.map((e) => e.edgeId)).size !== model.edges.length ||
    model.nodes.some(
      ({ nodeId, node }) =>
        nodeId !== node.nodeId ||
        (node.kind === "fanout" &&
          entries.get(node.fanOutBounds.joinNodeId)?.node.kind !== "join") ||
        (node.kind === "join" && entries.get(node.fanOutNodeId)?.node.kind !== "fanout"),
    ) ||
    [...outgoing].some(
      ([id, routes]) => !entries.has(id) || routes.some((r) => !entries.has(r.toNodeId)),
    );

  // A loop can look like a linear lane until its last edge closes the cycle.
  const remaining = new Map(incoming);
  const ready = [...entries.keys()].filter((id) => !remaining.has(id));
  for (const id of ready) {
    for (const { toNodeId } of outgoing.get(id) ?? []) {
      const count = remaining.get(toNodeId)! - 1;
      remaining.set(toNodeId, count);
      if (count === 0) ready.push(toNodeId);
    }
  }
  const unsafe = invalid || ready.length !== entries.size;
  const lanes: Lane[] = [];
  const seen = new Set<Id>();
  for (const seed of [model.entryNodeId, ...entries.keys()]) {
    const queue = [seed];
    for (const id of queue) {
      const first = entries.get(id);
      if (!first || seen.has(id)) continue;
      const lane: Lane = { first, steps: [], routes: [] };
      let entry = first;
      while (!seen.has(entry.nodeId)) {
        lane.steps.push(entry);
        seen.add(entry.nodeId);
        lane.routes = outgoing.get(entry.nodeId) ?? [];
        const edge = lane.routes[0];
        if (
          entry.node.kind !== "step" ||
          lane.routes.length !== 1 ||
          !edge ||
          edge.condition ||
          incoming.get(edge.toNodeId) !== 1
        )
          break;
        const target = entries.get(edge.toNodeId);
        if (!target || target.node.kind !== "step" || laneTitle(target) || seen.has(target.nodeId))
          break;
        entry = target;
      }
      for (const route of lane.routes) queue.push(route.toNodeId);
      if (unsafe) lane.blocked = "invalid";
      else if (seed !== model.entryNodeId) lane.blocked = "unreachable";
      else if (entry.node.kind === "step" && (lane.routes.length > 1 || lane.routes[0]?.condition))
        lane.blocked = "routing";
      lanes.push(lane);
    }
  }
  return lanes;
}

export function renameLane(model: CanvasWorkflowModel, id: Id, name: string) {
  const lane = pipelineLanes(model).find((group) => group.first.nodeId === id);
  if (!lane || lane.blocked || lane.first.node.kind !== "step") return model;
  return setLaneName(model, id, name);
}

function setLaneName(model: CanvasWorkflowModel, id: Id, name: string) {
  return updateCanvasNode(model, id, (node) => {
    const extensions = { ...node.extensions };
    if (name.trim()) extensions.factoryLaneName = name.trim();
    else delete extensions.factoryLaneName;
    return { ...node, extensions };
  });
}

export function insertStep(
  model: CanvasWorkflowModel,
  after: Id,
  label: string,
  role: string,
  newLane: boolean,
) {
  if (role !== "reviewer" && role !== "refiner" && role !== "builder") return model;
  const lane = pipelineLanes(model).find((group) => group.steps.some((n) => n.nodeId === after));
  if (!lane || lane.blocked || lane.first.node.kind !== "step" || !label.trim()) return model;
  let index = 1;
  const usedIds = new Set<string>([
    ...model.nodes.map((n) => n.nodeId),
    ...Object.keys(model.orphanedLayout),
  ]);
  const edgeIds = new Set<string>(model.edges.map((e) => e.edgeId));
  while (usedIds.has("agent-" + index) || edgeIds.has("into-agent-" + index)) index++;
  const id = WorkflowNodeId.make("agent-" + index);
  const updated = addCanvasNode(
    model,
    {
      kind: "step",
      nodeId: id,
      label: TrimmedNonEmptyString.make(label.trim()),
      role: TrimmedNonEmptyString.make(role),
      ...(role === "builder" ? { templateId: role } : {}),
      ...(newLane ? { extensions: { factoryLaneName: label.trim() } } : {}),
    },
    nextFreePosition(model),
  );
  return {
    ...updated,
    pinnedTemplates:
      role === "builder"
        ? { ...model.pinnedTemplates, builder: model.pinnedTemplates.builder ?? 1 }
        : model.pinnedTemplates,
    edges: [
      ...model.edges.map((edge) =>
        edge.fromNodeId === after ? { ...edge, fromNodeId: id } : edge,
      ),
      {
        edgeId: TrimmedNonEmptyString.make("into-agent-" + index),
        fromNodeId: after,
        toNodeId: id,
      },
    ],
  };
}

/** Change sequence, retaining each agent's identity, prompts and extension data. */
export function reorderSteps(model: CanvasWorkflowModel, source: Id, destination: Id) {
  if (source === destination) return model;
  const lane = pipelineLanes(model).find((group) => group.steps.some((s) => s.nodeId === source));
  if (!lane || lane.blocked || lane.first.node.kind !== "step") return model;
  const ids = lane.steps.map((s) => s.nodeId);
  const to = ids.indexOf(destination);
  if (to === -1) return model;
  const result = ids.filter((id) => id !== source);
  result.splice(to, 0, source);
  const replacement = new Map(ids.map((id, i) => [id, result[i]!]));
  const replace = (id: Id) => replacement.get(id) ?? id;
  const positions = new Map(lane.steps.map((s) => [replace(s.nodeId), s.position]));
  const next: CanvasWorkflowModel = {
    ...model,
    entryNodeId: replace(model.entryNodeId),
    edges: model.edges.map((e) => ({
      ...e,
      fromNodeId: replace(e.fromNodeId),
      toNodeId: replace(e.toNodeId),
    })),
    nodes: model.nodes.map((entry) => {
      const node = entry.node;
      if (node.kind === "branch" && node.defaultEdgeTarget)
        return { ...entry, node: { ...node, defaultEdgeTarget: replace(node.defaultEdgeTarget) } };
      const position = positions.get(entry.nodeId);
      return position ? { ...entry, position } : entry;
    }),
  };
  const name = laneTitle(lane.first);
  return name && result[0] !== ids[0]
    ? setLaneName(setLaneName(next, ids[0]!, ""), result[0]!, name)
    : next;
}
