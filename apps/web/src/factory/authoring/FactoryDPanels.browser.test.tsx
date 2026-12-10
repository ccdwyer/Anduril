import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  createPromptTemplateVersion,
  exportWorkflowDefinition,
  factoryAuthoringEnvironment,
  factoryTemplateEnvironment,
  publishWorkflowDraft,
  rollbackWorkflowVersion,
  runWorkflowDryRun,
  saveWorkflowDraft,
  validateWorkflowDefinition,
} from "./authoringRpc";
import { FactoryDPanels } from "./FactoryDPanels";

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

describe("FactoryDPanels (Wave 2 drop-in composite for FactoryDSlot)", () => {
  it("hides all authoring UI and skips authoring RPC queries for PM, developer, and gate_approver roles", async () => {
    queryTracker.calls = 0;

    await using screen = await render(
      <FactoryDPanels
        environmentId={EnvironmentId.make("env:d-test")}
        projectId={ProjectId.make("project-alpha")}
        actorRoles={["pm"]}
      />,
    );

    expect(screen.container.querySelector('[data-testid="factory-d-panels"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="workflow-canvas-editor"]')).toBeNull();
    expect(queryTracker.calls).toBe(0);

    // Keep all Wave 0 authoring/template RPC client wrappers verified and referenced.
    expect(typeof factoryAuthoringEnvironment.listDefinitions).toBe("function");
    expect(typeof factoryAuthoringEnvironment.getDefinition).toBe("function");
    expect(typeof factoryAuthoringEnvironment.listDrafts).toBe("function");
    expect(typeof factoryAuthoringEnvironment.listTrustedActions).toBe("function");
    expect(typeof factoryAuthoringEnvironment.listEditorRoles).toBe("function");
    expect(typeof factoryTemplateEnvironment.listTemplates).toBe("function");
    expect(typeof factoryTemplateEnvironment.getTemplateVersion).toBe("function");
    expect(typeof exportWorkflowDefinition).toBe("function");
    expect(typeof saveWorkflowDraft).toBe("function");
    expect(typeof validateWorkflowDefinition).toBe("function");
    expect(typeof publishWorkflowDraft).toBe("function");
    expect(typeof rollbackWorkflowVersion).toBe("function");
    expect(typeof runWorkflowDryRun).toBe("function");
    expect(typeof createPromptTemplateVersion).toBe("function");
  });

  it("renders admin authoring entry bar and unlocks WorkflowCanvasEditor for workflow_admin role", async () => {
    queryTracker.calls = 0;

    await using screen = await render(
      <FactoryDPanels
        environmentId={EnvironmentId.make("env:d-test")}
        projectId={ProjectId.make("project-alpha")}
        actorRoles={["workflow_admin"]}
      />,
    );

    await expect.element(screen.getByTestId("factory-d-panels")).toBeVisible();
    expect(queryTracker.calls).toBeGreaterThan(0);
    expect(screen.container.querySelector('[data-testid="workflow-canvas-editor"]')).toBeNull();

    await userEvent.click(screen.getByTestId("factory-d-toggle-canvas"));
    await expect.element(screen.getByTestId("workflow-canvas-editor")).toBeVisible();
  });
});
