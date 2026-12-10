import { EnvironmentId, FactoryRequestId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { FactoryB2Panels } from "./FactoryB2Panels";
import { publishFactoryPreview } from "./previewRpc";

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: null,
    failure: null,
    error: null,
    refresh: vi.fn(),
  })) as never,
}));

describe("FactoryB2Panels (Wave 2 drop-in composite)", () => {
  it("renders nothing when no B2 previews, verdicts, artifacts, snapshots, or decisions exist yet", async () => {
    await using screen = await render(
      <FactoryB2Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:empty")}
        activeThreadId={ThreadId.make("thread:1")}
        composerConnection={null}
      />,
    );

    expect(screen.container.querySelector('[data-testid="factory-b2-panels"]')).toBeNull();
    expect(typeof publishFactoryPreview).toBe("function");
  });
});
