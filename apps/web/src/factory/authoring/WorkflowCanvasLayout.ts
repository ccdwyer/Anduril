import type { WorkflowGraphEdge, WorkflowNodeLayout } from "@t3tools/contracts/factoryAuthoring";
import type { CanvasWorkflowModel } from "./GraphSerializer";

export const CARD_WIDTH = 216;
export const CARD_HEIGHT = 108;
const COLUMN = 336;
const ROW = 188;

/** The interpreter also follows branch defaults that aren't stored as ordinary edges. */
export function branchDefaults(model: CanvasWorkflowModel) {
  return model.nodes.flatMap(({ node }) =>
    node.kind === "branch" && node.defaultEdgeTarget
      ? [{ fromNodeId: node.nodeId, toNodeId: node.defaultEdgeTarget }]
      : [],
  );
}

/** Rank by longest incoming path so joins follow every predecessor. Draft cycles stay editable. */
export function layoutPositions<T extends string>(
  ids: readonly T[],
  edges: readonly { fromNodeId: T; toNodeId: T }[],
): Map<T, WorkflowNodeLayout> {
  const outgoing = new Map(ids.map((id) => [id, new Set<T>()]));
  const incoming = new Map(ids.map((id) => [id, 0]));
  for (const { fromNodeId, toNodeId } of edges) {
    const targets = outgoing.get(fromNodeId);
    if (!targets || !incoming.has(toNodeId) || targets.has(toNodeId)) continue;
    targets.add(toNodeId);
    incoming.set(toNodeId, (incoming.get(toNodeId) ?? 0) + 1);
  }
  const ranks = new Map<T, number>();
  const queue = ids.filter((id) => incoming.get(id) === 0);
  for (const id of queue) {
    for (const target of outgoing.get(id) ?? []) {
      ranks.set(target, Math.max(ranks.get(target) ?? 0, (ranks.get(id) ?? 0) + 1));
      const left = (incoming.get(target) ?? 0) - 1;
      incoming.set(target, left);
      if (left === 0) queue.push(target);
    }
  }
  const columns = new Map<number, T[]>();
  for (const nodeId of ids) {
    const rank = ranks.get(nodeId) ?? 0;
    const column = columns.get(rank) ?? [];
    column.push(nodeId);
    columns.set(rank, column);
  }
  const positions = new Map<T, WorkflowNodeLayout>();
  const height = Math.max(1, ...Array.from(columns.values(), (c) => c.length));
  for (const [rank, column] of columns) {
    column.forEach((id, index) =>
      positions.set(id, {
        x: 48 + rank * COLUMN,
        y: 48 + (index + (height - column.length) / 2) * ROW,
      }),
    );
  }
  return positions;
}

export function arrangeCanvas(model: CanvasWorkflowModel): CanvasWorkflowModel {
  const nodes = [...model.nodes].sort(
    (a, b) => Number(b.nodeId === model.entryNodeId) - Number(a.nodeId === model.entryNodeId),
  );
  const positions = layoutPositions(
    nodes.map((n) => n.nodeId),
    [...model.edges, ...branchDefaults(model)],
  );
  const arranged = model.nodes.map((n) => {
    const position = positions.get(n.nodeId);
    return !position || (position.x === n.position.x && position.y === n.position.y)
      ? n
      : { ...n, position };
  });
  return arranged.every((node, i) => node === model.nodes[i])
    ? model
    : { ...model, nodes: arranged };
}

export function nextFreePosition(model: CanvasWorkflowModel): WorkflowNodeLayout {
  for (let i = 0; ; i++) {
    const x = 48 + (i % 3) * COLUMN;
    const y = 48 + Math.floor(i / 3) * ROW;
    if (
      model.nodes.every(
        ({ position }) =>
          Math.abs(position.x - x) >= CARD_WIDTH + 32 || Math.abs(position.y - y) >= ROW - 16,
      )
    )
      return { x, y };
  }
}

export type Connection = Pick<WorkflowGraphEdge, "fromNodeId" | "toNodeId" | "condition">;

export function routeClass(condition: string | undefined) {
  switch (condition) {
    case "true":
    case "success":
      return "text-success-foreground";
    case "false":
    case "failure":
      return "text-destructive";
    case "blocked":
      return "text-warning-foreground";
    default:
      return condition ? "text-info" : "text-muted-foreground";
  }
}

/** Ordinary steps consume the first edge only. Rewiring retains IDs and extension fields. */
export function routedEdge(model: CanvasWorkflowModel, connection: Connection) {
  const source = model.nodes.find((n) => n.nodeId === connection.fromNodeId);
  return model.edges.find(
    (edge) =>
      edge.fromNodeId === connection.fromNodeId &&
      (source?.node.kind === "fanout"
        ? edge.toNodeId === connection.toNodeId
        : source?.node.kind !== "branch" || edge.condition === connection.condition),
  );
}
