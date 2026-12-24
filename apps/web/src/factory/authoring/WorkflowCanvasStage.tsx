import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowGraphNode,
  WorkflowNodeId,
  WorkflowNodeLayout,
} from "@t3tools/contracts/factoryAuthoring";
import { useGT } from "gt-react";
import {
  FocusIcon,
  LayoutGridIcon,
  MinusIcon,
  PlusIcon,
  Redo2Icon,
  Undo2Icon,
  GripVerticalIcon,
  ArrowRightIcon,
} from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogFooter,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import type { CanvasWorkflowModel } from "./GraphSerializer";
import { TrustedActionNodeCard } from "./TrustedActionNodeCard";
import {
  arrangeCanvas,
  branchDefaults,
  CARD_HEIGHT,
  CARD_WIDTH,
  routeClass,
  routedEdge,
  type Connection,
} from "./WorkflowCanvasLayout";

type Point = WorkflowNodeLayout;
type Props = {
  model: CanvasWorkflowModel;
  selectedNodeId: WorkflowNodeId | null;
  disabled: boolean;
  onSelect: (id: WorkflowNodeId) => void;
  onConnect: (edge: Connection) => void;
  onRemoveEdge: (edgeId: string) => void;
  onArrange: (next: CanvasWorkflowModel) => void;
  onMove: (id: WorkflowNodeId, position: Point) => void;
  undo: (() => void) | undefined;
  redo: (() => void) | undefined;
};
type Gesture = {
  pointerId: number;
  model: CanvasWorkflowModel;
  screenStart: Point;
  id: WorkflowNodeId;
  origin: Point;
  position: Point;
} & (
  | { kind: "move"; start: Point }
  | { kind: "route"; condition: string; target: WorkflowNodeId | null }
);

const button =
  "inline-flex items-center justify-center gap-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed";
const field =
  "min-w-0 max-w-40 rounded-md border border-border bg-background px-1.5 py-1.5 text-xs";
const delta: Record<string, Point> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};
const choices = ["success", "failure", "blocked", "true", "false"];
function ports(node: WorkflowGraphNode) {
  if (node.kind !== "branch") return [""];
  return /[!<>=]|&&|\|\||^(true|false)$/.test(node.conditionExpr)
    ? ["true", "false"]
    : ["success", "failure", "blocked"];
}
function outlet(position: Point, node: WorkflowGraphNode, condition: string): Point {
  const handles = ports(node);
  const index = handles.indexOf(condition);
  return {
    x: position.x + CARD_WIDTH + 6,
    y: position.y + CARD_HEIGHT / 2 + (index < 0 ? 0 : (index - (handles.length - 1) / 2) * 28),
  };
}
function path(from: Point, to: Point) {
  const reach = Math.max(28, (to.x - from.x) / 2);
  if (to.x >= from.x)
    return `M${from.x},${from.y} C${from.x + reach},${from.y} ${to.x - reach},${to.y} ${to.x},${to.y}`;
  const mid =
    Math.abs(from.y - to.y) < CARD_HEIGHT
      ? Math.max(from.y, to.y) + CARD_HEIGHT
      : (from.y + to.y) / 2;
  return `M${from.x},${from.y} C${from.x + 48},${from.y} ${from.x + 48},${mid} ${from.x},${mid} H${to.x} C${to.x - 48},${mid} ${to.x - 48},${to.y} ${to.x},${to.y}`;
}
function bounds(model: CanvasWorkflowModel) {
  const left = Math.min(0, ...model.nodes.map((n) => n.position.x - 28));
  const top = Math.min(0, ...model.nodes.map((n) => n.position.y - 28));
  return {
    left,
    top,
    width: Math.max(300, ...model.nodes.map((n) => n.position.x + CARD_WIDTH + 52)) - left,
    height: Math.max(220, ...model.nodes.map((n) => n.position.y + CARD_HEIGHT + 84)) - top,
  };
}

export function WorkflowCanvasStage({
  model,
  selectedNodeId,
  disabled,
  onSelect,
  onConnect,
  onRemoveEdge,
  onArrange,
  onMove,
  undo,
  redo,
}: Props) {
  const gt = useGT();
  const viewport = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const destination = useRef<HTMLSelectElement>(null);
  const arrow = useId();
  const [zoom, setZoom] = useState(1);
  const [drag, setDrag] = useState<Gesture | null>(null);
  const [review, setReview] = useState<{
    model: CanvasWorkflowModel;
    edge: CanvasWorkflowModel["edges"][number];
    replacement?: Connection;
  } | null>(null);
  const [from, setFrom] = useState(selectedNodeId ?? model.entryNodeId);
  const [relatedOnly, setRelatedOnly] = useState(model.edges.length > 12);
  const [to, setTo] = useState<WorkflowNodeId>();
  const [value, setValue] = useState("");
  const [custom, setCustom] = useState("");
  const { left, top, width: baseWidth, height: baseHeight } = bounds(model);
  const width =
    drag?.kind === "move"
      ? Math.max(baseWidth, drag.position.x - left + CARD_WIDTH + 52)
      : baseWidth;
  const height =
    drag?.kind === "move"
      ? Math.max(baseHeight, drag.position.y - top + CARD_HEIGHT + 84)
      : baseHeight;

  const items = new Map(model.nodes.map((n) => [n.nodeId, n]));
  const source = items.get(selectedNodeId ?? model.entryNodeId);
  if (from !== (selectedNodeId ?? model.entryNodeId)) {
    setFrom(selectedNodeId ?? model.entryNodeId);
    setTo(undefined);
    setValue("");
    setCustom("");
  }
  const related = model.edges.filter(
    (e) => e.fromNodeId === selectedNodeId || e.toNodeId === selectedNodeId,
  );
  const target = to && items.has(to) && to !== source?.nodeId ? to : undefined;
  const branch = source?.node.kind === "branch";
  const condition = branch ? (value === "custom" ? custom.trim() : value) : "";
  const shadowed = branch && source.node.defaultEdgeTarget && !condition;
  const edge =
    source && target && !shadowed && (!branch || value !== "custom" || condition)
      ? {
          fromNodeId: source.nodeId,
          toNodeId: target,
          ...(condition ? { condition: TrimmedNonEmptyString.make(condition) } : {}),
        }
      : null;
  const existing = edge && routedEdge(model, edge);
  const defaults = branchDefaults(model);
  const position = (id: WorkflowNodeId) => {
    const p = drag?.kind === "move" && drag.id === id ? drag.position : items.get(id)?.position;
    return p ? { x: p.x - left, y: p.y - top } : null;
  };
  const overview = zoom < 0.5;
  const pendingScroll = useRef<Point | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scroll after the DOM has the resized canvas bounds.
  useLayoutEffect(() => {
    const point = pendingScroll.current;
    if (point) viewport.current?.scrollTo(point.x, point.y);
    pendingScroll.current = null;
  });
  const zoomTo = (scale: number, center?: Point) => {
    const box = viewport.current;
    if (!box || drag) return;
    const x = box.clientWidth / 2;
    const y = box.clientHeight / 2;
    const scroll = {
      x: (center?.x ?? (box.scrollLeft + x) / zoom) * scale - x,
      y: (center?.y ?? (box.scrollTop + y) / zoom) * scale - y,
    };
    if (scale === zoom) box.scrollTo(scroll.x, scroll.y);
    else {
      pendingScroll.current = scroll;
      setZoom(scale);
    }
  };
  const fit = (graph: CanvasWorkflowModel) => {
    const box = viewport.current;
    if (!box) return;
    const size = bounds(graph);
    zoomTo(
      Math.max(
        0.01,
        Math.min(1.35, (box.clientWidth - 8) / size.width, (box.clientHeight - 8) / size.height),
      ),
      { x: 0, y: 0 },
    );
  };
  const reveal = (id: WorkflowNodeId, scale = Math.max(1, zoom)) => {
    const point = position(id);
    if (!point) return;
    zoomTo(scale, { x: point.x + CARD_WIDTH / 2, y: point.y + CARD_HEIGHT / 2 });
    const card = Array.from(stage.current?.children ?? []).find(
      (child) => child instanceof HTMLElement && child.dataset.canvasTarget === id,
    );
    card?.querySelector("button")?.focus({ preventScroll: true });
  };
  const requestConnection = (connection: Connection) => {
    const prior = routedEdge(model, connection);
    if (!prior) onConnect(connection);
    else if (prior.toNodeId !== connection.toNodeId)
      setReview({ model, edge: prior, replacement: connection });
  };
  const scrollNearEdge = (event: PointerEvent) => {
    const box = viewport.current;
    if (!box) return;
    const rect = box.getBoundingClientRect();
    const step = (offset: number, size: number) =>
      offset < 30 ? -16 : offset > size - 30 ? 16 : 0;
    box.scrollBy(
      step(event.clientX - rect.left, rect.width),
      step(event.clientY - rect.top, rect.height),
    );
  };
  const locate = (event: PointerEvent) => {
    const rect = stage.current!.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / zoom, y: (event.clientY - rect.top) / zoom };
  };
  const candidateAt = (event: PointerEvent, id: WorkflowNodeId) => {
    const hit = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>("[data-canvas-target]");
    if (!hit || !stage.current?.contains(hit)) return null;
    return (
      model.nodes.find((n) => n.nodeId === hit.dataset.canvasTarget && n.nodeId !== id)?.nodeId ??
      null
    );
  };
  const begin = (event: PointerEvent, id: WorkflowNodeId, route?: string) => {
    if (disabled || overview || drag || event.button !== 0 || !event.isPrimary) return;
    event.stopPropagation();
    const entry = items.get(id);
    if (!entry) return;
    const handle = event.target instanceof Element ? event.target.closest("button") : null;
    (handle ?? event.currentTarget).setPointerCapture(event.pointerId);
    const pointer = locate(event);
    const common = {
      pointerId: event.pointerId,
      id,
      model,
      screenStart: { x: event.clientX, y: event.clientY },
    };
    if (route !== undefined) {
      const origin = outlet(position(id)!, entry.node, route);
      setDrag({
        ...common,
        kind: "route",
        condition: route,
        origin,
        position: pointer,
        target: null,
      });
    } else {
      setDrag({
        ...common,
        kind: "move",
        origin: entry.position,
        position: entry.position,
        start: pointer,
      });
    }
  };
  const movePoint = (gesture: Gesture & { kind: "move" }, p: Point) => ({
    x: Math.max(left + 16, Math.round(gesture.origin.x + p.x - gesture.start.x)),
    y: Math.max(top + 16, Math.round(gesture.origin.y + p.y - gesture.start.y)),
  });
  const selectNode = (id: WorkflowNodeId) => {
    onSelect(id);
    if (overview) reveal(id, 1);
  };
  const finish = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    setDrag(null);
    if (
      disabled ||
      drag.model !== model ||
      Math.hypot(event.clientX - drag.screenStart.x, event.clientY - drag.screenStart.y) < 5
    )
      return;
    if (drag.kind === "move") {
      const point = movePoint(drag, locate(event));
      if (Math.hypot(point.x - drag.origin.x, point.y - drag.origin.y) > 3) onMove(drag.id, point);
      selectNode(drag.id);
    } else {
      const dest = candidateAt(event, drag.id);
      if (dest)
        requestConnection({
          fromNodeId: drag.id,
          toNodeId: dest,
          ...(drag.condition ? { condition: TrimmedNonEmptyString.make(drag.condition) } : {}),
        });
    }
  };

  return (
    <div className="min-w-0 space-y-2">
      <AlertDialog
        open={!!review && review.model === model && !disabled}
        onOpenChange={(open) => {
          if (!open) setReview(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {review?.replacement ? gt`Reroute this connection?` : gt`Remove this connection?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {review && (
                <>
                  {gt`Current route`} <bdi>{review.edge.fromNodeId}</bdi> →{" "}
                  <bdi>{review.edge.toNodeId}</bdi>
                  {review.edge.condition && (
                    <>
                      {" "}
                      · <bdi>{review.edge.condition}</bdi>
                    </>
                  )}
                  {review.replacement && (
                    <>
                      <br />
                      {gt`New destination`} <bdi>{review.replacement.toNodeId}</bdi>
                    </>
                  )}
                  {items.get(review.edge.toNodeId)?.node.kind === "approval_gate" && (
                    <>
                      <br />
                      {gt`This route will no longer lead to the approval gate.`}
                    </>
                  )}
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="outline" onClick={() => setReview(null)}>{gt`Cancel`}</Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (!review || review.model !== model || disabled) return;
                if (review.replacement) onConnect(review.replacement);
                else onRemoveEdge(review.edge.edgeId);
                setReview(null);
              }}
            >
              {review?.replacement ? gt`Confirm reroute` : gt`Remove edge`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <div className="flex flex-wrap items-center gap-1">
        <select
          className="min-w-0 max-w-64 rounded-md border border-border bg-background px-1.5 py-1.5 text-xs"
          aria-label={gt`Jump to node`}
          value={selectedNodeId ?? ""}
          onChange={(event) => {
            const entry = model.nodes.find((n) => n.nodeId === event.target.value);
            if (entry) {
              selectNode(entry.nodeId);
              reveal(entry.nodeId);
            }
          }}
        >
          {model.nodes.map(({ nodeId, node }) => (
            <option key={nodeId} value={nodeId}>
              {node.label} · {nodeId}
            </option>
          ))}
        </select>
        <Button
          size="compact"
          variant="outline"
          disabled={!selectedNodeId || !!drag}
          onClick={() => selectedNodeId && reveal(selectedNodeId)}
        >{gt`Focus node`}</Button>
        <button
          type="button"
          className={button}
          aria-label={gt`Undo`}
          disabled={!undo || disabled || !!drag}
          onClick={undo}
        >
          <Undo2Icon size={15} />
        </button>
        <button
          type="button"
          className={button}
          aria-label={gt`Redo`}
          disabled={!redo || disabled || !!drag}
          onClick={redo}
        >
          <Redo2Icon size={15} />
        </button>
        <button
          type="button"
          className={button}
          data-testid="canvas-auto-layout"
          disabled={disabled || !!drag}
          onClick={() => {
            const next = arrangeCanvas(model);
            onArrange(next);
            fit(next);
          }}
        >
          <LayoutGridIcon size={15} />
          {gt`Auto layout`}
        </button>
        <button
          type="button"
          className={button + " ml-auto"}
          aria-label={gt`Zoom out`}
          disabled={zoom <= 0.2 || !!drag}
          onClick={() => zoomTo(Math.max(0.2, zoom - 0.15))}
        >
          <MinusIcon size={15} />
        </button>
        <button
          type="button"
          className={button + " w-14 tabular-nums"}
          aria-label={gt`Reset zoom`}
          disabled={!!drag}
          onClick={() => (selectedNodeId ? reveal(selectedNodeId, 1) : zoomTo(1))}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          className={button}
          aria-label={gt`Zoom in`}
          disabled={zoom >= 2 || !!drag}
          onClick={() => zoomTo(Math.min(2, zoom + 0.15))}
        >
          <PlusIcon size={15} />
        </button>
        <button
          type="button"
          className={button}
          data-testid="canvas-fit"
          disabled={!!drag}
          onClick={() => fit(model)}
        >
          <FocusIcon size={15} />
          {gt`Fit`}
        </button>
      </div>
      <div
        ref={viewport}
        role="region"
        aria-label={gt`Workflow graph`}
        className="relative overflow-auto rounded-lg border border-border bg-muted/15"
        style={{
          height: "clamp(360px,54vh,820px)",
          backgroundImage: "radial-gradient(var(--border) 1px, transparent 1px)",
          backgroundSize: "18px 18px",
        }}
      >
        <div style={{ width: width * zoom, height: height * zoom, overflow: "clip" }}>
          <div
            data-testid="workflow-canvas-stage"
            ref={stage}
            className="relative origin-top-left"
            style={{ width, height, transform: `scale(${zoom})` }}
            onPointerMove={(event) => {
              if (!drag || event.pointerId !== drag.pointerId) return;
              if (drag.model !== model || disabled) {
                setDrag(null);
                return;
              }
              if (
                Math.hypot(event.clientX - drag.screenStart.x, event.clientY - drag.screenStart.y) <
                5
              )
                return;
              scrollNearEdge(event);
              const p = locate(event);
              setDrag(
                drag.kind === "move"
                  ? { ...drag, position: movePoint(drag, p) }
                  : { ...drag, position: p, target: candidateAt(event, drag.id) },
              );
            }}
            onPointerUp={finish}
            onPointerCancel={() => setDrag(null)}
            onLostPointerCapture={() => setDrag(null)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setDrag(null);
              if (
                drag &&
                (event.metaKey || event.ctrlKey) &&
                ["z", "y"].includes(event.key.toLowerCase())
              ) {
                event.preventDefault();
                event.stopPropagation();
                setDrag(null);
              }
            }}
          >
            <svg
              data-testid="workflow-canvas-edges-svg"
              width={width}
              height={height}
              className="pointer-events-none absolute inset-0 overflow-visible"
              aria-hidden="true"
            >
              <defs>
                {["success", "failure", "blocked", "custom", ""].map((value) => (
                  <marker
                    key={value}
                    id={arrow + routeClass(value)}
                    className={routeClass(value)}
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto"
                  >
                    <path d="M0 0 L10 5 L0 10 z" fill="currentColor" />
                  </marker>
                ))}
              </defs>
              {[
                ...model.edges.map((e) => ({ ...e, isDefault: false })),
                ...defaults.map((e) => ({
                  ...e,
                  edgeId: `default-${e.fromNodeId}`,
                  isDefault: true,
                  condition: undefined,
                  label: gt`Default`,
                })),
              ].map((e) => {
                const a = position(e.fromNodeId),
                  b = position(e.toNodeId);
                const node = items.get(e.fromNodeId)?.node;
                if (!a || !b || !node) return null;
                const start = outlet(a, node, e.condition ?? "");
                const end = { x: b.x - 6, y: b.y + CARD_HEIGHT / 2 };
                const label =
                  e.condition && ports(node).includes(e.condition)
                    ? e.label
                    : (e.condition ?? e.label);
                const midY =
                  end.x < start.x && Math.abs(start.y - end.y) < CARD_HEIGHT
                    ? Math.max(start.y, end.y) + CARD_HEIGHT
                    : (start.y + end.y) / 2;
                return (
                  <g
                    key={`${e.isDefault}-${e.edgeId}`}
                    className={routeClass(e.condition)}
                    opacity={
                      selectedNodeId &&
                      e.fromNodeId !== selectedNodeId &&
                      e.toNodeId !== selectedNodeId
                        ? 0.55
                        : 1
                    }
                  >
                    <path
                      data-testid={`canvas-svg-edge-${e.edgeId}`}
                      d={path(start, end)}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={
                        e.fromNodeId === selectedNodeId || e.toNodeId === selectedNodeId ? 3 : 2
                      }
                      strokeDasharray={e.isDefault ? "5 4" : undefined}
                      markerEnd={`url(#${arrow + routeClass(e.condition)})`}
                    />
                    {label ? (
                      <text
                        x={(start.x + end.x) / 2}
                        y={midY - 6}
                        textAnchor="middle"
                        fill="currentColor"
                        stroke="var(--background)"
                        strokeWidth="4"
                        paintOrder="stroke"
                        fontSize="11"
                      >
                        <title>{label}</title>
                        {label.length > 16 ? label.slice(0, 15) + "…" : label}
                      </text>
                    ) : null}
                  </g>
                );
              })}
              {drag?.kind === "route" ? (
                <path
                  className={routeClass(drag.condition)}
                  d={path(drag.origin, drag.position)}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeDasharray="5 4"
                  markerEnd={`url(#${arrow + routeClass(drag.condition)})`}
                />
              ) : null}
            </svg>
            {model.nodes.map(({ node, nodeId }) => {
              const selected = selectedNodeId === nodeId;
              const point = position(nodeId)!;
              const handles = ports(node);
              return (
                <div
                  key={nodeId}
                  data-canvas-target={nodeId}
                  data-testid={`canvas-node-${nodeId}`}
                  data-pos-x={point.x + left}
                  data-pos-y={point.y + top}
                  className={`absolute select-none rounded-lg focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-ring ${overview ? "" : "touch-none"} ${drag?.kind === "route" && drag.target === nodeId ? "ring-4 ring-info/50" : ""}`}
                  style={{
                    left: point.x,
                    top: point.y,
                    width: CARD_WIDTH,
                    zIndex: drag?.id === nodeId ? 3 : selected ? 2 : 1,
                  }}
                  onPointerDown={(event) => begin(event, nodeId)}
                  onKeyDown={(event) => {
                    if (
                      event.ctrlKey ||
                      event.metaKey ||
                      event.altKey ||
                      drag ||
                      event.target !== event.currentTarget.querySelector("button")
                    )
                      return;
                    const direction = delta[event.key];
                    if (!direction) return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.shiftKey) {
                      let best = Infinity;
                      let next = nodeId;
                      for (const item of model.nodes) {
                        const dx = item.position.x - left - point.x;
                        const dy = item.position.y - top - point.y;
                        const forward = dx * direction.x + dy * direction.y;
                        const distance =
                          forward + 2 * Math.abs(dx * direction.y - dy * direction.x);
                        if (forward > 0 && distance < best) {
                          best = distance;
                          next = item.nodeId;
                        }
                      }
                      selectNode(next);
                      reveal(next);
                      return;
                    }
                    if (disabled || overview) return;
                    const x = Math.max(16, point.x + direction.x * 8);
                    const y = Math.max(16, point.y + direction.y * 8);
                    if (x === point.x && y === point.y) return;
                    selectNode(nodeId);
                    onMove(nodeId, { x: x + left, y: y + top });
                  }}
                >
                  <span
                    className="absolute -left-1.5 size-3 rounded-full border-2 border-muted-foreground bg-background"
                    style={{ top: CARD_HEIGHT / 2 - 6 }}
                  />
                  {node.kind === "trusted_action" ? (
                    <TrustedActionNodeCard
                      node={node}
                      selected={selected}
                      variant="canvas"
                      onSelect={() => selectNode(nodeId)}
                    />
                  ) : (
                    <button
                      type="button"
                      tabIndex={selected ? 0 : -1}
                      aria-pressed={selected}
                      data-testid={`canvas-node-select-${nodeId}`}
                      onClick={() => selectNode(nodeId)}
                      className={`w-full cursor-grab rounded-lg border bg-background px-4 py-2 text-left shadow-sm active:cursor-grabbing ${selected ? "border-info ring-2 ring-info/20" : "border-border hover:border-foreground/40"}`}
                      style={{ height: CARD_HEIGHT }}
                    >
                      <span className="flex items-center gap-1.5">
                        <GripVerticalIcon size={14} className="text-muted-foreground" />
                        <span className="truncate font-mono text-3xs uppercase text-muted-foreground">
                          {node.kind.replaceAll("_", " ")}
                        </span>
                        {nodeId === model.entryNodeId ? (
                          <span className="rounded bg-info/10 px-1.5 text-3xs text-info">{gt`Entry`}</span>
                        ) : null}
                      </span>
                      <span
                        className={
                          node.kind === "branch"
                            ? "mt-1.5 block truncate pr-10 text-sm font-semibold"
                            : "mt-1.5 block truncate text-sm font-semibold"
                        }
                      >
                        {node.label}
                      </span>
                      <span
                        className={
                          node.kind === "branch"
                            ? "block truncate pr-12 font-mono text-2xs text-muted-foreground"
                            : "block truncate font-mono text-2xs text-muted-foreground"
                        }
                      >
                        {node.kind === "branch"
                          ? node.conditionExpr
                          : node.kind === "step"
                            ? (node.role ?? node.templateId ?? nodeId)
                            : node.kind === "approval_gate"
                              ? node.approvalGate.requiredRole
                              : nodeId}
                      </span>
                      {node.budget ? (
                        <span className="text-xs text-muted-foreground">
                          {gt`${node.budget.maxTurns} turns`} · ${node.budget.maxCostUsd.toFixed(2)}
                        </span>
                      ) : null}
                    </button>
                  )}
                  {handles.map((route) => {
                    const tooltip = route
                      ? gt`Connect ${nodeId} when the result is ${route}`
                      : gt`Connect from ${nodeId}`;
                    return (
                      <button
                        type="button"
                        key={route}
                        aria-label={tooltip}
                        tabIndex={selected ? 0 : -1}
                        disabled={disabled || overview}
                        data-testid={`canvas-port-${nodeId}-${route || "next"}`}
                        className={`absolute -right-3 flex size-6 cursor-crosshair touch-none items-center justify-center rounded-full hover:ring-2 hover:ring-current ${routeClass(route)}`}
                        style={{ top: outlet({ x: 0, y: 0 }, node, route).y - 12 }}
                        onPointerDown={(event) => begin(event, nodeId, route)}
                        onClick={(event) => {
                          setFrom(nodeId);
                          setTo(undefined);
                          setValue(route);
                          onSelect(nodeId);
                          if (event.detail === 0) destination.current?.focus();
                        }}
                      >
                        {route ? (
                          <span className="pointer-events-none absolute right-6 rounded bg-background/95 px-1 font-mono text-3xs">
                            {route}
                          </span>
                        ) : null}
                        <span className="size-3 rounded-full bg-current" />
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        {overview
          ? gt`Overview only. Select a card or use Focus node to edit at full size.`
          : gt`Arrow keys navigate cards. Shift + arrows move a card. Drag an output to connect. Escape cancels a drag.`}
      </p>
      <div
        data-testid="canvas-edge-toolbar"
        className="space-y-2 rounded-lg border border-border bg-muted/10 p-2"
      >
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label={gt`From node`}
            data-testid="edge-from-select"
            value={source?.nodeId ?? ""}
            onChange={(event) => {
              const next = model.nodes.find((n) => n.nodeId === event.target.value);
              if (next) {
                selectNode(next.nodeId);
              }
            }}
            className={field}
          >
            {model.nodes.map((n) => (
              <option key={n.nodeId} value={n.nodeId}>
                {n.nodeId}
              </option>
            ))}
          </select>
          {branch ? (
            <>
              <select
                aria-label={gt`Branch result`}
                value={value}
                onChange={(event) => setValue(event.target.value)}
                className={field}
                data-testid="edge-condition-select"
              >
                <option value="">{gt`Otherwise`}</option>
                {choices.map((choice) => (
                  <option key={choice} value={choice}>
                    {choice}
                  </option>
                ))}
                <option value="custom">{gt`Custom`}</option>
              </select>
              {value === "custom" ? (
                <input
                  className={field}
                  aria-label={gt`Result or expression`}
                  value={custom}
                  onChange={(event) => setCustom(event.target.value)}
                  placeholder={gt`Result or expression`}
                />
              ) : null}
            </>
          ) : null}
          <ArrowRightIcon size={14} />
          <select
            ref={destination}
            aria-label={gt`To node`}
            data-testid="edge-to-select"
            value={target ?? ""}
            onChange={(event) =>
              setTo(model.nodes.find((n) => n.nodeId === event.target.value)?.nodeId)
            }
            className={field}
          >
            <option value="">{gt`Choose destination`}</option>
            {model.nodes
              .filter((n) => n.nodeId !== source?.nodeId)
              .map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.nodeId}
                </option>
              ))}
          </select>
          <button
            type="button"
            className={button}
            data-testid="edge-add-button"
            disabled={disabled || !edge || existing?.toNodeId === target}
            onClick={() => edge && requestConnection(edge)}
          >
            {existing ? gt`Reroute` : gt`Add edge`}
          </button>
        </div>
        {branch ? (
          <p className="text-xs text-muted-foreground">
            {shadowed
              ? gt`The branch already has a default target. Choose a specific result or change the default in the inspector.`
              : gt`Match the branch expression result. The first matching condition wins.`}
          </p>
        ) : null}
        {model.edges.length > 0 && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={relatedOnly}
              onChange={(event) => setRelatedOnly(event.target.checked)}
            />
            {gt`Only routes touching the selected node (${related.length} of ${model.edges.length})`}
          </label>
        )}
        <div className="flex max-h-28 flex-wrap gap-1 overflow-auto">
          {(relatedOnly ? related : model.edges).map((e) => (
            <span
              key={e.edgeId}
              data-testid={`canvas-edge-pill-${e.edgeId}`}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-1.5 py-1 text-2xs"
            >
              <button
                type="button"
                className="max-w-72 truncate text-left"
                onClick={() => {
                  setFrom(e.fromNodeId);
                  setTo(e.toNodeId);
                  setValue(
                    e.condition && !choices.includes(e.condition) ? "custom" : (e.condition ?? ""),
                  );
                  setCustom(e.condition ?? "");
                  onSelect(e.fromNodeId);
                  reveal(e.fromNodeId);
                }}
              >
                {e.fromNodeId} <span className={routeClass(e.condition)}>{e.condition ?? "→"}</span>{" "}
                {e.toNodeId}
              </button>
              <button
                type="button"
                disabled={disabled}
                aria-label={gt`Remove edge ${e.edgeId}`}
                onClick={() => setReview({ model, edge: e })}
                className="px-1 text-muted-foreground hover:text-destructive"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
