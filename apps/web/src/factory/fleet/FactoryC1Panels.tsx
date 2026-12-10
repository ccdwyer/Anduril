import { RegistryContext } from "@effect/atom-react";
import type {
  EnvironmentId,
  FactoryFleetDrainWorkerInput,
  FactoryFleetEnrollWorkerInput,
  FactoryFleetRevokeWorkerInput,
  FactoryFleetUpdateLabelsInput,
  FactoryRequestId,
  ProjectId,
  ProjectPrincipal,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useContext } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { FleetStatusPanel } from "./FleetStatusPanel";
import { PlacementBadge } from "./PlacementBadge";
import { WorkerAdminDrawer } from "./WorkerAdminDrawer";
import {
  drainFleetWorker,
  enrollFleetWorker,
  factoryCheckpointEnvironment,
  factoryFleetEnvironment,
  factoryRolesEnvironment,
  revokeFleetWorker,
  updateFleetWorkerLabels,
} from "./fleetRpc";

export interface FactoryC1PanelsProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly projectId: ProjectId;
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
  const registry = useContext(RegistryContext);
  const { environmentId, requestId, projectId } = props;

  const placementQuery = useEnvironmentQuery(
    factoryFleetEnvironment.getRequestPlacement({
      environmentId,
      input: { requestId },
    }),
  );

  const workersQuery = useEnvironmentQuery(
    factoryFleetEnvironment.listWorkers({
      environmentId,
      input: { projectId },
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
    factoryCheckpointEnvironment.listForRequest({
      environmentId,
      input: { requestId },
    }),
  );

  const whoamiQuery = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({
      environmentId,
      input: {},
    }),
  );

  const placement = placementQuery.data?.placement ?? null;
  const workers = workersQuery.data?.workers ?? [];
  const schedulerState = schedulerQuery.data ?? null;
  const leases = leasesQuery.data?.leases ?? [];
  const checkpoints = checkpointsQuery.data?.checkpoints ?? [];
  const principal = whoamiQuery.data?.principal ?? null;
  const canManageFleet = principalCanManageFleet(principal, projectId);

  // Hide cleanly when no C1 fleet data exists yet so stock / B1 / B2 threads stay uncluttered.
  if (
    placement === null &&
    workers.length === 0 &&
    schedulerState === null &&
    checkpoints.length === 0 &&
    !canManageFleet
  ) {
    return null;
  }

  const refreshFleet = () => {
    workersQuery.refresh();
    schedulerQuery.refresh();
    leasesQuery.refresh();
    placementQuery.refresh();
  };

  const handleEnrollWorker = async (input: FactoryFleetEnrollWorkerInput) => {
    const result = await enrollFleetWorker(registry, environmentId, input).finally(refreshFleet);
    if (result._tag === "Success") {
      return result.value;
    }
    throw new Error("Failed to enroll worker.");
  };

  const handleUpdateLabels = async (input: FactoryFleetUpdateLabelsInput) => {
    await updateFleetWorkerLabels(registry, environmentId, input).finally(refreshFleet);
  };

  const handleDrainWorker = async (input: FactoryFleetDrainWorkerInput) => {
    await drainFleetWorker(registry, environmentId, input).finally(refreshFleet);
  };

  const handleRevokeWorker = async (input: FactoryFleetRevokeWorkerInput) => {
    await revokeFleetWorker(registry, environmentId, input).finally(refreshFleet);
  };

  return (
    <div
      data-testid="factory-c1-panels"
      aria-label={gt`Machine fleet and placement panels`}
      className="mb-2 space-y-2"
    >
      {placement !== null ? <PlacementBadge placement={placement} /> : null}

      {workers.length > 0 || schedulerState !== null || checkpoints.length > 0 ? (
        <FleetStatusPanel
          workers={workers}
          schedulerState={schedulerState}
          leases={leases}
          checkpoints={checkpoints}
        />
      ) : null}

      <WorkerAdminDrawer
        workers={workers}
        canManageFleet={canManageFleet}
        {...(canManageFleet
          ? {
              onEnrollWorker: handleEnrollWorker,
              onUpdateLabels: handleUpdateLabels,
              onDrainWorker: handleDrainWorker,
              onRevokeWorker: handleRevokeWorker,
            }
          : {})}
      />
    </div>
  );
}
