import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { isOrgProjectOperator, OrgOperatorPanels } from "./OrgOperatorPanels";
import {
  factoryOrgEnvironment,
  revokeOrgCredential,
  rotateOrgCredential,
  setOrgBudgetCap,
  setOrgProjectPolicy,
} from "./orgRpc";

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

describe("OrgOperatorPanels (Wave 2 drop-in composite for FactoryESlot)", () => {
  it("hides admin-only Credential Vault tab for PM role while exposing project budgets & policies read-only", async () => {
    queryTracker.calls = 0;

    expect(isOrgProjectOperator(["pm"])).toBe(false);
    expect(isOrgProjectOperator(["operator"])).toBe(true);
    expect(isOrgProjectOperator(["owner"])).toBe(true);

    await using screen = await render(
      <OrgOperatorPanels
        environmentId={EnvironmentId.make("env:e-test")}
        projectId={ProjectId.make("project-alpha")}
        actorRoles={["pm"]}
        defaultOpen={true}
      />,
    );

    await expect.element(screen.getByTestId("factory-org-operator-panels")).toBeVisible();
    await expect.element(screen.getByTestId("org-budget-meters-panel")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="org-tab-credentials"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="org-budget-save-cap"]')).toBeNull();

    // Verify all 8 org RPC client wrappers are exported and callable.
    expect(typeof factoryOrgEnvironment.getRolePolicies).toBe("function");
    expect(typeof factoryOrgEnvironment.listCredentials).toBe("function");
    expect(typeof factoryOrgEnvironment.getBudgetUsage).toBe("function");
    expect(typeof factoryOrgEnvironment.listAttributableOutcomes).toBe("function");
    expect(typeof setOrgProjectPolicy).toBe("function");
    expect(typeof rotateOrgCredential).toBe("function");
    expect(typeof revokeOrgCredential).toBe("function");
    expect(typeof setOrgBudgetCap).toBe("function");
  });

  it("unlocks Role Policies, Credential Vault, and Budgets tabs for project operators", async () => {
    await using screen = await render(
      <OrgOperatorPanels
        environmentId={EnvironmentId.make("env:e-test")}
        projectId={ProjectId.make("project-alpha")}
        actorRoles={["operator"]}
        defaultOpen={false}
      />,
    );

    await userEvent.click(screen.getByTestId("factory-org-toggle-panels"));
    await expect.element(screen.getByTestId("org-role-policy-panel")).toBeVisible();

    await userEvent.click(screen.getByTestId("org-tab-credentials"));
    await expect.element(screen.getByTestId("org-credential-vault-drawer")).toBeVisible();

    await userEvent.click(screen.getByTestId("org-tab-budgets"));
    await expect.element(screen.getByTestId("org-budget-meters-panel")).toBeVisible();
    await expect.element(screen.getByTestId("org-budget-save-cap")).toBeVisible();
  });
});
