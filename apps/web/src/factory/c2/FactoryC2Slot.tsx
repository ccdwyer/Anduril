import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";

import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { useFactoryRequestActivity } from "../activity/FactoryActivityPanel";
import { FactoryC2Panels } from "../workflows/FactoryC2Panels";

export interface FactoryC2SlotProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly projectId: ProjectId;
}

/** Keep intake queries lazy until the PM starts a request or activity arrives. */
export function FactoryC2Slot(props: FactoryC2SlotProps) {
  return (
    <ScopedIntake
      key={JSON.stringify([props.environmentId, props.projectId, props.requestId])}
      {...props}
    />
  );
}

function ScopedIntake(props: FactoryC2SlotProps) {
  const gt = useGT();
  const { environmentId, requestId, projectId } = props;
  const [opened, setOpened] = useState(false);

  // Shared query atom with `FactoryActivityPanel`: zero extra network calls on non-factory threads.
  const { data: activity } = useFactoryRequestActivity({
    environmentId,
    requestId,
    waitForBinding: true,
  });

  const hasActivity = activity !== null && activity.projection.cursor > 0;
  if (!hasActivity && !opened) {
    return (
      <Button
        type="button"
        size="compact"
        variant="outline"
        data-testid="factory-start-intake"
        onClick={() => setOpened(true)}
      >
        {gt`New work item`}
      </Button>
    );
  }

  return (
    <FactoryC2Panels
      defaultOpen={opened}
      environmentId={environmentId}
      requestId={requestId}
      projectId={projectId}
    />
  );
}
