import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import { useEffect, useRef } from "react";

import { useFactoryRequestActivity } from "../activity/FactoryActivityPanel";

/** Calls `refresh` when the request's run changes phase, instead of waiting for the next poll. */
export function useRefetchOnRequestActivity(
  environmentId: EnvironmentId,
  requestId: FactoryRequestId,
  refresh: () => void,
) {
  const activity = useFactoryRequestActivity({
    environmentId,
    requestId,
    waitForBinding: true,
  }).data?.projection;
  // A turn opening or closing, evidence or a decision changes the ticket; tool calls do not.
  const step = activity
    ? JSON.stringify([
        Object.keys(activity.activeTurns).toSorted(),
        activity.lastEvidence?.seq,
        activity.lastDecision?.seq,
      ])
    : null;
  const seen = useRef(step);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- No stream carries the work-item queue; the activity stream says when a run starts or changes phase, so refetch then.
  useEffect(() => {
    const previous = seen.current;
    seen.current = step;
    if (previous !== null && step !== null && previous !== step) refresh();
  }, [step, refresh]);
}
