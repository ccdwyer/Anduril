import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import type { EnvironmentId, FactoryRequestId, ProjectId } from "@t3tools/contracts";

import { useEnvironmentQuery } from "../../state/query";
import { factoryActivityEnvironment } from "../activity/state";
import { FactoryC2Panels } from "../workflows/FactoryC2Panels";

export interface FactoryC2SlotProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly projectId: ProjectId;
}

/**
 * Milestone C2 Wave 2 UI integration seam mounted beside `FactoryC1Slot` in `ChatView`.
 * Reuses `FactoryActivityPanel`'s shared activity query atom so stock/non-factory threads stay
 * inert with zero extra intake or workflow composition RPC requests, and mounts
 * `<FactoryC2Panels />` once factory activity exists for the request.
 */
export function FactoryC2Slot(props: FactoryC2SlotProps) {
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
    <FactoryC2Panels environmentId={environmentId} requestId={requestId} projectId={projectId} />
  );
}
