import "../../index.css";
import { FACTORY_NOTIFICATIONS_PLUGIN, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { NotificationEditor } from "./NotificationEditor";

it("isolates unsaved project rules and hides invalid destinations while retaining uncertain receipts", async () => {
  const save = vi.fn();
  const view = (project: string, target: string) => {
    const projectId = ProjectId.make(project);
    return (
      <NotificationEditor
        projectId={projectId}
        canEdit
        onSave={save}
        binding={{
          projectId,
          pluginName: FACTORY_NOTIFICATIONS_PLUGIN,
          enabled: true,
          updatedAtMs: 1,
          secretBindings: {},
          config: { rules: [{ target, trigger: "done", enabled: true }] },
        }}
        data={{
          plugins: [],
          bindings: [],
          notificationTargets: [{ id: "ops", format: "generic" }],
          notificationReceipts: [
            "unknown",
            "held",
            "delivered",
            "run_advanced",
            "quiet_hours",
            "access_pending",
          ].map((status, seq) => ({
            seq,
            runId: "run-123",
            target,
            trigger: status === "run_advanced" ? "needs_attention" : "done",
            status,
            atMs: 1770000000000,
          })),
        }}
      />
    );
  };
  await using screen = await render(view("alpha", "ops"));
  await userEvent.fill(screen.getByLabelText("Workflow ID"), "alpha-only");
  await screen.rerender(view("beta", "https://example.invalid/private"));
  const panel = screen.getByTestId("notification-rules");
  await expect.element(screen.getByLabelText("Workflow ID")).toHaveValue("");
  expect(panel.element().innerHTML).not.toContain("private");
  expect(panel.element().textContent).toContain("Factory will not retry");
  expect(panel.element().textContent).toContain("Superseded");
  expect(panel.element().textContent).toContain("Quiet hours");
  expect(panel.element().textContent).toContain("Factory will recheck the rule owner");
  await userEvent.click(screen.getByLabelText("Send workflow notifications"));
  await expect.element(screen.getByRole("button", { name: "Save rules" })).toBeDisabled();
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Destination" }), "ops");
  await expect.element(screen.getByRole("button", { name: "Save rules" })).toBeEnabled();
  expect(save).not.toHaveBeenCalled();
});

it("locks a failed draft when a refresh finds newer rules and recovers on discard", async () => {
  const projectId = ProjectId.make("alpha");
  const save = vi.fn().mockRejectedValue(new Error("conflict"));
  const view = (updatedAtMs: number, workflowId: string) => (
    <NotificationEditor
      projectId={projectId}
      canEdit
      onSave={save}
      binding={{
        projectId,
        pluginName: FACTORY_NOTIFICATIONS_PLUGIN,
        enabled: true,
        updatedAtMs,
        secretBindings: {},
        config: { rules: [{ target: "ops", trigger: "done", enabled: true, workflowId }] },
      }}
      data={{
        plugins: [],
        bindings: [],
        notificationTargets: [{ id: "ops", format: "generic" }],
      }}
    />
  );
  await using screen = await render(view(1, "original"));
  const workflow = screen.getByLabelText("Workflow ID");
  const submit = screen.getByRole("button", { name: "Save rules" });
  await userEvent.fill(workflow, "local");
  await userEvent.click(submit);
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent(
      "Save unconfirmed. Refresh to check the saved rules, your access and available destinations before trying again.",
    );
  await expect.element(submit).toBeEnabled();

  await screen.rerender(view(2, "remote"));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("The server policy changed. Discard this draft to load the latest rules.");
  await expect.element(workflow).toHaveValue("local");
  await expect.element(workflow).toBeDisabled();
  await expect.element(screen.getByLabelText("Send workflow notifications")).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Add rule" })).toBeDisabled();
  await expect.element(submit).toBeDisabled();

  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  await expect.element(workflow).toHaveValue("remote");
  await expect.element(workflow).toBeEnabled();
  expect(save).toHaveBeenCalledTimes(1);
});
