import "../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_NOTIFICATIONS_PLUGIN } from "@t3tools/contracts/factoryPlugins";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AlertChannelNotice } from "./AlertChannelNotice";
import { ConnectionsPanel } from "./ConnectionsPanel";

const state = vi.hoisted(() => ({
  queries: new Map<string, unknown>(),
  save: vi.fn(),
  poll: vi.fn(),
  deadline: 1900000000000,
  refresh: vi.fn(),
  role: "owner",
  actorId: "alice",
  intakeError: null as string | null,
  allowed: true,
  manageWorkers: true,
  placement: vi.fn(),
  checkpoints: vi.fn(),
  alertChannel: { configured: false, undeliveredAlerts: 0, hasApprovedBuild: false },
  bugsnag: false,
  limited: false,
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const runtime = await original();
  return {
    ...runtime,
    createEnvironmentRpcQueryAtomFamily: ((
      ...args: Parameters<typeof runtime.createEnvironmentRpcQueryAtomFamily>
    ) => {
      const family = runtime.createEnvironmentRpcQueryAtomFamily(...args);
      return (...target: Parameters<typeof family>) => {
        const atom = family(...target);
        const { input } = target[0];
        if (args[1].label === "environment-data:factory:connections-list")
          state.queries.set(String(Reflect.get(input, "kind")), atom);
        if (args[1].label === "environment-data:factory:intake-list-cursors")
          state.queries.set("cursor", atom);
        return atom;
      };
    }) as typeof runtime.createEnvironmentRpcQueryAtomFamily,
  };
});
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentSessionId: () => null,
}));
vi.mock(import("../fleet/fleetRpc"), async (original) => ({
  ...(await original()),
  factoryFleetEnvironment: {
    listWorkers: () => "workers",
    getRequestPlacement: state.placement,
    getSchedulerState: () => "scheduler",
    listLeases: () => "leases",
  } as never,
  factoryCheckpointEnvironment: { listForRequest: state.checkpoints } as never,
  factoryRolesEnvironment: { whoami: () => "role" } as never,
}));
vi.mock(import("./connectionRpc"), async (original) => {
  const rpc = await original();
  const { Atom } = await import("effect/reactivity");
  const yes = Atom.make(true),
    no = Atom.make(false);
  return {
    ...rpc,
    connectionQueries: {
      ...rpc.connectionQueries,
      save: { permissionAtom: () => (state.allowed ? yes : no) },
    } as never,
    saveConnection: state.save,
  };
});
vi.mock(import("../intake/intakeRpc"), async (original) => {
  const rpc = await original();
  const { Atom } = await import("effect/reactivity");
  const yes = Atom.make(true);
  return {
    ...rpc,
    triggerIntakePollNow: state.poll,
    factoryIntakeEnvironment: {
      ...rpc.factoryIntakeEnvironment,
      triggerPollNow: { permissionAtom: () => yes },
    } as never,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    dataUpdatedAt: Date.now(),
    data:
      query === "workers"
        ? { workers: [], canManageFleet: state.manageWorkers }
        : query === "scheduler" || query === "leases" || query === null
          ? null
          : query === "role"
            ? { principal: { actorId: state.actorId, rolesByProject: { alpha: [state.role] } } }
            : query === state.queries.get("intake")
              ? {
                  plugins: [
                    {
                      kind: "intake",
                      name: state.bugsnag ? "factory.intake.bugsnag" : "factory.intake.sentry",
                      secretNames: state.bugsnag
                        ? ["BUGSNAG_AUTH_TOKEN", "BUGSNAG_WEBHOOK_SECRET"]
                        : ["SENTRY_AUTH_TOKEN", "SENTRY_CLIENT_SECRET"],
                    },
                  ],
                  bindings: state.limited
                    ? [
                        {
                          projectId: "alpha",
                          pluginName: "factory.intake.sentry",
                          enabled: true,
                          updatedAtMs: 42,
                          config: { organizationSlug: "studio", projectSlug: "checkout" },
                          secretBindings: {},
                        },
                      ]
                    : [],
                  intakeSecretPrefix: "FACTORY_INTAKE_ALPHA_12345678__",
                }
              : query === state.queries.get("action")
                ? {
                    plugins: [{ kind: "action", name: "factory.action.notifications" }],
                    bindings: [],
                    alertChannel: state.alertChannel,
                    notificationTargets: [{ id: "ops", format: "generic" }],
                  }
                : {
                    cursors: state.limited
                      ? [
                          {
                            projectId: "alpha",
                            pluginName: "factory.intake.sentry",
                            lastPolledAtMs: 10,
                            rateLimitResetAtMs: state.deadline,
                            backoffAttempt: 2,
                          },
                        ]
                      : [],
                  },
    refresh: state.refresh,
    error: query === state.queries.get("intake") ? state.intakeError : null,
  })) as never,
}));
const view = (
  <ConnectionsPanel environmentId={EnvironmentId.make("env")} projectId={ProjectId.make("alpha")} />
);
describe("Workflow connections", () => {
  function reset() {
    vi.clearAllMocks();
    state.bugsnag = false;
    state.limited = false;
    state.deadline = 1900000000000;
    state.role = "owner";
    state.actorId = "alice";
    state.intakeError = null;
    state.allowed = true;
    state.manageWorkers = true;
    state.save.mockImplementation((_registry, _environment, input) =>
      Promise.resolve(AsyncResult.success({ binding: { ...input, updatedAtMs: 1 } })),
    );
  }
  it("keeps alert setup until dismissed and always warns about missed alerts", async () => {
    reset();
    const notice = () => (
      <AlertChannelNotice
        environmentId={EnvironmentId.make("env")}
        projectId={ProjectId.make("alpha")}
      />
    );
    await using screen = await render(notice());
    const warning = screen.getByText("Alerts go nowhere");
    expect(warning.query()).toBeNull();
    await expect
      .element(screen.getByRole("link", { name: "Choose where alerts go" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("link", { name: "Choose where alerts go" }));
    await vi.waitFor(() =>
      expect(screen.router?.state.location.searchStr).toContain("section=connections"),
    );
    await screen.rerender(<div />);
    screen.router?.history.back();
    await vi.waitFor(() => expect(screen.router?.state.location.href).toBe("/"));
    state.alertChannel.hasApprovedBuild = true;
    await screen.rerender(notice());
    await expect.element(screen.getByText("Optional")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await screen.rerender(<div />);
    await screen.rerender(notice());
    expect(screen.container.textContent).toBe("");
    state.alertChannel.hasApprovedBuild = false;
    state.alertChannel.undeliveredAlerts = 1;
    await screen.rerender(notice());
    await expect.element(warning).toBeVisible();
    state.alertChannel.undeliveredAlerts = 0;
    window.localStorage.removeItem("factory.alertSetup.env.alpha");
  });
  it("opens Workers from Connections with no request or extra click and honors fleet policy", async () => {
    reset();
    await using screen = await render(view);
    expect(screen.container.querySelector("#factory-workers")).not.toBeNull();
    await expect.element(screen.getByTestId("enroll-submit-button")).toBeVisible();
    expect(state.placement).not.toHaveBeenCalled();
    expect(state.checkpoints).not.toHaveBeenCalled();
    state.manageWorkers = false;
    await screen.rerender(
      <ConnectionsPanel
        environmentId={EnvironmentId.make("restricted")}
        projectId={ProjectId.make("alpha")}
      />,
    );
    expect(screen.getByTestId("enroll-submit-button").query()).toBeNull();
    expect(screen.getByTestId("worker-admin-toggle").query()).toBeNull();
  });
  it("reviews an intake binding, rejects raw values and saves paused by default", async () => {
    reset();
    await using screen = await render(view);
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await userEvent.fill(screen.getByLabelText("Organization slug"), "studio");
    await userEvent.fill(screen.getByLabelText("Project slug"), "checkout");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await userEvent.fill(screen.getByLabelText("SENTRY_AUTH_TOKEN"), "not-a-reference");
    await expect.element(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await userEvent.fill(
      screen.getByLabelText("SENTRY_AUTH_TOKEN"),
      "FACTORY_INTAKE_ALPHA_12345678__TOKEN",
    );
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(state.save).not.toHaveBeenCalled();
    state.save.mockImplementationOnce((_registry, _environment, input) =>
      Promise.resolve(
        AsyncResult.success({ binding: { ...input, projectId: "foreign", updatedAtMs: 1 } }),
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: "Save paused" }));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Save unconfirmed. Refresh and check the connection before retrying.");
    await userEvent.click(screen.getByRole("button", { name: "Save paused" }));
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Configuration saved with intake paused.");
    expect(state.save.mock.calls[0]![2]).toEqual({
      projectId: "alpha",
      pluginName: "factory.intake.sentry",
      enabled: false,
      expectedUpdatedAtMs: null,
      config: { organizationSlug: "studio", projectSlug: "checkout" },
      secretBindings: { SENTRY_AUTH_TOKEN: "FACTORY_INTAKE_ALPHA_12345678__TOKEN" },
    });
  });
  it("keeps Bugsnag testing separate from real intake and rejects shared secret references", async () => {
    reset();
    state.bugsnag = true;
    await using screen = await render(view);
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await userEvent.fill(screen.getByLabelText("Bugsnag project ID"), "..");
    await expect.element(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await userEvent.fill(screen.getByLabelText("Bugsnag project ID"), "  checkout  ");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    const signing = screen.getByLabelText("BUGSNAG_WEBHOOK_SECRET");
    await userEvent.fill(signing, "FACTORY_INTAKE_ALPHA_12345678__BUGSNAG_AUTH_TOKEN");
    await expect.element(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await userEvent.fill(signing, "FACTORY_INTAKE_ALPHA_12345678__SIGNING");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await userEvent.click(screen.getByRole("button", { name: "Save paused" }));
    await userEvent.click(screen.getByText("Test a signed webhook"));
    const panel = screen.getByTestId("factory.intake.bugsnag");
    expect(panel.element().textContent).toContain("X-Factory-Intake-Test: 1");
    expect(panel.element().textContent).toContain("Bugsnag-Integrity");
    expect(panel.element().textContent).not.toContain("Poll now");
    expect(state.save.mock.calls[0]![2].config).toEqual({ bugsnagProjectId: "checkout" });
  });
  it("distinguishes historical polls from the current configuration and shows the retry time", async () => {
    reset();
    state.limited = true;
    await using screen = await render(view);
    const panel = screen.getByTestId("factory.intake.sentry");
    await expect.element(screen.getByRole("button", { name: "Poll now" })).toBeDisabled();
    expect(panel.element().textContent).toContain("Poll limit");
    expect(panel.element().textContent).toContain(new Date(1900000000000).toLocaleString());
    expect(panel.element().textContent).toContain("No poll recorded for this configuration");
  });
  it("honors a new poll limit while a stale cursor refresh is still visible", async () => {
    reset();
    state.limited = true;
    state.deadline = 1;
    const resetAt = 1900000000000;
    state.poll.mockResolvedValueOnce(
      AsyncResult.success({
        cursor: {
          projectId: "alpha",
          pluginName: "factory.intake.sentry",
          rateLimitResetAtMs: resetAt,
        },
        ingestedCount: 0,
        deduplicatedCount: 0,
      }),
    );
    await using screen = await render(view);
    const poll = screen.getByRole("button", { name: "Poll now" });
    await userEvent.click(poll);
    await expect.element(poll).toBeDisabled();
    expect(screen.container.textContent).toContain(new Date(resetAt).toLocaleString());
    state.deadline = resetAt + 60_000;
    await screen.rerender(<ConnectionsPanel {...view.props} />);
    expect(screen.container.textContent).toContain(new Date(state.deadline).toLocaleString());
    expect(screen.container.textContent).not.toContain(new Date(resetAt).toLocaleString());
    expect(state.poll).toHaveBeenCalledTimes(1);
  });
  it("uses a confirmed poll time until history catches up", async () => {
    reset();
    state.limited = true;
    state.deadline = 1;
    state.poll.mockResolvedValueOnce(
      AsyncResult.success({
        cursor: {
          projectId: "alpha",
          pluginName: "factory.intake.sentry",
          lastPolledAtMs: 1800000000000,
          rateLimitResetAtMs: null,
        },
        ingestedCount: 1,
        deduplicatedCount: 0,
      }),
    );
    await using screen = await render(view);
    const source = screen.getByTestId("factory.intake.sentry");
    expect(source.element().textContent).toContain("No poll recorded for this configuration");
    await userEvent.click(screen.getByRole("button", { name: "Poll now" }));
    expect(source.element().textContent).not.toContain("No poll recorded for this configuration");
    expect(source.element().textContent).toContain(new Date(1800000000000).toLocaleString());
  });
  it("allows an expired cooldown but rejects another source's poll receipt", async () => {
    reset();
    state.limited = true;
    state.deadline = 1;
    state.poll.mockResolvedValueOnce(
      AsyncResult.success({
        cursor: { projectId: "alpha", pluginName: "factory.intake.bugsnag" },
        ingestedCount: 7,
        deduplicatedCount: 0,
      }),
    );
    await using screen = await render(view);
    expect(screen.getByTestId("factory.intake.sentry").element().textContent).not.toContain(
      "Poll limit",
    );
    await userEvent.click(screen.getByRole("button", { name: "Poll now" }));
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Poll unconfirmed. Refresh to check this source before retrying.");
  });
  it("stores a filtered rule against an approved destination only on explicit save", async () => {
    reset();
    await using screen = await render(view);
    await userEvent.click(screen.getByRole("button", { name: "Add rule" }));
    await userEvent.fill(screen.getByLabelText("Workflow ID"), "checkout");
    await userEvent.click(screen.getByLabelText("Send workflow notifications"));
    expect(state.save).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Save rules" }));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Rules saved and enabled.");
    expect(state.save.mock.calls[0]![2]).toEqual({
      projectId: "alpha",
      pluginName: FACTORY_NOTIFICATIONS_PLUGIN,
      enabled: true,
      expectedUpdatedAtMs: null,
      config: {
        rules: [{ target: "ops", trigger: "done", workflowId: "checkout", enabled: true }],
      },
    });
  });
  it("scopes the source, notification and poll caches to the current operator", async () => {
    reset();
    state.queries.clear();
    await using screen = await render(view);
    const first = new Map(state.queries);
    state.actorId = "bob";
    state.queries.clear();
    await screen.rerender(<ConnectionsPanel {...view.props} />);
    for (const key of ["intake", "action", "cursor"]) {
      expect(first.get(key)).toBeDefined();
      expect(state.queries.get(key)).toBeDefined();
      expect.soft(first.get(key) === state.queries.get(key), key).toBe(false);
    }
  });
  it("keeps unsaved source and notification settings out of another operator's session", async () => {
    reset();
    await using screen = await render(view);
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await userEvent.fill(screen.getByLabelText("Organization slug"), "alice-only");
    await userEvent.click(screen.getByRole("button", { name: "Add rule" }));
    await userEvent.fill(screen.getByLabelText("Workflow ID"), "alice-only");
    state.actorId = "bob";
    await screen.rerender(<ConnectionsPanel {...view.props} />);
    expect(screen.getByTestId("source-wizard").query()).toBeNull();
    expect(screen.getByLabelText("Workflow ID").query()).toBeNull();
    await expect.element(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
    expect(state.save).not.toHaveBeenCalled();
  });
  it("hides cached source details and the open wizard after an intake access error", async () => {
    reset();
    state.limited = true;
    await using screen = await render(view);
    await userEvent.click(screen.getByRole("button", { name: "Configure" }));
    state.intakeError = "Access revoked";
    await screen.rerender(<ConnectionsPanel {...view.props} />);
    await expect.element(screen.getByText("Access revoked")).toBeVisible();
    expect(screen.getByTestId("factory.intake.sentry").query()).toBeNull();
    expect(screen.getByTestId("source-wizard").query()).toBeNull();
    expect(screen.container.textContent).not.toContain("studio/checkout");
  });
  it("keeps both editors read-only for nonoperators", async () => {
    reset();
    state.role = "pm";
    await using screen = await render(view);
    await expect.element(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Add rule" })).toBeDisabled();
  });
});
