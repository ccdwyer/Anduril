import "../../index.css";
import {
  EnvironmentId,
  ProjectId,
  FACTORY_REPOSITORY_PLUGIN,
  FactoryPluginError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { RegistryContext } from "@effect/atom-react";
import { type Atom, AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { useCommandPaletteStore } from "../../commandPaletteStore";
import { RepositorySetup } from "./RepositorySetup";
import { webPreset } from "./WebVerifierRepair";

const state = vi.hoisted(() => ({
  setup: {} as Record<string, unknown>,
  failure: null as Error | null,
  save: vi.fn(),
  init: vi.fn(),
  canInit: true,
  canSave: true,
  canSaveAtom: undefined as Atom.Writable<boolean> | undefined,
  query: vi.fn(),
  refresh: vi.fn(),
  publish: vi.fn(),
}));
vi.mock(import("./connectionRpc"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const yes = Atom.make(true);
  const no = Atom.make(false);
  state.canSaveAtom = Atom.make(true);
  const canSave = state.canSaveAtom;
  return {
    ...(await original()),
    createConnectionsQuery: () => state.query as never,
    connectionQueries: {
      save: { permissionAtom: () => (state.canSave ? (canSave ?? yes) : no) },
    } as never,
    saveConnection: state.save,
  };
});
vi.mock(import("../../state/sourceControlActions"), async (original) => ({
  ...(await original()),
  useVcsInitAction: () =>
    ({ run: state.init, isAllowed: state.canInit, isPending: false }) as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: { repositorySetup: state.setup },
    error: state.failure?.message ?? null,
    failure: state.failure,
    isPending: false,
    refresh: state.refresh,
  })) as never,
}));
const projectId = ProjectId.make("checkout");
const environmentId = EnvironmentId.make("development");
const config = {
  repoPath: "/dev/checkout",
  repo: "team/app",
  baseBranch: "trunk",
  worktreeRoot: "/dev/worktrees",
};
const props = { projectId, environmentId, actorId: "alice", canManage: true, refresh: vi.fn() };
function prepare() {
  vi.clearAllMocks();
  state.canInit = true;
  state.canSave = true;
  state.failure = null;
  state.setup = { ...config, projectId, status: "unbound", expectedUpdatedAtMs: null };
  state.save.mockImplementation((_registry, _env, input) =>
    Promise.resolve(AsyncResult.success({ binding: { ...input, enabled: true, updatedAtMs: 42 } })),
  );
  state.publish.mockResolvedValue(true);
}

it("does not promise local delivery for an unconfirmed folder", async () => {
  prepare();
  state.setup = { ...state.setup, repo: "" };
  await using screen = await render(<RepositorySetup {...props} />);
  expect(screen.container.textContent).not.toContain("Add to my project");
});

it("needs one owner action with no typing to confirm a detected repository", async () => {
  prepare();
  await using screen = await render(<RepositorySetup {...props} />);
  expect(state.query).toHaveBeenCalledWith({
    environmentId,
    input: { projectId, kind: "harness" },
  });
  expect(state.save).not.toHaveBeenCalled();
  expect(screen.container.textContent).toContain(config.repoPath);
  for (const value of [config.repo, config.baseBranch, config.worktreeRoot])
    expect(screen.container.querySelector(`input[value="${value}"]`)).not.toBeNull();
  const clicks = vi.fn();
  screen.container.addEventListener("click", clicks);
  await userEvent.click(screen.getByRole("button", { name: "Use this repository" }));
  expect(clicks).toHaveBeenCalledTimes(1);
  expect(state.save).toHaveBeenCalledTimes(1);
  expect(state.save.mock.calls[0]?.slice(1)).toEqual([
    environmentId,
    { projectId, pluginName: FACTORY_REPOSITORY_PLUGIN, expectedUpdatedAtMs: null, config },
  ]);
  expect(props.refresh).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("status").query()?.textContent).toBe("Configured");
  await expect.element(screen.getByRole("button", { name: "Use this repository" })).toBeDisabled();
  state.setup = { ...state.setup, status: "configured", expectedUpdatedAtMs: 42 };
  await screen.rerender(<RepositorySetup {...props} />);
  const branch = screen.getByLabelText("Base branch");
  const save = screen.getByRole("button", { name: "Use this repository" });
  await userEvent.fill(branch, "release");
  expect(save.element()).not.toBeDisabled();
  await userEvent.fill(branch, " " + config.baseBranch + " ");
  expect(save.element()).toBeDisabled();
  await userEvent.fill(branch, config.baseBranch);
  expect(save.element()).toBeDisabled();
  expect(screen.getByRole("status").query()?.textContent).toBe("Configured");
  state.setup = { ...state.setup, baseBranch: "stable", expectedUpdatedAtMs: 43 };
  await screen.rerender(<RepositorySetup {...props} />);
  expect((branch.element() as HTMLInputElement).value).toBe("stable");
  expect(screen.getByRole("alert").query()).toBeNull();
  // A restored project can return to its state before the owner confirmed this checkout.
  state.setup = { ...state.setup, status: "unbound", expectedUpdatedAtMs: null };
  await screen.rerender(<RepositorySetup {...props} />);
  expect(screen.getByRole("status").query()).toBeNull();
  expect(screen.getByRole("button", { name: "Use this repository" }).element()).not.toBeDisabled();
  expect(state.save).toHaveBeenCalledTimes(1);
});

it.each([
  ["invalid_branch", "Choose a local base branch"],
  ["invalid_worktree", "Choose a writable absolute worktree directory"],
])("explains %s before an owner tries to save", async (status, hint) => {
  prepare();
  state.setup = { ...state.setup, status, expectedUpdatedAtMs: 1 };
  await using screen = await render(<RepositorySetup {...props} />);
  expect(screen.container.textContent).toContain(hint);
  expect(state.save).not.toHaveBeenCalled();
});

it.each([
  ["checkout", "Use the Git checkout at the current project folder."],
  ["origin", "Use a single origin push URL matching the repository."],
] as const)(
  "gives the owner the %s fix when Git inspection fails",
  async (repositoryIssue, hint) => {
    prepare();
    state.failure = new FactoryPluginError({
      reason: "invalid_config",
      repositoryIssue,
      message: "Cannot inspect Git",
    });
    await using screen = await render(<RepositorySetup {...props} />);
    expect(screen.getByRole("alert").element().textContent).toContain(hint);
    expect(screen.container.textContent).not.toContain("Ask a project owner");
    expect(screen.container.textContent).not.toContain(config.repoPath);
    await screen.getByRole("button", { name: "Refresh" }).click();
    expect(state.refresh).toHaveBeenCalledTimes(1);
    expect(state.init).not.toHaveBeenCalled();
    expect(state.save).not.toHaveBeenCalled();
  },
);

it("preserves an edited binding after the effective push target is refused", async () => {
  prepare();
  state.setup = { ...state.setup, status: "configured", expectedUpdatedAtMs: 17 };
  const pending = Promise.withResolvers<unknown>();
  state.save.mockReturnValueOnce(pending.promise);
  await using screen = await render(<RepositorySetup {...props} />);
  await userEvent.fill(screen.getByLabelText("Repository"), "other/app");
  await userEvent.fill(screen.getByLabelText("Base branch"), "release");
  await userEvent.fill(screen.getByLabelText("Folder for build copies"), "/dev/staging");
  const save = screen.getByRole("button", { name: "Use this repository" });
  save.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(save).toBeDisabled();
  pending.resolve(
    AsyncResult.failure(
      Cause.fail(
        new FactoryPluginError({
          reason: "invalid_config",
          repositoryIssue: "origin",
          message: "Rejected",
        }),
      ),
    ),
  );
  await expect.element(save).toBeEnabled();
  expect(document.activeElement).toBe(save.element());
  expect(state.save.mock.calls[0]?.[2]).toMatchObject({
    expectedUpdatedAtMs: 17,
    config: { ...config, repo: "other/app", baseBranch: "release", worktreeRoot: "/dev/staging" },
  });
  expect(screen.getByRole("alert").query()?.textContent).toContain("origin");
  await expect.element(screen.getByLabelText("Base branch")).toHaveValue("release");
  expect(props.refresh).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Use this repository" }));
  expect((screen.getByLabelText("Base branch").element() as HTMLInputElement).value).toBe(
    "release",
  );
  await userEvent.fill(screen.getByLabelText("Base branch"), "stable");
  await userEvent.click(screen.getByRole("button", { name: "Use this repository" }));
  expect(state.save.mock.calls[2]?.[2].expectedUpdatedAtMs).toBe(42);
});

it.each(["trunk", " release "])(
  "recovers a lost confirmation for %s without saving twice",
  async (baseBranch) => {
    prepare();
    state.save.mockRejectedValueOnce(new Error("Disconnected"));
    await using screen = await render(<RepositorySetup {...props} />);
    if (baseBranch !== config.baseBranch)
      await userEvent.fill(screen.getByLabelText("Base branch"), baseBranch);
    const confirm = screen.getByRole("button", { name: "Use this repository" });
    await userEvent.click(confirm);
    expect(screen.getByRole("alert").query()?.textContent).toContain("Could not confirm");
    expect(state.refresh).toHaveBeenCalledTimes(1);
    state.setup = {
      ...state.setup,
      status: "configured",
      baseBranch: baseBranch.trim(),
      expectedUpdatedAtMs: 42,
    };
    await screen.rerender(<RepositorySetup {...props} />);
    expect(screen.getByRole("status").query()?.textContent).toBe("Configured");
    expect(screen.getByRole("alert").query()).toBeNull();
    await expect.element(confirm).toBeDisabled();
    expect(state.save).toHaveBeenCalledTimes(1);
    state.setup = { ...state.setup, baseBranch: "hotfix", expectedUpdatedAtMs: 43 };
    await screen.rerender(<RepositorySetup {...props} />);
    expect(screen.getByRole("alert").query()).toBeNull();
    await expect.element(screen.getByLabelText("Base branch")).toHaveValue("hotfix");
    await userEvent.fill(screen.getByLabelText("Base branch"), "stable");
    await userEvent.click(confirm);
    expect(state.save.mock.calls[1]?.[2].expectedUpdatedAtMs).toBe(43);
  },
);

it("explains a read-only connection before the owner can confirm settings", async () => {
  prepare();
  // The real permission atom updates in place when the connection's scopes change.
  const registry = AtomRegistry.make();
  const allowed = state.canSaveAtom!;
  registry.set(allowed, false);
  await using screen = await render(
    <RegistryContext value={registry}>
      <RepositorySetup {...props} />
    </RegistryContext>,
  );
  const save = screen.getByRole("button", { name: "Use this repository" });
  await expect.element(save).toBeDisabled();
  expect(screen.container.textContent).toContain("Ask the administrator for permission to operate");
  registry.set(allowed, true);
  await expect.element(save).toBeEnabled();
  expect(screen.container.textContent).not.toContain("read-only connection");
  expect(state.save).not.toHaveBeenCalled();
});

it("does not transfer unsaved changes between owners of the same checkout", async () => {
  prepare();
  await using screen = await render(<RepositorySetup {...props} />);
  await userEvent.fill(screen.getByLabelText("Base branch"), "release");
  await screen.rerender(<RepositorySetup {...props} actorId="bob" />);
  expect((screen.getByLabelText("Base branch").element() as HTMLInputElement).value).toBe("trunk");
  expect(state.save).not.toHaveBeenCalled();
});

it("hides stale paths while disconnected and restores edits only while ownership persists", async () => {
  prepare();
  await using screen = await render(<RepositorySetup {...props} />);
  await userEvent.fill(screen.getByLabelText("Base branch"), "release");
  state.failure = new Error("Disconnected");
  await screen.rerender(<RepositorySetup {...props} />);
  expect(screen.container.textContent).not.toContain(config.repoPath);
  expect(screen.container.querySelector("input")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  state.failure = null;
  await screen.rerender(<RepositorySetup {...props} />);
  expect((screen.getByLabelText("Base branch").element() as HTMLInputElement).value).toBe(
    "release",
  );
  state.failure = new FactoryPluginError({ reason: "not_permitted", message: "Owner required" });
  await screen.rerender(<RepositorySetup {...props} />);
  expect(screen.container.textContent).not.toContain(config.repoPath);
  expect(screen.container.querySelector("input")).toBeNull();
  state.failure = null;
  await screen.rerender(<RepositorySetup {...props} />);
  await expect.element(screen.getByLabelText("Base branch")).toHaveValue("trunk");
  expect(state.save).not.toHaveBeenCalled();
});

it.each(["trunk", "stable"])(
  "refreshes a refused save after another owner confirms %s during submission",
  async (branch) => {
    prepare();
    state.save.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new FactoryPluginError({
            reason: "invalid_config",
            message: "This connection changed. Reload before saving.",
          }),
        ),
      ),
    );
    await using screen = await render(<RepositorySetup {...props} />);
    const save = screen.getByRole("button", { name: "Use this repository" });
    await userEvent.click(save);
    expect(state.refresh).toHaveBeenCalledTimes(1);
    state.setup = {
      ...state.setup,
      status: "configured",
      baseBranch: branch,
      expectedUpdatedAtMs: 42,
    };
    await screen.rerender(<RepositorySetup {...props} />);
    await expect.element(screen.getByLabelText("Base branch")).toHaveValue("trunk");
    await expect.element(save).toBeDisabled();
    if (branch === "trunk") {
      expect(screen.getByRole("status").query()?.textContent).toBe("Configured");
      expect(screen.getByRole("alert").query()).toBeNull();
    } else {
      expect(screen.getByRole("alert").query()?.textContent).toContain(
        "Repository settings changed",
      );
      expect(screen.getByRole("status").query()).toBeNull();
    }
    expect(state.save).toHaveBeenCalledTimes(1);
  },
);

it("requires review after another owner changes the repository during editing", async () => {
  prepare();
  await using screen = await render(<RepositorySetup {...props} />);
  await userEvent.fill(screen.getByLabelText("Base branch"), "release");
  state.failure = new FactoryPluginError({
    reason: "invalid_config",
    message: "This connection changed. Reload before saving.",
  });
  await screen.rerender(<RepositorySetup {...props} />);
  expect(screen.container.textContent).not.toContain(config.repoPath);
  expect(screen.getByRole("alert").query()?.textContent).toContain("Repository settings changed");
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  state.failure = null;
  state.setup = {
    ...state.setup,
    status: "configured",
    baseBranch: "stable",
    expectedUpdatedAtMs: 42,
  };
  await screen.rerender(<RepositorySetup {...props} />);
  expect(screen.getByRole("alert").query()?.textContent).toContain("Repository settings changed");
  await expect.element(screen.getByLabelText("Base branch")).toHaveValue("release");
  await expect.element(screen.getByRole("button", { name: "Use this repository" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await expect.element(screen.getByLabelText("Base branch")).toHaveValue("stable");
  expect(state.save).not.toHaveBeenCalled();
});

it("does not initialize an administrator's folder from the owner checklist", async () => {
  prepare();
  state.setup = { projectId, repoPath: config.repoPath, status: "not_git", managed: true };
  await using screen = await render(<RepositorySetup {...props} />);
  expect(screen.getByRole("button", { name: "Initialize Git" }).query()).toBeNull();
  expect(screen.container.textContent).toContain("not a Git checkout");
  expect(screen.container.textContent).toContain("server administrator");
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(state.init).not.toHaveBeenCalled();
});

it("explains missing Git access and can refresh after setup elsewhere", async () => {
  prepare();
  state.canInit = false;
  state.setup = { projectId, repoPath: config.repoPath, status: "not_git" };
  await using screen = await render(<RepositorySetup {...props} />);
  await expect.element(screen.getByRole("button", { name: "Initialize Git" })).toBeDisabled();
  expect(screen.container.textContent).toContain(
    "Ask the administrator for permission to change source control",
  );
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(state.init).not.toHaveBeenCalled();
  expect(state.save).not.toHaveBeenCalled();
});

it("rechecks the folder after a lost Git confirmation without initializing twice", async () => {
  prepare();
  state.setup = { projectId, repoPath: config.repoPath, status: "not_git" };
  state.init.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Disconnected"))));
  await using screen = await render(<RepositorySetup {...props} />);
  await userEvent.click(screen.getByRole("button", { name: "Initialize Git" }));
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert").query()?.textContent).toContain("Refresh");
  state.setup = { ...config, projectId, status: "no_commit", expectedUpdatedAtMs: null };
  await screen.rerender(<RepositorySetup {...props} />);
  expect(screen.getByRole("alert").query()).toBeNull();
  expect(screen.container.textContent).toContain("Create the first commit");
  expect(state.init).toHaveBeenCalledTimes(1);
  expect(state.save).not.toHaveBeenCalled();
});

it("offers Initialize Git before binding and shows no paths or actions to nonowners", async () => {
  prepare();
  state.setup = { projectId, repoPath: config.repoPath, status: "not_git" };
  state.init.mockResolvedValue(AsyncResult.success({}));
  await using viewer = await render(<RepositorySetup {...props} canManage={false} />);
  expect(viewer.container.textContent).not.toContain(config.repoPath);
  expect(viewer.container.querySelector("button")).toBeNull();
  expect(state.query).not.toHaveBeenCalled();
  await viewer.unmount();
  await using screen = await render(<RepositorySetup {...props} />);
  expect(screen.container.textContent).toContain("not a Git checkout");
  await userEvent.click(screen.getByRole("button", { name: "Choose another folder" }));
  expect(useCommandPaletteStore.getState().openIntent).toMatchObject({
    kind: "team-project",
    environmentId: props.environmentId,
  });
  useCommandPaletteStore.setState({ open: false, openIntent: null });
  await userEvent.click(screen.getByRole("button", { name: "Initialize Git" }));
  expect(state.init).toHaveBeenCalledTimes(1);
  expect(state.refresh).toHaveBeenCalled();
  expect(state.save).not.toHaveBeenCalled();
  state.setup = { ...config, projectId, status: "no_commit", expectedUpdatedAtMs: null };
  await screen.rerender(<RepositorySetup {...props} />);
  const refresh = screen.getByRole("button", { name: "Refresh" });
  await expect.element(refresh).toHaveFocus();
  await expect
    .element(refresh)
    .toHaveAccessibleDescription("Create the first commit in this folder, then refresh.");
});

it("confirms the repository and web verification in one action when a build command is detected", async () => {
  prepare();
  const command = "node build.mjs";
  await using screen = await render(<RepositorySetup {...props} webBuildCommand={command} />);
  const clicks = vi.fn();
  screen.container.addEventListener("click", clicks);
  await userEvent.click(
    screen.getByRole("button", {
      name: "Use this repository and verify web builds with node build.mjs",
    }),
  );
  expect(clicks).toHaveBeenCalledTimes(1);
  expect(state.save.mock.calls.map((call) => call[2])).toEqual([
    { projectId, pluginName: FACTORY_REPOSITORY_PLUGIN, expectedUpdatedAtMs: null, config },
    {
      projectId,
      pluginName: "factory.verifier.web",
      enabled: true,
      expectedUpdatedAtMs: null,
      secretBindings: {},
      config: webPreset(command),
    },
  ]);
  expect(screen.getByRole("alert").query()).toBeNull();
});

it("publishes the recommended workflow with the repository and browser check in one action", async () => {
  prepare();
  await using screen = await render(
    <RepositorySetup
      {...props}
      simplified
      publishWorkflow={state.publish}
      webBuildCommand="node build.mjs"
    />,
  );
  await expect
    .element(
      screen.getByText("Also turns on the recommended build steps. You can change them later."),
    )
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Use this folder and check builds" }));
  await vi.waitFor(() => expect(state.publish).toHaveBeenCalledOnce());
  expect(state.save.mock.calls.map((call) => call[2].pluginName)).toEqual([
    FACTORY_REPOSITORY_PLUGIN,
    "factory.verifier.web",
  ]);
  expect(state.publish.mock.invocationCallOrder[0]).toBeGreaterThan(
    state.save.mock.invocationCallOrder[1]!,
  );
  expect(props.refresh).toHaveBeenCalledWith(true);
});

it("keeps choosing the repository without web verification", async () => {
  prepare();
  await using screen = await render(
    <RepositorySetup
      {...props}
      simplified
      publishWorkflow={state.publish}
      webBuildCommand="node build.mjs"
    />,
  );
  expect(screen.getByRole("textbox", { name: "Base branch" }).query()).toBeNull();
  await userEvent.click(screen.getByText("Advanced", { exact: true }));
  await expect.element(screen.getByRole("textbox", { name: "Base branch" })).toBeVisible();
  expect(state.save).not.toHaveBeenCalled();
  await userEvent.click(
    screen.getByRole("button", { name: "Use this repository without the browser check" }),
  );
  expect(state.save.mock.calls.map((call) => call[2].pluginName)).toEqual([
    FACTORY_REPOSITORY_PLUGIN,
  ]);
  // Without the browser check the recommended workflow could not run, so it is not published.
  expect(state.publish).not.toHaveBeenCalled();
});

it("says when the repository saved but web verification did not", async () => {
  prepare();
  state.save.mockImplementation((_registry, _env, input) =>
    Promise.resolve(
      input.pluginName === FACTORY_REPOSITORY_PLUGIN
        ? AsyncResult.success({ binding: { ...input, enabled: true, updatedAtMs: 42 } })
        : AsyncResult.failure(Cause.fail(new Error("offline"))),
    ),
  );
  await using screen = await render(
    <RepositorySetup {...props} publishWorkflow={state.publish} webBuildCommand="node build.mjs" />,
  );
  await userEvent.click(
    screen.getByRole("button", {
      name: "Use this repository and verify web builds with node build.mjs",
    }),
  );
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent(
      "Repository saved. The browser check is not on yet. Turn it on under Browser check.",
    );
  expect(state.publish).not.toHaveBeenCalled();
});
