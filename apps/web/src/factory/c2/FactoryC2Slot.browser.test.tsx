import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import { emptyFactoryActivityProjection } from "@t3tools/shared/factoryActivity";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  WorkItemId,
  type FactoryWorkItem,
  type IntakeCursorState,
} from "@t3tools/contracts/factoryIntake";
import {
  WorkflowEdgeId,
  type PilotWorkflowSummary,
  type WorkflowCompositionNode,
} from "@t3tools/contracts/factoryWorkflows";
import { describe, expect, it, vi } from "vite-plus/test";

import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FactoryC2Slot } from "./FactoryC2Slot";

const ACTIVITY_QUERY_TOKEN = { __mockQuery: "factory.activity" } as const;
const WORK_ITEMS_QUERY_TOKEN = { __mockQuery: "intake.listWorkItems" } as const;
const CURSORS_QUERY_TOKEN = { __mockQuery: "intake.listCursors" } as const;
const PILOT_WORKFLOWS_QUERY_TOKEN = { __mockQuery: "workflows.listPilotWorkflows" } as const;
const COMPOSITION_TREE_QUERY_TOKEN = { __mockQuery: "workflows.getCompositionTree" } as const;
const WHOAMI_QUERY_TOKEN = { __mockQuery: "roles.whoami" } as const;
const ACCESS_QUERY_TOKEN = { __mockQuery: "roles.listProjectMembers" } as const;

const queryState = vi.hoisted(() => ({
  activity: null as FactoryActivityClientState | null,
  workItems: [] as Array<FactoryWorkItem>,
  cursors: [] as Array<IntakeCursorState>,
  pilotWorkflows: [] as Array<PilotWorkflowSummary>,
  nodes: [] as Array<WorkflowCompositionNode>,
  c2QueryCalls: 0,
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

vi.mock(import("../intake/intakeRpc"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    factoryIntakeEnvironment: {
      ...actual.factoryIntakeEnvironment,
      listWorkItems: (() => WORK_ITEMS_QUERY_TOKEN) as never,
      listCursors: (() => CURSORS_QUERY_TOKEN) as never,
    },
  };
});

vi.mock(import("../fleet/fleetRpc"), async (original) => ({
  ...(await original()),
  factoryRolesEnvironment: {
    whoami: () => WHOAMI_QUERY_TOKEN,
    listProjectMembers: () => ACCESS_QUERY_TOKEN,
  } as never,
}));

vi.mock(import("../workflows/workflowRpc"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    factoryWorkflowCompEnvironment: {
      ...actual.factoryWorkflowCompEnvironment,
      listPilotWorkflows: (() => PILOT_WORKFLOWS_QUERY_TOKEN) as never,
      getCompositionTree: (() => COMPOSITION_TREE_QUERY_TOKEN) as never,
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
    queryState.c2QueryCalls += 1;
    if (query === WHOAMI_QUERY_TOKEN) {
      return {
        ...empty,
        data: { principal: { actorId: "alice", rolesByProject: { "project-alpha": ["pm"] } } },
      };
    }
    if (query === ACCESS_QUERY_TOKEN) {
      return {
        ...empty,
        data: { submission: { actorId: "alice", projectId: "project-alpha", access: "allowed" } },
      };
    }
    if (query === WORK_ITEMS_QUERY_TOKEN) {
      return { ...empty, data: { workItems: queryState.workItems } };
    }
    if (query === CURSORS_QUERY_TOKEN) {
      return { ...empty, data: { cursors: queryState.cursors } };
    }
    if (query === PILOT_WORKFLOWS_QUERY_TOKEN) {
      return { ...empty, data: { workflows: queryState.pilotWorkflows } };
    }
    if (query === COMPOSITION_TREE_QUERY_TOKEN) {
      return {
        ...empty,
        data: { rootRunId: FactoryRunId.make("run:c2-root"), nodes: queryState.nodes },
      };
    }
    return empty;
  }) as never,
}));

const ENV_ID = EnvironmentId.make("env:c2-slot");
const REQ_ID = FactoryRequestId.make("req:c2-slot");
const PROJECT_ID = ProjectId.make("project-alpha");

const makeActivity = (cursor: number): FactoryActivityClientState => ({
  projection: {
    ...emptyFactoryActivityProjection,
    cursor,
  },
  serverOffsetMs: 0,
  receivedAt: 1_700_000_000_000,
});

describe("FactoryC2Slot (Wave 2 integration)", () => {
  it("stays inert on non-factory threads without issuing intake or composition RPC queries", async () => {
    queryState.activity = null;
    queryState.workItems = [];
    queryState.cursors = [];
    queryState.pilotWorkflows = [];
    queryState.nodes = [];
    queryState.c2QueryCalls = 0;

    await using screen = await render(
      <FactoryC2Slot environmentId={ENV_ID} requestId={REQ_ID} projectId={PROJECT_ID} />,
    );

    expect(screen.container.querySelector('[data-testid="factory-c2-panels"]')).toBeNull();
    expect(queryState.c2QueryCalls).toBe(0);
    await userEvent.click(screen.getByTestId("factory-start-intake"));
    await expect.element(screen.getByTestId("manual-push-form")).toBeVisible();
    const calls = queryState.c2QueryCalls;
    await screen.rerender(
      <FactoryC2Slot
        environmentId={EnvironmentId.make("other")}
        requestId={REQ_ID}
        projectId={PROJECT_ID}
      />,
    );
    await expect.element(screen.getByTestId("factory-start-intake")).toBeVisible();
    expect(queryState.c2QueryCalls).toBe(calls);
  });

  it("mounts FactoryC2Panels once factory activity exists and renders work items, manual push composer, and composition tree", async () => {
    const rootRunId = FactoryRunId.make("run:c2-root");
    queryState.activity = makeActivity(4);
    queryState.workItems = [
      {
        workItemId: WorkItemId.make("wi:c2-slot-1"),
        projectId: PROJECT_ID,
        source: TrimmedNonEmptyString.make("bugsnag"),
        incidentKey: TrimmedNonEmptyString.make("err-42"),
        occurrenceKey: TrimmedNonEmptyString.make("initial:2026-12-08T00:00:00.000Z"),
        trigger: "first_seen",
        idempotencyKey: TrimmedNonEmptyString.make(
          "inst-local/project-alpha/bugsnag/err-42/initial%3A2026-12-08T00%3A00%3A00.000Z/first_seen",
        ),
        redactedSummary: "Checkout crash after [REDACTED_EMAIL] applied promo code",
        sourceRecordUrl: TrimmedNonEmptyString.make("https://app.bugsnag.com/errors/err-42"),
        externalPayloadRef: {
          digestSha256: "a".repeat(64),
          redactedFieldCount: 2,
          vendorEventId: TrimmedNonEmptyString.make("evt-42"),
        },
        severity: "high",
        firstSeenAtMs: 1_700_000_000_000,
        lastSeenAtMs: 1_700_000_010_000,
        occurrenceCount: 3,
        workflowRunId: rootRunId,
        requestId: REQ_ID,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_010_000,
      },
    ];
    queryState.cursors = [
      {
        projectId: PROJECT_ID,
        pluginName: TrimmedNonEmptyString.make("factory.intake.bugsnag"),
        cursorToken: "cursor-1",
        lastPolledAtMs: 1_700_000_010_000,
        rateLimitResetAtMs: null,
        backoffAttempt: 0,
        enabled: true,
      },
    ];
    queryState.pilotWorkflows = [
      {
        workflowName: TrimmedNonEmptyString.make("feature-verified-preview"),
        version: PositiveInt.make(1),
        title: TrimmedNonEmptyString.make("Feature -> Validation Call -> Release Notes Send Task"),
        description: "Pilot feature workflow.",
        calls: [
          {
            workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
            version: PositiveInt.make(1),
          },
        ],
        detachedTasks: [
          {
            workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
            version: PositiveInt.make(1),
          },
        ],
        requiresInteractiveSlot: true,
      },
    ];
    queryState.nodes = [
      {
        edgeId: WorkflowEdgeId.make("edge:call-1"),
        runId: FactoryRunId.make("run:child-verify"),
        parentRunId: rootRunId,
        edgeKind: "call",
        workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
        version: PositiveInt.make(1),
        status: "running",
        correlationId: null,
        dedupKey: null,
        cancellationPolicy: null,
        budget: null,
        slotHandoff: "transfer_to_child",
        slotTransferred: true,
        startedAtMs: NonNegativeInt.make(1_700_000_001_000),
        endedAtMs: null,
      },
    ];
    queryState.c2QueryCalls = 0;

    try {
      await using screen = await render(
        <FactoryC2Slot environmentId={ENV_ID} requestId={REQ_ID} projectId={PROJECT_ID} />,
      );

      expect(screen.container.querySelector('[data-testid="factory-c2-panels"]')).not.toBeNull();
      expect(screen.container.textContent).toContain("Checkout crash");
      expect(screen.container.textContent).toContain("factory.validation.verify-preview");
      expect(screen.container.textContent).toContain("feature-verified-preview");
      expect(queryState.c2QueryCalls).toBeGreaterThan(0);
    } finally {
      queryState.activity = null;
      queryState.workItems = [];
      queryState.cursors = [];
      queryState.pilotWorkflows = [];
      queryState.nodes = [];
      queryState.c2QueryCalls = 0;
    }
  });
});
