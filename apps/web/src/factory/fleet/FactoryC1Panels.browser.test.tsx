import { EnvironmentId, FactoryRequestId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { FactoryC1Panels } from "./FactoryC1Panels";
import { revokeFactoryProjectRole, setFactoryProjectRole } from "./fleetRpc";

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: null,
    failure: null,
    error: null,
    refresh: vi.fn(),
  })) as never,
}));

describe("FactoryC1Panels (Wave 2 drop-in composite)", () => {
  it("renders nothing when no C1 fleet, placement, checkpoint, or operator data exists yet", async () => {
    await using screen = await render(
      <FactoryC1Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:empty")}
        projectId={ProjectId.make("project-alpha")}
      />,
    );

    expect(screen.container.querySelector('[data-testid="factory-c1-panels"]')).toBeNull();
    expect(typeof setFactoryProjectRole).toBe("function");
    expect(typeof revokeFactoryProjectRole).toBe("function");
  });
});
