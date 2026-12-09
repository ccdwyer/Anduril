import { EnvironmentId, ProjectId, type FactoryProjectRole } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FactoryDSlot } from "./FactoryDSlot";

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

const ENV_ID = EnvironmentId.make("env:d-slot");
const PROJECT_ID = ProjectId.make("project-alpha");

describe("FactoryDSlot (Wave 2 integration)", () => {
  it("returns null with zero authoring RPC queries when actorRoles is omitted or non-admin", async () => {
    const nonAdminCases: ReadonlyArray<ReadonlyArray<FactoryProjectRole> | undefined> = [
      undefined,
      [],
      ["pm"],
      ["developer"],
      ["gate_approver"],
      ["pm", "gate_approver"],
    ];

    for (const actorRoles of nonAdminCases) {
      queryTracker.calls = 0;

      await using screen = await render(
        <FactoryDSlot
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          {...(actorRoles !== undefined ? { actorRoles } : {})}
        />,
      );

      expect(screen.container.querySelector('[data-testid="factory-d-panels"]')).toBeNull();
      expect(screen.container.querySelector('[data-testid="workflow-canvas-editor"]')).toBeNull();
      expect(queryTracker.calls).toBe(0);
    }
  });

  it("mounts FactoryDPanels and unlocks WorkflowCanvasEditor for workflow_admin, operator, and owner roles", async () => {
    const adminRoles: ReadonlyArray<FactoryProjectRole> = ["workflow_admin", "operator", "owner"];

    for (const role of adminRoles) {
      queryTracker.calls = 0;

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
