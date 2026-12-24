import "../../index.css";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_NOTIFICATIONS_PLUGIN } from "@t3tools/contracts/factoryPlugins";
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
  expect(panel.element().textContent).toContain("Factory tries again by itself");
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

it("offers a rule for builds that wait for a person, and says what such a message holds", async () => {
  const projectId = ProjectId.make("alpha");
  const save = vi.fn().mockRejectedValue(new Error("not saved"));
  const view = (appUrl?: "set" | "missing" | "invalid", usable = true, trigger = "blocked") => (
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
        config: {
          rules: [
            {
              target: "team",
              trigger,
              enabled: true,
              ...(trigger === "blocked" && { nodeId: "gate" }),
            },
          ],
        },
      }}
      data={{
        plugins: [],
        bindings: [],
        notificationTargets: usable
          ? [{ id: "team", format: "slack", ...(appUrl && { appUrl }) }]
          : [],
      }}
    />
  );
  // A server that doesn't know the trigger yet would refuse to save it.
  await using screen = await render(view());
  const panel = screen.getByTestId("notification-rules");
  expect(panel.element().textContent).not.toMatch(/Someone has to act|are not sent|appUrl/);

  await screen.rerender(view("missing"));
  expect(panel.element().textContent).toContain(
    "can’t link to the request, because the server has no appUrl for them: team.",
  );
  await userEvent.click(screen.getByRole("button", { name: "Send them too" }));
  expect(panel.element().textContent).not.toContain("are not sent");
  expect(panel.element().textContent).toContain("but not the question or its answers");
  expect(panel.element().textContent).toContain("the time to answer can run out before they end");
  // The first rule loses its step filter when it changes to a trigger for the whole project.
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "When" }).first(), "waiting");
  expect(screen.getByLabelText("Step ID").query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Save rules" }));
  const rule = { trigger: "waiting", target: "team", enabled: true };
  expect(save.mock.calls[0]?.[0].config).toEqual({ rules: [rule, rule] });

  await screen.rerender(view("set"));
  expect(panel.element().textContent).not.toContain("appUrl");
  await screen.rerender(view("invalid"));
  expect(panel.element().textContent).toContain("because their appUrl can’t be used: team.");

  // A saved rule keeps its name while no destination works.
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  await screen.rerender(view(undefined, false, "waiting"));
  await expect
    .element(screen.getByRole("combobox", { name: "When" }))
    .toHaveDisplayValue("Someone has to act");
});
