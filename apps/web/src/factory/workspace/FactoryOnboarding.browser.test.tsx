import "../../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_ORG_WS_METHODS } from "@t3tools/contracts/factoryOrg";
import {
  FACTORY_PLUGIN_WS_METHODS,
  FACTORY_REPOSITORY_PLUGIN,
  type FactoryPluginsBindProjectInput,
} from "@t3tools/contracts/factoryPlugins";
import {
  FactoryProjectRole,
  FactoryRolesError,
  type ProjectMemberEntry,
  type FactoryRolesSetProjectRoleInput,
  FACTORY_ROLES_WS_METHODS,
} from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import type { ProjectMutation } from "@t3tools/contracts/project";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import * as Stream from "effect/Stream";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { OrgOperatorPanels } from "../org/OrgOperatorPanels";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  environmentConnected,
  installFakeEnvironment,
  publishProject,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const FIRST_PROJECT_ID = ProjectId.make("project-shop");
const BOARD = `/workflows?env=${ENVIRONMENT_ID}&factoryProject=${FIRST_PROJECT_ID}&section=board`;
const ownerId = SteeringAuthorId.make("chris");

// Effect's HTTP client keeps the first fetch it uses, so every test here goes through this one.
const currentFetch: typeof window.fetch = (url, init) => window.fetch(url, init);
let answerHttp = currentFetch;
const sharedFetch: typeof window.fetch = (url, init) => answerHttp(url, init);

/** A new server and its first owner, from an empty app or resumed where an earlier part ended. */
function firstOwner(resume?: "project added" | "repository confirmed") {
  const stack = new DisposableStack();
  stack.use(
    installFakeEnvironment([], {
      withoutProject: true,
      extraProjects: resume ? [{ id: FIRST_PROJECT_ID, title: "shop" }] : [],
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: resume ? "2026-01-01T00:00:00.000Z" : null,
  });
  stack.use(
    answerRpc(WS_METHODS.subscribeServerLifecycle, () =>
      Stream.concat(
        Stream.make({
          type: "welcome",
          payload: {
            environment: { environmentId: ENVIRONMENT_ID },
            cwd: "/workspace/render",
            projectName: "render",
            bootstrapStatus: "complete",
          },
        }),
        Stream.never,
      ),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.filesystemBrowse, () =>
      Effect.succeed({
        parentPath: "/workspace",
        entries: [{ fullPath: "/workspace/shop", name: "shop" }],
      }),
    ),
  );
  let projectId = resume && FIRST_PROJECT_ID;
  stack.use(
    answerRpc(WS_METHODS.projectsMutate, (input: ProjectMutation) => {
      if (input.type !== "project.create") throw new Error("Expected project creation");
      projectId = input.projectId;
      const project = {
        id: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: null,
        repositoryIdentity: null,
        scripts: [],
        deletedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      publishProject(project);
      return Effect.succeed(project);
    }),
  );
  let signedIn = resume === "repository confirmed";
  const actorId = ownerId;
  const members: ProjectMemberEntry[] = [];
  if (resume === "repository confirmed")
    members.push({
      actorId,
      projectId: FIRST_PROJECT_ID,
      displayName: "Chris",
      roles: ["owner"],
      updatedAtMs: 1,
    });
  const mutations: FactoryRolesSetProjectRoleInput[] = [];
  const state = "local-oidc-challenge";
  const redirectUri = location.origin + "/factory-oidc-callback.html";
  const authorize = vi.fn();
  stack.use(
    vi.spyOn(window, "open").mockReturnValue({
      opener: null,
      close: vi.fn(),
      location: { replace: authorize },
    } as unknown as Window),
  );
  const send = window.fetch;
  answerHttp = async (url, init) => {
    const path = new URL(url instanceof Request ? url.url : String(url), location.href).pathname;
    if (path === "/api/factory/computer-setup") {
      const tools = { platform: "darwin", git: "2.54.0", node: "24.0.0", npm: "11.0.0" };
      if (!projectId) return Response.json({ tools });
      return Response.json({
        tools,
        agentReady: false,
        project: {
          projectId,
          repository: "ready",
          fingerprint: "first",
          dependencies: [],
          approved: false,
          copyEnabled: false,
        },
      });
    }
    if (path === "/api/factory/identity") {
      const body = JSON.parse(String(init?.body));
      if (body.action === "start")
        return Response.json({
          redirectUri,
          authorizationUrl:
            "https://identity.example/authorize?" +
            new URLSearchParams({ state, redirect_uri: redirectUri }),
        });
      if (body.action === "finish" && body.code === "mock-proof" && body.state === state)
        signedIn = true;
      return Response.json({
        enabled: true,
        authenticated: signedIn,
        actorId: signedIn ? actorId : null,
        expiresAtMs: null,
      });
    }
    if (path === "/api/factory/team")
      return Response.json({
        projectId,
        actorId,
        members: members.map((entry) => ({ ...entry, locations: [] })),
        inbox: [],
      });
    if (path.startsWith("/api/factory/")) return new Response(null, { status: 404 });
    return send(url, init);
  };
  window.fetch = sharedFetch;
  stack.defer(() => {
    window.fetch = send;
    answerHttp = currentFetch;
  });
  stack.use(
    answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
      signedIn
        ? Effect.succeed({
            principal: {
              actorId,
              displayName: "Chris",
              globalOperator: true,
              rolesByProject: projectId && members.length ? { [projectId]: ["owner"] } : {},
            },
          })
        : Effect.fail(
            new FactoryRolesError({
              reason: "not_found",
              signInRequired: true,
              message: "Sign in",
            }),
          ),
    ),
  );
  const bindings: FactoryPluginsBindProjectInput[] = [];
  const saved = (name: string) =>
    resume === "repository confirmed" || bindings.some((input) => input.pluginName === name);
  const checkout = {
    repoPath: "/workspace/shop",
    repo: "",
    baseBranch: "main",
    worktreeRoot: "/workspace/worktrees",
  };
  stack.use(
    answerRpc(FACTORY_PLUGIN_WS_METHODS.list, () =>
      Effect.succeed({
        plugins: [],
        bindings: [],
        repositorySetup: {
          ...checkout,
          projectId,
          status: saved(FACTORY_REPOSITORY_PLUGIN) ? "configured" : "unbound",
          expectedUpdatedAtMs: saved(FACTORY_REPOSITORY_PLUGIN) ? 1 : null,
        },
      }),
    ),
  );
  stack.use(
    answerRpc(FACTORY_PLUGIN_WS_METHODS.bindProject, (input: FactoryPluginsBindProjectInput) => {
      bindings.push(input);
      return Effect.succeed({
        binding: { ...input, enabled: true, secretBindings: {}, updatedAtMs: bindings.length },
      });
    }),
  );
  stack.use(
    answerRpc(FACTORY_ROLES_WS_METHODS.listProjectMembers, () =>
      Effect.succeed({
        members: [...members],
        canBecomeOwner: signedIn && !members.length,
        submitterId: members.length ? actorId : null,
        readiness: {
          actorId,
          projectId,
          execution: true,
          actions: {
            queueBuild: "allowed",
            publishPreview: "allowed",
            openPr: "allowed",
            deliverPr: "allowed",
          },
          repository: saved(FACTORY_REPOSITORY_PLUGIN),
          worktree: saved(FACTORY_REPOSITORY_PLUGIN),
          webVerifier: true,
          webBuild: saved("factory.verifier.web") ? "configured" : "missing",
          webBuildCommand: "npm run build",
          workflowVersion: null,
          localWorker: "on_demand",
          proofStorage: "protected",
          defaultPricing: { inputUsdPer1M: 3, outputUsdPer1M: 15, cachedInputUsdPer1M: 0.3 },
          defaultProvider: "configured",
          previewHost: "local",
          webPreview: true,
          pullRequests: false,
        },
      }),
    ),
  );
  stack.use(
    answerRpc(FACTORY_ORG_WS_METHODS.getRolePolicies, () =>
      Effect.succeed({
        defaults: FactoryProjectRole.literals.map((role) => ({
          role,
          allowedActions: ["read_request"],
          projectScoped: true,
        })),
        overrides: [],
      }),
    ),
  );
  stack.use(
    answerRpc(FACTORY_ROLES_WS_METHODS.setProjectRole, (input: FactoryRolesSetProjectRoleInput) => {
      mutations.push(input);
      const member = { ...input, displayName: input.actorId, roles: [input.role], updatedAtMs: 1 };
      members.push(member);
      return Effect.succeed({ member });
    }),
  );
  return Object.assign(stack, {
    mutations,
    bindings,
    checkout,
    authorize,
    state,
    projectId: () => projectId,
  });
}

/** Opens the app and counts what the person does in it. */
async function openApp(entry: string) {
  const router = getRouter(createMemoryHistory({ initialEntries: [entry] }));
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  await environmentConnected();
  const person = {
    router,
    actions: 0,
    click: async (target: ReturnType<typeof page.getByRole>) => {
      await expect.element(target, { timeout: 3000 }).toBeVisible();
      await userEvent.click(target);
      person.actions++;
    },
    // The workspace is a lazy chunk; its first transform on a cold CI runner can outlast the 3 s click wait.
    workspace: (target: ReturnType<typeof page.getByRole>) =>
      expect.element(target, { timeout: 15_000 }).toBeVisible(),
    [Symbol.asyncDispose]: () => app[Symbol.asyncDispose](),
  };
  return person;
}

it("leads a first-time owner from an empty app to Factory through the selected project", async () => {
  using owner = firstOwner();
  await using person = await openApp("/");
  await person.click(page.getByRole("button", { name: "Start", exact: true }));
  await person.click(page.getByRole("button", { name: "Add project", exact: true }).last());
  await person.click(page.getByRole("option", { name: /Local folder/ }));
  await userEvent.fill(page.getByRole("combobox", { name: /Enter path/ }), "/workspace/shop");
  person.actions++;
  await userEvent.keyboard("{Enter}");
  person.actions++;
  const setup = page.getByRole("dialog", { name: "Computer setup" });
  await expect.element(setup.getByText("This folder has a saved Git history.")).toBeVisible();
  await person.click(setup.getByRole("button", { name: "Close", exact: true }).last());
  await expect.element(setup).not.toBeInTheDocument();
  await expect.element(page.getByText("shop", { exact: true }).first()).toBeVisible();
  await person.click(page.getByRole("link", { name: "Open Factory workspace" }));
  expect(person.actions).toBe(7);
  expect(person.router.state.location.search).toMatchObject({
    env: ENVIRONMENT_ID,
    factoryProject: owner.projectId(),
    section: "board",
  });
  const signIn = page.getByRole("button", { name: "Sign in with SSO" });
  await person.workspace(signIn);
});

it("signs the first owner in and guides them from ownership to a confirmed repository", async () => {
  using owner = firstOwner("project added");
  const { authorize, state, mutations, bindings, checkout } = owner;
  const projectId = FIRST_PROJECT_ID;
  const actorId = ownerId;
  await using person = await openApp(BOARD);
  const signIn = page.getByRole("button", { name: "Sign in with SSO" });
  await person.workspace(signIn);
  await person.click(signIn);
  await vi.waitFor(() => expect(authorize).toHaveBeenCalledOnce());
  // The mock issuer supplies one approval outside the app.
  const reply = new BroadcastChannel("factory-oidc-" + state);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is origin scoped.
  reply.postMessage({ state, code: "mock-proof" });
  reply.close();
  const consent = page.getByRole("button", { name: "Become owner of this project" });
  await expect.element(consent).toBeVisible();
  expect(mutations).toEqual([]);
  await person.click(consent);
  await expect.element(consent).not.toBeInTheDocument();
  expect(mutations).toEqual([{ actorId, projectId, role: "owner", becomeOwner: true }]);
  expect(person.actions).toBe(2);
  expect(bindings).toEqual([]);
  await expect
    .element(page.getByRole("button", { name: "Use this folder and check builds" }))
    .toBeVisible();
  const command = document.querySelector("#factory-repository p:last-of-type code");
  expect(command).toBeVisible();
  expect(command?.textContent).toBe("npm run build");
  await person.click(
    page.getByRole("button", {
      name: "Use this folder and check builds",
    }),
  );
  await expect.element(page.getByText("10/11", { exact: true })).toBeVisible();
  expect(bindings).toMatchObject([
    {
      projectId,
      pluginName: FACTORY_REPOSITORY_PLUGIN,
      config: checkout,
      expectedUpdatedAtMs: null,
    },
    {
      projectId,
      pluginName: "factory.verifier.web",
      config: { buildCommand: "npm run build" },
      expectedUpdatedAtMs: null,
    },
  ]);
  expect(person.actions).toBe(3);
  const checklist = page.getByText("Project setup").element().closest("details")!;
  expect(checklist.querySelector('a[href*="section=designer"]')).not.toBeNull();
  expect(checklist.querySelector('a[href$="#factory-workers"]')).not.toBeNull();
  await expect.element(page.getByRole("heading", { name: "Default workflow" })).toBeVisible();
});

it("lets the owner give a PM submission access from the setup list", async () => {
  using owner = firstOwner("repository confirmed");
  const { mutations } = owner;
  await using person = await openApp(BOARD);
  const showAll = page.getByRole("button", { name: "Show all", exact: true });
  await person.workspace(showAll);
  await person.click(showAll);
  const ownerActions = person.actions;
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  try {
    await person.click(page.getByRole("link", { name: "Review PM submission access" }));
    const subject = page.getByRole("textbox", { name: /Actor ID or new individual/ });
    await expect.element(subject, { timeout: 2500 }).toBeVisible();
    await userEvent.fill(subject, "morgan");
    person.actions++;
    await expect
      .element(page.getByRole("checkbox", { name: "Can submit work to this project" }))
      .toBeChecked();
    const grant = page.getByRole("button", { name: "Grant pm" });
    expect(grant.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(subject.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    expect(subject.element()).toHaveFocus();
    await person.click(grant);
  } finally {
    await page.viewport(innerWidth, innerHeight);
  }
  await expect.element(page.getByText("Members (2)", { exact: true })).toBeVisible();
  expect(person.actions - ownerActions).toBe(3);
  expect(mutations).toHaveLength(1);
  expect(mutations[0]).toMatchObject({
    actorId: "morgan",
    projectId: FIRST_PROJECT_ID,
    role: "pm",
    submitWork: true,
  });
});

it("updates the open Board and Team when another client changes PM access and policies", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _roster = answerRpc(FACTORY_ROLES_WS_METHODS.listProjectMembers, () =>
    Effect.succeed({ members: [] }),
  );
  let granted = false;
  let reads = 0;
  using _policies = answerRpc(FACTORY_ORG_WS_METHODS.getRolePolicies, () => {
    reads++;
    return Effect.succeed({
      defaults: FactoryProjectRole.literals.map((role) => ({
        role,
        allowedActions: ["read_request"],
        projectScoped: true,
      })),
      overrides: granted
        ? [
            {
              projectId: PROJECT_ID,
              role: "pm",
              allowedActions: ["read_request", "manage_intake"],
              updatedAtMs: 1,
              updatedBy: "owner",
            },
          ]
        : [],
    });
  });
  let member = false;
  using _access = answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
    Effect.succeed({
      principal: {
        actorId: "morgan",
        globalOperator: false,
        rolesByProject: member ? { [PROJECT_ID]: ["pm"] } : {},
      },
    }),
  );
  // The app keeps the owner's answer from the previous test until its next 10-second check.
  appAtomRegistry.refresh(
    factoryRolesEnvironment.whoami({ environmentId: ENVIRONMENT_ID, input: {} }),
  );
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [
        `/workflows?env=${ENVIRONMENT_ID}&factoryProject=${PROJECT_ID}&section=board`,
      ],
    }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const check = page.getByRole("button", { name: "Check access again" });
  const navigation = page.getByRole("navigation", { name: "Factory workspace" });
  const team = navigation.getByRole("link", { name: "Team", exact: true });
  await expect.element(check).toBeVisible();
  using _timers = fakeTimers();
  await act(() => (check.element() as HTMLElement).click());
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(team.query()).toBeNull();
  member = true;
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(team.query()).not.toBeNull();
  await using panels = await render(
    <AppAtomRegistryProvider>
      <OrgOperatorPanels
        environmentId={ENVIRONMENT_ID}
        projectId={PROJECT_ID}
        actorRoles={["pm"]}
        defaultTab="policies"
      />
    </AppAtomRegistryProvider>,
  );
  const toggle = panels.getByTestId("factory-org-toggle-panels");
  const click = () => act(() => (toggle.element() as HTMLButtonElement).click());
  await click();
  await act(() => vi.advanceTimersByTimeAsync(0));
  const permission = () =>
    panels.getByTestId("org-role-checkbox-pm-manage_intake").element() as HTMLInputElement;
  expect(permission().disabled).toBe(true);
  expect(permission().checked).toBe(false);
  granted = true;
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(permission().checked).toBe(true);
  granted = false;
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(permission().checked).toBe(false);
  await click();
  const lastRead = reads;
  await act(() => vi.advanceTimersByTimeAsync(21_000));
  expect(reads).toBe(lastRead);
  await panels.unmount();
  member = false;
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(team.query()).toBeNull();
});

/** Opens the app for somebody with these roles in its only project. */
async function openHome(input: {
  readonly entry?: string;
  readonly chats?: ReadonlyArray<string>;
  /** Chats without a message, as a request's own chat is. */
  readonly emptyChats?: ReadonlyArray<string>;
  readonly roles?: ReadonlyArray<FactoryProjectRole>;
  readonly answers?: boolean;
}) {
  const stack = new AsyncDisposableStack();
  // The brand link shows from the medium width up.
  await page.viewport(1280, 800);
  // Roles stay cached for a while after the previous app closed.
  appAtomRegistry.reset();
  stack.use(
    installFakeEnvironment([
      ...(input.chats ?? []).map((id) => threadWithHistory(id, 1)),
      ...(input.emptyChats ?? []).map((id) => threadWithHistory(id, 0)),
    ]),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  stack.use(
    answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
      input.answers === false
        ? Effect.never
        : Effect.succeed({
            principal: {
              actorId: ownerId,
              displayName: "Chris",
              globalOperator: false,
              rolesByProject: input.roles ? { [PROJECT_ID]: input.roles } : {},
            },
          }),
    ),
  );
  const { router } = stack.use(await openApp(input.entry ?? "/"));
  return Object.assign(stack, {
    router,
    opened: (kind: "board" | "chat") =>
      vi.waitFor(() => {
        const { pathname, search } = router.state.location;
        if (kind === "chat") expect(pathname).toMatch(/^\/draft\//);
        else
          expect({ pathname, search }).toMatchObject({
            pathname: "/workflows",
            search: { env: ENVIRONMENT_ID, factoryProject: PROJECT_ID, section: "board" },
          });
        // The page itself gives a silent server one second.
      }, 5_000),
  });
}

it("starts on the Board until the project has a chat, and leaves New thread as the way to one", async () => {
  await using app = await openHome({
    roles: ["owner"],
    chats: ["factory:builder"],
    emptyChats: ["request"],
  });
  await app.opened("board");
  const home = page.getByRole("link", { name: "Anduril home" });
  const stops = app.router.history.length;
  await userEvent.click(home);
  await app.opened("board");
  expect(app.router.history.length).toBe(stops);

  await userEvent.click(page.getByRole("button", { name: "New thread", exact: true }).first());
  await app.opened("chat");
  await userEvent.click(home);
  await app.opened("board");
});

it.each<{ readonly label: string } & Parameters<typeof openHome>[0]>([
  { label: "the project has a chat", roles: ["owner"], chats: ["mine"] },
  { label: "the person has no role in the project" },
  { label: "the server does not answer", roles: ["owner"], answers: false },
])("starts in an empty chat when $label", async (input) => {
  await using app = await openHome(input);
  await app.opened("chat");
});

it.each(["new chat", "request chat"])("does not hide unsent text in a %s", async (place) => {
  const draftId = DraftId.make("draft-unsent");
  const drafts = useComposerDraftStore.getState();
  const project = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID };
  const target =
    place === "new chat"
      ? draftId
      : { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("request") };
  if (place === "new chat") drafts.setProjectDraftThreadId(project, draftId);
  drafts.setPrompt(target, "Not sent yet");
  await using app = await openHome({ roles: ["owner"], emptyChats: ["request"] });
  await app.opened("chat");
  drafts.setPrompt(target, "");
});

it("opens a link to a chat even when the start page is the Board", async () => {
  const entry = `/${ENVIRONMENT_ID}/factory:builder`;
  await using app = await openHome({ entry, roles: ["owner"], chats: ["factory:builder"] });
  await expect.element(page.getByText("factory:builder: question 0").first()).toBeVisible();
  expect(app.router.state.location.pathname).toBe(entry);
});
