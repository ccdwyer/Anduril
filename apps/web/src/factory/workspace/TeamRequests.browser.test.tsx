import "../../index.css";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import type {
  FactoryTeamCatalog,
  FactoryTeamCommand,
  FactoryTeamRequest,
} from "@t3tools/contracts/factoryTeamRequests";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { readPendingStart, savePendingStart, settlePendingStart } from "./pendingTeamRequest";
import type { teamRequest } from "./teamRequestApi";
import { TeamRequests } from "./TeamRequests";

const environmentId = EnvironmentId.make("office");
const projectId = ProjectId.make("team");
const owner = { environmentId, projectId, actorId: SteeringAuthorId.make("alex") };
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
  await using screen = await render(<TeamRequests {...owner} request={send} />);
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
  await using screen = await render(<TeamRequests {...owner} request={send} />);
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
  await using screen = await render(<TeamRequests {...owner} request={send} />);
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

it("says that Factory is frozen, draining or could not be checked instead of blaming the builds switch", async () => {
  for (const [paused, reason] of [
    ["freeze", /Factory is frozen/],
    ["drain", /Factory is draining/],
    ["unreadable", /could not check whether agents are allowed/],
  ] as const) {
    const send = vi
      .fn<typeof teamRequest>()
      .mockResolvedValueOnce({ catalog })
      .mockResolvedValueOnce({ catalog, plan })
      .mockResolvedValueOnce({ error: "disabled", paused })
      .mockResolvedValue({ catalog: { ...catalog, buildsEnabled: false, paused } });
    await using screen = await render(<TeamRequests {...owner} request={send} />);
    await screen.getByRole("button", { name: "Team request" }).click();
    await userEvent.fill(page.getByLabelText("What would you like to change?"), prompt);
    await button("Suggest projects").click();
    await button("Start agents").click();
    await expect.element(page.getByRole("alert").getByText(reason)).toBeVisible();
    expect(readPendingStart(owner)).toBeUndefined();
    await button("Refresh").click();
    await expect.element(button("Suggest projects")).toBeDisabled();
    await expect.element(page.getByText(reason)).toBeVisible();
    expect(page.getByText(/Turn on builds/).query()).toBeNull();
  }
});

it("offers to stop an unconfirmed agent whose chat is known and says when one never started", async () => {
  const [website, shop] = request.children;
  const lost = { ...website!, status: "unknown" as const };
  const send = vi
    .fn<typeof teamRequest>()
    .mockResolvedValueOnce({ catalog })
    .mockResolvedValueOnce({
      requests: [
        {
          ...request,
          children: [lost, { ...shop!, status: "not-started" as const, threadId: null }],
        },
      ],
    })
    .mockResolvedValueOnce({
      requests: [{ ...request, children: [{ ...lost, threadId: null }] }],
    });
  await using screen = await render(<TeamRequests {...owner} request={send} />);
  await screen.getByRole("button", { name: "Team request" }).click();
  await button("Progress").click();
  await expect.element(page.getByText("Design Mac · Unconfirmed")).toBeVisible();
  await expect.element(page.getByText("Linux desktop · Not started")).toBeVisible();
  await expect.element(button("Stop agents")).toBeVisible();
  await button("Refresh").click();
  await expect.element(button("Stop agents")).not.toBeInTheDocument();
});

it("sends only the same request again after a lost reply, even after Back or closing the dialog", async () => {
  const commands: FactoryTeamCommand[] = [];
  let stored = false;
  let online = false;
  const send: typeof teamRequest = async (_, command) => {
    commands.push(command);
    if (command.action === "plan") return { catalog, plan };
    if (command.action === "history")
      return { requests: stored ? [{ ...request, requestId: "other" }] : [] };
    if (command.action !== "start") return { catalog };
    if (!online) throw new Error("connection lost");
    return { requests: [{ ...request, requestId: command.requestId }] };
  };
  const starts = () => commands.filter((command) => command.action === "start");
  const open = () => render(<TeamRequests {...owner} request={send} />);
  {
    await using screen = await open();
    await screen.getByRole("button", { name: "Team request" }).click();
    await userEvent.fill(page.getByLabelText("What would you like to change?"), prompt);
    await button("Suggest projects").click();
    await userEvent.fill(page.getByLabelText("Task for Store"), "Return available stock.");
    await button("Start agents").click();
    await expect.element(page.getByText(/Action unconfirmed/)).toBeVisible();
    await button("Back").click();
    await expect.element(page.getByText(/could not confirm that your last request/)).toBeVisible();
    expect(button("Suggest projects").query()).toBeNull();
  }
  await using screen = await open();
  await screen.getByRole("button", { name: "Team request" }).click();
  await expect.element(page.getByText(prompt)).toBeVisible();
  expect(button("Suggest projects").query()).toBeNull();
  // The first try may still be on its way, so its absence does not settle anything yet.
  stored = true;
  await button("Progress").click();
  await expect.element(page.getByText("Design Mac · Running")).toBeVisible();
  await button("Back").click();
  online = true;
  await button("Retry").click();
  await expect.element(page.getByText("Design Mac · Running")).toBeVisible();
  expect(starts()).toHaveLength(2);
  expect(starts()[1]).toEqual(starts()[0]);
  await button("Back").click();
  await expect.element(button("Suggest projects")).toBeVisible();
});

it("allows a new request once history shows the server never got the last one", async () => {
  const command = { action: "start", projectId, requestId: "lost", revision: 2, prompt } as const;
  savePendingStart(owner, {
    command: { ...command, tasks: [...plan.tasks] },
    sentAt: 0,
  });
  const send = vi
    .fn<typeof teamRequest>()
    .mockResolvedValueOnce({ catalog })
    .mockResolvedValueOnce({ error: "offline" })
    .mockResolvedValueOnce({ requests: [] });
  await using screen = await render(<TeamRequests {...owner} request={send} />);
  await screen.getByRole("button", { name: "Team request" }).click();
  await button("Retry").click();
  await expect.element(page.getByText(/saved in Git/)).toBeVisible();
  // A refused retry does not say what became of the first try.
  await expect.element(button("Retry")).toBeVisible();
  await page.getByRole("alert").getByRole("button", { name: "Progress" }).click();
  await expect.element(page.getByText("No requests yet.")).toBeVisible();
  await button("Back").click();
  await expect.element(button("Suggest projects")).toBeVisible();
  expect(readPendingStart(owner)).toBeUndefined();
});

it("keeps one person's unconfirmed request from the next person to use the browser", async () => {
  const command = { action: "start", projectId, requestId: "lost", revision: 2, prompt } as const;
  const pending = { command: { ...command, tasks: [...plan.tasks] }, sentAt: 0 };
  savePendingStart(owner, pending);
  const send = vi.fn<typeof teamRequest>().mockResolvedValue({ catalog });
  const blair = { ...owner, actorId: SteeringAuthorId.make("blair") };
  await using screen = await render(<TeamRequests {...blair} request={send} />);
  await screen.getByRole("button", { name: "Team request" }).click();
  await expect.element(button("Suggest projects")).toBeVisible();
  expect(page.getByText(prompt).query()).toBeNull();
  expect(button("Retry").query()).toBeNull();
  expect(readPendingStart(owner)).toEqual(pending);
  settlePendingStart(owner, pending, undefined);
});

it.each(["started", "refused"])(
  "leaves another tab's unconfirmed request in place when its own is %s",
  async (outcome) => {
    const command = { action: "start", projectId, requestId: "mine", revision: 2, prompt } as const;
    const mine = { command: { ...command, tasks: [...plan.tasks] }, sentAt: 0 };
    const other = { ...mine, command: { ...mine.command, requestId: "other-tab" } };
    savePendingStart(owner, mine);
    const send = vi
      .fn<typeof teamRequest>()
      .mockResolvedValueOnce({ catalog })
      .mockImplementationOnce(async () => {
        savePendingStart(owner, other);
        return outcome === "started"
          ? { requests: [{ ...request, requestId: "mine" }] }
          : { error: "offline" };
      });
    await using screen = await render(<TeamRequests {...owner} request={send} />);
    await screen.getByRole("button", { name: "Team request" }).click();
    await button("Retry").click();
    await expect
      .element(page.getByText(outcome === "started" ? "Design Mac · Running" : /saved in Git/))
      .toBeVisible();
    expect(readPendingStart(owner)).toEqual(other);
    settlePendingStart(owner, other, undefined);
    settlePendingStart(owner, mine, undefined);
  },
);

it("recovers both tabs after reload even if the second request settles first", () => {
  const command = {
    action: "start",
    projectId,
    requestId: "first",
    revision: 2,
    prompt,
    tasks: [...plan.tasks],
  } as const;
  const first = { command, sentAt: 1 };
  const second = { command: { ...command, requestId: "second" }, sentAt: 2 };
  savePendingStart(owner, first);
  savePendingStart(owner, second);
  settlePendingStart(owner, second, undefined);
  expect(readPendingStart(owner)).toEqual(first);
  settlePendingStart(owner, first, undefined);
});

it("loads older requests without losing the first page or duplicating a pinned request", async () => {
  const send = vi
    .fn<typeof teamRequest>()
    .mockResolvedValueOnce({ catalog })
    .mockResolvedValueOnce({ requests: [request], nextCursor: "order" })
    .mockResolvedValueOnce({
      requests: [request, { ...request, requestId: "old", prompt: "Earlier task" }],
    });
  await using screen = await render(<TeamRequests {...owner} request={send} />);
  await screen.getByRole("button", { name: "Team request" }).click();
  await button("Progress").click();
  await expect.element(button("Load more")).toBeVisible();
  await button("Load more").click();
  await expect.element(page.getByText("Earlier task")).toBeVisible();
  expect(page.getByText(prompt).all()).toHaveLength(1);
  expect(send.mock.calls.at(-1)?.[1]).toEqual({ action: "history", projectId, before: "order" });
  expect(button("Load more").query()).toBeNull();
});

it("offers a fresh review for only the assignments known never to have started", async () => {
  const send = vi
    .fn<typeof teamRequest>()
    .mockResolvedValueOnce({ catalog })
    .mockResolvedValueOnce({
      requests: [
        {
          ...request,
          children: request.children.map((agent, i) => ({
            ...agent,
            threadId: null,
            status: i ? "unknown" : "not-started",
          })),
        },
      ],
    });
  await using screen = await render(<TeamRequests {...owner} request={send} />);
  await screen.getByRole("button", { name: "Team request" }).click();
  await button("Progress").click();
  await button("Send again").click();
  await expect.element(page.getByLabelText("Task for Website")).toBeVisible();
  expect(page.getByLabelText("Task for Store").query()).toBeNull();
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([
  {
    locale: "en",
    open: "Team request",
    progress: "Progress",
    time: "Last checked 2m ago",
    refused: /The agent did not start/,
    failed: /link the computer again/,
  },
  {
    locale: "es",
    open: "Solicitud de equipo",
    progress: "Progreso",
    time: "Última comprobación hace 2 min",
    refused: /El agente no se inició/,
    failed: /vuelve a vincular el equipo/,
  },
])(
  "shows relative check times, guidance and stored plain text in $locale",
  async ({ locale, open, progress, time, refused, failed }) => {
    const agent = request.children[0]!;
    const at = "2026-12-19T08:30:00.000Z";
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(at) + 120_000);
    const send = vi
      .fn<typeof teamRequest>()
      .mockResolvedValueOnce({ catalog })
      .mockResolvedValueOnce({
        requests: [
          {
            ...request,
            children: [
              { ...agent, status: "unknown", notice: { code: "last-checked", at } },
              {
                ...agent,
                key: "refused",
                status: "not-started",
                notice: { code: "launch-refused" },
              },
              { ...agent, key: "lost", status: "failed", notice: { code: "check-failed" } },
              { ...agent, key: "old", status: "failed", result: "Previous failure details" },
            ],
          },
        ],
      });
    await using screen = await render(<TeamRequests {...owner} request={send} />, { locale });
    await screen.getByRole("button", { name: open }).click();
    await button(progress).click();
    await expect.element(page.getByText(time)).toBeVisible();
    await expect.element(page.getByText(refused)).toBeVisible();
    await expect.element(page.getByText(failed)).toBeVisible();
    await expect.element(page.getByText("Previous failure details")).toBeVisible();
  },
);
