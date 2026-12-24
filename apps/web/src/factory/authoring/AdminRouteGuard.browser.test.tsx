import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  AdminRouteGuard,
  canRemoveApprovalGates,
  isWorkflowAuthoringAdmin,
} from "./AdminRouteGuard";

describe("AdminRouteGuard (D-10 PM/Admin separation)", () => {
  it.each<[string, ReadonlyArray<FactoryProjectRole> | undefined]>([
    ["PM role", ["pm"]],
    ["developer role", ["developer"]],
    ["gate_approver role", ["gate_approver"]],
    ["combined non-admin roles", ["pm", "developer", "gate_approver"]],
    ["empty roles", []],
    ["undefined roles", undefined],
  ])("renders zero authoring UI for %s", async (_label, roles) => {
    expect(isWorkflowAuthoringAdmin(roles)).toBe(false);

    await using screen = await render(
      <AdminRouteGuard {...(roles !== undefined ? { actorRoles: roles } : {})}>
        <div data-testid="secret-canvas">Authoring Canvas</div>
      </AdminRouteGuard>,
    );

    expect(screen.container.querySelector('[data-testid="factory-admin-route-guard"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="secret-canvas"]')).toBeNull();
    expect(screen.container.textContent).toBe("");
  });

  it.each<[FactoryProjectRole, boolean]>([
    ["workflow_admin", false],
    ["operator", false],
    ["owner", true],
  ])(
    "unlocks authoring UI for %s and computes approval-gate removal permission accurately",
    async (role, expectedCanRemoveGate) => {
      expect(isWorkflowAuthoringAdmin([role])).toBe(true);
      expect(canRemoveApprovalGates([role])).toBe(expectedCanRemoveGate);

      await using screen = await render(
        <AdminRouteGuard actorRoles={[role]}>
          <div data-testid="secret-canvas">Authoring Canvas</div>
        </AdminRouteGuard>,
      );

      await expect.element(screen.getByTestId("factory-admin-route-guard")).toBeVisible();
      await expect
        .element(screen.getByTestId("secret-canvas"))
        .toHaveTextContent("Authoring Canvas");
    },
  );

  it("hides authoring UI when serverCanViewEditor is explicitly false even for cached admin roles", async () => {
    await using screen = await render(
      <AdminRouteGuard actorRoles={["workflow_admin"]} serverCanViewEditor={false}>
        <div data-testid="secret-canvas">Authoring Canvas</div>
      </AdminRouteGuard>,
    );

    expect(screen.container.querySelector('[data-testid="factory-admin-route-guard"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="secret-canvas"]')).toBeNull();
  });
});
