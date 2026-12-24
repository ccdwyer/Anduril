import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import { emptyFactoryActivityProjection } from "@t3tools/shared/factoryActivity";
import { EnvironmentId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  SlotId,
  WorkerId,
  type FactoryFleetGetSchedulerStateResult,
  type RequestPlacementView,
  type WorkerDescriptor,
} from "@t3tools/contracts/factoryFleet";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { FactoryC1Slot } from "./FactoryC1Slot";

const ACTIVITY_QUERY_TOKEN = { __mockQuery: "factory.activity" } as const;
const PLACEMENT_QUERY_TOKEN = { __mockQuery: "fleet.getRequestPlacement" } as const;
const WORKERS_QUERY_TOKEN = { __mockQuery: "fleet.listWorkers" } as const;
const SCHEDULER_QUERY_TOKEN = { __mockQuery: "fleet.getSchedulerState" } as const;
const LEASES_QUERY_TOKEN = { __mockQuery: "fleet.listLeases" } as const;
const CHECKPOINTS_QUERY_TOKEN = { __mockQuery: "checkpoints.listForRequest" } as const;
const WHOAMI_QUERY_TOKEN = { __mockQuery: "roles.whoami" } as const;

const queryState = vi.hoisted(() => ({
  activity: null as FactoryActivityClientState | null,
  placement: null as RequestPlacementView | null,
  workers: [] as Array<WorkerDescriptor>,
  schedulerState: null as FactoryFleetGetSchedulerStateResult | null,
  principal: null as ProjectPrincipal | null,
  fleetQueryCalls: 0,
}));

vi.mock(import("../activity/FactoryActivityPanel"), async (original) => ({
  ...(await original()),
  useFactoryRequestActivity: (() => ({ data: queryState.activity })) as never,
}));

vi.mock(import("../activity/state"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    factoryActivityEnvironment: {
      ...actual.factoryActivityEnvironment,
      activity: (() => ACTIVITY_QUERY_TOKEN) as never,
    },
  };
});

vi.mock(import("../fleet/fleetRpc"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    factoryFleetEnvironment: {
      ...actual.factoryFleetEnvironment,
      getRequestPlacement: (() => PLACEMENT_QUERY_TOKEN) as never,
      listWorkers: (() => WORKERS_QUERY_TOKEN) as never,
      getSchedulerState: (() => SCHEDULER_QUERY_TOKEN) as never,
      listLeases: (() => LEASES_QUERY_TOKEN) as never,
    },
    factoryCheckpointEnvironment: {
      ...actual.factoryCheckpointEnvironment,
      listForRequest: (() => CHECKPOINTS_QUERY_TOKEN) as never,
    },
    factoryRolesEnvironment: {
      ...actual.factoryRolesEnvironment,
      whoami: (() => WHOAMI_QUERY_TOKEN) as never,
    },
  };
});

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => {
    const empty = {
      data: null,
      failure: null,
      error: null,
      refresh: vi.fn(),
    };
    if (query === ACTIVITY_QUERY_TOKEN) {
      return { ...empty, data: queryState.activity };
    }
    queryState.fleetQueryCalls += 1;
    if (query === PLACEMENT_QUERY_TOKEN) {
      return { ...empty, data: { placement: queryState.placement } };
    }
    if (query === WORKERS_QUERY_TOKEN) {
      return { ...empty, data: { workers: queryState.workers } };
    }
    if (query === SCHEDULER_QUERY_TOKEN) {
      return { ...empty, data: queryState.schedulerState };
    }
    if (query === LEASES_QUERY_TOKEN) {
      return { ...empty, data: { leases: [] } };
    }
    if (query === CHECKPOINTS_QUERY_TOKEN) {
      return { ...empty, data: { checkpoints: [] } };
    }
    if (query === WHOAMI_QUERY_TOKEN) {
      return {
        ...empty,
        data: queryState.principal === null ? null : { principal: queryState.principal },
      };
    }
    return empty;
  }) as never,
}));

const ENV_ID = EnvironmentId.make("env:c1-slot");
const REQ_ID = FactoryRequestId.make("req:c1-slot");
const PROJECT_ID = ProjectId.make("project-alpha");

const makeActivity = (cursor: number): FactoryActivityClientState => ({
  projection: {
    ...emptyFactoryActivityProjection,
    cursor,
  },
  serverOffsetMs: 0,
  receivedAt: 1_700_000_000_000,
});

describe("FactoryC1Slot (Wave 2 integration)", () => {
  it("stays inert on non-factory threads without issuing fleet RPC queries", async () => {
    queryState.activity = null;
    queryState.placement = null;
    queryState.workers = [];
    queryState.schedulerState = null;
    queryState.principal = null;
    queryState.fleetQueryCalls = 0;

    await using screen = await render(
      <FactoryC1Slot environmentId={ENV_ID} requestId={REQ_ID} projectId={PROJECT_ID} />,
    );

    expect(screen.container.querySelector('[data-testid="factory-c1-panels"]')).toBeNull();
    expect(queryState.fleetQueryCalls).toBe(0);
  });

  it("mounts FactoryC1Panels once factory activity is present and renders placement and fleet status", async () => {
    queryState.activity = makeActivity(3);
    queryState.placement = {
      requestId: REQ_ID,
      projectId: PROJECT_ID,
      preferredWorkerId: WorkerId.make("mac-2"),
      activeWorkerId: WorkerId.make("mac-2"),
      activeSlotId: SlotId.make("mac-2:interactive:1"),
      activePoolKind: "interactive",
      lastReassignmentReason: "preferred_worker_draining",
      lastReassignmentMessage: "Moved from mac-1 to mac-2 (mac-1 is draining).",
      queueWait: null,
      history: [],
    };
    queryState.workers = [
      {
        workerId: WorkerId.make("mac-2"),
        hostName: TrimmedNonEmptyString.make("mac-2.local"),
        os: "macos",
        labels: { role: TrimmedNonEmptyString.make("ios") },
        allowedProjectIds: [PROJECT_ID],
        capabilities: ["os.macos", "ios.simulator", "node.build"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 2,
        status: "active",
        isolationMode: "os_user_and_exclusive_slot",
        enrolledAtMs: 1_700_000_000_000,
        lastCheckInAtMs: 1_700_000_010_000,
        clockOffsetMs: 1,
        clockUncertaintyMs: 4,
      },
    ];
    queryState.schedulerState = {
      queues: [],
      interactiveOccupied: 1,
      interactiveTotal: 2,
      headlessOccupied: 0,
      headlessTotal: 4,
    };
    queryState.principal = {
      actorId: SteeringAuthorId.make("pm-alice"),
      displayName: TrimmedNonEmptyString.make("Alice"),
      rolesByProject: { [PROJECT_ID]: ["pm"] },
      globalOperator: false,
    };
    queryState.fleetQueryCalls = 0;

    try {
      await using screen = await render(
        <FactoryC1Slot environmentId={ENV_ID} requestId={REQ_ID} projectId={PROJECT_ID} />,
      );

      expect(screen.container.querySelector('[data-testid="factory-c1-panels"]')).not.toBeNull();
      expect(
        screen.container.querySelector('[data-testid="placement-active-worker"]')?.textContent,
      ).toContain("mac-2");
      expect(screen.container.querySelector('[data-testid="fleet-status-panel"]')).not.toBeNull();
      expect(queryState.fleetQueryCalls).toBeGreaterThan(0);
    } finally {
      queryState.activity = null;
      queryState.placement = null;
      queryState.workers = [];
      queryState.schedulerState = null;
      queryState.principal = null;
      queryState.fleetQueryCalls = 0;
    }
  });
});
