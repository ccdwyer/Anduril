import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import type { EnvironmentId, FactoryRequestId, ProjectId } from "@t3tools/contracts";

import { useEnvironmentQuery } from "../../state/query";
import { factoryActivityEnvironment } from "../activity/state";
import { FactoryC1Panels } from "../fleet/FactoryC1Panels";

export interface FactoryC1SlotProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly projectId: ProjectId;
}

/**
 * Milestone C1 Wave 2 UI integration seam mounted beside `FactoryB2Slot` in `ChatView`.
 * Reuses `FactoryActivityPanel`'s shared activity query atom so stock/non-factory threads stay
 * inert with zero extra fleet RPC requests, and mounts `<FactoryC1Panels />` once factory activity
 * exists for the request.
 */
export function FactoryC1Slot(props: FactoryC1SlotProps) {
  const { environmentId, requestId, projectId } = props;

  // Shared query atom with `FactoryActivityPanel`: zero extra network calls on non-factory threads.
  const { data: activity } = useEnvironmentQuery<FactoryActivityClientState, unknown>(
    factoryActivityEnvironment.activity({
      environmentId,
      input: { requestId },
    }),
  );

  const hasActivity = activity !== null && activity.projection.cursor > 0;
  if (!hasActivity) {
    return null;
  }

  return (
    <FactoryC1Panels environmentId={environmentId} requestId={requestId} projectId={projectId} />
  );
}
