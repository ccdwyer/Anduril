import {
  EnvironmentId,
  ProjectId,
  SteeringAuthorId,
  type FactoryProjectRole,
  type ProjectPrincipal,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FactoryESlot } from "./FactoryESlot";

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
  } as never,
}));

const ENV_ID = EnvironmentId.make("env:e-slot");
const PROJECT_ID = ProjectId.make("project-alpha");

describe("FactoryESlot (Wave 2 integration)", () => {
  it("returns null with zero org/provider RPC queries when explicit actorRoles are non-operator", async () => {
    const nonOperatorCases: ReadonlyArray<ReadonlyArray<FactoryProjectRole>> = [
      [],
      ["pm"],
      ["developer"],
      ["workflow_admin"],
      ["gate_approver"],
      ["pm", "developer", "workflow_admin"],
    ];

    for (const actorRoles of nonOperatorCases) {
      queryTracker.calls = 0;
      queryTracker.principal = null;

      await using screen = await render(
        <FactoryESlot environmentId={ENV_ID} projectId={PROJECT_ID} actorRoles={actorRoles} />,
      );

      expect(screen.container.querySelector('[data-testid="factory-e-slot"]')).toBeNull();
      expect(
        screen.container.querySelector('[data-testid="factory-org-operator-panels"]'),
      ).toBeNull();
      expect(
        screen.container.querySelector('[data-testid="compatibility-matrix-panel"]'),
      ).toBeNull();
      expect(queryTracker.calls).toBe(0);
    }
  });

  it("auto-resolves caller roles via factory.roles.whoami when actorRoles is omitted (R2-S4-02)", async () => {
    queryTracker.calls = 0;
    queryTracker.principal = {
      actorId: SteeringAuthorId.make("dev-auto"),
      displayName: "Dev",
      globalOperator: false,
      rolesByProject: { [PROJECT_ID]: ["developer"] },
    };

    await using devScreen = await render(
      <FactoryESlot environmentId={ENV_ID} projectId={PROJECT_ID} />,
    );
    expect(devScreen.container.querySelector('[data-testid="factory-e-slot"]')).toBeNull();

    queryTracker.calls = 0;
    queryTracker.principal = {
      actorId: SteeringAuthorId.make("op-auto"),
      displayName: "Operator",
      globalOperator: false,
      rolesByProject: { [PROJECT_ID]: ["operator"] },
    };

    await using operatorScreen = await render(
      <FactoryESlot environmentId={ENV_ID} projectId={PROJECT_ID} />,
    );
    await expect.element(operatorScreen.getByTestId("factory-e-slot")).toBeVisible();
  });

  it("mounts OrgOperatorPanels and ConnectedCompatibilityMatrixPanel for operator and owner roles", async () => {
    const operatorRoles: ReadonlyArray<FactoryProjectRole> = ["operator", "owner"];

    for (const role of operatorRoles) {
      queryTracker.calls = 0;

      await using screen = await render(
        <FactoryESlot environmentId={ENV_ID} projectId={PROJECT_ID} actorRoles={[role]} />,
      );

      await expect.element(screen.getByTestId("factory-e-slot")).toBeVisible();
      await expect.element(screen.getByTestId("factory-org-operator-panels")).toBeVisible();
      await expect.element(screen.getByTestId("compatibility-matrix-panel")).toBeVisible();
      expect(queryTracker.calls).toBeGreaterThan(0);

      // Opening org controls unlocks policies, credentials vault, and budgets tabs for operator/owner.
      await userEvent.click(screen.getByTestId("factory-org-toggle-panels"));
      await expect.element(screen.getByTestId("org-tab-policies")).toBeVisible();
      await expect.element(screen.getByTestId("org-tab-credentials")).toBeVisible();
      await expect.element(screen.getByTestId("org-tab-budgets")).toBeVisible();
    }
  });
});
