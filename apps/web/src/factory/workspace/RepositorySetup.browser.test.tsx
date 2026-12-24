import "../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_REPOSITORY_PLUGIN, FactoryPluginError } from "@t3tools/contracts/factoryPlugins";
import * as Cause from "effect/Cause";
import { RegistryContext } from "@effect/atom-react";
import type * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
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
  list: vi.fn(),
  saveFiles: vi.fn(),
  canSaveFiles: true,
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
      saveFirstVersion: { permissionAtom: () => (state.canSaveFiles ? yes : no) },
    } as never,
    saveConnection: state.save,
    readFirstVersion: state.list,
    saveFirstVersion: state.saveFiles,
  };
});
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
  state.canSaveFiles = true;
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
    expect(state.list).not.toHaveBeenCalled();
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

const file = (path: string, hold?: string) => ({ path, bytes: 1024, ...(hold ? { hold } : {}) });
const listing = (over: object = {}) =>
  AsyncResult.success({
    status: "ready",
    fingerprint: "a".repeat(64),
    files: [
      file("index.html"),
      file("src/app.js"),
      file(".env", "secret"),
      file("a.mov", "too_large"),
      { ...file("keep.pem", "secret"), keptByIgnore: true },
    ],
    leftOut: ["node_modules"],
    suggestedIgnore: false,
    needsName: false,
    ...over,
  });
const saved = () => state.saveFiles.mock.calls.at(-1)?.[3];

it("does not save an administrator's folder from the owner checklist", async () => {
  prepare();
  state.setup = { projectId, repoPath: config.repoPath, status: "not_git", managed: true };
  await using screen = await render(<RepositorySetup {...props} />);
  expect(screen.getByRole("button", { name: "Save a first version" }).query()).toBeNull();
  expect(screen.container.textContent).toContain("not a Git checkout");
  expect(screen.container.textContent).toContain("server administrator");
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(state.list).not.toHaveBeenCalled();
});

it("explains missing Git access and can refresh after setup elsewhere", async () => {
  prepare();
  state.canSaveFiles = false;
  state.setup = { projectId, repoPath: config.repoPath, status: "not_git" };
  await using screen = await render(<RepositorySetup {...props} />);
  await expect.element(screen.getByRole("button", { name: "Save a first version" })).toBeDisabled();
  expect(screen.container.textContent).toContain(
    "Ask the administrator for permission to change source control",
  );
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(state.list).not.toHaveBeenCalled();
  expect(state.save).not.toHaveBeenCalled();
});

it("saves the ticked files in two clicks and moves on to the repository", async () => {
  prepare();
  state.setup = { projectId, repoPath: config.repoPath, status: "not_git" };
  state.list.mockResolvedValue(listing());
  state.saveFiles.mockResolvedValue(AsyncResult.success({ status: "saved" }));
  await using viewer = await render(<RepositorySetup {...props} canManage={false} />);
  expect(viewer.container.textContent).not.toContain(config.repoPath);
  expect(viewer.container.querySelector("button")).toBeNull();
  expect(state.query).not.toHaveBeenCalled();
  await viewer.unmount();
  await using screen = await render(<RepositorySetup {...props} />);
  expect(screen.container.textContent).toContain("no saved version yet");
  await userEvent.click(screen.getByRole("button", { name: "Choose another folder" }));
  expect(useCommandPaletteStore.getState().openIntent).toMatchObject({
    kind: "team-project",
    environmentId: props.environmentId,
  });
  useCommandPaletteStore.setState({ open: false, openIntent: null });
  await userEvent.click(screen.getByRole("button", { name: "Save a first version" }));
  await expect
    .element(screen.getByRole("heading", { name: "Choose the files to save" }))
    .toHaveFocus();
  expect(state.saveFiles).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("status")).toMatchTextContent(/2 of 5 files · 2\.00 KB/);
  await expect.element(screen.getByRole("checkbox", { name: /^index\.html/ })).toBeChecked();
  const secret = screen.getByRole("checkbox", { name: /^\.env This may hold a password/ });
  await expect.element(secret).not.toBeChecked();
  await expect
    .element(screen.getByRole("checkbox", { name: /^a\.mov Larger than 10 MB/ }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("checkbox", { name: /^keep\.pem.*a later version can include it/ }))
    .not.toBeChecked();
  expect(screen.container.textContent).toContain("Left out: node_modules");
  expect(screen.container.textContent).toContain("stay out of later versions");
  await userEvent.click(screen.getByRole("button", { name: "Save 2 files" }));
  expect(state.saveFiles.mock.calls).toEqual([
    [
      expect.anything(),
      environmentId,
      config.repoPath,
      { projectId, fingerprint: "a".repeat(64), paths: ["index.html", "src/app.js"] },
    ],
  ]);
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(state.save).not.toHaveBeenCalled();
  state.setup = { ...config, projectId, status: "unbound", expectedUpdatedAtMs: null };
  await screen.rerender(<RepositorySetup {...props} />);
  await expect.element(screen.getByRole("button", { name: "Use this repository" })).toHaveFocus();
  await expect.element(screen.getByText("First version saved.")).toBeVisible();
  state.setup = { ...config, projectId, status: "configured", expectedUpdatedAtMs: 1 };
  await screen.rerender(<RepositorySetup {...props} />);
  await expect.element(screen.getByText("First version saved.")).not.toBeInTheDocument();
});

it("explains the ignore file only while it is chosen, and counts what the list leaves out", async () => {
  prepare();
  state.setup = { projectId, repoPath: config.repoPath, status: "not_git" };
  state.list.mockResolvedValue(
    listing({ files: [file(".gitignore"), file("a.js")], suggestedIgnore: true, moreLeftOut: 3 }),
  );
  await using screen = await render(<RepositorySetup {...props} />);
  await userEvent.click(screen.getByRole("button", { name: "Save a first version" }));
  await expect.element(screen.getByText(/node_modules and 3 more/)).toBeVisible();
  const why = screen.getByText(/is a new file/);
  await expect.element(why).toBeVisible();
  await userEvent.click(screen.getByRole("checkbox", { name: /^\.gitignore/ }));
  expect(why.query()).toBeNull();
});

it("keeps each choice when the folder changes, and asks again about a file that now looks secret", async () => {
  prepare();
  state.setup = { ...config, projectId, status: "no_commit", expectedUpdatedAtMs: null };
  state.list.mockResolvedValueOnce(listing({ needsName: true }));
  state.saveFiles.mockResolvedValueOnce(AsyncResult.success({ status: "changed" }));
  await using screen = await render(<RepositorySetup {...props} />);
  await userEvent.click(screen.getByRole("button", { name: "Save a first version" }));
  await userEvent.click(screen.getByRole("checkbox", { name: /^index\.html/ }));
  await userEvent.click(screen.getByRole("checkbox", { name: /^\.env This may hold a password/ }));
  const save = screen.getByRole("button", { name: "Save 2 files" });
  await expect.element(save).toBeDisabled();
  await userEvent.fill(screen.getByLabelText("Your name"), " Kim ");
  state.list.mockResolvedValueOnce(
    listing({
      fingerprint: "b".repeat(64),
      files: [
        file("index.html"),
        file("new.css"),
        file("src/app.js", "secret"),
        file(".env", "secret"),
        file("keep.pem"),
      ],
    }),
  );
  await userEvent.click(save);
  expect(saved()).toEqual({
    projectId,
    fingerprint: "a".repeat(64),
    paths: ["src/app.js", ".env"],
    name: "Kim",
  });
  await expect
    .element(screen.getByRole("alert"))
    .toMatchTextContent(/Something in this folder changed/);
  await expect.element(screen.getByRole("alert")).toHaveFocus();
  for (const [name, checked] of [
    [/^index\.html/, false],
    [/^new\.css/, true],
    [/^src\/app\.js This may hold a password/, false],
    [/^\.env This may hold a password/, true],
    // Left out before, and no longer marked: still the person's choice.
    [/^keep\.pem/, false],
  ] as const) {
    const box = screen.getByRole("checkbox", { name });
    await expect.element(box).toHaveAttribute("aria-checked", String(checked));
  }
  state.saveFiles.mockResolvedValueOnce(AsyncResult.success({ status: "saved" }));
  await userEvent.click(screen.getByRole("button", { name: "Save 2 files" }));
  expect(saved()).toEqual({
    projectId,
    fingerprint: "b".repeat(64),
    paths: ["new.css", ".env"],
  });
});

it("rechecks the folder after a lost confirmation without saving twice", async () => {
  prepare();
  state.setup = { projectId, repoPath: config.repoPath, status: "not_git" };
  state.list.mockResolvedValue(listing());
  state.saveFiles.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Disconnected"))));
  await using screen = await render(<RepositorySetup {...props} />);
  await userEvent.click(screen.getByRole("button", { name: "Save a first version" }));
  await userEvent.click(screen.getByRole("button", { name: "Save 2 files" }));
  await expect.element(screen.getByRole("alert")).toMatchTextContent(/Refresh/);
  expect(state.refresh).toHaveBeenCalledTimes(1);
  state.setup = { ...config, projectId, status: "unbound", expectedUpdatedAtMs: null };
  await screen.rerender(<RepositorySetup {...props} />);
  expect(screen.getByRole("alert").query()).toBeNull();
  expect(state.saveFiles).toHaveBeenCalledTimes(1);
  expect(state.save).not.toHaveBeenCalled();
});

it("says why a folder cannot be saved and lets the owner choose another one", async () => {
  prepare();
  state.setup = { projectId, repoPath: config.repoPath, status: "not_git" };
  const refuse = (reason: string, folder: string) =>
    state.list.mockResolvedValueOnce(
      AsyncResult.success({ status: "refused", reason, folders: [folder] }),
    );
  await using screen = await render(<RepositorySetup {...props} />);
  const open = screen.getByRole("button", { name: "Save a first version" });
  refuse("too_big", "video");
  await userEvent.click(open);
  await expect
    .element(screen.getByRole("alert"))
    .toMatchTextContent(/larger than 200 MB together, most of it in: video/);
  await expect.element(screen.getByRole("alert")).toHaveFocus();
  refuse("contains_repository", "old");
  await userEvent.click(open);
  await expect.element(screen.getByRole("alert")).toMatchTextContent(/in this folder: old/);
  await expect.element(screen.getByRole("alert")).toHaveFocus();
  // The same answer again is announced again.
  refuse("staged", "notes.txt");
  await userEvent.click(open);
  await expect.element(screen.getByRole("alert")).toMatchTextContent(/notes\.txt.*with Git/);
  const first = screen.getByRole("alert").element();
  refuse("staged", "notes.txt");
  await userEvent.click(open);
  await expect.element(screen.getByRole("alert")).toHaveFocus();
  expect(screen.getByRole("alert").element()).not.toBe(first);

  state.failure = new FactoryPluginError({
    reason: "invalid_config",
    repositoryIssue: "checkout",
    outerFolder: "/dev/everything",
    message: "x",
  });
  await screen.rerender(<RepositorySetup {...props} />);
  await expect
    .element(screen.getByRole("alert"))
    .toMatchTextContent(/This folder is part of a larger project: \/dev\/everything/);
  await userEvent.click(screen.getByRole("button", { name: "Choose another folder" }));
  expect(useCommandPaletteStore.getState().openIntent).toMatchObject({ kind: "team-project" });
  useCommandPaletteStore.setState({ open: false, openIntent: null });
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

it("says how a website without a build step is checked and what is left out", async () => {
  prepare();
  await using screen = await render(
    <RepositorySetup
      {...props}
      simplified
      webBuildCommand="static"
      plainSite={{ leftOut: 4, leftOutNames: ["a.docx", "b.docx", "c.docx"] }}
    />,
  );
  await expect
    .element(screen.getByText(/No build step\. Factory opens index\.html as it is\./))
    .toBeVisible();
  await expect
    .element(
      screen.getByText(
        "4 files are left out because they aren’t web files: a.docx, b.docx, c.docx, …",
      ),
    )
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Use this folder and check builds" }));
  expect(state.save.mock.calls[1]?.[2]).toMatchObject({ config: webPreset("static") });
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
