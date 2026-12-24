import "../../index.css";
import { EnvironmentId, NonNegativeInt, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrgProjectPolicyOverride, OrgRolePolicyRule } from "@t3tools/contracts/factoryOrg";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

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

  it("allows owners to toggle actions and save a project policy override", async () => {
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
    expect(
      screen.container.querySelector('[data-testid="org-role-checkbox-developer-open_pr"]'),
    ).not.toBeNull();
    await userEvent.click(screen.getByTestId("org-role-checkbox-developer-open_pr"));
    await userEvent.click(screen.getByTestId("org-role-checkbox-developer-steer"));
    await userEvent.click(screen.getByTestId("org-role-save-override"));

    expect(onSetProjectPolicy).toHaveBeenCalledTimes(1);
    expect(onSetProjectPolicy).toHaveBeenCalledWith({
      projectId: PROJECT_A,
      role: "developer",
      expectedActions: ["read_request", "read_artifact", "read_snapshot", "publish_preview"],
      allowedActions: [
        "read_request",
        "read_artifact",
        "read_snapshot",
        "publish_preview",
        "open_pr",
        "steer",
      ],
    });
    expect(screen.getByRole("alert").element().textContent).toContain("Save unconfirmed");
    await expect.element(screen.getByTestId("org-role-checkbox-developer-steer")).toBeChecked();
    await expect
      .element(screen.getByTestId("org-role-checkbox-developer-remove_approval_gate"))
      .toBeDisabled();
    await screen.rerender(
      <RolePolicyPanel
        projectId={ProjectId.make("beta")}
        defaults={DEFAULTS}
        overrides={[]}
        canManagePolicies
        onSetProjectPolicy={onSetProjectPolicy}
      />,
    );
    await userEvent.click(screen.getByTestId("org-role-tab-developer"));
    await expect.element(screen.getByTestId("org-role-checkbox-developer-steer")).not.toBeChecked();
  });
});

const mocks = vi.hoisted(() => ({
  grant: vi.fn(),
  revoke: vi.fn(),
  refresh: vi.fn(),
  bob: { pm: true, submitWork: false, guest: true },
  alone: false,
}));
vi.mock(import("../fleet/fleetRpc"), async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    factoryRolesEnvironment: {
      whoami: () => "identity",
      listProjectMembers: () => "members",
      setProjectRole: { permissionAtom: () => allowed },
      revokeProjectRole: { permissionAtom: () => allowed },
    },
    setFactoryProjectRole: mocks.grant,
    revokeFactoryProjectRole: mocks.revoke,
  } as never;
});
vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: (key: string) => ({
        refresh: mocks.refresh,
        data:
          key === "identity"
            ? { principal: { actorId: "alice", rolesByProject: { "project-alpha": ["owner"] } } }
            : {
                members: [
                  {
                    actorId: "alice",
                    displayName: "alice",
                    projectId: "project-alpha",
                    roles: ["owner"],
                  },
                  {
                    actorId: "bob",
                    displayName: "Bob",
                    projectId: "project-alpha",
                    roles: mocks.bob.pm ? ["developer", "pm"] : ["developer"],
                    submitWork: mocks.bob.submitWork,
                    expiresAtMsByRole: mocks.bob.guest ? { pm: 1900000000000 } : undefined,
                  },
                  {
                    actorId: "dana",
                    displayName: "Dana",
                    projectId: "project-alpha",
                    roles: ["gate_approver"],
                  },
                  {
                    actorId: "eve",
                    displayName: "Other project",
                    projectId: "beta",
                    roles: ["owner"],
                  },
                ].filter((member) => !mocks.alone || member.actorId === "alice"),
              },
      }),
    }) as never,
);

it("protects the project’s sole owner and previews retained access when revoking one role", async () => {
  mocks.revoke.mockResolvedValue({
    _tag: "Success",
    value: { revoked: true, remainingRoles: ["developer"] },
  });
  const environmentId = EnvironmentId.make("test");
  await using screen = await render(
    <RolePolicyPanel
      environmentId={environmentId}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[]}
      canManagePolicies
      onSetProjectPolicy={vi.fn()}
    />,
  );
  expect(screen.container.textContent).not.toContain("Other project");
  const owner = screen.getByRole("button", { name: "Review alice" }).element()
    .parentElement?.parentElement;
  expect(owner?.textContent).toContain("Project owner");
  expect(owner?.textContent?.split("alice")).toHaveLength(2);
  const expiry = "pm · Access ends " + new Date(1900000000000).toLocaleString();
  expect(screen.getByText(expiry + ".", { exact: true }).query()).not.toBeNull();
  expect(screen.container.textContent).not.toContain("developer · Access ends");
  await userEvent.click(screen.getByTestId("org-role-tab-owner"));
  await userEvent.click(screen.getByRole("button", { name: "Review alice" }));
  expect(screen.getByRole("alert").element().textContent).toContain("Assign another owner");
  await userEvent.click(screen.getByTestId("org-role-tab-pm"));
  await userEvent.click(screen.getByRole("button", { name: "Review bob" }));
  expect(
    screen.getByRole("button", { name: "Revoke pm" }).element().parentElement?.textContent,
  ).toContain(expiry);
  expect(screen.getByText(/After change/).element().textContent).toContain("Publish previews");
  expect(screen.getByText(/After change/).element().textContent).not.toContain("Steer work");
  await userEvent.click(screen.getByRole("button", { name: "Revoke pm" }));
  expect(mocks.revoke).toHaveBeenCalledWith(expect.anything(), environmentId, {
    projectId: PROJECT_A,
    actorId: "bob",
    role: "pm",
    expectedRoles: ["developer", "pm"],
    expectedExpiresAtMs: 1900000000000,
  });
  expect(screen.getByRole("status").element().textContent).toBe(
    "Role removed. Remaining project roles for Bob include developer.",
  );
});

it("names the member, not their actor or project ID, when a grant is confirmed", async () => {
  mocks.grant.mockResolvedValueOnce({
    _tag: "Success",
    value: {
      member: { actorId: "dana", projectId: PROJECT_A, roles: ["gate_approver", "developer"] },
    },
  });
  await using screen = await render(
    <RolePolicyPanel
      environmentId={EnvironmentId.make("test")}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[]}
      canManagePolicies
    />,
  );
  await userEvent.click(screen.getByTestId("org-role-tab-developer"));
  await userEvent.click(screen.getByRole("button", { name: "Review dana" }));
  const heading = screen
    .getByRole("button", { name: "Grant developer" })
    .element()
    .closest("[tabindex='-1']")!.firstElementChild!;
  expect(heading.querySelector("strong")?.textContent).toBe("Dana");
  expect(heading.textContent).not.toContain(PROJECT_A);
  await userEvent.click(screen.getByRole("button", { name: "Grant developer" }));
  expect(screen.getByRole("status").element().textContent).toBe("Granted developer to Dana.");
});

it.each([true, false])(
  "updates owner guidance when a newer policy arrives after save (confirmed %s)",
  async (confirmed) => {
    const receipt: OrgProjectPolicyOverride = {
      projectId: PROJECT_A,
      role: "pm",
      allowedActions: ["read_request", "steer", "read_artifact", "read_snapshot"],
      updatedBy: SteeringAuthorId.make("alice"),
      updatedAtMs: NonNegativeInt.make(1),
    };
    const save = vi.fn().mockResolvedValue(confirmed ? receipt : undefined);
    const panel = (overrides: readonly OrgProjectPolicyOverride[]) => (
      <RolePolicyPanel
        projectId={PROJECT_A}
        defaults={DEFAULTS}
        overrides={overrides}
        canManagePolicies
        onSetProjectPolicy={save}
      />
    );
    await using screen = await render(panel([]));
    await userEvent.click(screen.getByTestId("org-role-checkbox-pm-approve"));
    await userEvent.click(screen.getByTestId("org-role-save-override"));
    const status = screen.getByTestId("org-role-status-message");
    await expect.element(status).toBeVisible();
    await screen.rerender(
      panel([
        {
          ...receipt,
          updatedBy: SteeringAuthorId.make("bob"),
          updatedAtMs: NonNegativeInt.make(2),
          allowedActions: ["read_request", "approve"],
        },
      ]),
    );
    expect(status.query()).toBeNull();
    if (!confirmed) {
      expect(screen.getByRole("alert").element().textContent).toContain("Discard this draft");
      await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    }
    await expect.element(screen.getByTestId("org-role-checkbox-pm-approve")).toBeChecked();
    await expect.element(screen.getByTestId("org-role-checkbox-pm-steer")).not.toBeChecked();
    expect(screen.getByRole("alert").query()).toBeNull();
    expect(save).toHaveBeenCalledOnce();
  },
);

it.each(["default", "earlier", "same time"])(
  "uses the server's %s policy after a saved restriction has been read back",
  async (source) => {
    const receipt: OrgProjectPolicyOverride = {
      projectId: PROJECT_A,
      role: "pm",
      allowedActions: ["read_request", "steer", "read_artifact", "read_snapshot"],
      updatedBy: SteeringAuthorId.make("alice"),
      updatedAtMs: NonNegativeInt.make(2),
    };
    const save = vi.fn().mockResolvedValue(receipt);
    const panel = (overrides: readonly OrgProjectPolicyOverride[]) => (
      <RolePolicyPanel
        projectId={PROJECT_A}
        defaults={DEFAULTS}
        overrides={overrides}
        canManagePolicies
        onSetProjectPolicy={save}
      />
    );
    await using screen = await render(panel([]));
    const approve = screen.getByTestId("org-role-checkbox-pm-approve");
    await userEvent.click(approve);
    await userEvent.click(screen.getByTestId("org-role-save-override"));
    await screen.rerender(panel([{ ...receipt }]));
    const status = screen.getByTestId("org-role-status-message");
    expect(status.query()).not.toBeNull();
    expect(approve.element()).not.toBeChecked();
    const restored: OrgProjectPolicyOverride = {
      ...receipt,
      updatedAtMs: NonNegativeInt.make(source === "earlier" ? 1 : 2),
      allowedActions: ["read_request", "approve"],
    };
    await screen.rerender(panel(source === "default" ? [] : [restored]));
    expect(approve.element()).toBeChecked();
    expect(status.query()).toBeNull();
    expect(save).toHaveBeenCalledOnce();
  },
);

it("keeps the confirmed policy restriction visible before the policy query refreshes", async () => {
  const onSetProjectPolicy = vi.fn().mockResolvedValue({
    projectId: PROJECT_A,
    role: "pm",
    allowedActions: ["read_request", "steer", "read_artifact", "read_snapshot"],
    updatedBy: "alice",
    updatedAtMs: 1,
  });
  await using screen = await render(
    <RolePolicyPanel
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[]}
      canManagePolicies
      onSetProjectPolicy={onSetProjectPolicy}
    />,
  );
  await userEvent.click(screen.getByTestId("org-role-checkbox-pm-approve"));
  await userEvent.click(screen.getByTestId("org-role-save-override"));
  await expect.element(screen.getByTestId("org-role-checkbox-pm-approve")).not.toBeChecked();
  await expect.element(screen.getByTestId("org-role-save-override")).toBeDisabled();
});

it("leads an owner assignment to the owner role without changing access", async () => {
  mocks.grant.mockClear();
  await using screen = await render(
    <div style={{ height: 270, overflow: "auto" }}>
      <div style={{ height: 500 }} />
      <RolePolicyPanel
        environmentId={EnvironmentId.make("test")}
        projectId={PROJECT_A}
        defaults={DEFAULTS}
        overrides={[]}
        canManagePolicies
      />
    </div>,
    { router: "/#factory-owner-role" },
  );
  const owner = screen.getByTestId("org-role-tab-owner").element();
  expect(owner.id).toBe("factory-owner-role");
  expect(document.activeElement).toBe(owner);
  expect(owner).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(owner);
  await userEvent.click(screen.getByRole("button", { name: "Review dana" }));
  await expect.element(screen.getByRole("button", { name: "Grant owner" })).toBeEnabled();
  expect(mocks.grant).not.toHaveBeenCalled();
});

it("opens the request permission choices in view on a narrow Team screen", async () => {
  await using screen = await render(
    <div className="h-72 w-80 overflow-auto" data-testid="team-scroll">
      <div className="h-80" />
      <RolePolicyPanel
        environmentId={EnvironmentId.make("test")}
        projectId={PROJECT_A}
        defaults={DEFAULTS}
        overrides={[]}
        canManagePolicies={false}
      />
    </div>,
    { router: "/#factory-request-permissions" },
  );
  const panel = screen.getByTestId("team-scroll").element().getBoundingClientRect();
  for (const permission of ["read_request", "steer", "approve"]) {
    const checkbox = screen.getByTestId(`org-role-checkbox-pm-${permission}`);
    const box = checkbox.element().getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(panel.top);
    expect(box.bottom).toBeLessThanOrEqual(panel.bottom);
    await expect.element(checkbox).toBeDisabled();
  }
});

it.each([true, false])(
  "grants a known member PM and submission access=%s together",
  async (submitWork) => {
    mocks.grant.mockClear().mockResolvedValueOnce({
      _tag: "Success",
      value: {
        member: {
          actorId: "dana",
          projectId: PROJECT_A,
          roles: ["pm", "gate_approver"],
          submitWork,
        },
      },
    });
    const environmentId = EnvironmentId.make("test");
    const policy = vi.fn();
    const onMembersChange = vi.fn();
    await using screen = await render(
      <div className="h-72 overflow-auto" data-testid="team-scroll">
        <RolePolicyPanel
          environmentId={environmentId}
          projectId={PROJECT_A}
          defaults={DEFAULTS}
          overrides={[]}
          canManagePolicies
          onSetProjectPolicy={policy}
          onMembersChange={onMembersChange}
        />
      </div>,
      { router: "/#factory-submit-access" },
    );
    expect(screen.container.querySelector("#factory-submit-access")?.textContent).toContain("Dana");
    let actions = 0;
    const click = async (target: ReturnType<typeof screen.getByRole>) => {
      await userEvent.click(target);
      actions++;
    };
    await click(screen.getByRole("button", { name: "Review dana" }));
    const submit = screen.getByRole("checkbox", { name: "Can submit work to this project" });
    expect(submit.query()).not.toBeNull();
    await expect.element(submit).toBeChecked();
    const panel = screen.getByTestId("team-scroll").element().getBoundingClientRect();
    const grant = screen.getByRole("button", { name: "Grant pm" });
    expect(submit.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(panel.top);
    expect(grant.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(panel.bottom);
    if (!submitWork) await click(submit);
    expect(
      screen
        .getByText(/After change/)
        .element()
        .textContent?.includes("Can submit work to this project"),
    ).toBe(submitWork);
    expect(mocks.grant).not.toHaveBeenCalled();
    await click(screen.getByRole("button", { name: "Grant pm" }));
    expect(actions).toBe(submitWork ? 2 : 3);
    expect(mocks.grant).toHaveBeenCalledExactlyOnceWith(expect.anything(), environmentId, {
      projectId: PROJECT_A,
      actorId: "dana",
      role: "pm",
      submitWork,
      expectedSubmitWork: null,
    });
    expect(policy).not.toHaveBeenCalled();
    expect(onMembersChange).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByRole("textbox")).toHaveValue("");
  },
);

it("uses the same Spanish permissions in the policy editor and the invitation", async () => {
  await using screen = await render(
    <RolePolicyPanel
      environmentId={EnvironmentId.make("test")}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[]}
      canManagePolicies
      onSetProjectPolicy={vi.fn()}
    />,
    { locale: "es" },
  );
  await userEvent.click(screen.getByText("Invitar a un compañero"));
  const invite = screen.getByText("Invitar a un compañero").element().closest("details")!;
  expect(invite.textContent).toContain("Publicar vistas previas");
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Rol del proyecto" }), "pm");
  expect(invite.textContent).toContain("Aprobar decisiones");
  expect(invite.textContent).not.toContain("Publicar vistas previas");
  expect(screen.getByRole("checkbox", { name: "Aprobar decisiones" }).query()).not.toBeNull();
  expect(screen.getByText("Acceso al proyecto").query()).not.toBeNull();
  expect(screen.getByText("Guardar cambios del proyecto").query()).not.toBeNull();
  await userEvent.click(screen.getByTestId("org-role-checkbox-pm-steer"));
  expect(screen.getByText("Descartar").query()).not.toBeNull();
  expect(screen.getByText("Crear invitación").element()).toBeDisabled();
  await userEvent.click(screen.getByText("Descartar"));
  const review = screen.getByRole("button", { name: "Revisar dana" });
  expect(review.query()).not.toBeNull();
  await userEvent.click(review);
  expect(screen.container.textContent).toContain("Permisos actuales del proyecto");
  expect(screen.container.textContent).toContain("Después del cambio");
  const grant = screen.getByRole("button", { name: "Asignar pm" });
  expect(grant.query()).not.toBeNull();
  mocks.grant.mockClear().mockResolvedValueOnce({
    _tag: "Success",
    value: {
      member: {
        actorId: "dana",
        projectId: PROJECT_A,
        roles: ["pm", "gate_approver"],
        submitWork: true,
      },
    },
  });
  await userEvent.click(grant);
  await expect.element(screen.getByText("Se asignó pm a Dana.")).toBeVisible();
  expect(mocks.grant).toHaveBeenCalledOnce();
});

it("warns before inviting a PM whose role allows submission even with the grant off", async () => {
  await using screen = await render(
    <RolePolicyPanel
      environmentId={EnvironmentId.make("test")}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[
        {
          projectId: PROJECT_A,
          role: "pm",
          allowedActions: ["read_request", "manage_intake"],
          updatedBy: SteeringAuthorId.make("alice"),
          updatedAtMs: NonNegativeInt.make(1000),
        },
      ]}
      canManagePolicies
    />,
  );
  await userEvent.click(screen.getByText("Invite a teammate"));
  const role = screen.getByRole("combobox", { name: "Project role" });
  const warning = screen.getByText(/The PM role includes Manage intake/);
  const form = role.element().closest("details")!;
  expect(form.textContent).toContain("Publish previews");
  expect(form.textContent).not.toContain("Manage intake");
  expect(warning.query()).toBeNull();
  await userEvent.selectOptions(role, "pm");
  expect(form.textContent).toContain("Read requests, Manage intake");
  expect(form.textContent).not.toContain("Publish previews");
  expect(screen.getByText(/Read requests, Manage intake/).element().textContent).not.toContain(
    "Approve decisions",
  );
  await userEvent.click(screen.getByRole("checkbox", { name: "Can submit work to this project" }));
  expect(warning.query()?.textContent).toContain("clearing this checkbox");
  expect(form.querySelector('[role="alert"]')?.textContent).toContain(
    "To start a request, this PM also needs Steer work, Approve decisions. Check Role Policies.",
  );
  await userEvent.selectOptions(role, "developer");
  expect(warning.query()).toBeNull();
  expect(form.textContent).toContain("Publish previews");
});

it.each([true, false])(
  "shows individual submission in the member review (admin %s)",
  async (admin) => {
    mocks.bob.submitWork = true;
    try {
      await using screen = await render(
        <RolePolicyPanel
          environmentId={EnvironmentId.make("test")}
          projectId={PROJECT_A}
          defaults={DEFAULTS}
          overrides={[]}
          canManagePolicies={admin}
          onSetProjectPolicy={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: "Review bob" }));
      const label = "Can submit work to this project";
      const current = screen.getByText(/Current project permissions/);
      expect(current.element().textContent).toContain(label);
      expect(current.element().textContent).not.toContain("Manage intake");
      const after = screen.getByText(/After change/);
      if (!admin) {
        expect(after.query()).toBeNull();
        expect(screen.getByRole("checkbox", { name: label }).query()).toBeNull();
        return;
      }
      expect(after.element().textContent).not.toContain(label);
      await userEvent.click(screen.getByTestId("org-role-tab-developer"));
      expect(after.element().textContent).toContain(label);
    } finally {
      mocks.bob.submitWork = false;
    }
  },
);

it("checks the member’s other roles before warning about missing request permissions", async () => {
  await using screen = await render(
    <RolePolicyPanel
      environmentId={EnvironmentId.make("test")}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[
        {
          projectId: PROJECT_A,
          role: "pm",
          allowedActions: ["read_request"],
          updatedBy: SteeringAuthorId.make("alice"),
          updatedAtMs: NonNegativeInt.make(1000),
        },
      ]}
      canManagePolicies
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Review dana" }));
  const warning = screen.getByText(/To start a request, this PM also needs/);
  expect(warning.query()?.textContent).toBe(
    "To start a request, this PM also needs Steer work. Check Role Policies.",
  );
  await userEvent.click(screen.getByRole("checkbox", { name: "Can submit work to this project" }));
  expect(warning.query()).toBeNull();
});

it("explains when a PM submission grant still needs request access", async () => {
  const policy = vi.fn();
  await using screen = await render(
    <RolePolicyPanel
      environmentId={EnvironmentId.make("test")}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[
        {
          projectId: PROJECT_A,
          role: "pm",
          allowedActions: ["approve"],
          updatedBy: SteeringAuthorId.make("alice"),
          updatedAtMs: NonNegativeInt.make(1000),
        },
      ]}
      canManagePolicies
      onSetProjectPolicy={policy}
    />,
  );
  const warning = screen.getByText(/This PM role lacks Read requests/);
  await userEvent.fill(screen.getByRole("textbox", { name: "Registered actor ID" }), "new-pm");
  await expect.element(warning).toBeVisible();
  expect(screen.getByText(/After change/).element().textContent).not.toContain(
    "Can submit work to this project",
  );
  await userEvent.click(screen.getByRole("checkbox", { name: "Can submit work to this project" }));
  expect(warning.query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Review dana" }));
  expect(warning.query()).toBeNull();
  await userEvent.click(screen.getByText("Invite a teammate"));
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Project role" }), "pm");
  await expect.element(warning).toBeVisible();
  expect(policy).not.toHaveBeenCalled();
});

it("requires a fresh review when removing a role would now remove all project access", async () => {
  const panel = () => (
    <RolePolicyPanel
      environmentId={EnvironmentId.make("test")}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[]}
      canManagePolicies
      onSetProjectPolicy={vi.fn()}
    />
  );
  mocks.revoke.mockClear();
  await using screen = await render(panel());
  await userEvent.click(screen.getByTestId("org-role-tab-developer"));
  await userEvent.click(screen.getByRole("button", { name: "Review bob" }));
  const revoke = screen.getByRole("button", { name: "Revoke developer" });
  expect(screen.getByText(/After change/).element().textContent).toContain("Steer work");
  await screen.rerender(panel());
  expect(revoke.element()).toBeEnabled();
  try {
    mocks.bob = { pm: false, submitWork: false, guest: false };
    await screen.rerender(panel());
    expect(revoke.query()).toBeNull();
    expect(screen.container.textContent).toContain("Membership changed");
    await userEvent.click(screen.getByRole("button", { name: "Review bob" }));
    expect(screen.getByText(/After change/).element().textContent).toContain("None");
    expect(revoke.element()).toBeEnabled();
    expect(mocks.revoke).not.toHaveBeenCalled();
  } finally {
    mocks.bob = { pm: true, submitWork: false, guest: true };
  }
});

it.each(["pm removed", "access granted", "role made permanent"])(
  "does not turn an unsaved access edit into another role action after a refresh (%s)",
  async (change) => {
    mocks.grant.mockClear();
    mocks.revoke.mockClear();
    const panel = () => (
      <RolePolicyPanel
        environmentId={EnvironmentId.make("test")}
        projectId={PROJECT_A}
        defaults={DEFAULTS}
        overrides={[]}
        canManagePolicies
        onSetProjectPolicy={vi.fn()}
      />
    );
    await using screen = await render(panel());
    await userEvent.click(screen.getByRole("button", { name: "Review bob" }));
    const checkbox = screen.getByRole("checkbox", { name: "Can submit work to this project" });
    await userEvent.click(checkbox);
    expect(screen.getByRole("button", { name: "Save submission access" }).query()).not.toBeNull();
    try {
      mocks.bob = {
        pm: change !== "pm removed",
        submitWork: change === "access granted",
        guest: change === "access granted",
      };
      await screen.rerender(panel());
      expect(screen.getByRole("button", { name: /^(Grant|Revoke) pm$/ }).query()).toBeNull();
      expect(screen.getByRole("button", { name: "Save submission access" }).query()).toBeNull();
      expect(screen.container.textContent).toContain("Membership changed");
      await userEvent.click(screen.getByRole("button", { name: "Review bob" }));
      expect(checkbox.element().matches(":checked")).toBe(change !== "role made permanent");
      expect(mocks.grant).not.toHaveBeenCalled();
      expect(mocks.revoke).not.toHaveBeenCalled();
    } finally {
      mocks.bob = { pm: true, submitWork: false, guest: true };
    }
  },
);

it("keeps existing PM submission access off until confirmed without revoking the role", async () => {
  mocks.grant.mockClear().mockResolvedValueOnce({
    _tag: "Success",
    value: {
      member: {
        actorId: "bob",
        projectId: PROJECT_A,
        roles: ["pm", "developer"],
        submitWork: true,
      },
    },
  });
  const environmentId = EnvironmentId.make("test");
  await using screen = await render(
    <RolePolicyPanel
      environmentId={environmentId}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[]}
      canManagePolicies
      onSetProjectPolicy={vi.fn()}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Review bob" }));
  const submit = screen.getByRole("checkbox", { name: "Can submit work to this project" });
  expect(submit.query()).not.toBeNull();
  await expect.element(submit).not.toBeChecked();
  await userEvent.click(submit);
  expect(screen.getByText(/After change/).query()).toBeNull();
  expect(screen.container.textContent).toContain("The PM role stays assigned");
  expect(screen.getByRole("button", { name: "Revoke pm" }).query()).toBeNull();
  expect(mocks.grant).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Save submission access" }));
  expect(mocks.grant).toHaveBeenCalledExactlyOnceWith(expect.anything(), environmentId, {
    projectId: PROJECT_A,
    actorId: "bob",
    role: "pm",
    submitWork: true,
    expectedSubmitWork: false,
    expectedExpiresAtMs: 1900000000000,
  });
  expect(screen.getByRole("status").element().textContent).toContain("Submission access saved");
  expect(screen.getByRole("status").element().textContent).not.toContain("Granted pm");
});

it.each([true, false])(
  "makes a reviewed temporary role permanent without touching submission access (confirmed: %s)",
  async (confirmed) => {
    mocks.grant.mockClear().mockResolvedValueOnce({
      _tag: "Success",
      value: {
        member: {
          actorId: "bob",
          projectId: PROJECT_A,
          roles: ["developer", "pm"],
          ...(confirmed ? {} : { expiresAtMsByRole: { pm: 1900000000000 } }),
        },
      },
    });
    const environmentId = EnvironmentId.make("test");
    await using screen = await render(
      <RolePolicyPanel
        environmentId={environmentId}
        projectId={PROJECT_A}
        defaults={DEFAULTS}
        overrides={[]}
        canManagePolicies
        onSetProjectPolicy={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Review bob" }));
    await userEvent.click(screen.getByRole("button", { name: "Make pm permanent" }));
    expect(mocks.grant).toHaveBeenCalledExactlyOnceWith(expect.anything(), environmentId, {
      projectId: PROJECT_A,
      actorId: "bob",
      role: "pm",
      permanent: true,
      expectedExpiresAtMs: 1900000000000,
    });
    expect(mocks.revoke).not.toHaveBeenCalled();
    expect(screen.getByRole("status").element().textContent).toBe(
      confirmed
        ? "Bob keeps pm with no end date."
        : "Change unconfirmed. Refresh members before retrying.",
    );
  },
);

it("reports the actual end time when an invitation was accepted before a direct grant", async () => {
  mocks.grant.mockResolvedValueOnce({
    _tag: "Success",
    value: {
      member: {
        actorId: "carol",
        projectId: PROJECT_A,
        roles: ["developer"],
        expiresAtMsByRole: { developer: 1900000000000 },
      },
    },
  });
  await using screen = await render(
    <RolePolicyPanel
      environmentId={EnvironmentId.make("test")}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[]}
      canManagePolicies
    />,
  );
  await userEvent.click(screen.getByTestId("org-role-tab-developer"));
  await userEvent.fill(screen.getByRole("textbox"), "carol");
  await userEvent.click(screen.getByRole("button", { name: "Grant developer" }));
  const receipt = screen.getByRole("status").element().textContent;
  expect(receipt).toContain("carol");
  expect(receipt).toContain("developer · Access ends " + new Date(1900000000000).toLocaleString());
  expect(receipt).not.toContain("Granted developer");
});

it("requires an explicit project grant and keeps the target after an unconfirmed response", async () => {
  const environmentId = EnvironmentId.make("test");
  mocks.grant.mockResolvedValueOnce({ _tag: "Failure" }).mockResolvedValueOnce({
    _tag: "Success",
    value: { member: { actorId: "carol", projectId: PROJECT_A, roles: ["developer"] } },
  });
  await using screen = await render(
    <RolePolicyPanel
      environmentId={environmentId}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[]}
      canManagePolicies
      onSetProjectPolicy={vi.fn()}
    />,
  );
  await userEvent.click(screen.getByTestId("org-role-tab-developer"));
  const input = screen.getByRole("textbox");
  await userEvent.fill(input, "carol");
  const grant = screen.getByRole("button", { name: "Grant developer" });
  await userEvent.click(grant);
  await expect.element(input).toHaveValue("carol");
  expect(screen.getByRole("status").element().textContent).toContain("Grant unconfirmed");
  await userEvent.click(grant);
  await expect.element(input).toHaveValue("");
  expect(mocks.grant).toHaveBeenCalledWith(expect.anything(), environmentId, {
    projectId: PROJECT_A,
    actorId: "carol",
    role: "developer",
  });
});

it("puts the owner's invitation form above the role editor so it is seen without scrolling", async () => {
  await using screen = await render(
    <RolePolicyPanel
      environmentId={EnvironmentId.make("test")}
      projectId={PROJECT_A}
      defaults={DEFAULTS}
      overrides={[]}
      canManagePolicies
      onSetProjectPolicy={vi.fn()}
    />,
  );
  const invite = screen.getByText("Invite a teammate").element();
  const roles = screen.getByRole("group", { name: "Project roles" }).element();
  expect(invite.compareDocumentPosition(roles) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each([true, false])(
  "opens the invitation form for an owner who is the project's only member (%s)",
  async (alone) => {
    mocks.alone = alone;
    try {
      await using screen = await render(
        <RolePolicyPanel
          environmentId={EnvironmentId.make("test")}
          projectId={PROJECT_A}
          defaults={DEFAULTS}
          overrides={[]}
          canManagePolicies
          onSetProjectPolicy={vi.fn()}
        />,
      );
      const invite = screen.getByText("Invite a teammate").element().closest("details")!;
      await vi.waitFor(() => expect(invite.open).toBe(alone));
      if (alone)
        await expect
          .element(screen.getByRole("combobox", { name: "Project role" }))
          .toHaveValue("developer");
    } finally {
      mocks.alone = false;
    }
  },
);

const ownerPanel = () => (
  <RolePolicyPanel
    environmentId={EnvironmentId.make("test")}
    projectId={PROJECT_A}
    defaults={DEFAULTS}
    overrides={[]}
    canManagePolicies
    onSetProjectPolicy={vi.fn()}
  />
);

it("removes a member from the project in two actions after naming them and their roles", async () => {
  mocks.revoke.mockClear().mockResolvedValueOnce({
    _tag: "Success",
    value: { revoked: true, remainingRoles: [] },
  });
  await using screen = await render(ownerPanel());
  expect(screen.getByRole("button", { name: "Remove alice from project" }).query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Remove Bob from project" }));
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog.getByText("Remove Bob from this project?")).toBeVisible();
  expect(dialog.element().textContent).toContain("developer");
  expect(dialog.element().textContent).toContain(
    "pm · Access ends " + new Date(1900000000000).toLocaleString(),
  );
  await userEvent.click(dialog.getByRole("button", { name: "Remove from project" }));
  expect(mocks.revoke).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    EnvironmentId.make("test"),
    { projectId: PROJECT_A, actorId: "bob", expectedRoles: ["developer", "pm"] },
  );
  expect(screen.getByRole("status").element().textContent).toBe(
    "Bob was removed from the project.",
  );
});

it("changes a member's role in three actions with one server call", async () => {
  mocks.grant.mockClear().mockResolvedValueOnce({
    _tag: "Success",
    value: { member: { actorId: "dana", projectId: PROJECT_A, roles: ["developer"] } },
  });
  mocks.revoke.mockClear();
  await using screen = await render(ownerPanel());
  await userEvent.click(screen.getByRole("button", { name: "Change role for Dana" }));
  const dialog = page.getByRole("alertdialog");
  await userEvent.click(dialog.getByRole("radio", { name: "developer" }));
  await userEvent.click(dialog.getByRole("button", { name: "Change role" }));
  expect(mocks.grant).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    EnvironmentId.make("test"),
    {
      projectId: PROJECT_A,
      actorId: "dana",
      role: "developer",
      replaceRoles: true,
      expectedRoles: ["gate_approver"],
    },
  );
  expect(mocks.revoke).not.toHaveBeenCalled();
  expect(screen.getByRole("status").element().textContent).toBe("Dana is now developer.");
});

it("offers the member's own roles when the selected role tab is not one of them", async () => {
  await using screen = await render(ownerPanel());
  await userEvent.click(screen.getByRole("button", { name: "Review dana" }));
  expect(screen.container.textContent).toContain("Dana doesn't have pm.");
  await userEvent.click(screen.getByRole("button", { name: "Manage gate_approver" }));
  await expect.element(screen.getByRole("button", { name: "Revoke gate_approver" })).toBeVisible();
});

it("counts members on the role tabs and says why member actions wait for a policy draft", async () => {
  await using screen = await render(ownerPanel());
  expect(screen.getByTestId("org-role-tab-developer").element().textContent).toBe("developer1");
  expect(screen.getByLabelText("Members: 1", { exact: true }).elements()).toHaveLength(4);
  await userEvent.click(screen.getByTestId("org-role-checkbox-pm-steer"));
  await expect
    .element(screen.getByText("Save or discard the permission change above to manage members."))
    .toBeVisible();
});

it("leaves the roster to the Team list and reviews the member Team asks for", async () => {
  const props = {
    environmentId: EnvironmentId.make("test"),
    projectId: PROJECT_A,
    defaults: DEFAULTS,
    overrides: [],
    canManagePolicies: true,
    onSetProjectPolicy: vi.fn(),
    showRoster: false,
  } as const;
  await using screen = await render(<RolePolicyPanel {...props} />);
  expect(screen.getByRole("button", { name: "Review dana" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Remove Bob from project" }).query()).toBeNull();
  expect(screen.container.textContent).not.toContain("Project members");
  await expect.element(screen.getByRole("textbox", { name: "Registered actor ID" })).toBeVisible();
  await screen.rerender(<RolePolicyPanel {...props} reviewRequest={{ actorId: "dana", seq: 1 }} />);
  await expect.element(screen.getByRole("button", { name: "Manage gate_approver" })).toBeVisible();
  expect(screen.container.textContent).toContain("Dana doesn't have pm.");
});
