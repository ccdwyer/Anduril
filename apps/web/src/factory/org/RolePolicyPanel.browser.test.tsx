import {
  NonNegativeInt,
  ProjectId,
  SteeringAuthorId,
  type OrgProjectPolicyOverride,
  type OrgRolePolicyRule,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { RolePolicyPanel } from "./RolePolicyPanel";

const PROJECT_A = ProjectId.make("project-alpha");

const DEFAULTS: ReadonlyArray<OrgRolePolicyRule> = [
  {
    role: "pm",
    allowedActions: ["read_request", "steer", "approve", "read_artifact", "read_snapshot"],
    projectScoped: true,
  },
  {
    role: "developer",
    allowedActions: ["read_request", "read_artifact", "read_snapshot", "publish_preview"],
    projectScoped: true,
  },
  {
    role: "gate_approver",
    allowedActions: ["read_request", "approve", "read_artifact", "read_snapshot"],
    projectScoped: true,
  },
  {
    role: "workflow_admin",
    allowedActions: ["read_request", "author_workflow", "publish_workflow"],
    projectScoped: true,
  },
  {
    role: "operator",
    allowedActions: ["read_request", "manage_fleet", "author_workflow"],
    projectScoped: true,
  },
  {
    role: "owner",
    allowedActions: ["read_request", "steer", "approve", "remove_approval_gate"],
    projectScoped: true,
  },
];

describe("RolePolicyPanel (E-5)", () => {
  it("renders frozen 6 roles read-only for non-admins and highlights project overrides", async () => {
    const overrides: ReadonlyArray<OrgProjectPolicyOverride> = [
      {
        projectId: PROJECT_A,
        role: "developer",
        allowedActions: ["read_request", "steer"],
        updatedBy: SteeringAuthorId.make("owner-alpha"),
        updatedAtMs: NonNegativeInt.make(1000),
      },
    ];

    await using screen = await render(
      <RolePolicyPanel
        projectId={PROJECT_A}
        defaults={DEFAULTS}
        overrides={overrides}
        canManagePolicies={false}
      />,
    );

    await expect.element(screen.getByTestId("org-role-policy-panel")).toBeVisible();
    await expect.element(screen.getByTestId("org-role-override-badge-developer")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="org-role-save-override"]')).toBeNull();

    await userEvent.click(screen.getByTestId("org-role-tab-developer"));
    const steerBox = screen.getByTestId("org-role-checkbox-developer-steer");
    await expect.element(steerBox).toBeDisabled();
    await expect.element(steerBox).toBeChecked();
  });

  it("allows project operators/owners to toggle actions and save a project policy override", async () => {
    const onSetProjectPolicy = vi.fn().mockResolvedValue(undefined);

    await using screen = await render(
      <RolePolicyPanel
        projectId={PROJECT_A}
        defaults={DEFAULTS}
        overrides={[]}
        canManagePolicies={true}
        onSetProjectPolicy={onSetProjectPolicy}
      />,
    );

    await userEvent.click(screen.getByTestId("org-role-tab-developer"));
    await userEvent.click(screen.getByTestId("org-role-checkbox-developer-steer"));
    await userEvent.click(screen.getByTestId("org-role-save-override"));

    expect(onSetProjectPolicy).toHaveBeenCalledTimes(1);
    expect(onSetProjectPolicy).toHaveBeenCalledWith({
      projectId: PROJECT_A,
      role: "developer",
      allowedActions: [
        "read_request",
        "read_artifact",
        "read_snapshot",
        "publish_preview",
        "steer",
      ],
    });
    await expect.element(screen.getByTestId("org-role-status-message")).toBeVisible();
  });
});
