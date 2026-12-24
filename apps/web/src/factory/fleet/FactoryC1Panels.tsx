import { RegistryContext } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { canChooseBuilder } from "@t3tools/contracts/factoryRoles";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type {
  FactoryFleetDrainWorkerInput,
  FactoryFleetResumeWorkerInput,
  FactoryFleetEnrollWorkerInput,
  FactoryFleetReissueWorkerSetupInput,
  FactoryFleetRevokeWorkerInput,
  FactoryFleetUpdateLabelsInput,
} from "@t3tools/contracts/factoryFleet";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { QueueWarning } from "../QueueWarning";
import { useGT } from "gt-react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useContext, useEffect, useEffectEvent, useState } from "react";

import { Button } from "../../components/ui/button";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironment, useEnvironmentHttpBaseUrl } from "../../state/environments";
import { useProject } from "../../state/entities";
import { useEnvironmentScope, useEnvironmentSessionId } from "../../state/session";
import { useEnvironmentQuery } from "../../state/query";
import { formatFullTimestamp } from "../../timestampFormat";
import { RemoteChecks } from "../workspace/RemoteChecks";
import { FleetStatusPanel } from "./FleetStatusPanel";
import { PlacementBadge } from "./PlacementBadge";
import { TestQuarantinePanel } from "./TestQuarantinePanel";
import type {
  PendingCheck,
  RegisteredCheck,
  RouteCheckInput,
  RouteCheckOutcome,
} from "./RegisterChecks";
import { requestAddress } from "./WorkerAddressSetup";
import { WorkerAdminDrawer } from "./WorkerAdminDrawer";
import { isLocalCoordinator } from "./workerCommand";
import {
  checkFleetWorkerAddress,
  drainFleetWorker,
  resumeFleetWorker,
  enrollFleetWorker,
  factoryCheckpointEnvironment,
  factoryFleetEnvironment,
  factoryRolesEnvironment,
  registerFleetCheck,
  reissueFleetWorkerSetup,
  removeFleetCheck,
  revokeFleetWorker,
  setFleetCheckRoute,
  setFleetBuilder,
  updateFleetWorkerLabels,
} from "./fleetRpc";

export interface FactoryC1PanelsProps {
  readonly environmentId: EnvironmentId;
  readonly requestId?: FactoryRequestId;
  readonly projectId: ProjectId;
}

function useFleetSnapshotExpired(updatedAt: number) {
  return useDeadlinePassed(updatedAt ? updatedAt + 60_000 : null);
}

function principalCanManageFleet(
  principal: ProjectPrincipal | null,
  projectId: ProjectId,
): boolean {
  if (principal === null) return false;
  if (principal.globalOperator) return true;
  const projectRoles = principal.rolesByProject[projectId] ?? [];
  return projectRoles.includes("operator") || projectRoles.includes("owner");
}

/**
 * Composite Milestone C1 Fleet & Affinity UI drop-in container ready for Wave 2 `FactoryC1Slot.tsx`.
 * Connects `PlacementBadge`, `FleetStatusPanel`, and operator-gated `WorkerAdminDrawer`
 * to Wave 0 `FACTORY_FLEET_WS_METHODS`, `FACTORY_ROLES_WS_METHODS`, and `FACTORY_CHECKPOINT_WS_METHODS`.
 */
export function FactoryC1Panels(props: FactoryC1PanelsProps) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const registry = useContext(RegistryContext);
  const { environmentId, requestId, projectId } = props;

  const placementQuery = useEnvironmentQuery(
    requestId
      ? factoryFleetEnvironment.getRequestPlacement({
          environmentId,
          input: { requestId },
        })
      : null,
  );

  const checkAddress = useStableCallback(async () => {
    const result = await checkFleetWorkerAddress(registry, environmentId, projectId);
    return result._tag === "Success"
      ? (result.value.workerAddress ?? ("missing" as const))
      : ("unavailable" as const);
  });
  const coordinatorUrl = useEnvironmentHttpBaseUrl(environmentId);
  const local = isLocalCoordinator(coordinatorUrl ? URL.parse(coordinatorUrl) : null);
  const workersQuery = useEnvironmentQuery(
    factoryFleetEnvironment.listWorkers({
      environmentId,
      input: { projectId, ...(local ? { useCoordinatorCheckout: true } : {}) },
    }),
  );

  const schedulerQuery = useEnvironmentQuery(
    factoryFleetEnvironment.getSchedulerState({
      environmentId,
      input: { projectId },
    }),
  );

  const leasesQuery = useEnvironmentQuery(
    factoryFleetEnvironment.listLeases({
      environmentId,
      input: { projectId, activeOnly: true },
    }),
  );

  const checkpointsQuery = useEnvironmentQuery(
    requestId
      ? factoryCheckpointEnvironment.listForRequest({
          environmentId,
          input: { requestId },
        })
      : null,
  );

  const whoamiQuery = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({
      environmentId,
      input: {},
    }),
  );

  const record = placementQuery.data?.placement;
  const placement =
    record?.projectId === projectId &&
    record.requestId === requestId &&
    (!record.queueWait ||
      (record.queueWait.projectId === projectId && record.queueWait.requestId === requestId))
      ? record
      : null;
  const workers =
    workersQuery.data?.workers.filter(
      (worker) => worker.allowedProjectIds === null || worker.allowedProjectIds.includes(projectId),
    ) ?? [];
  const schedulerState = schedulerQuery.data ?? null;
  const leases = leasesQuery.data?.leases.filter((lease) => lease.projectId === projectId) ?? [];
  const checkpoints =
    checkpointsQuery.data?.checkpoints.filter(
      (checkpoint) => checkpoint.projectId === projectId && checkpoint.requestId === requestId,
    ) ?? [];
  const principal = whoamiQuery.data?.principal ?? null;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const sessionId = useEnvironmentSessionId(environmentId);
  const coordinatorOs = useEnvironment(environmentId)?.serverConfig?.environment.platform.os;
  const project = useProject(scopeProjectRef(environmentId, projectId));
  const unavailable = workersQuery.error !== null || whoamiQuery.error !== null;
  const serverOffsetMs = toServerClock(environmentId, 0);
  const expired = useFleetSnapshotExpired(
    Math.min(workersQuery.dataUpdatedAt, whoamiQuery.dataUpdatedAt),
  );
  const placementExpired = useFleetSnapshotExpired(placementQuery.dataUpdatedAt);
  const occupancyExpired = useFleetSnapshotExpired(schedulerQuery.dataUpdatedAt);
  const liveScheduler = !occupancyExpired && schedulerQuery.error === null ? schedulerState : null;
  const leasesExpired = useFleetSnapshotExpired(leasesQuery.dataUpdatedAt);
  const refreshing = workersQuery.isPending || whoamiQuery.isPending;
  const canManageFleet =
    canOperate &&
    !unavailable &&
    workersQuery.data !== null &&
    workersQuery.data?.canManageFleet !== false &&
    principalCanManageFleet(principal, projectId);
  const partial =
    (!!record && (!placement || placementExpired)) ||
    (!!schedulerState && occupancyExpired) ||
    (!!leasesQuery.data && leasesExpired) ||
    leasesQuery.error !== null ||
    schedulerQuery.error !== null ||
    checkpointsQuery.error !== null ||
    placementQuery.error !== null;

  const snapshotMs = workersQuery.dataUpdatedAt + serverOffsetMs;
  const waitingForWorker = workers.some(
    (worker) =>
      ((worker.status === "active" || worker.status === "draining") &&
        worker.lastCheckInAtMs === null &&
        worker.enrolledAtMs + 300_000 > snapshotMs) ||
      (worker.workspaceWipe?.verifiedClean === null &&
        !worker.workspaceWipe.setupCancelled &&
        worker.workspaceWipe.requestedAtMs + 60_000 > snapshotMs),
  );
  const drawerKey = JSON.stringify([
    environmentId,
    projectId,
    sessionId,
    coordinatorUrl,
    principal?.actorId,
    canManageFleet,
  ]);
  const [watchingDrawer, setWatchingDrawer] = useState<string | null>(null);
  if (watchingDrawer !== null && watchingDrawer !== drawerKey) setWatchingDrawer(null);
  const intervalMs = waitingForWorker
    ? 3_000
    : requestId && watchingDrawer !== drawerKey
      ? null
      : 15_000;
  const updateFleet = useEffectEvent(() => {
    if (document.hidden || refreshing || leasesQuery.isPending || schedulerQuery.isPending) return;
    workersQuery.refresh();
    whoamiQuery.refresh();
    schedulerQuery.refresh();
    leasesQuery.refresh();
    if (requestId && watchingDrawer === drawerKey) placementQuery.refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll only while the fleet is visible and refresh when the tab returns.
  useEffect(() => {
    if (intervalMs === null) return;
    const timer = window.setInterval(updateFleet, intervalMs);
    document.addEventListener("visibilitychange", updateFleet);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", updateFleet);
    };
  }, [intervalMs]);

  // Hide cleanly when no C1 fleet data exists yet so stock / B1 / B2 threads stay uncluttered.
  if (
    placement === null &&
    workers.length === 0 &&
    schedulerState === null &&
    checkpoints.length === 0 &&
    !unavailable &&
    !partial &&
    !workersQuery.data?.health?.queueUnavailable &&
    !canManageFleet
  ) {
    return null;
  }

  const refreshFleet = () => {
    whoamiQuery.refresh();
    checkpointsQuery.refresh();
    workersQuery.refresh();
    schedulerQuery.refresh();
    leasesQuery.refresh();
    placementQuery.refresh();
  };

  const handleRegisterCheck = async (check: PendingCheck, scriptRelPath: string) => {
    const result = await registerFleetCheck(registry, environmentId, {
      projectId,
      actionId: TrimmedNonEmptyString.make(check.actionId),
      version: check.version,
      contentSha256: check.contentSha256,
      scriptRelPath: TrimmedNonEmptyString.make(scriptRelPath),
    }).finally(refreshFleet);
    if (result._tag === "Success") return null;
    return (
      thrownErrorMessage(squashAtomCommandFailure(result)) ?? gt`Could not register the check.`
    );
  };

  const handleRemoveCheck = async (check: RegisteredCheck) => {
    const result = await removeFleetCheck(registry, environmentId, {
      projectId,
      actionId: TrimmedNonEmptyString.make(check.actionId),
      contentSha256: check.contentSha256,
    }).finally(refreshFleet);
    if (result._tag === "Success") return null;
    return thrownErrorMessage(squashAtomCommandFailure(result)) ?? gt`Could not remove the check.`;
  };

  const handleRouteCheck = async ({
    actionId,
    scriptRelPath,
    capability,
    syncFromCoordinator,
    afterBuild,
  }: RouteCheckInput): Promise<RouteCheckOutcome> => {
    const id = TrimmedNonEmptyString.make(actionId);
    const route =
      capability === null
        ? null
        : {
            capability: TrimmedNonEmptyString.make(capability),
            ...(syncFromCoordinator ? { syncFromCoordinator } : {}),
          };
    const failure = (result: Parameters<typeof squashAtomCommandFailure>[0]) => ({
      failure:
        thrownErrorMessage(squashAtomCommandFailure(result)) ??
        gt`Could not change the remote check.`,
    });
    if (scriptRelPath !== undefined) {
      const registered = await registerFleetCheck(registry, environmentId, {
        projectId,
        actionId: id,
        scriptRelPath: TrimmedNonEmptyString.make(scriptRelPath),
        ...(route ? { route } : {}),
        ...(afterBuild ? { afterBuild } : {}),
      }).finally(refreshFleet);
      return registered._tag === "Success"
        ? { overriddenBySetting: false, afterBuild: registered.value.afterBuild }
        : failure(registered);
    }
    const routed = await setFleetCheckRoute(registry, environmentId, {
      projectId,
      actionId: id,
      route,
    }).finally(refreshFleet);
    return routed._tag === "Success"
      ? { overriddenBySetting: routed.value.overriddenBySetting }
      : failure(routed);
  };

  const handleEnrollWorker = async (input: FactoryFleetEnrollWorkerInput) => {
    const result = await enrollFleetWorker(registry, environmentId, {
      ...input,
      allowedProjectIds: [projectId],
    }).finally(refreshFleet);
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    const { worker } = result.value;
    if (
      worker.allowedProjectIds?.length !== 1 ||
      worker.allowedProjectIds[0] !== projectId ||
      worker.status !== "active" ||
      (input.workerId !== undefined && input.workerId !== worker.workerId) ||
      worker.hostName !== input.hostName ||
      worker.os !== input.os ||
      worker.labels.dispatch !== input.labels?.dispatch ||
      worker.capabilities.length !== input.capabilities.length ||
      input.capabilities.some((tag) => !worker.capabilities.includes(tag)) ||
      (input.isolationMode !== undefined && worker.isolationMode !== input.isolationMode) ||
      worker.interactiveSlotsTotal !== input.interactiveSlotsTotal ||
      worker.headlessSlotsTotal !== input.headlessSlotsTotal
    ) {
      throw new Error("Worker enrollment did not match the request.");
    }
    return result.value;
  };

  const handleReissueSetup = async (input: FactoryFleetReissueWorkerSetupInput) => {
    const result = await reissueFleetWorkerSetup(registry, environmentId, input).finally(
      refreshFleet,
    );
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    if (result.value.worker.workerId !== input.workerId)
      throw new Error("Worker setup was not reissued.");
    return result.value;
  };

  const handleUpdateLabels = async (input: FactoryFleetUpdateLabelsInput) => {
    const result = await updateFleetWorkerLabels(registry, environmentId, input).finally(
      refreshFleet,
    );
    if (result._tag !== "Success" || result.value.worker.workerId !== input.workerId)
      throw new Error("Fleet change was not confirmed.");
    const saved = result.value.worker.labels;
    if (
      Object.keys(saved).length !== Object.keys(input.labels).length ||
      Object.entries(input.labels).some(([key, value]) => saved[key] !== value)
    )
      throw new Error("Worker labels were not confirmed.");
  };

  const handleDrainWorker = async (input: FactoryFleetDrainWorkerInput) => {
    const result = await drainFleetWorker(registry, environmentId, input).finally(refreshFleet);
    if (
      result._tag !== "Success" ||
      result.value.worker.workerId !== input.workerId ||
      result.value.worker.status !== "draining"
    )
      throw new Error("Fleet change was not confirmed.");
  };

  const handleResumeWorker = async (input: FactoryFleetResumeWorkerInput) => {
    const result = await resumeFleetWorker(registry, environmentId, input).finally(refreshFleet);
    if (
      result._tag !== "Success" ||
      result.value.worker.workerId !== input.workerId ||
      result.value.worker.status !== "active"
    )
      throw new Error("Fleet change was not confirmed.");
  };

  const handleRevokeWorker = async (input: FactoryFleetRevokeWorkerInput) => {
    const result = await revokeFleetWorker(registry, environmentId, input).finally(refreshFleet);
    if (
      result._tag !== "Success" ||
      result.value.worker.workerId !== input.workerId ||
      result.value.worker.status !== "revoked" ||
      !result.value.wipeRequested
    )
      throw new Error("Fleet change was not confirmed.");
  };

  return (
    <div
      data-testid="factory-c1-panels"
      aria-label={gt`Machine fleet and placement panels`}
      className="mb-2 space-y-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        {expired && !unavailable ? (
          <span role="status">{gt`Fleet snapshot is over a minute old. Refresh before making changes.`}</span>
        ) : unavailable || partial ? (
          <span role="alert">
            {unavailable
              ? gt`Worker data or permissions unavailable. Refresh before making changes.`
              : gt`Some fleet details are unavailable. Refresh to retry.`}
          </span>
        ) : (
          <span>
            {workersQuery.dataUpdatedAt
              ? gt`Fleet snapshot · ${formatFullTimestamp(new Date(workersQuery.dataUpdatedAt).toISOString(), timestampFormat)}`
              : gt`Loading fleet…`}
          </span>
        )}
        <Button size="compact" variant="outline" disabled={refreshing} onClick={refreshFleet}>
          {refreshing ? gt`Refreshing…` : gt`Refresh fleet`}
        </Button>
      </div>
      {!unavailable && workersQuery.data?.health?.queueUnavailable ? (
        <QueueWarning problem={workersQuery.data.health.queueUnavailable} />
      ) : null}
      {!unavailable &&
      !expired &&
      !placementExpired &&
      principal &&
      placementQuery.error === null &&
      placement !== null ? (
        <PlacementBadge placement={placement} />
      ) : null}

      {!unavailable && principal && workersQuery.data !== null ? (
        <FleetStatusPanel
          collapseDetails={!requestId && canManageFleet}
          canManageFleet={canManageFleet}
          timestampFormat={timestampFormat}
          workers={workers}
          schedulerState={liveScheduler}
          expired={expired}
          serverOffsetMs={serverOffsetMs}
          snapshotAtMs={workersQuery.dataUpdatedAt}
          {...(leasesQuery.data && !leasesQuery.error && !leasesExpired ? { leases } : {})}
          checkpoints={checkpointsQuery.error === null ? checkpoints : []}
        />
      ) : null}

      {!unavailable && workersQuery.data?.testQuarantine ? (
        <TestQuarantinePanel status={workersQuery.data.testQuarantine} />
      ) : null}

      {!requestId && !unavailable && principal && !canChooseBuilder(principal, projectId) ? (
        <section
          aria-label={gt`Where should builds run?`}
          className="space-y-2 rounded-md border border-border p-3 text-xs"
        >
          <h4 className="font-medium text-foreground">{gt`Where should builds run?`}</h4>
          <p className="text-muted-foreground">
            {principal.globalOperator
              ? gt`Only an owner of this project can send its files to another computer. Ask one to add you.`
              : gt`Ask the server owner to choose this.`}
          </p>
        </section>
      ) : null}

      {canManageFleet ? (
        <WorkerAdminDrawer
          defaultOpen={!requestId}
          environmentId={environmentId}
          coordinatorUrl={coordinatorUrl}
          coordinatorOs={coordinatorOs}
          checkSetup={workersQuery.data?.checkSetup}
          held={workersQuery.data?.health?.held}
          repositoryConfirmed={workersQuery.data?.repositoryConfirmed}
          localWorkerScript={workersQuery.data?.localWorkerScript}
          workerPairCommand={workersQuery.data?.workerPairCommand}
          {...(!window.desktopBridge ? { onSetupAddress: requestAddress } : {})}
          onCheckAddress={checkAddress}
          projectCheckLeases={liveScheduler?.projectCheckLeases}
          repository={project?.workspaceRoot}
          key={drawerKey}
          onOpenChange={(open) => {
            if (!requestId) return;
            setWatchingDrawer(open ? drawerKey : null);
            if (open && (expired || partial)) refreshFleet();
          }}
          projectId={projectId}
          refreshing={refreshing || expired}
          expired={expired}
          serverOffsetMs={serverOffsetMs}
          snapshotAtMs={workersQuery.dataUpdatedAt}
          workers={workers.filter(
            (worker) =>
              principal?.globalOperator ||
              (workersQuery.data?.manageableWorkerIds?.includes(worker.workerId) !== false &&
                worker.allowedProjectIds?.length &&
                worker.allowedProjectIds.every((id) => principalCanManageFleet(principal, id))),
          )}
          canManageFleet
          onEnrollWorker={handleEnrollWorker}
          onReissueSetup={handleReissueSetup}
          onUpdateLabels={handleUpdateLabels}
          onDrainWorker={handleDrainWorker}
          onResumeWorker={handleResumeWorker}
          onRevokeWorker={handleRevokeWorker}
          {...(principal && canChooseBuilder(principal, projectId)
            ? {
                builder: workersQuery.data?.builder,
                projectTitle: project?.title,
                onChooseBuilder: async (workerId) => {
                  const result = await setFleetBuilder(registry, environmentId, {
                    projectId,
                    workerId,
                  }).finally(refreshFleet);
                  return result._tag === "Success" && result.value.workerId === workerId;
                },
              }
            : {})}
          {...(principal?.globalOperator
            ? {
                onRegisterCheck: handleRegisterCheck,
                onRemoveCheck: handleRemoveCheck,
                onRouteCheck: handleRouteCheck,
              }
            : {})}
        />
      ) : null}
      {!requestId && principal && !whoamiQuery.error && (
        <RemoteChecks
          environmentId={environmentId}
          projectId={projectId}
          actorId={principal.actorId}
          workers={unavailable ? [] : workers}
          serverOffsetMs={serverOffsetMs}
        />
      )}
    </div>
  );
}
