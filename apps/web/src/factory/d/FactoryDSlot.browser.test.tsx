import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryProjectRole, ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { factoryAuthoringEnvironment } from "../authoring/authoringRpc";
import { FactoryDSlot } from "./FactoryDSlot";

vi.spyOn(factoryAuthoringEnvironment.publishDraft, "permissionAtom").mockReturnValue(
  Atom.make(true),
);

const queryTracker = vi.hoisted(() => ({
  calls: 0,
  principal: null as ProjectPrincipal | null,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: { readonly __kind?: string } | null) => {
    if (atom !== null) {
      queryTracker.calls += 1;
    }
    if (atom?.__kind === "whoami") {
      return {
        data: queryTracker.principal ? { principal: queryTracker.principal } : null,
        failure: null,
        error: null,
        refresh: vi.fn(),
      };
    }
    return {
      data: null,
      failure: null,
      error: null,
      refresh: vi.fn(),
    };
  }) as never,
}));

vi.mock(import("../fleet/fleetRpc"), async (original) => ({
  ...(await original()),
  factoryRolesEnvironment: {
    whoami: () => ({ __kind: "whoami" }) as never,
    listProjectMembers: () => ({ __kind: "readiness" }) as never,
  } as never,
}));

const ENV_ID = EnvironmentId.make("env:d-slot");
const PROJECT_ID = ProjectId.make("project-alpha");

describe("FactoryDSlot (Wave 2 integration)", () => {
  it("returns null with zero authoring RPC queries when explicit actorRoles are non-admin", async () => {
    const nonAdminCases: ReadonlyArray<ReadonlyArray<FactoryProjectRole>> = [
      [],
      ["pm"],
      ["developer"],
      ["gate_approver"],
      ["pm", "gate_approver"],
    ];

    for (const actorRoles of nonAdminCases) {
      queryTracker.calls = 0;
      queryTracker.principal = null;

      await using screen = await render(
        <FactoryDSlot environmentId={ENV_ID} projectId={PROJECT_ID} actorRoles={actorRoles} />,
      );

      expect(screen.container.querySelector('[data-testid="factory-d-panels"]')).toBeNull();
      expect(screen.container.querySelector('[data-testid="workflow-canvas-editor"]')).toBeNull();
      expect(queryTracker.calls).toBe(0);
    }
  });

  it("auto-resolves caller roles via factory.roles.whoami when actorRoles is omitted (R2-S4-02)", async () => {
    queryTracker.calls = 0;
    queryTracker.principal = {
      actorId: SteeringAuthorId.make("pm-auto"),
      displayName: "PM",
      globalOperator: false,
      rolesByProject: { [PROJECT_ID]: ["pm"] },
    };

    await using nonAdminScreen = await render(
      <FactoryDSlot environmentId={ENV_ID} projectId={PROJECT_ID} />,
    );
    expect(nonAdminScreen.container.querySelector('[data-testid="factory-d-panels"]')).toBeNull();

    queryTracker.calls = 0;
    queryTracker.principal = {
      actorId: SteeringAuthorId.make("owner-auto"),
      displayName: "Owner",
      globalOperator: false,
      rolesByProject: { [PROJECT_ID]: ["workflow_admin"] },
    };

    await using adminScreen = await render(
      <FactoryDSlot environmentId={ENV_ID} projectId={PROJECT_ID} />,
    );
    await expect.element(adminScreen.getByTestId("factory-d-panels")).toBeVisible();
  });

  it("offers the unpublished intake starter to a global operator even with a local PM role", async () => {
    queryTracker.principal = {
      actorId: SteeringAuthorId.make("global-admin"),
      displayName: "Admin",
      globalOperator: true,
      rolesByProject: { [PROJECT_ID]: ["pm"] },
    };
    await using screen = await render(
      <FactoryDSlot environmentId={ENV_ID} projectId={PROJECT_ID} />,
    );
    await userEvent.click(screen.getByTestId("factory-d-toggle-canvas"));
    await expect
      .element(screen.getByTestId("publish-bar-workflow-id"))
      .toHaveTextContent("factory.intake.triage");
    await expect.element(screen.getByTestId("publish-bar-save-draft")).toBeEnabled();
    expect(screen.container.querySelector('[data-testid="publish-bar-publish"]')).toBeNull();
  });

  it("mounts FactoryDPanels and unlocks WorkflowCanvasEditor for workflow_admin, operator, and owner roles", async () => {
    const adminRoles: ReadonlyArray<FactoryProjectRole> = ["workflow_admin", "operator", "owner"];

    for (const role of adminRoles) {
      queryTracker.calls = 0;
      queryTracker.principal = {
        actorId: SteeringAuthorId.make("admin"),
        displayName: "Admin",
        globalOperator: false,
        rolesByProject: { [PROJECT_ID]: [role] },
      };

      await using screen = await render(
        <FactoryDSlot environmentId={ENV_ID} projectId={PROJECT_ID} actorRoles={[role]} />,
      );

      await expect.element(screen.getByTestId("factory-d-panels")).toBeVisible();
      expect(queryTracker.calls).toBeGreaterThan(0);
      expect(screen.container.querySelector('[data-testid="workflow-canvas-editor"]')).toBeNull();

      await userEvent.click(screen.getByTestId("factory-d-toggle-canvas"));
      await expect.element(screen.getByTestId("workflow-canvas-editor")).toBeVisible();
    }
  });
});
