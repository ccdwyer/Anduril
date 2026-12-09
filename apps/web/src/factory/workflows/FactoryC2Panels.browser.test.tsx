import { EnvironmentId, FactoryRequestId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  factoryIntakeEnvironment,
  submitManualPmPush,
  triggerIntakePollNow,
} from "../intake/intakeRpc";
import { FactoryC2Panels } from "./FactoryC2Panels";
import { cancelWorkflowNode, factoryWorkflowCompEnvironment } from "./workflowRpc";

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: null,
    failure: null,
    error: null,
    refresh: vi.fn(),
  })) as never,
}));

describe("FactoryC2Panels (Wave 2 drop-in composite)", () => {
  it("renders nothing when no C2 intake, cursor, composition, or pilot workflow data exists yet", async () => {
    await using screen = await render(
      <FactoryC2Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:empty")}
        projectId={ProjectId.make("project-alpha")}
      />,
    );

    expect(screen.container.querySelector('[data-testid="factory-c2-panels"]')).toBeNull();
    expect(typeof factoryIntakeEnvironment.getWorkItem).toBe("function");
    expect(typeof submitManualPmPush).toBe("function");
    expect(typeof triggerIntakePollNow).toBe("function");
    expect(typeof factoryWorkflowCompEnvironment.getCompositionTree).toBe("function");
    expect(typeof cancelWorkflowNode).toBe("function");
  });
});
