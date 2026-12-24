import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { MemberSettingsPanel } from "./MemberSettingsPanel";

const state = vi.hoisted(() => ({
  actor: "alice",
  role: "pm",
  error: null as string | null,
  http: vi.fn<typeof import("../factoryHttp").fetchFactoryHttp>(),
}));
vi.mock(import("../factoryHttp"), () => ({ fetchFactoryHttp: state.http }));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: {
      principal: {
        actorId: state.actor,
        rolesByProject: { p: [state.role === "global" ? "pm" : state.role] },
        globalOperator: state.role === "global",
      },
    },
    error: state.error,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => new Map([["local", { settings: DEFAULT_SERVER_SETTINGS }]])) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: (() =>
    new Map([
      [
        "local",
        [
          {
            driver: "codex",
            instanceId: "codex",
            enabled: true,
            available: true,
            installed: true,
            status: "ready",
            models: [{ slug: "my-model" }],
            auth: { status: "authenticated" },
          },
        ],
      ],
    ])) as never,
}));
const env = EnvironmentId.make("local");
const project = ProjectId.make("p");
const panel = () => <MemberSettingsPanel environmentId={env} projectId={project} />;
function response(actorId: string, canManage: boolean, saved = false) {
  return Response.json({
    actorId,
    projectId: project,
    canManage,
    personal: saved && !canManage ? { instanceId: "codex", model: "my-model" } : null,
    shared: null,
    members: [
      {
        actorId,
        displayName: actorId + "’s account",
        spentUsd: 1,
        turns: 2,
        pending: 0,
        maxCostUsd: saved && canManage ? 0 : null,
      },
    ],
  });
}
it("loads on demand, binds changes to the current member and hides stale settings on account change", async () => {
  state.actor = "alice";
  state.http.mockReset().mockImplementation(async () => response("alice", false));
  await using screen = await render(panel());
  expect(state.http).not.toHaveBeenCalled();
  await userEvent.click(screen.getByText("My setup agent and usage"));
  await expect.element(screen.getByText("alice’s account")).toBeVisible();
  expect(screen.getByRole("button", { name: "Save limit" }).query()).toBeNull();
  state.http.mockImplementation(async () => response("alice", false, true));
  await userEvent.selectOptions(screen.getByRole("combobox"), "0");
  await expect.element(screen.getByText("Saved.")).toBeVisible();
  expect(state.http.mock.calls[1]?.[2]?.body).toBe(
    JSON.stringify({
      projectId: project,
      expectedActor: "alice",
      action: "personal",
      selection: { instanceId: "codex", model: "my-model" },
    }),
  );
  state.actor = "bob";
  await screen.rerender(panel());
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByText("alice’s account").query()).toBeNull();
  state.http.mockImplementation(async () => response("bob", true));
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await expect.element(screen.getByText("bob’s account")).toBeVisible();
  expect(screen.getByText("Saved.").query()).toBeNull();
  state.http.mockImplementation(async () => response("bob", true, true));
  await userEvent.fill(screen.getByRole("spinbutton"), "0");
  await userEvent.click(screen.getByRole("button", { name: "Save limit" }));
  await expect.element(screen.getByText("Saved.")).toBeVisible();
  expect(
    state.http.mock.calls.some(
      ([, , init]) =>
        init?.body ===
        JSON.stringify({
          projectId: project,
          expectedActor: "bob",
          action: "cap",
          actorId: "bob",
          expectedMaxCostUsd: null,
          maxCostUsd: 0,
        }),
    ),
  ).toBe(true);
});

it.each(["owner", "operator", "global"])(
  "drops %s usage and draft limits when the same person becomes a PM",
  async (role) => {
    state.actor = "alice";
    state.role = role;
    const fresh = Promise.withResolvers<Response>();
    const managed = () =>
      Response.json({
        projectId: project,
        actorId: "alice",
        canManage: true,
        personal: null,
        shared: null,
        members: [
          { actorId: "bob", displayName: "Bob", spentUsd: 1, turns: 1, pending: 0, maxCostUsd: 5 },
        ],
      });
    state.http.mockReset().mockResolvedValueOnce(managed()).mockReturnValueOnce(fresh.promise);
    try {
      await using screen = await render(panel());
      await userEvent.click(screen.getByText("My setup agent and usage"));
      const limit = screen.getByRole("spinbutton");
      await userEvent.fill(limit, "9");
      state.role = "pm";
      await screen.rerender(panel());
      expect(limit.query()).toBeNull();
      expect(screen.getByText("Bob").query()).toBeNull();
      fresh.resolve(response("alice", false));
      await expect.element(screen.getByText("alice’s account")).toBeVisible();
      state.http.mockResolvedValueOnce(managed());
      state.role = role;
      await screen.rerender(panel());
      await expect.element(limit).toHaveValue(5);
      expect(screen.getByText("Unsaved changes").query()).toBeNull();
      expect(state.http).toHaveBeenCalledTimes(3);
    } finally {
      state.role = "pm";
      fresh.resolve(response("alice", false));
    }
  },
);

it("waits for fresh member permissions after losing and regaining the same identity", async () => {
  state.actor = "alice";
  const fresh = Promise.withResolvers<Response>();
  state.http
    .mockReset()
    .mockResolvedValueOnce(response("alice", true))
    .mockReturnValueOnce(fresh.promise);
  try {
    await using screen = await render(panel());
    await userEvent.click(screen.getByText("My setup agent and usage"));
    await expect.element(screen.getByRole("spinbutton")).toBeVisible();
    state.error = "Disconnected";
    await screen.rerender(panel());
    await expect.element(screen.getByRole("alert")).toBeVisible();
    state.error = null;
    await screen.rerender(panel());
    expect(screen.getByRole("spinbutton").query()).toBeNull();
    expect(screen.getByText("alice’s account").query()).toBeNull();
    fresh.resolve(response("alice", false));
    await expect.element(screen.getByText("alice’s account")).toBeVisible();
    expect(screen.getByRole("spinbutton").query()).toBeNull();
  } finally {
    state.error = null;
    fresh.resolve(response("alice", false));
  }
});

it("does not confirm the wrong personal model or treat a missing limit as a zero cap", async () => {
  state.actor = "alice";
  state.http.mockReset().mockImplementation(async () => response("alice", true));
  await using screen = await render(panel());
  await userEvent.click(screen.getByText("My setup agent and usage"));
  await userEvent.selectOptions(screen.getByRole("combobox").first(), "0");
  await expect.element(screen.getByText("alice’s account")).toBeVisible();
  expect(screen.getByText("Saved.").query()).toBeNull();
  await expect.element(screen.getByText(/Save unconfirmed/)).toBeVisible();
  await userEvent.fill(screen.getByRole("spinbutton"), "0");
  await userEvent.click(screen.getByRole("button", { name: "Save limit" }));
  await expect.element(screen.getByText("alice’s account")).toBeVisible();
  expect(screen.getByText("Saved.").query()).toBeNull();
  await expect.element(screen.getByText(/Save unconfirmed/)).toBeVisible();
  expect(
    state.http.mock.calls.filter(([, , init]) => JSON.parse(String(init?.body)).action === "cap"),
  ).toHaveLength(1);
});

it("keeps separate limit drafts on refresh and stops a stale edit from replacing a new cap", async () => {
  state.actor = "owner";
  let alice: number | null = null;
  let bob: number | null = 12;
  const writes: unknown[] = [];
  state.http.mockReset().mockImplementation(async (_env, _path, init) => {
    const input = JSON.parse(String(init?.body));
    if (input.action === "cap") {
      writes.push(input);
      if (input.actorId === "alice") alice = input.maxCostUsd;
    }
    return Response.json({
      projectId: project,
      actorId: "owner",
      canManage: true,
      personal: null,
      shared: null,
      members: ["alice", "bob"].map((actorId) => ({
        actorId,
        displayName: actorId,
        spentUsd: 1,
        turns: 2,
        pending: 0,
        maxCostUsd: actorId === "alice" ? alice : bob,
      })),
    });
  });
  await using screen = await render(panel());
  await userEvent.click(screen.getByText("My setup agent and usage"));
  const limit = (id: string) =>
    screen.getByRole("spinbutton", { name: "Limit for " + id + " in USD" });
  await userEvent.fill(limit("alice"), "0");
  await userEvent.fill(limit("bob"), "7.25");
  const save = screen.getByRole("button", { name: "Save limit" });
  await userEvent.click(save.first());
  await expect.element(screen.getByText("Saved.")).toBeVisible();
  expect((limit("bob").element() as HTMLInputElement).value).toBe("7.25");
  expect(writes).toEqual([
    {
      projectId: project,
      expectedActor: "owner",
      action: "cap",
      actorId: "alice",
      expectedMaxCostUsd: null,
      maxCostUsd: 0,
    },
  ]);
  bob = 0;
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await expect.element(save.last()).toBeDisabled();
  expect((limit("bob").element() as HTMLInputElement).value).toBe("7.25");
  await userEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect((limit("bob").element() as HTMLInputElement).value).toBe("0");
  expect(writes).toHaveLength(1);
});
