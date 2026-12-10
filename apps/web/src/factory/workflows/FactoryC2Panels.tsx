import { RegistryContext } from "@effect/atom-react";
import {
  FactoryRunId,
  type EnvironmentId,
  type FactoryIntakeSubmitManualPushInput,
  type FactoryIntakeTriggerPollNowInput,
  type FactoryRequestId,
  type FactoryWorkflowsCancelNodeInput,
  type ProjectId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { ManualPushComposer } from "../intake/ManualPushComposer";
import { WorkItemQueuePanel } from "../intake/WorkItemQueuePanel";
import {
  factoryIntakeEnvironment,
  submitManualPmPush,
  triggerIntakePollNow,
} from "../intake/intakeRpc";
import { WorkflowCompositionTree } from "./WorkflowCompositionTree";
import { cancelWorkflowNode, factoryWorkflowCompEnvironment } from "./workflowRpc";

export interface FactoryC2PanelsProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly projectId: ProjectId;
}

/**
 * Composite Milestone C2 Intake & Workflow Composition UI drop-in container ready for Wave 2
 * `FactoryC2Slot.tsx`. Connects `WorkItemQueuePanel`, `ManualPushComposer`, and
 * `WorkflowCompositionTree` to Wave 0 `FACTORY_INTAKE_WS_METHODS` and
 * `FACTORY_WORKFLOW_COMP_WS_METHODS`.
 */
export function FactoryC2Panels(props: FactoryC2PanelsProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { environmentId, requestId, projectId } = props;

  const workItemsQuery = useEnvironmentQuery(
    factoryIntakeEnvironment.listWorkItems({
      environmentId,
      input: { projectId },
    }),
  );

  const cursorsQuery = useEnvironmentQuery(
    factoryIntakeEnvironment.listCursors({
      environmentId,
      input: { projectId },
    }),
  );

  const pilotWorkflowsQuery = useEnvironmentQuery(
    factoryWorkflowCompEnvironment.listPilotWorkflows({
      environmentId,
      input: {},
    }),
  );

  const workItems = workItemsQuery.data?.workItems ?? [];
  const cursors = cursorsQuery.data?.cursors ?? [];
  const pilotWorkflows = pilotWorkflowsQuery.data?.workflows ?? [];

  const linkedItem = workItems.find(
    (item) => item.requestId === requestId && item.workflowRunId !== null,
  );
  const rootRunId = linkedItem?.workflowRunId ?? FactoryRunId.make(`run:${requestId}`);

  const compositionTreeQuery = useEnvironmentQuery(
    factoryWorkflowCompEnvironment.getCompositionTree({
      environmentId,
      input: { rootRunId },
    }),
  );

  const nodes = compositionTreeQuery.data?.nodes ?? [];

  // Hide cleanly when no C2 intake or composition data exists yet so stock / B1 / B2 / C1 threads stay uncluttered.
  if (
    workItems.length === 0 &&
    cursors.length === 0 &&
    nodes.length === 0 &&
    pilotWorkflows.length === 0
  ) {
    return null;
  }

  const refreshC2 = () => {
    workItemsQuery.refresh();
    cursorsQuery.refresh();
    compositionTreeQuery.refresh();
  };

  const handleSubmitManualPush = async (input: FactoryIntakeSubmitManualPushInput) => {
    const result = await submitManualPmPush(registry, environmentId, input);
    refreshC2();
    return AsyncResult.isSuccess(result) ? result.value : undefined;
  };

  const handleTriggerPollNow = async (input: FactoryIntakeTriggerPollNowInput) => {
    await triggerIntakePollNow(registry, environmentId, input).finally(refreshC2);
  };

  const handleCancelNode = async (input: FactoryWorkflowsCancelNodeInput) => {
    await cancelWorkflowNode(registry, environmentId, input).finally(refreshC2);
  };

  return (
    <div
      data-testid="factory-c2-panels"
      aria-label={gt`Intake queue and workflow composition panels`}
      className="mb-2 space-y-2"
    >
      <WorkItemQueuePanel
        projectId={projectId}
        workItems={workItems}
        cursors={cursors}
        onTriggerPollNow={handleTriggerPollNow}
      />

      <ManualPushComposer projectId={projectId} onSubmitManualPush={handleSubmitManualPush} />

      <WorkflowCompositionTree
        rootRunId={linkedItem?.workflowRunId ?? (nodes.length > 0 ? rootRunId : null)}
        nodes={nodes}
        pilotWorkflows={pilotWorkflows}
        onCancelNode={handleCancelNode}
      />
    </div>
  );
}
