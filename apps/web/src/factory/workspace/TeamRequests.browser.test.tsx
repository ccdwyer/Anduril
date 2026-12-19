import "../../index.css";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type FactoryTeamCatalog,
  type FactoryTeamRequest,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { teamRequest } from "./teamRequestApi";
import { TeamRequests } from "./TeamRequests";

const environmentId = EnvironmentId.make("office");
const projectId = ProjectId.make("team");
const catalog: FactoryTeamCatalog = {
  admin: true,
  canStart: true,
  revision: 2,
  buildsEnabled: true,
  targets: [
    {
      id: "a",
      key: "website",
      title: "Website",
      description: "Product pages",
      computer: "Design Mac",
      selected: true,
      ready: true,
    },
    {
      id: "b",
      key: "website",
      title: "Website",
      description: "Product pages",
      computer: "Office PC",
      selected: true,
      ready: true,
    },
    {
      id: "c",
      key: "shop",
      title: "Store",
      description: "Product catalog",
      computer: "Linux desktop",
      selected: true,
      ready: true,
    },
    {
      id: "d",
      key: "mobile",
      title: "Phone app",
      description: "Mobile checkout",
      computer: "Team Mac",
      selected: true,
      ready: false,
    },
  ],
};
const prompt = "Show product availability on the website";
const plan = {
  method: "ai",
  tasks: [
    { key: "website", task: "Add an availability label to each product." },
    { key: "shop", task: "Include stock levels in the catalog." },
  ],
} as const;
const request: FactoryTeamRequest = {
  requestId: "order",
  prompt,
  children: plan.tasks.map((t, i) => ({
    ...t,
    title: i ? "Store" : "Website",
    status: "running",
    computer: i ? "Linux desktop" : "Design Mac",
    result: null,
    environmentId: EnvironmentId.make(i ? "linux" : "mac"),
    threadId: ThreadId.make("chat-" + i),
  })),
};
const button = (name: string) => page.getByRole("button", { name, exact: true });

it("keeps one assignment per project across multiple computers and recovers a lost launch reply without starting duplicates", async () => {
  const send = vi
    .fn<typeof teamRequest>()
    .mockResolvedValueOnce({ catalog })
    .mockResolvedValueOnce({ catalog, plan })
    .mockRejectedValueOnce(new Error("connection lost"))
    .mockImplementationOnce(async (_, command) => {
      if (command.action !== "start") throw new Error("Expected start");
      return {
        requests: [
          {
            ...request,
            requestId: command.requestId,
            children: request.children.map((agent, i) => ({
              ...agent,
              task: command.tasks[i]!.task,
            })),
          },
        ],
      };
    })
    .mockImplementationOnce(async (_, command) => {
      if (command.action !== "stop") throw new Error("Expected stop");
      return {
        requests: [
          {
            ...request,
            requestId: command.requestId,
            children: request.children.map((t) => ({ ...t, status: "stopped" as const })),
          },
        ],
      };
    });
  await using screen = await render(
    <TeamRequests environmentId={environmentId} projectId={projectId} request={send} />,
  );
  await screen.getByRole("button", { name: "Team request" }).click();
  await userEvent.fill(page.getByLabelText("What would you like to change?"), prompt);
  await button("Suggest projects").click();
  await expect.element(page.getByText("Design Mac · Office PC")).toBeVisible();
  await expect.element(page.getByRole("checkbox", { name: /Phone app/ })).toBeDisabled();
  await userEvent.fill(page.getByLabelText("Task for Store"), "Return available stock.");
  await button("Start agents").click();
  await expect.element(page.getByText(/Action unconfirmed/)).toBeVisible();
  await expect.element(page.getByLabelText("Task for Store")).toBeDisabled();
  await button("Retry").click();
  expect(send.mock.calls[2]?.[1]).toMatchObject({
    action: "start",
    projectId,
    prompt,
    revision: 2,
    tasks: [plan.tasks[0], { key: "shop", task: "Return available stock." }],
  });
  expect(send.mock.calls[3]?.[1]).toEqual(send.mock.calls[2]?.[1]);
  await expect.element(page.getByText("Linux desktop · Running")).toBeVisible();
  await button("Stop agents").click();
  await expect.element(page.getByText("Linux desktop · Stopped")).toBeVisible();
  const launch = send.mock.calls[2]?.[1];
  expect(send.mock.calls[4]?.[1]).toEqual({
    action: "stop",
    projectId,
    requestId: launch?.action === "start" ? launch.requestId : undefined,
  });
});

it("saves selected copies with one description per project and does not send changes after access is revoked", async () => {
  const send = vi
    .fn<typeof teamRequest>()
    .mockResolvedValueOnce({ catalog })
    .mockResolvedValueOnce({ error: "denied" });
  await using screen = await render(
    <TeamRequests environmentId={environmentId} projectId={projectId} request={send} />,
  );
  await screen.getByRole("button", { name: "Team request" }).click();
  await button("Team projects").click();
  await page.getByRole("checkbox", { name: "Linux desktop" }).click();
  await userEvent.fill(page.getByLabelText("Description for Website"), "  Marketing site  ");
  await button("Save").click();
  await expect.element(page.getByText(/Check your access/)).toBeVisible();
  expect(page.getByRole("button", { name: "Team projects" }).query()).toBeNull();
  expect(send.mock.calls[1]?.[1]).toEqual({
    projectId,
    action: "save",
    revision: 2,
    targets: [
      { id: "a", description: "Marketing site" },
      { id: "b", description: "Marketing site" },
      { id: "d", description: "Mobile checkout" },
    ],
  });
});

it("keeps prior requests accessible while builds are off and blocks new billable suggestions", async () => {
  const send = vi
    .fn<typeof teamRequest>()
    .mockResolvedValueOnce({ catalog: { ...catalog, admin: false, buildsEnabled: false } })
    .mockResolvedValueOnce({ requests: [request] });
  await using screen = await render(
    <TeamRequests environmentId={environmentId} projectId={projectId} request={send} />,
  );
  expect(send).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Team request" }).click();
  await userEvent.fill(page.getByLabelText("What would you like to change?"), prompt);
  await expect.element(button("Suggest projects")).toBeDisabled();
  await expect.element(page.getByText(/Turn on builds/)).toBeVisible();
  expect(button("Team projects").query()).toBeNull();
  await button("Progress").click();
  await expect.element(page.getByText("Design Mac · Running")).toBeVisible();
  expect(send.mock.calls.map(([, command]) => command.action)).toEqual(["catalog", "history"]);
  expect(page.getByRole("link", { name: "Open chat" }).all()).toHaveLength(2);
});
