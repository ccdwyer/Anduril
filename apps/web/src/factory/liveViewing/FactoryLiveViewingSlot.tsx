import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryExecutionGetCorrelationResult } from "@t3tools/contracts/factoryExecution";
import type { LiveViewingSessionId } from "@t3tools/contracts/factoryLiveViewing";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { useEnvironmentQuery } from "../../state/query";
import { factoryExecutionEnvironment } from "../execution/executionRpc";
import { useGT } from "gt-react";
import { Button } from "../../components/ui/button";
import { useState } from "react";

import { useResolvedFactoryProjectRoles } from "../useResolvedFactoryProjectRoles";
import {
  type LiveViewingActivityEntry,
  LiveViewingViewerPanelConnected,
} from "./ui/LiveViewingViewerPanel";

export interface FactoryLiveViewingSlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly requestId?: FactoryRequestId;
  readonly runId?: FactoryRunId;
  readonly sessionId?: LiveViewingSessionId | null;
  readonly activityEntries?: ReadonlyArray<LiveViewingActivityEntry>;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly baseUrl?: string;
  readonly defaultOpen?: boolean;
  readonly nowMs?: number;
}

function RequestViewer({
  requestId,
  environmentId,
  projectId,
}: Required<Pick<FactoryLiveViewingSlotProps, "requestId" | "environmentId" | "projectId">>) {
  const gt = useGT();
  const { data, isPending, error, refresh } = useEnvironmentQuery<
    FactoryExecutionGetCorrelationResult,
    unknown
  >(factoryExecutionEnvironment.getCorrelation({ environmentId, input: { requestId } }));
  if (error)
    return (
      <div role="alert">
        {gt`Could not verify the linked run.`}{" "}
        <Button size="xs" variant="outline" onClick={refresh}>{gt`Retry`}</Button>
      </div>
    );
  if (isPending && !data) return <p role="status">{gt`Checking the linked run…`}</p>;
  const correlation = data?.correlation;
  if (
    !correlation?.interpretedRunId ||
    correlation.projectId !== projectId ||
    correlation.requestId !== requestId
  )
    return <p>{gt`No linked workflow run is available for this request.`}</p>;
  return (
    <LiveViewingPanelWithResolvedRoles
      key={correlation.interpretedRunId}
      projectId={projectId}
      environmentId={environmentId}
      runId={FactoryRunId.make(correlation.interpretedRunId)}
    />
  );
}

function LiveViewingPanelWithResolvedRoles(
  props: Omit<FactoryLiveViewingSlotProps, "actorRoles" | "defaultOpen">,
) {
  const resolvedRoles = useResolvedFactoryProjectRoles({
    environmentId: props.environmentId,
    projectId: props.projectId,
  });
  return (
    <LiveViewingViewerPanelConnected
      environmentId={props.environmentId}
      projectId={props.projectId}
      actorRoles={resolvedRoles}
      {...(props.runId !== undefined ? { runId: props.runId } : {})}
      {...(props.sessionId !== undefined ? { sessionId: props.sessionId } : {})}
      {...(props.activityEntries !== undefined ? { activityEntries: props.activityEntries } : {})}
      {...(props.baseUrl !== undefined ? { baseUrl: props.baseUrl } : {})}
      {...(props.nowMs !== undefined ? { nowMs: props.nowMs } : {})}
    />
  );
}

/**
 * Live Viewing UI seam mounted beside `FactoryFSlot` in `ChatView`.
 * Collapsed by default (zero RPCs); when expanded, resolves caller roles via `factory.roles.whoami`
 * when `actorRoles` is omitted (`R2-S4-02`).
 */
export function FactoryLiveViewingSlot(props: FactoryLiveViewingSlotProps) {
  const gt = useGT();
  const {
    environmentId,
    projectId,
    runId,
    sessionId,
    activityEntries,
    actorRoles,
    baseUrl,
    defaultOpen = false,
    nowMs,
  } = props;

  const [open, setOpen] = useState(defaultOpen);

  return (
    <div
      data-testid="factory-live-viewing-slot"
      className="rounded-md border border-border/70 bg-card/60 text-xs"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <div className="flex items-center gap-1.5">
          <span className="font-medium text-foreground">{gt`Ambient Live Viewing`}</span>
          <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
            {gt`No remote control`}
          </span>
        </div>
        <button
          type="button"
          data-testid="factory-live-viewing-toggle"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="rounded border border-border px-2 py-0.5 text-2xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        >
          {open ? gt`Hide` : gt`Open`}
        </button>
      </div>

      {open ? (
        <div data-testid="factory-live-viewing-body" className="border-t border-border/60 p-2.5">
          {props.requestId ? (
            <RequestViewer
              environmentId={environmentId}
              projectId={projectId}
              requestId={props.requestId}
            />
          ) : actorRoles === undefined ? (
            <LiveViewingPanelWithResolvedRoles
              environmentId={environmentId}
              projectId={projectId}
              {...(runId !== undefined ? { runId } : {})}
              {...(sessionId !== undefined ? { sessionId } : {})}
              {...(activityEntries !== undefined ? { activityEntries } : {})}
              {...(baseUrl !== undefined ? { baseUrl } : {})}
              {...(nowMs !== undefined ? { nowMs } : {})}
            />
          ) : (
            <LiveViewingViewerPanelConnected
              environmentId={environmentId}
              projectId={projectId}
              actorRoles={actorRoles}
              {...(runId !== undefined ? { runId } : {})}
              {...(sessionId !== undefined ? { sessionId } : {})}
              {...(activityEntries !== undefined ? { activityEntries } : {})}
              {...(baseUrl !== undefined ? { baseUrl } : {})}
              {...(nowMs !== undefined ? { nowMs } : {})}
            />
          )}
        </div>
      ) : null}
    </div>
  );
}
