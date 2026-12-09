import type {
  FactoryIntakeTriggerPollNowInput,
  FactoryWorkItem,
  IntakeCursorState,
  IntakeSeverity,
  IntakeTriggerKind,
  ProjectId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

type Translate = ReturnType<typeof useGT>;

export interface WorkItemQueuePanelProps {
  readonly projectId: ProjectId;
  readonly workItems: ReadonlyArray<FactoryWorkItem>;
  readonly cursors?: ReadonlyArray<IntakeCursorState>;
  readonly onTriggerPollNow?: (input: FactoryIntakeTriggerPollNowInput) => void | Promise<void>;
}

function severityBadgeClass(severity: IntakeSeverity): string {
  switch (severity) {
    case "critical":
      return "border-destructive/40 bg-destructive/12 text-destructive";
    case "high":
      return "border-warning/40 bg-warning-surface text-warning-foreground";
    case "medium":
      return "border-info/35 bg-info/10 text-info";
    case "low":
      return "border-border bg-muted text-foreground";
    case "info":
      return "border-border bg-background text-muted-foreground";
  }
}

function severityLabel(severity: IntakeSeverity, gt: Translate): string {
  switch (severity) {
    case "critical":
      return gt`critical`;
    case "high":
      return gt`high`;
    case "medium":
      return gt`medium`;
    case "low":
      return gt`low`;
    case "info":
      return gt`info`;
  }
}

function triggerLabel(trigger: IntakeTriggerKind, gt: Translate): string {
  switch (trigger) {
    case "first_seen":
      return gt`first seen`;
    case "reopened":
      return gt`reopened`;
    case "manual":
      return gt`manual`;
  }
}

function sourceBadgeClass(source: string): string {
  const normalized = source.toLowerCase();
  if (normalized.includes("bugsnag")) {
    return "border-info/35 bg-info/10 text-info";
  }
  if (normalized.includes("sentry")) {
    return "border-warning/40 bg-warning-surface text-warning-foreground";
  }
  if (normalized === "manual") {
    return "border-success/35 bg-success/12 text-success";
  }
  return "border-border bg-muted text-muted-foreground";
}

function isSafeHttpUrl(url: string): boolean {
  return url.startsWith("https://") || url.startsWith("http://");
}

/**
 * C2-1 / C2-2 / C2-4 / C2-5 / C2-8 PM Intake UI: unified queue of Manual PM pushes, Bugsnag,
 * Sentry, and external SDK work items showing redacted summaries, occurrence counts, severity,
 * external source links, linked workflow run/request IDs, and durable connector cursor status.
 */
export function WorkItemQueuePanel(props: WorkItemQueuePanelProps) {
  const gt = useGT();
  const { projectId, workItems, cursors = [], onTriggerPollNow } = props;
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [pollingPlugin, setPollingPlugin] = useState<string | null>(null);

  const uniqueSources = [...new Set(workItems.map((item) => item.source))].toSorted();
  const visibleItems =
    sourceFilter === "all" ? workItems : workItems.filter((item) => item.source === sourceFilter);

  const handlePoll = async (cursor: IntakeCursorState) => {
    if (!onTriggerPollNow) return;
    setPollingPlugin(cursor.pluginName);
    try {
      await onTriggerPollNow({
        projectId: cursor.projectId,
        pluginName: cursor.pluginName,
      });
    } finally {
      setPollingPlugin(null);
    }
  };

  return (
    <section
      aria-label={gt`Intake work-item queue`}
      data-testid="work-item-queue-panel"
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-foreground">{gt`Intake work items`}</span>
          <span
            data-testid="work-item-count"
            className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
          >
            {visibleItems.length}
          </span>
          <span className="font-mono text-3xs text-muted-foreground">{projectId}</span>
        </div>

        {uniqueSources.length > 1 ? (
          <div
            data-testid="work-item-source-filters"
            className="flex flex-wrap items-center gap-1 text-2xs"
          >
            <button
              type="button"
              data-testid="work-item-filter-all"
              onClick={() => setSourceFilter("all")}
              className={`rounded border px-1.5 py-0.5 ${
                sourceFilter === "all"
                  ? "border-foreground bg-foreground text-background"
                  : "border-border bg-background text-muted-foreground"
              }`}
            >
              {gt`All`}
            </button>
            {uniqueSources.map((source) => (
              <button
                key={source}
                type="button"
                data-testid={`work-item-filter-${source}`}
                onClick={() => setSourceFilter(source)}
                className={`rounded border px-1.5 py-0.5 font-mono ${
                  sourceFilter === source
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-background text-muted-foreground"
                }`}
              >
                {source}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {cursors.length > 0 ? (
        <div
          data-testid="intake-cursors-bar"
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/25 p-2 text-2xs"
        >
          <span className="font-medium text-muted-foreground">{gt`Connectors:`}</span>
          {cursors.map((cursor) => (
            <div
              key={`${cursor.projectId}:${cursor.pluginName}`}
              data-testid={`intake-cursor-${cursor.pluginName}`}
              className="flex items-center gap-1.5 rounded border border-border bg-background px-2 py-0.5"
            >
              <span className="font-mono text-foreground">{cursor.pluginName}</span>
              <span className={cursor.enabled ? "text-success" : "text-muted-foreground"}>
                {cursor.enabled ? gt`active` : gt`paused`}
              </span>
              {cursor.backoffAttempt > 0 ? (
                <span
                  data-testid={`intake-cursor-backoff-${cursor.pluginName}`}
                  className="text-warning-foreground"
                >
                  {gt`backoff ×${cursor.backoffAttempt}`}
                </span>
              ) : null}
              {onTriggerPollNow && cursor.enabled ? (
                <button
                  type="button"
                  data-testid={`intake-poll-now-${cursor.pluginName}`}
                  disabled={pollingPlugin === cursor.pluginName}
                  onClick={() => {
                    void handlePoll(cursor);
                  }}
                  className="rounded border border-border bg-muted px-1.5 py-0.5 text-3xs font-medium text-foreground hover:bg-muted/80 disabled:opacity-50"
                >
                  {pollingPlugin === cursor.pluginName ? gt`Polling…` : gt`Poll now`}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {visibleItems.length === 0 ? (
        <p data-testid="work-item-empty" className="text-2xs text-muted-foreground">
          {gt`No intake work items queued yet.`}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="work-item-list">
          {visibleItems.map((item) => (
            <li
              key={item.workItemId}
              data-testid={`work-item-${item.workItemId}`}
              className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    data-testid={`work-item-source-${item.workItemId}`}
                    className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${sourceBadgeClass(item.source)}`}
                  >
                    {item.source}
                  </span>
                  <span
                    data-testid={`work-item-severity-${item.workItemId}`}
                    className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${severityBadgeClass(item.severity)}`}
                  >
                    {severityLabel(item.severity, gt)}
                  </span>
                  <span className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                    {triggerLabel(item.trigger, gt)}
                  </span>
                  <span
                    data-testid={`work-item-occurrences-${item.workItemId}`}
                    className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs text-foreground"
                  >
                    {`×${item.occurrenceCount}`}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-3xs text-muted-foreground">
                  {item.externalPayloadRef.redactedFieldCount > 0 ? (
                    <span data-testid={`work-item-redacted-${item.workItemId}`}>
                      {gt`${item.externalPayloadRef.redactedFieldCount} fields redacted`}
                    </span>
                  ) : null}
                  {item.sourceRecordUrl !== null && isSafeHttpUrl(item.sourceRecordUrl) ? (
                    <a
                      href={item.sourceRecordUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid={`work-item-link-${item.workItemId}`}
                      className="font-medium text-info underline underline-offset-2"
                    >
                      {gt`Source record`}
                    </a>
                  ) : null}
                </div>
              </div>

              <p
                data-testid={`work-item-summary-${item.workItemId}`}
                className="text-xs text-foreground"
              >
                {item.redactedSummary}
              </p>

              <div className="flex flex-wrap items-center gap-3 font-mono text-3xs text-muted-foreground">
                <span>
                  {gt`Incident:`} {item.incidentKey}
                </span>
                {item.workflowRunId !== null ? (
                  <span data-testid={`work-item-run-${item.workItemId}`}>
                    {gt`Run:`} {item.workflowRunId}
                  </span>
                ) : null}
                {item.requestId !== null ? (
                  <span data-testid={`work-item-request-${item.workItemId}`}>
                    {gt`Request:`} {item.requestId}
                  </span>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
