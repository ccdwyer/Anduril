import type { WorkflowNodeId } from "@t3tools/contracts/factoryAuthoring";
import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  GripVerticalIcon,
  PlusIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import type { CanvasWorkflowModel } from "./GraphSerializer";
import { insertStep, laneTitle, pipelineLanes, renameLane, reorderSteps } from "./pipelineModel";

interface Props {
  model: CanvasWorkflowModel;
  onChange: (model: CanvasWorkflowModel) => void;
  onRenamePending: (pending: boolean) => void;
  onInspect: (id: WorkflowNodeId) => void;
}

export function PipelineEditor({ model, onChange, onRenamePending, onInspect }: Props) {
  const gt = useGT();
  const [dragged, setDragged] = useState<WorkflowNodeId | null>(null);
  const [adding, setAdding] = useState<{ after: WorkflowNodeId; lane: boolean } | null>(null);
  const [notice, setNotice] = useState("");
  const lanes = pipelineLanes(model);
  const titles = new Map(
    lanes.map(({ first }) => [
      first.nodeId,
      first.node.kind === "step" ? (laneTitle(first) ?? first.node.label) : first.node.label,
    ]),
  );
  function move(source: WorkflowNodeId, destination: WorkflowNodeId) {
    if (source === destination) return;
    const next = reorderSteps(model, source, destination);
    if (next === model) {
      setNotice(gt`Move agents only within their current lane. Use Canvas to inspect routing.`);
      return;
    }
    onChange(next);
    const lane = lanes.find((group) => group.steps.some((step) => step.nodeId === source))!;
    const label = lane.steps.find((step) => step.nodeId === source)!.node.label;
    const position = lane.steps.findIndex((step) => step.nodeId === destination) + 1;
    setNotice(
      gt`Moved ${{ label }} to position ${{ position }} of ${{ total: lane.steps.length }}.`,
    );
  }
  return (
    <section data-testid="workflow-pipeline" className="space-y-3">
      <p className="text-muted-foreground">{gt`Agents run from top to bottom in each lane. Drag within the highlighted lane or use the arrows to reorder agents. Select a step to inspect it on Canvas.`}</p>
      <div role="status" className="sr-only">
        {notice}
      </div>
      {lanes.some((lane) => lane.blocked === "invalid") && (
        <p
          role="alert"
          className="text-warning-foreground"
        >{gt`Pipeline editing is paused. Open Canvas and validate the draft to resolve loops, duplicate IDs or missing connections.`}</p>
      )}
      <div className="grid items-start gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,17rem),1fr))]">
        {lanes.map(({ first, steps, routes, blocked }, index) => {
          const last = steps[steps.length - 1]!;
          const editable = first.node.kind === "step" && !blocked;
          const movable = editable && steps.length > 1;
          const gate = first.node.kind === "approval_gate" ? first.node.approvalGate : undefined;
          const nextId = routes[0]?.toNodeId;
          const nextTitle = nextId && titles.get(nextId);
          const activeLane = dragged !== null && steps.some((step) => step.nodeId === dragged);
          return (
            <article
              key={JSON.stringify(steps.map((step) => step.nodeId).sort())}
              className={`min-w-0 space-y-2 rounded-xl border p-3 ${activeLane ? "border-info bg-info/5" : gate ? "border-warning/50 bg-warning/5" : "bg-muted/20"}`}
            >
              <header className="flex items-center gap-2">
                <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                  {first.node.kind === "step"
                    ? gt`Lane ${{ number: index + 1 }}`
                    : String(index + 1).padStart(2, "0")}
                </span>
                {editable ? (
                  <Input
                    nativeInput
                    size="compact"
                    aria-label={gt`Lane name ${{ number: index + 1 }}`}
                    key={laneTitle(first) ?? first.node.label}
                    defaultValue={titles.get(first.nodeId)}
                    onChange={(e) => onRenamePending(e.target.value !== titles.get(first.nodeId))}
                    onKeyDown={(e) => {
                      if (e.key === "Escape")
                        e.currentTarget.value = titles.get(first.nodeId) ?? "";
                      if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
                    }}
                    onBlur={(e) => {
                      const value = e.target.value.trim();
                      if (value && value !== titles.get(first.nodeId)) {
                        onChange(renameLane(model, first.nodeId, value));
                      } else {
                        e.currentTarget.value = titles.get(first.nodeId) ?? "";
                        onRenamePending(false);
                      }
                    }}
                  />
                ) : (
                  <span className="truncate font-semibold">
                    {gate
                      ? gt`Required approval`
                      : first.node.kind === "step"
                        ? titles.get(first.nodeId)
                        : first.node.kind === "trusted_action"
                          ? gt`Trusted action`
                          : first.node.kind}
                  </span>
                )}
                {first.nodeId === model.entryNodeId && (
                  <span className="rounded bg-info/10 px-1.5 py-0.5 text-2xs text-info">{gt`Entry`}</span>
                )}
              </header>
              {gate && (
                <p className="text-xs text-warning-foreground wrap-anywhere">{gt`Approval stays in place. Required role: ${{ role: gate.requiredRole }}.`}</p>
              )}
              {blocked === "unreachable" && (
                <p className="text-warning-foreground">{gt`Unreachable from entry. Connect this path on Canvas first.`}</p>
              )}
              {blocked === "routing" && (
                <p className="text-warning-foreground">{gt`This agent has conditional or multiple exits. Review its routes on Canvas before reordering.`}</p>
              )}
              <ol className="space-y-2">
                {steps.map(({ node, nodeId }, i) => (
                  <li
                    key={nodeId}
                    data-testid={`pipeline-step-${nodeId}`}
                    draggable={movable}
                    onDragStart={(event) => {
                      if (!movable || event.currentTarget.closest("fieldset:disabled")) {
                        event.preventDefault();
                        return;
                      }
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("application/x-factory-agent", nodeId);

                      setDragged(nodeId);
                    }}
                    onDragEnd={() => setDragged(null)}
                    onDragOver={(event) => {
                      if (activeLane && dragged !== nodeId) event.preventDefault();
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      if (dragged) move(dragged, nodeId);
                      setDragged(null);
                    }}
                    className="flex items-center gap-2 rounded-lg border bg-background p-2 shadow-xs hover:border-info/50"
                  >
                    {node.kind === "step" && (
                      <span className="font-mono text-xs tabular-nums text-muted-foreground">
                        {i + 1}
                      </span>
                    )}
                    {movable ? (
                      <GripVerticalIcon className="size-4 cursor-grab text-muted-foreground" />
                    ) : node.kind === "approval_gate" ? (
                      <ShieldCheckIcon className="size-4 text-warning" />
                    ) : null}
                    <button
                      type="button"
                      onClick={() => onInspect(nodeId)}
                      className="min-w-0 flex-1 text-left hover:text-info"
                    >
                      <span className="block truncate font-medium">{node.label}</span>
                      <span className="block truncate text-2xs text-muted-foreground">
                        {node.kind === "step"
                          ? [
                              node.role ?? node.templateId ?? gt`Agent`,
                              node.extensions?.providerFamily,
                              node.extensions?.model,
                            ]
                              .filter((v) => typeof v === "string")
                              .join(" · ")
                          : node.kind === "approval_gate"
                            ? node.approvalGate.gateId
                            : nodeId}
                      </span>
                    </button>
                    {movable && (
                      <div className="flex">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt`Move ${{ label: node.label }} earlier`}
                          disabled={i === 0}
                          onClick={() => move(nodeId, steps[i - 1]!.nodeId)}
                        >
                          <ArrowUpIcon />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt`Move ${{ label: node.label }} later`}
                          disabled={i === steps.length - 1}
                          onClick={() => move(nodeId, steps[i + 1]!.nodeId)}
                        >
                          <ArrowDownIcon />
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ol>
              {editable &&
                (adding?.after === last.nodeId ? (
                  <form
                    className="space-y-2 rounded-lg border bg-background p-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const fields = new FormData(event.currentTarget);
                      const label = String(fields.get("title")).trim();
                      if (!label) return;
                      onChange(
                        insertStep(
                          model,
                          last.nodeId,
                          label,
                          String(fields.get("role")),
                          adding.lane,
                        ),
                      );
                      setAdding(null);
                    }}
                  >
                    <p className="text-xs wrap-anywhere">
                      {adding.lane
                        ? gt`Start a new lane after ${{ label: last.node.label }}. The first agent gives the lane its name.`
                        : gt`Add an agent after ${{ label: last.node.label }} in this lane.`}
                    </p>
                    {nextTitle && (
                      <p className="text-xs text-muted-foreground wrap-anywhere">{gt`Runs before ${{ nextTitle }}.`}</p>
                    )}
                    <Input
                      nativeInput
                      size="compact"
                      pattern=".*\S.*"
                      required
                      name="title"
                      aria-label={gt`Step name`}
                      placeholder={gt`Step name`}
                    />
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        className="min-w-0 flex-1 rounded border py-1"
                        name="role"
                        aria-label={gt`Agent role`}
                      >
                        {["reviewer", "refiner", "builder"].map((role) => (
                          <option key={role}>{role}</option>
                        ))}
                      </select>
                      <Button
                        size="compact"
                        variant="ghost"
                        type="button"
                        onClick={() => setAdding(null)}
                      >{gt`Cancel`}</Button>
                      <Button size="compact" type="submit">{gt`Add`}</Button>
                    </div>
                  </form>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    <Button
                      variant="ghost"
                      size="compact"
                      onClick={() => setAdding({ after: last.nodeId, lane: false })}
                    >
                      <PlusIcon />
                      {gt`Add step`}
                    </Button>
                    <Button
                      variant="ghost"
                      size="compact"
                      onClick={() => setAdding({ after: last.nodeId, lane: true })}
                    >
                      <PlusIcon />
                      {gt`Add lane`}
                    </Button>
                  </div>
                ))}
              <div className="space-y-1 border-t pt-2 text-2xs text-muted-foreground">
                {routes.length === 0
                  ? gt`End of path`
                  : routes.map((route, routeIndex) => (
                      <button
                        type="button"
                        key={JSON.stringify([
                          routeIndex,
                          route.fromNodeId,
                          route.toNodeId,
                          route.condition,
                          route.fallback,
                        ])}
                        className="flex w-full items-center gap-2 text-left wrap-anywhere hover:text-foreground"
                        onClick={() =>
                          onInspect(titles.has(route.toNodeId) ? route.toNodeId : last.nodeId)
                        }
                      >
                        <span
                          className={
                            route.condition === "failure"
                              ? "text-destructive"
                              : route.condition === "blocked"
                                ? "text-warning"
                                : route.condition === "success"
                                  ? "text-success"
                                  : ""
                          }
                        >
                          {route.condition ??
                            (route.fallback ? gt`Otherwise` : gate ? gt`After approval` : gt`Next`)}
                        </span>
                        <ArrowRightIcon className="size-3 shrink-0" />
                        <span className="min-w-0">
                          {titles.get(route.toNodeId) ?? route.toNodeId}
                        </span>
                      </button>
                    ))}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
