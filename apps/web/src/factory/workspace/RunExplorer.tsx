import { RequestCollaboration } from "../collaboration/RequestCollaboration";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryExecutionGetRunTraceResult as RunTrace } from "@t3tools/contracts/factoryExecution";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT } from "gt-react";
import {
  ArrowRightIcon,
  CheckCircle2Icon,
  CircleIcon,
  CirclePauseIcon,
  CircleXIcon,
  Clock3Icon,
  PlayIcon,
  RefreshCwIcon,
  StepBackIcon,
  StepForwardIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { checkDidNotRunLabel } from "@t3tools/shared/factoryInbox";
import { readComposerDraftPrompt, useComposerDraftStore } from "../../composerDraftStore";
import { Button } from "../../components/ui/button";
import { useEnvironmentQuery } from "../../state/query";
import {
  layoutPositions,
  routeClass,
  CARD_WIDTH,
  CARD_HEIGHT,
} from "../authoring/WorkflowCanvasLayout";
import { FactoryActivityPanel } from "../activity/FactoryActivityPanel";
import { VerificationArtifactViewer } from "../evidence/VerificationArtifactViewer";
import { createEvidenceQueries } from "../evidence/evidenceRpc";
import { FactoryReviewPanels } from "../preview/FactoryReviewPanels";
import { requestCost } from "./operationsModel";
import { createRunTraceQuery } from "./runTraceRpc";
import { UnresolvedTurns } from "./UnresolvedTurns";

interface RunExplorerProps {
  expectedActorId?: string | undefined;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  requestId: FactoryRequestId;
  onOpenChat: (requestId: FactoryRequestId) => void;
}

type Frame = RunTrace["checkpoints"][number];
type NodeState = Frame["status"] | "pending" | "skipped" | "not_run";

function StepStatus({ state }: { state: NodeState }) {
  const gt = useGT();
  const [Icon, label, color] = (
    {
      completed: [CheckCircle2Icon, gt`Completed`, "text-success"],
      running: [Clock3Icon, gt`Running`, "text-info"],
      waiting_approval: [CirclePauseIcon, gt`Awaiting approval`, "text-warning"],
      budget_exceeded: [CircleXIcon, gt`Budget exceeded`, "text-destructive"],
      failed: [CircleXIcon, gt`Failed`, "text-destructive"],
      cancelled: [CircleXIcon, gt`Cancelled`, "text-muted-foreground"],
      not_run: [CirclePauseIcon, checkDidNotRunLabel(gt), "text-warning"],
      pending: [CircleIcon, gt`Pending`, "text-muted-foreground"],
      skipped: [CircleIcon, gt`Not confirmed`, "text-muted-foreground"],
    } as const satisfies Record<NodeState, readonly [typeof CircleIcon, string, string]>
  )[state];
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${color}`}>
      <Icon className="size-3.5" />
      {label}
    </span>
  );
}

const checkpointTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
});

/** Use the same topology as the designer. Only completed nodes are confirmed;
 * an outgoing edge is a possible transition, not proof the route was taken. */
function RunGraph({
  model,
  nodeId,
  stateOf,
  disabled,
  onSelect,
}: {
  model: RunTrace;
  nodeId: string | undefined;
  stateOf: (id: string) => NodeState;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const gt = useGT();
  const marker = useId();
  const viewport = useRef<HTMLElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the selected graph card within the scroll viewport during timed replay.
  useEffect(() => {
    if (!nodeId) return;
    const region = viewport.current;
    const card = region?.querySelector<HTMLButtonElement>("button[aria-pressed=true]");
    if (!region || !card) return;
    const visible = region.getBoundingClientRect(),
      selected = card.getBoundingClientRect();
    if (selected.left < visible.left || selected.right > visible.right)
      region.scrollLeft += (selected.left + selected.right - visible.left - visible.right) / 2;
    if (selected.top < visible.top || selected.bottom > visible.bottom)
      region.scrollTop += (selected.top + selected.bottom - visible.top - visible.bottom) / 2;
  }, [nodeId]);
  const layout = layoutPositions(
    model.nodes.map((n) => n.nodeId),
    model.edges,
  );
  const width = Math.max(0, ...Array.from(layout.values(), (v) => v.x)) + CARD_WIDTH + 48;
  const height = Math.max(0, ...Array.from(layout.values(), (v) => v.y)) + CARD_HEIGHT + 48;
  return (
    <nav
      ref={viewport}
      aria-label={gt`Workflow steps`}
      className="scrollbar-gutter-both max-h-96 min-w-0 overflow-auto rounded-xl border bg-muted/20"
    >
      <div
        className="relative mx-auto"
        style={{
          width,
          height,
          backgroundImage:
            "radial-gradient(color-mix(in srgb, var(--muted-foreground) 15%, transparent) 1px, transparent 1px)",
          backgroundSize: "16px 16px",
        }}
      >
        <svg
          className="pointer-events-none absolute inset-0"
          width={width}
          height={height}
          aria-hidden
        >
          <defs>
            <marker id={marker} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
              <path d="M0 0 L6 3 L0 6 Z" fill="context-stroke" />
            </marker>
          </defs>
          {model.edges.map((edge) => {
            const from = layout.get(edge.fromNodeId),
              to = layout.get(edge.toNodeId);
            if (!from || !to) return null;
            const x = from.x + CARD_WIDTH,
              y = from.y + CARD_HEIGHT / 2,
              tx = to.x - 4,
              ty = to.y + CARD_HEIGHT / 2;
            const mid = (x + tx) / 2;
            return (
              <g key={edge.edgeId} className={routeClass(edge.route ?? undefined)}>
                <path
                  d={`M${x} ${y} C${mid} ${y} ${mid} ${ty} ${tx} ${ty}`}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  markerEnd={`url(#${marker})`}
                />
                {edge.route && (
                  <text
                    x={mid}
                    y={(y + ty) / 2 - 7}
                    textAnchor="middle"
                    className="fill-current text-2xs"
                  >
                    {edge.route}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
        {model.nodes.map((n) => {
          const pos = layout.get(n.nodeId);
          if (!pos) return null;
          return (
            <button
              type="button"
              key={n.nodeId}
              data-testid={`trace-node-${n.nodeId}`}
              aria-pressed={nodeId === n.nodeId}
              disabled={disabled}
              onClick={() => onSelect(n.nodeId)}
              style={{ left: pos.x, top: pos.y, width: CARD_WIDTH, height: CARD_HEIGHT }}
              className="absolute flex flex-col items-start justify-center gap-1.5 rounded-xl border bg-card px-3.5 text-left shadow-xs transition-colors hover:border-primary/55 aria-pressed:border-primary/65 aria-pressed:ring-inset aria-pressed:ring-2 aria-pressed:ring-primary/15"
            >
              <span className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                {n.role ?? n.kind.replaceAll("_", " ")}
              </span>
              <span className="line-clamp-2 w-full break-words font-semibold">{n.label}</span>
              <StepStatus state={stateOf(n.nodeId)} />
            </button>
          );
        })}
      </div>
    </nav>
  );
}

function StepProof({
  environmentId,
  trace,
  nodeId,
}: {
  environmentId: EnvironmentId;
  trace: RunTrace;
  nodeId: string;
}) {
  const gt = useGT();
  const input = { requestId: trace.requestId, runId: trace.runId };
  const [queries] = useState(createEvidenceQueries);
  const evidence = useEnvironmentQuery(queries.listArtifacts({ environmentId, input }));
  const report = useEnvironmentQuery(queries.getRunReport({ environmentId, input }));
  const matches = (step: string) => step === nodeId || step === `step:${nodeId}`;
  const artifacts = evidence.error
    ? []
    : (evidence.data?.artifacts.filter(
        (a) => a.requestId === trace.requestId && a.runId === trace.runId && matches(a.stepId),
      ) ?? []);
  const verdicts = report.error
    ? []
    : (report.data?.verdicts.filter(
        (v) =>
          v.requestId === trace.requestId &&
          v.runId === trace.runId &&
          (artifacts.some((a) => v.artifactIds.includes(a.artifactId)) ||
            report.data?.criteria.some(
              (c) => c.criterionId === v.criterionId && c.scopeStepIds.some(matches),
            )),
      ) ?? []);
  return (
    <section className="space-y-2 border-t pt-3">
      <div className="flex items-center justify-between">
        <h4 className="font-semibold">{gt`Step evidence`}</h4>
        <Button
          size="compact"
          variant="ghost"
          onClick={() => {
            evidence.refresh();
            report.refresh();
          }}
        >{gt`Refresh evidence`}</Button>
      </div>
      {(evidence.error || report.error) && (
        <p role="alert" className="text-warning">
          {evidence.error ?? report.error}
        </p>
      )}
      {verdicts.map((v) => (
        <div key={v.verdictId} className="space-y-1 rounded-md border p-2">
          <p className="font-medium">
            {v.verdict} · {v.criterionId}
            {!v.valid && gt` · Invalidated`}
          </p>
          <p className="break-words">
            {v.observedSummary || v.blockedCause || gt`No observation recorded.`}
          </p>
          {v.blockedCause && <p className="text-warning">{v.blockedCause.replaceAll("_", " ")}</p>}
        </div>
      ))}
      {artifacts.length > 0 ? (
        <VerificationArtifactViewer
          artifacts={artifacts}
          {...(evidence.data?.currentArtifactIds
            ? { currentArtifactIds: new Set(evidence.data.currentArtifactIds) }
            : {})}
          unavailableArtifactIds={new Set(evidence.data?.unavailableArtifactIds)}
        />
      ) : (
        !verdicts.length &&
        !evidence.error &&
        !report.error && (
          <p className="text-muted-foreground">
            {evidence.isPending || report.isPending
              ? gt`Loading evidence…`
              : gt`No verification evidence for this step yet.`}
          </p>
        )
      )}
    </section>
  );
}

function hasPrice(d: RunTrace["dispatches"][number]) {
  return (
    d.costUsd !== null &&
    Number.isFinite(d.costUsd) &&
    d.costUsd >= 0 &&
    (d.pricingSource === "provider_reported" || d.pricingSource === "tariff_estimate")
  );
}

type Replay = { snapshot: RunTrace; index: number; playing: boolean };

function LiveRun({
  expectedActorId,
  replay,
  setReplay,
  replaced,
  trace,
  environmentId,
  refresh,
  onOpenChat,
}: {
  trace: RunTrace;
  environmentId: EnvironmentId;
  expectedActorId?: string | undefined;
  replay: Replay | null;
  setReplay: React.Dispatch<React.SetStateAction<Replay | null>>;
  replaced: boolean;
  refresh: () => void;
  onOpenChat: RunExplorerProps["onOpenChat"];
}) {
  const gt = useGT();
  const [selected, setSelected] = useState<string | null>(null);
  const [review, setReview] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const inspector = useRef<HTMLElement>(null);
  const model = trace;
  const last = model.checkpoints.length - 1;
  const index = replay?.index ?? last;
  const frame = model.checkpoints[index];
  const seek = (next: number, playing = false) => {
    setSelected(null);
    setReview(false);
    setReplay({ snapshot: model, index: Math.min(last, Math.max(0, next)), playing });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Advance timed playback and cancel its timer when paused or unmounted.
  useEffect(() => {
    if (!replay?.playing) return;
    const timer = window.setTimeout(() => {
      setReplay(
        (current) =>
          current && {
            ...current,
            index: Math.min(last, current.index + 1),
            playing: current.index + 1 < last,
          },
      );
    }, 1100);
    return () => window.clearTimeout(timer);
  }, [replay, last, setReplay]);
  if (!frame)
    return (
      <div role="status" className="space-y-2">
        <p>{gt`No interpreter checkpoint is available yet.`}</p>
        <Button size="compact" variant="outline" onClick={refresh}>{gt`Refresh`}</Button>
      </div>
    );
  const completed = new Set(model.completed.slice(0, frame.completedCount));
  // The checkpoint of a paused check still says running.
  const pausedCheck = replay ? undefined : model.pausedCheck;
  const runState = (status: Frame["status"]) => (pausedCheck ? "not_run" : status);
  const stateOf = (id: string): NodeState =>
    id === pausedCheck
      ? "not_run"
      : frame.nodeId === id
        ? frame.status
        : completed.has(id)
          ? "completed"
          : frame.status === "running" || frame.status === "waiting_approval"
            ? "pending"
            : "skipped";
  const active = selected ?? frame.nodeId ?? model.completed[frame.completedCount - 1];
  const node = model.nodes.find((n) => n.nodeId === active) ?? model.nodes[0];
  const names = new Map(model.nodes.map((n) => [n.nodeId, n.label]));
  const nodeName = (id: string) => names.get(id) ?? id;
  const finishedAt = (position: number) => {
    const previous = model.checkpoints[position - 1];
    const current = model.checkpoints[position];
    return previous && current
      ? model.completed.slice(previous.completedCount, current.completedCount)
      : [];
  };
  const checkpointName = (point: Frame) => (point.nodeId ? nodeName(point.nodeId) : gt`Run`);
  const finished = finishedAt(index);
  const blocker =
    frame.status === "waiting_approval" ||
    frame.status === "budget_exceeded" ||
    frame.status === "failed";
  const entries = model.dispatches.filter((d) => d.nodeId === node?.nodeId);
  const costed = model.dispatches.filter(hasPrice);
  const pendingCharges = model.dispatches.flatMap((d) => d.pendingDebitDispatchId ?? []);
  const total = costed.reduce((sum, d) => sum + (d.costUsd ?? 0), 0);
  const elapsed = frame.atMs - model.startedAtMs;
  const readOnly = replay !== null;
  return (
    <div data-testid="run-explorer" className="min-w-0 space-y-4 text-xs">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="break-all text-base font-semibold">{model.workflowId}</h2>
            <span className="rounded border bg-muted/50 px-1.5 font-mono text-muted-foreground">
              v{model.version}
            </span>
            <StepStatus state={runState(frame.status)} />
          </div>
          <p className="break-all font-mono text-2xs text-muted-foreground">{model.runId}</p>
          {(model.runs?.length ?? 0) > 1 && (
            <ol aria-label={gt`Runs for this request`} className="space-y-0.5 pt-1">
              {model.runs?.map((run) => (
                <li
                  key={run.runId}
                  aria-current={run.runId === model.runId ? "true" : undefined}
                  className="flex flex-wrap items-center gap-x-2 aria-[current=true]:font-medium"
                >
                  <time className="tabular-nums text-muted-foreground">
                    {checkpointTime.format(run.startedAtMs)}
                  </time>
                  <StepStatus
                    state={run.runId === model.runId ? runState(run.status) : run.status}
                  />
                  <span className="break-all font-mono text-2xs">{run.runId}</span>
                  {run.runId === model.runId && <span>{gt`Current run`}</span>}
                </li>
              ))}
            </ol>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!readOnly && (
            <Button size="compact" variant="outline" onClick={() => onOpenChat(model.requestId)}>
              {gt`Steer in chat`}
              <ArrowRightIcon />
            </Button>
          )}
          {!readOnly && (
            <Button
              size="compact"
              variant={review ? "secondary" : "default"}
              onClick={() => setReview(!review)}
            >
              {review ? gt`Show steps` : gt`Review build & approvals`}
            </Button>
          )}
        </div>
      </header>
      <div className="rounded-xl border bg-muted/20">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-3 py-2">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="font-medium">{gt`${{ count: completed.size }} of ${{ total: model.nodes.length }} steps completed`}</span>
            <span className="text-muted-foreground">
              {elapsed < 0
                ? gt`Elapsed time unavailable`
                : elapsed === 0
                  ? gt`Start`
                  : gt`${{ duration: formatDuration(elapsed) }} from start`}
            </span>
            {!readOnly && model.dispatches.length > 0 && (
              <span className="tabular-nums text-muted-foreground">
                {gt`Recorded cost`} · {costed.length ? requestCost.format(total) : gt`Unknown`}
                {costed.length !== model.dispatches.length &&
                  gt` · ${{ count: model.dispatches.length - costed.length }} unpriced`}
                {costed.some((d) => d.pricingSource === "tariff_estimate") &&
                  gt` (includes estimates)`}
              </span>
            )}
          </div>
          {readOnly ? (
            <Button
              size="compact"
              variant="outline"
              onClick={() => {
                setReplay(null);
                setSelected(null);
                refresh();
              }}
            >{gt`Return to latest`}</Button>
          ) : (
            <Button size="compact" variant="ghost" onClick={refresh}>
              <RefreshCwIcon />
              {gt`Refresh`}
            </Button>
          )}
        </div>
        {!readOnly && (
          <UnresolvedTurns
            environmentId={environmentId}
            projectId={model.projectId}
            dispatches={model.dispatches}
            refresh={refresh}
          />
        )}
        {!readOnly && pendingCharges.length > 0 && (
          <div role="status" className="space-y-1 border-b px-3 py-2 text-warning">
            <p>{gt`A budget charge is pending. Ask a project operator to check the dispatch before retrying.`}</p>
            <p className="break-all font-mono text-2xs">{pendingCharges.join(", ")}</p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 p-3">
          <Button
            size="compact"
            variant="outline"
            disabled={!last}
            onClick={() => seek(replay && index < last ? index : 0, !replay?.playing)}
          >
            {replay?.playing ? <CirclePauseIcon /> : <PlayIcon />}
            {replay?.playing ? gt`Pause` : gt`Replay`}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Previous checkpoint`}
            disabled={index === 0}
            onClick={() => seek(index - 1)}
          >
            <StepBackIcon />
          </Button>
          <input
            type="range"
            className="min-w-24 flex-1 cursor-pointer accent-primary"
            aria-label={gt`Run checkpoint`}
            aria-valuetext={gt`Checkpoint ${{ position: index + 1 }} of ${{ total: last + 1 }} · ${{ step: checkpointName(frame) }}`}
            min={0}
            max={last}
            disabled={!last}
            value={index}
            onChange={(event) => seek(Number(event.target.value))}
          />
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Next checkpoint`}
            disabled={index === last}
            onClick={() => seek(index + 1)}
          >
            <StepForwardIcon />
          </Button>
          <span className="font-mono text-2xs tabular-nums">
            {index + 1} / {last + 1}
          </span>
        </div>
        <div className="space-y-2 px-3 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <time className="tabular-nums text-muted-foreground">
              {checkpointTime.format(frame.atMs)}
            </time>
            <span className="break-all font-medium">{checkpointName(frame)}</span>
            {blocker && frame.nodeId && selected && selected !== frame.nodeId && (
              <Button
                size="compact"
                variant="outline"
                onClick={() => setSelected(null)}
              >{gt`Show blocker`}</Button>
            )}
          </div>
          {finished.length > 0 && (
            <p className="break-words text-muted-foreground">
              {gt`Completed since previous checkpoint`} · {finished.map(nodeName).join(", ")}
            </p>
          )}
          <details onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
            <summary className="cursor-pointer font-medium">{gt`Checkpoint history`}</summary>
            <ol className="mt-2 max-h-52 divide-y overflow-y-auto rounded-lg border bg-card">
              {historyOpen &&
                model.checkpoints.map((point, position) => {
                  const delta = finishedAt(position);
                  return (
                    <li key={point.seq}>
                      <button
                        type="button"
                        aria-current={position === index ? "step" : undefined}
                        className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left hover:bg-muted aria-[current=step]:bg-primary/10 aria-[current=step]:border-primary border-l-2 border-transparent"
                        onClick={() => seek(position)}
                      >
                        <span className="font-mono text-muted-foreground">#{point.seq}</span>
                        <time className="tabular-nums">{checkpointTime.format(point.atMs)}</time>
                        <span className="break-all font-medium">{checkpointName(point)}</span>
                        <StepStatus state={point.status} />
                        {delta.length > 0 && (
                          <span className="break-all text-muted-foreground">
                            {gt`Completed`} · {delta.map(nodeName).join(", ")}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
            </ol>
          </details>
        </div>
        {replaced && (
          <p
            role="status"
            className="px-3 pb-3 font-medium text-foreground"
          >{gt`A newer run is available. Replay stays on this run until you return to latest.`}</p>
        )}
        {model.truncated && (
          <p className="px-3 pb-2 text-muted-foreground">{gt`Showing the latest ${{ count: model.checkpoints.length }} checkpoints. Earlier history is unavailable.`}</p>
        )}
        {readOnly && (
          <p
            role="status"
            className="px-3 pb-3 text-info"
          >{gt`Read-only replay. Live approvals, costs and evidence are hidden.`}</p>
        )}
      </div>
      {!readOnly && (
        <RequestCollaboration
          expectedActorId={expectedActorId}
          environmentId={environmentId}
          projectId={trace.projectId}
          requestId={trace.requestId}
          runId={trace.runId}
        />
      )}
      {review && !readOnly ? (
        <FactoryReviewPanels
          environmentId={environmentId}
          projectId={trace.projectId}
          requestId={trace.requestId}
          runId={trace.runId}
          activeThreadId={trace.requestId}
          composerConnection={null}
          reviewOpen
          waitsForCheck={model.waitsForCheck}
          onRequestRevision={(context) => {
            const target = scopeThreadRef(environmentId, trace.requestId);
            if (!readComposerDraftPrompt(target)) {
              const prefix = `Revision for ${context.artifactKind} (${context.artifactIdentity}, head ${context.testedHead}, intent rev ${context.intentRevision}): `;
              useComposerDraftStore.getState().setPrompt(target, prefix);
            }
            onOpenChat(trace.requestId);
          }}
        />
      ) : (
        <>
          <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1.7fr)_minmax(19rem,1fr)]">
            <RunGraph
              model={model}
              nodeId={node?.nodeId}
              stateOf={stateOf}
              disabled={replay?.playing ?? false}
              onSelect={setSelected}
            />
            {node && (
              <section
                className="min-w-0 space-y-3 rounded-xl border bg-card p-4"
                ref={inspector}
                tabIndex={-1}
                data-testid="trace-inspector"
              >
                <div className="space-y-1">
                  <p className="break-all font-mono text-2xs text-muted-foreground">
                    {node.nodeId}
                  </p>
                  <h3 className="break-words text-sm font-semibold">{node.label}</h3>
                  <StepStatus state={stateOf(node.nodeId)} />
                </div>
                {node.nodeId === frame.nodeId &&
                  frame.status === "waiting_approval" &&
                  !readOnly && (
                    <Button
                      size="compact"
                      variant="outline"
                      onClick={() => setReview(true)}
                    >{gt`View pending decision`}</Button>
                  )}
                {!readOnly &&
                  node.nodeId === frame.nodeId &&
                  (frame.status === "failed" || frame.status === "budget_exceeded") && (
                    <p className="text-warning">
                      {frame.status === "budget_exceeded"
                        ? gt`Check the project and request limits before starting another attempt.`
                        : gt`This step stopped. Inspect the activity and evidence before retrying from chat.`}
                    </p>
                  )}
                {node.nodeId === pausedCheck && (
                  <p className="text-warning">{gt`This check could not run, so it has not checked your code yet. The Board and the chat show how to fix it.`}</p>
                )}
                {node.kind === "fanout" && (
                  <p className="text-muted-foreground">{gt`Branch entries show their own progress. The join confirms that all branches finished.`}</p>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                  {model.edges
                    .filter((e) => e.fromNodeId === node.nodeId)
                    .map((edge) => (
                      <Button
                        size="compact"
                        variant="outline"
                        key={edge.edgeId}
                        disabled={replay?.playing}
                        onClick={() => setSelected(edge.toNodeId)}
                      >
                        <ArrowRightIcon />
                        {edge.route && `${edge.route} · `}
                        <span className="max-w-36 truncate">{nodeName(edge.toNodeId)}</span>
                        {node.kind === "fanout" && <StepStatus state={stateOf(edge.toNodeId)} />}
                      </Button>
                    ))}
                </div>
                {!readOnly && (
                  <>
                    {entries.map((d) => (
                      <div className="space-y-1 rounded-md bg-muted/40 p-2" key={d.attemptId}>
                        <p className="break-words font-medium">
                          {d.provider} · {d.model}
                          {d.effort && ` · ${gt`Effort`}: ${d.effort}`}
                        </p>
                        <p className="text-muted-foreground">
                          {d.status.replaceAll("_", " ")}
                          {d.durationMs !== null && ` · ${formatDuration(d.durationMs)}`}
                          {d.costUsd !== null && hasPrice(d)
                            ? ` · ${requestCost.format(d.costUsd)}`
                            : gt` · Cost unknown`}
                          {hasPrice(d) && d.pricingSource === "tariff_estimate" && gt` (estimate)`}
                        </p>
                        <p className="break-all font-mono text-2xs text-muted-foreground">
                          {d.attemptId}
                        </p>
                      </div>
                    ))}
                    <StepProof trace={model} environmentId={environmentId} nodeId={node.nodeId} />
                  </>
                )}
              </section>
            )}
          </div>
          {!readOnly && (
            <>
              <FactoryActivityPanel environmentId={environmentId} requestId={trace.requestId} />
              {trace.activity.length > 0 && (
                <section className="space-y-2">
                  <h3 className="font-semibold">{gt`Recent run activity`}</h3>
                  <ol className="max-h-64 divide-y overflow-y-auto rounded-lg border">
                    {trace.activity.map((event) => (
                      <li className="flex flex-wrap items-center gap-2 px-3 py-2" key={event.seq}>
                        <time className="font-mono text-2xs text-muted-foreground">
                          {new Date(event.atMs).toLocaleTimeString()}
                        </time>
                        {event.stepId && names.has(event.stepId) ? (
                          <button
                            type="button"
                            className="break-all text-primary underline underline-offset-2"
                            onClick={() => {
                              setSelected(event.stepId);
                              inspector.current?.focus();
                            }}
                          >
                            {nodeName(event.stepId)}
                          </button>
                        ) : (
                          event.stepId && (
                            <span className="text-muted-foreground">{event.stepId}</span>
                          )
                        )}
                        <span className="min-w-0 break-words">{event.label || event.kind}</span>
                      </li>
                    ))}
                  </ol>
                </section>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

export function RunExplorer(props: RunExplorerProps) {
  return (
    <ScopedRun
      key={JSON.stringify([
        props.environmentId,
        props.projectId,
        props.requestId,
        props.expectedActorId,
      ])}
      {...props}
    />
  );
}

function ScopedRun({
  environmentId,
  projectId,
  requestId,
  expectedActorId,
  onOpenChat,
}: RunExplorerProps) {
  const [replay, setReplay] = useState<Replay | null>(null);
  const snapshot = replay?.snapshot;
  const gt = useGT();
  const [runTraceQuery] = useState(createRunTraceQuery);
  const query = useEnvironmentQuery(
    runTraceQuery({ environmentId, input: { projectId, requestId } }),
  );
  const trace = query.data;
  if (query.error || !trace || trace.projectId !== projectId || trace.requestId !== requestId) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-lg border p-4 text-xs">
        <p role="status" className="mr-auto">
          {query.error ??
            (query.isPending
              ? gt`Loading run…`
              : gt`No workflow run is available for this request.`)}
        </p>
        <Button size="compact" variant="outline" onClick={query.refresh}>{gt`Refresh`}</Button>
        {replay ? (
          <Button
            size="compact"
            variant="outline"
            onClick={() => {
              setReplay(null);
              query.refresh();
            }}
          >{gt`Return to latest`}</Button>
        ) : (
          <Button
            size="compact"
            variant="outline"
            onClick={() => onOpenChat(requestId)}
          >{gt`Open chat`}</Button>
        )}
      </div>
    );
  }
  return (
    <LiveRun
      expectedActorId={expectedActorId}
      key={snapshot?.runId ?? trace.runId}
      replay={replay}
      setReplay={setReplay}
      replaced={snapshot !== undefined && snapshot.runId !== trace.runId}
      trace={snapshot ?? trace}
      environmentId={environmentId}
      refresh={query.refresh}
      onOpenChat={onOpenChat}
    />
  );
}
