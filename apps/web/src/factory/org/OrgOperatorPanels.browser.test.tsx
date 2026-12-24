import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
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
  failed: false,
  failedPolicy: undefined as ReturnType<typeof factoryOrgEnvironment.getRolePolicies> | undefined,
  actor: "alice",
  owner: false,
  refresh: vi.fn(),
}));

const writable = Atom.make(true);
vi.spyOn(factoryOrgEnvironment.setProjectPolicy, "permissionAtom").mockReturnValue(writable);
const budgetWritable = Atom.make(true);
vi.spyOn(factoryOrgEnvironment.setBudgetCap, "permissionAtom").mockReturnValue(budgetWritable);

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => {
    queryTracker.calls += 1;
    return {
      data: queryTracker.owner
        ? {
            defaults: [
              "owner",
              "pm",
              "developer",
              "operator",
              "workflow_admin",
              "gate_approver",
            ].map((role) => ({ role, allowedActions: ["read_request"], projectScoped: true })),
            overrides: [],
            principal: {
              actorId: queryTracker.actor,
              rolesByProject: { "project-alpha": ["owner"] },
            },
            members: [],
          }
        : queryTracker.failed
          ? null
          : { projectBudget: null, requestBudget: null, outcomes: [] },
      failure: null,
      error:
        queryTracker.failed || (queryTracker.failedPolicy && queryTracker.failedPolicy === atom)
          ? "unavailable"
          : null,
      refresh: queryTracker.refresh,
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

  it("returns to Role Policies when a new team role removes the selected operator tab", async () => {
    const panel = (role: "owner" | "pm") => (
      <OrgOperatorPanels
        environmentId={EnvironmentId.make("env:e-test")}
        projectId={ProjectId.make("project-alpha")}
        actorRoles={[role]}
        defaultOpen
        defaultTab="policies"
      />
    );
    await using screen = await render(panel("owner"), { locale: "es" });
    expect(screen.getByTestId("org-tab-policies").element().textContent).toBe("Políticas de roles");
    await userEvent.click(screen.getByTestId("org-tab-credentials"));
    const policies = screen.getByTestId("org-tab-policies");
    const vault = screen.getByTestId("org-credential-vault-drawer");
    await expect.element(vault).toBeVisible();
    await screen.rerender(panel("pm"));
    expect(vault.query()).toBeNull();
    expect(screen.getByTestId("org-tab-credentials").query()).toBeNull();
    expect(policies.element().getAttribute("aria-selected")).toBe("true");
    await expect.element(screen.getByTestId("org-role-policy-panel")).toBeVisible();
    await screen.rerender(panel("owner"));
    expect(vault.query()).toBeNull();
    expect(policies.element().getAttribute("aria-selected")).toBe("true");
  });

  it.each([false, true])(
    "retries failed policy reads in place without using old permissions (cached %s)",
    async (cached) => {
      queryTracker.owner = cached;
      queryTracker.failed = true;
      queryTracker.refresh.mockClear();
      const panel = () => (
        <OrgOperatorPanels
          environmentId={EnvironmentId.make("env:e-test")}
          projectId={ProjectId.make("project-alpha")}
          actorRoles={["owner"]}
          defaultOpen
          defaultTab="policies"
        />
      );
      try {
        await using screen = await render(panel());
        expect(screen.getByTestId("org-role-policy-panel").query()).toBeNull();
        expect(screen.getByRole("alert").element().textContent).toContain("project roles");
        expect(screen.getByText("Invite a teammate").query()).toBeNull();
        await userEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(queryTracker.refresh).toHaveBeenCalledOnce();
        queryTracker.failed = false;
        queryTracker.owner = true;
        await screen.rerender(panel());
        await expect.element(screen.getByText("Invite a teammate")).toBeVisible();
        expect(screen.getByRole("alert").query()).toBeNull();
      } finally {
        queryTracker.owner = false;
        queryTracker.failed = false;
      }
    },
  );

  it("keeps access review available without offering invitations or policy edits on a read-only connection", async () => {
    queryTracker.owner = true;
    appAtomRegistry.set(writable, false);
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <OrgOperatorPanels
            environmentId={EnvironmentId.make("env:e-test")}
            projectId={ProjectId.make("project-alpha")}
            actorRoles={["owner"]}
            defaultOpen
            defaultTab="policies"
          />
        </AppAtomRegistryProvider>,
      );
      await expect.element(screen.getByTestId("org-role-checkbox-pm-read_request")).toBeDisabled();
      await expect.element(screen.getByTestId("org-role-checkbox-pm-read_request")).toBeChecked();
      expect(screen.getByText("Invite a teammate").query()).toBeNull();
      expect(screen.getByLabelText("Registered actor ID").query()).toBeNull();
      expect(screen.getByTestId("org-role-save-override").query()).toBeNull();
      await expect.element(screen.getByText(/read-only connection.*administrator/)).toBeVisible();
      await act(() => appAtomRegistry.set(writable, true));
      await expect.element(screen.getByText("Invite a teammate")).toBeVisible();
      await expect.element(screen.getByTestId("org-role-checkbox-pm-read_request")).toBeEnabled();
      expect(screen.getByText(/read-only connection/).query()).toBeNull();
    } finally {
      queryTracker.owner = false;
      appAtomRegistry.set(writable, true);
    }
  });

  it("keeps the owner's edits private through a policy refresh failure and resets on account change", async () => {
    const environmentId = EnvironmentId.make("env:e-test");
    const projectId = ProjectId.make("project-alpha");
    const panel = () => (
      <OrgOperatorPanels
        environmentId={environmentId}
        projectId={projectId}
        actorRoles={["owner"]}
        defaultOpen
        defaultTab="policies"
      />
    );
    queryTracker.owner = true;
    try {
      await using screen = await render(panel());
      await userEvent.click(screen.getByText("Invite a teammate"));
      const recipient = screen.getByLabelText("Invitation ID");
      await userEvent.fill(recipient, "a".repeat(64));
      const intake = screen.getByTestId("org-role-checkbox-pm-manage_intake");
      await userEvent.click(intake);
      await expect.element(intake).toBeChecked();
      const policies = factoryOrgEnvironment.getRolePolicies({
        environmentId,
        input: { projectId },
      });
      queryTracker.failedPolicy = policies;
      await screen.rerender(panel());
      await expect.element(screen.getByRole("alert")).toBeVisible();
      expect(screen.getByRole("button", { name: "Save project override" }).query()).toBeNull();
      expect(screen.getByRole("textbox", { name: "Invitation ID" }).query()).toBeNull();
      queryTracker.failedPolicy = undefined;
      await screen.rerender(panel());
      await expect.element(intake).toBeChecked();
      await expect.element(recipient).toHaveValue("a".repeat(64));
      queryTracker.failedPolicy = policies;
      await screen.rerender(panel());
      queryTracker.actor = "bob";
      await screen.rerender(panel());
      expect(screen.getByTestId("org-role-policy-panel").query()).toBeNull();
      queryTracker.failedPolicy = undefined;
      await screen.rerender(panel());
      await expect.element(intake).not.toBeChecked();
      await expect.element(recipient).toHaveValue("");
    } finally {
      queryTracker.owner = false;
      queryTracker.actor = "alice";
      queryTracker.failedPolicy = undefined;
    }
  });

  it("keeps usage visible when an operator loses permission to edit limits", async () => {
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <OrgOperatorPanels
            environmentId={EnvironmentId.make("env:e-test")}
            projectId={ProjectId.make("project-alpha")}
            actorRoles={["operator"]}
            defaultOpen
            defaultTab="budgets"
          />
        </AppAtomRegistryProvider>,
      );
      const save = screen.getByTestId("org-budget-save-cap");
      await expect.element(save).toBeVisible();
      await act(() => appAtomRegistry.set(budgetWritable, false));
      expect(save.query()).toBeNull();
      await expect.element(screen.getByTestId("org-budget-meters-panel")).toBeVisible();
      await expect.element(screen.getByText(/read-only connection.*administrator/)).toBeVisible();
      await act(() => appAtomRegistry.set(budgetWritable, true));
      await expect.element(save).toBeVisible();
      expect(screen.getByText(/read-only connection/).query()).toBeNull();
    } finally {
      appAtomRegistry.set(budgetWritable, true);
    }
  });

  it("does not offer to overwrite limits when the budget read fails", async () => {
    queryTracker.failed = true;
    try {
      await using screen = await render(
        <OrgOperatorPanels
          environmentId={EnvironmentId.make("env:test")}
          projectId={ProjectId.make("alpha")}
          actorRoles={["owner"]}
          defaultOpen
          defaultTab="budgets"
        />,
      );
      await expect.element(screen.getByRole("alert")).toBeVisible();
      expect(screen.container.querySelector('[data-testid="org-budget-save-cap"]')).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Refresh budgets and outcomes" }));
      expect(queryTracker.refresh).toHaveBeenCalled();
    } finally {
      queryTracker.failed = false;
    }
  });
});

it("opens the owner invitation control from the connected organization panel", async () => {
  queryTracker.owner = true;
  try {
    await using screen = await render(
      <OrgOperatorPanels
        environmentId={EnvironmentId.make("env:e-test")}
        projectId={ProjectId.make("project-alpha")}
        actorRoles={["owner"]}
        defaultOpen
        defaultTab="policies"
      />,
    );
    await userEvent.click(screen.getByText("Invite a teammate"));
    await expect.element(screen.getByLabelText("Invitation ID")).toBeVisible();
    await expect.element(screen.getByText("Create invitation")).toBeDisabled();
  } finally {
    queryTracker.owner = false;
  }
});
