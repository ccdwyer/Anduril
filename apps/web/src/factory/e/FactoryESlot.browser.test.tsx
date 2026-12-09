import { EnvironmentId, ProjectId, type FactoryProjectRole } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FactoryESlot } from "./FactoryESlot";

const queryTracker = vi.hoisted(() => ({
  calls: 0,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => {
    queryTracker.calls += 1;
    return {
      data: null,
      failure: null,
      error: null,
      refresh: vi.fn(),
    };
  }) as never,
}));

const ENV_ID = EnvironmentId.make("env:e-slot");
const PROJECT_ID = ProjectId.make("project-alpha");

describe("FactoryESlot (Wave 2 integration)", () => {
  it("returns null with zero org/provider RPC queries when actorRoles is omitted or non-operator", async () => {
    const nonOperatorCases: ReadonlyArray<ReadonlyArray<FactoryProjectRole> | undefined> = [
      undefined,
      [],
      ["pm"],
      ["developer"],
      ["workflow_admin"],
      ["gate_approver"],
      ["pm", "developer", "workflow_admin"],
    ];

    for (const actorRoles of nonOperatorCases) {
      queryTracker.calls = 0;

      await using screen = await render(
        <FactoryESlot
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          {...(actorRoles !== undefined ? { actorRoles } : {})}
        />,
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
