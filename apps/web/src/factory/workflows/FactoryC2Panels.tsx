import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { type EnvironmentId, PositiveInt, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryIntakeTriggerPollNowInput } from "@t3tools/contracts/factoryIntake";
import type { FactoryWorkflowsCancelNodeInput } from "@t3tools/contracts/factoryWorkflows";
import { PAGE } from "@t3tools/shared/factoryInbox";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { Button } from "../../components/ui/button";
import { useEnvironmentQuery } from "../../state/query";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { ChatIntake } from "../intake/ChatIntake";
import { WorkItemQueuePanel } from "../intake/WorkItemQueuePanel";
import { factoryIntakeEnvironment, triggerIntakePollNow } from "../intake/intakeRpc";
import { useServerHealth, WorkersLink } from "../intake/serverHealth";
import { useRefetchOnRequestActivity } from "../intake/useRefetchOnRequestActivity";
import { budgetStarterId, projectTickets } from "../workspace/operationsModel";
import { WorkflowCompositionTree } from "./WorkflowCompositionTree";
import { cancelWorkflowNode, factoryWorkflowCompEnvironment } from "./workflowRpc";

export interface FactoryC2PanelsProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly defaultOpen?: boolean;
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

  const caller = useEnvironmentQuery(factoryRolesEnvironment.whoami({ environmentId, input: {} }));
  const principal = caller.error ? null : caller.data?.principal;
  const roles = principal?.rolesByProject[projectId] ?? [];
  const canRead = principal?.globalOperator || roles.length > 0;
  const pollAllowed = useAtomValue(
    factoryIntakeEnvironment.triggerPollNow.permissionAtom(environmentId),
  );
  const cancelAllowed = useAtomValue(
    factoryWorkflowCompEnvironment.cancelNode.permissionAtom(environmentId),
  );
  const actorKey = JSON.stringify([
    "factory-manual-push",
    environmentId,
    projectId,
    requestId,
    principal?.actorId,
  ]);
  const [projectLimit, setProjectLimit] = useState(0);
  const workItemsQuery = useEnvironmentQuery(
    canRead
      ? factoryIntakeEnvironment.listWorkItems({
          environmentId,
          input: { projectId, requestId, includeOperations: true, controlsFor: principal?.actorId },
        })
      : null,
  );

  const history = useEnvironmentQuery(
    canRead && projectLimit > 0
      ? factoryIntakeEnvironment.listWorkItems({
          environmentId,
          input: {
            projectId,
            includeOperations: true,
            controlsFor: principal?.actorId,
            limit: PositiveInt.make(projectLimit + 1),
          },
        })
      : null,
  );
  useRefetchOnRequestActivity(environmentId, requestId, workItemsQuery.refresh);

  const cursorsQuery = useEnvironmentQuery(
    canRead
      ? factoryIntakeEnvironment.listCursors({
          environmentId,
          input: { projectId },
        })
      : null,
  );

  const pilotWorkflowsQuery = useEnvironmentQuery(
    canRead
      ? factoryWorkflowCompEnvironment.listPilotWorkflows({
          environmentId,
          input: {},
        })
      : null,
  );

  const controls = workItemsQuery.data?.controls;
  const current =
    controls && controls.actorId === principal?.actorId && controls.projectId === projectId;
  // Cached operations include decisions specific to the viewer who requested them.
  const intakeUnavailable =
    caller.error || workItemsQuery.error || cursorsQuery.error || (controls && !current);
  const canSteer = cancelAllowed && current && controls.canSteer;
  const canPoll = pollAllowed && current && controls.canPoll && !workItemsQuery.isPending;
  const health = useServerHealth(environmentId, projectId);
  const cursors = cursorsQuery.data?.cursors ?? [];
  const pilotWorkflows = pilotWorkflowsQuery.error
    ? []
    : (pilotWorkflowsQuery.data?.workflows ?? []);

  // A duplicate submission refreshes the queue timestamp even for a superseded run.
  const tickets = projectTickets(workItemsQuery.data ?? { workItems: [] }, projectId).filter(
    ({ item, operation }) => (item.requestId ?? operation?.requestId) === requestId,
  );
  const historyControls = history.data?.controls;
  const historyUnavailable =
    history.error ||
    (historyControls &&
      (historyControls.actorId !== principal?.actorId || historyControls.projectId !== projectId));
  const loadingHistory = projectLimit > 0 && !history.data && !historyUnavailable;
  const visible = projectLimit
    ? projectTickets(history.data ?? { workItems: [] }, projectId).slice(0, projectLimit)
    : tickets;
  const loadingQueue =
    canRead &&
    !intakeUnavailable &&
    (workItemsQuery.data === null || (workItemsQuery.isPending && tickets.length === 0));
  const [linked, competing] = tickets.filter(
    ({ item, operation }) =>
      (item.workflowRunId !== null ||
        operation?.runId != null ||
        operation?.budgetHoldRunId != null) &&
      operation?.execution !== "superseded",
  );
  const invalidLink =
    !!competing || (linked && !linked.operation && workItemsQuery.data?.operations !== undefined);
  const heldRunId = linked && budgetStarterId(linked);
  const interpreterRunId = linked?.operation?.runId;
  const rootRunId = invalidLink
    ? null
    : (heldRunId ?? interpreterRunId ?? linked?.item.workflowRunId ?? null);

  const compositionTreeQuery = useEnvironmentQuery(
    canRead && rootRunId && !intakeUnavailable
      ? factoryWorkflowCompEnvironment.getCompositionTree({
          environmentId,
          input: { rootRunId },
        })
      : null,
  );

  const tree = compositionTreeQuery.data;
  const treeUnavailable =
    invalidLink || compositionTreeQuery.error || (tree !== null && tree.rootRunId !== rootRunId);

  const refreshC2 = () => {
    workItemsQuery.refresh();
    if (projectLimit) history.refresh();
    cursorsQuery.refresh();
    compositionTreeQuery.refresh();
    if (pilotWorkflowsQuery.error) pilotWorkflowsQuery.refresh();
  };

  const handleTriggerPollNow = async (input: FactoryIntakeTriggerPollNowInput) => {
    const result = await triggerIntakePollNow(registry, environmentId, input).finally(refreshC2);
    if (
      !AsyncResult.isSuccess(result) ||
      result.value.cursor.projectId !== input.projectId ||
      result.value.cursor.pluginName !== input.pluginName
    ) {
      throw new Error("Intake poll unconfirmed");
    }
  };

  const handleCancelNode = async (input: FactoryWorkflowsCancelNodeInput) => {
    const result = await cancelWorkflowNode(registry, environmentId, input).finally(refreshC2);
    if (!AsyncResult.isSuccess(result) || !result.value.cancelledRunIds.includes(input.runId)) {
      throw new Error("Workflow cancellation unconfirmed");
    }
  };

  return (
    <div
      data-testid="factory-c2-panels"
      aria-label={gt`Intake queue and workflow composition panels`}
      className="mb-2 space-y-2"
    >
      {(intakeUnavailable || treeUnavailable || historyUnavailable) && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
          {gt`Could not verify this project’s history. Try again.`}
          <Button
            size="compact"
            variant="outline"
            type="button"
            onClick={() => {
              caller.refresh();
              refreshC2();
            }}
          >{gt`Refresh`}</Button>
        </div>
      )}
      {(loadingQueue || loadingHistory) && (
        <p role="status" className="text-xs">{gt`Loading history…`}</p>
      )}
      {canRead && !intakeUnavailable && !loadingQueue && (
        <div className="flex gap-1">
          <Button
            size="compact"
            variant={projectLimit ? "outline" : "default"}
            aria-pressed={!projectLimit}
            onClick={() => setProjectLimit(0)}
          >{gt`Request`}</Button>
          <Button
            size="compact"
            variant={projectLimit ? "default" : "outline"}
            aria-pressed={!!projectLimit}
            onClick={() => setProjectLimit(projectLimit || PAGE)}
          >{gt`Project`}</Button>
        </div>
      )}
      {canRead && !intakeUnavailable && !loadingQueue && !loadingHistory && !historyUnavailable && (
        <WorkItemQueuePanel
          requestOnly={!projectLimit}
          reviewRequestId={requestId}
          key={`queue:${actorKey}:${!!projectLimit}`}
          projectId={projectId}
          serverOffsetMs={toServerClock(environmentId, 0)}
          workItems={visible.map(({ item }) => item)}
          operations={visible.flatMap(({ operation }) => (operation ? [operation] : []))}
          cursors={cursors}
          workers={{
            environmentId,
            health,
            link:
              current && controls.canPoll ? (
                <WorkersLink environmentId={environmentId} projectId={projectId}>
                  {gt`Connections → Workers`}
                </WorkersLink>
              ) : null,
          }}
          {...(!treeUnavailable ? { onRefresh: refreshC2 } : {})}
          {...(canPoll && !caller.isPending && !cursorsQuery.isPending
            ? { onTriggerPollNow: handleTriggerPollNow }
            : {})}
        />
      )}
      {canRead &&
        !intakeUnavailable &&
        projectLimit > 0 &&
        !historyUnavailable &&
        (history.data?.workItems.length ?? 0) > projectLimit && (
          <Button
            size="compact"
            variant="outline"
            onClick={() => setProjectLimit(projectLimit + PAGE)}
          >{gt`Load older tickets`}</Button>
        )}

      <ChatIntake {...props} refreshQueue={refreshC2} />

      {canRead && pilotWorkflowsQuery.error && (
        <p role="alert" className="text-xs text-warning">
          {gt`Pilot workflow blueprints`} · {gt`Status unavailable`}
        </p>
      )}

      {canRead &&
        !intakeUnavailable &&
        !loadingQueue &&
        !treeUnavailable &&
        (!rootRunId || tree) && (
          <WorkflowCompositionTree
            key={JSON.stringify([actorKey, rootRunId])}
            rootRunId={rootRunId}
            {...(heldRunId || interpreterRunId ? { canCancelRoot: !!heldRunId } : {})}
            nodes={tree?.nodes ?? []}
            pilotWorkflows={pilotWorkflows}
            {...(canSteer &&
            !caller.isPending &&
            !workItemsQuery.isPending &&
            !compositionTreeQuery.isPending
              ? { onCancelNode: handleCancelNode }
              : {})}
          />
        )}
    </div>
  );
}
