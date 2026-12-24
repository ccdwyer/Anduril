import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { RunViewerAccess } from "./RunViewerAccess";

const revoke = vi.hoisted(() => vi.fn());
vi.mock("./liveViewingRpc", () => ({
  grantLiveViewingRunViewer: vi.fn(),
  revokeLiveViewingViewer: revoke,
}));

it("isolates pending revocations and viewer IDs when switching runs", async () => {
  const pending = Promise.withResolvers<unknown>();
  revoke.mockReset().mockReturnValueOnce(pending.promise);
  const onRevoked = vi.fn();
  const access = (run: string) => (
    <RunViewerAccess
      environmentId={EnvironmentId.make("env:viewer")}
      projectId={ProjectId.make("project-a")}
      runId={FactoryRunId.make(run)}
      onRevoked={onRevoked}
    />
  );
  await using screen = await render(access("run-a"));
  await userEvent.click(screen.getByText("Manage viewers for this run"));
  await userEvent.fill(screen.getByRole("textbox"), "viewer-a");
  await userEvent.click(screen.getByRole("button", { name: "Revoke access" }));
  expect(revoke).toHaveBeenCalledOnce();

  await screen.rerender(access("run-b"));
  pending.resolve(AsyncResult.success({ terminatedSessionCount: 1 }));
  await pending.promise;
  await userEvent.click(screen.getByText("Manage viewers for this run"));
  await expect.element(screen.getByRole("textbox")).toHaveValue("");
  await expect.element(screen.getByRole("button", { name: "Allow viewing" })).toBeDisabled();
  await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
  expect(onRevoked).not.toHaveBeenCalled();
});
