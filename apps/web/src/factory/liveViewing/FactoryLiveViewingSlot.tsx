import type {
  EnvironmentId,
  FactoryProjectRole,
  FactoryRunId,
  LiveViewingSessionId,
  ProjectId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import {
  type LiveViewingActivityEntry,
  LiveViewingViewerPanelConnected,
} from "./ui/LiveViewingViewerPanel";

export interface FactoryLiveViewingSlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly runId?: FactoryRunId;
  readonly sessionId?: LiveViewingSessionId | null;
  readonly activityEntries?: ReadonlyArray<LiveViewingActivityEntry>;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly baseUrl?: string;
  readonly defaultOpen?: boolean;
  readonly nowMs?: number;
}

/**
 * Optional Release · Live Viewing Wave 2 UI integration seam mounted beside `FactoryFSlot` in
 * `ChatView`. Collapsed by default so stock and inactive threads issue zero live-viewing RPC or
 * network requests; when expanded, mounts `LiveViewingViewerPanelConnected` (off by default per
 * project under `LV-5`).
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
            {gt`Viewer-only`}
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
          <LiveViewingViewerPanelConnected
            environmentId={environmentId}
            projectId={projectId}
            {...(runId !== undefined ? { runId } : {})}
            {...(sessionId !== undefined ? { sessionId } : {})}
            {...(activityEntries !== undefined ? { activityEntries } : {})}
            {...(actorRoles !== undefined ? { actorRoles } : {})}
            {...(baseUrl !== undefined ? { baseUrl } : {})}
            {...(nowMs !== undefined ? { nowMs } : {})}
          />
        </div>
      ) : null}
    </div>
  );
}
