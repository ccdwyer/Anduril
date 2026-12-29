import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { userEvent, page } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
type Live<A> = Atom.Writable<AsyncResult.AsyncResult<A | null, never>>;
const state = vi.hoisted(() => ({
  checkComputer: vi.fn(),
  session: null as unknown,
  providers: null as unknown,
  config: null as unknown,
  installs: new Map<string, unknown>(),
  auths: new Map<string, unknown>(),
  refreshProviders: vi.fn(),
  mutateProviderInstance: vi.fn(),
  startProviderInstall: vi.fn(),
  cancelProviderInstall: vi.fn(),
  startProviderAuth: vi.fn(),
  respondProviderAuth: vi.fn(),
  completeProviderAuth: vi.fn(),
  cancelProviderAuth: vi.fn(),
  openTerminal: vi.fn(),
  writeTerminal: vi.fn(),
  closeTerminal: vi.fn(),
  openExternal: vi.fn(),
  threads: [] as unknown[],
}));

vi.mock(import("./computerSetupApi"), () => ({ computerSetup: state.checkComputer }));
vi.mock(import("@t3tools/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((runtime: never) => ({
      ...actual.createEnvironmentSessionAtoms(runtime),
      sessionStateAtom: () => state.session,
    })) as never,
  };
});
vi.mock(import("../../cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => false,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: (() => [{ environmentId: "primary", label: "primary" }]) as never,
  usePrimaryEnvironmentId: (() => "primary") as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useVisibleThreadShells: (() => state.threads) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({ shell: { openExternal: state.openExternal } })) as never,
}));
// Each instance's install and sign-in stream, which a test drives by setting its atom.
function liveAtom(map: Map<string, unknown>, instanceId: string) {
  let atom = map.get(instanceId);
  if (atom === undefined) {
    atom = Atom.make(AsyncResult.success(null)).pipe(Atom.keepAlive);
    map.set(instanceId, atom);
  }
  return atom;
}
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  type Target = { input: { instanceId: string } };
  return {
    ...actual,
    environmentProvidersIgnoringCheckedAtAtom: (() => state.providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => state.providers) as never,
      configValueAtom: (() => state.config) as never,
      providerInstallState: ((target: Target) =>
        liveAtom(state.installs, target.input.instanceId)) as never,
      providerAuthState: ((target: Target) =>
        liveAtom(state.auths, target.input.instanceId)) as never,
      refreshProviders: "refreshProviders" as never,
      mutateProviderInstance: "mutateProviderInstance" as never,
      startProviderInstall: "startProviderInstall" as never,
      cancelProviderInstall: "cancelProviderInstall" as never,
      startProviderAuth: "startProviderAuth" as never,
      respondProviderAuth: "respondProviderAuth" as never,
      completeProviderAuth: "completeProviderAuth" as never,
      cancelProviderAuth: "cancelProviderAuth" as never,
    },
  };
});
vi.mock(import("../../state/terminal"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    terminalEnvironment: {
      ...actual.terminalEnvironment,
      open: "openTerminal",
      write: "writeTerminal",
      close: "closeTerminal",
    } as never,
  };
});
vi.mock(import("../ThreadTerminalDrawer"), async (original) => ({
  ...(await original()),
  TerminalViewport: () => <div />,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: string) =>
    typeof command === "string"
      ? state[command as keyof typeof state]
      : vi.fn().mockResolvedValue(AsyncResult.success(undefined))) as never,
}));

import { createLocalApi } from "../../localApi";
import { dispatchCommandPalette, useCommandPaletteStore } from "../../commandPaletteStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { TeamProjectSetup } from "./TeamProjectSetup";
import { ComputerSetupButton } from "./ComputerSetupHost";
import { factoryRolesEnvironment } from "../../factory/fleet/fleetRpc";
import { Checklist } from "./ComputerSetupDialog";
import { ComputerAgents, WelcomePage } from "./WelcomePage";
import { FactoryRolesError } from "@t3tools/contracts/factoryRoles";

const primaryId = EnvironmentId.make("primary");
const CAN_SET_UP = { canInstall: true, canAuthenticate: true } as const;
const NO_CHATGPT_CONNECTION = /Sign in with ChatGPT|Continue with ChatGPT|ChatGPT account|sharing/i;

function agent(
  id: "claudeAgent" | "codex" | "antigravity",
  displayName: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(id),
    displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    setup: CAN_SET_UP,
    ...overrides,
  };
}
const notInstalled = { installed: false, status: "error", auth: { status: "unknown" } } as const;
const signedOut = { status: "error", auth: { status: "unauthenticated" } } as const;
const chatGptPaths = { runtimePaths: { homePath: "/home/me/.codex", shadowHomePath: null } };

function install(overrides: Partial<ProviderInstallState>): ProviderInstallState {
  return {
    driver: ProviderDriverKind.make("codex"),
    operationId: "install",
    phase: "downloading",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
    ...overrides,
  };
}

function signIn(instanceId: string, overrides: Partial<ProviderAuthState>): ProviderAuthState {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    phase: "waiting",
    flowId: `${instanceId}-flow`,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    methods: [],
    ...overrides,
  };
}

const setProviders = (providers: ReadonlyArray<ServerProvider>) =>
  appAtomRegistry.set(state.providers as Atom.Writable<ReadonlyArray<ServerProvider>>, providers);
const setInstall = (instanceId: string, value: ProviderInstallState) =>
  appAtomRegistry.set(
    liveAtom(state.installs, instanceId) as Live<ProviderInstallState>,
    AsyncResult.success(value),
  );
const setAuth = (instanceId: string, value: ProviderAuthState) =>
  appAtomRegistry.set(
    liveAtom(state.auths, instanceId) as Live<ProviderAuthState>,
    AsyncResult.success(value),
  );

function pageText() {
  return document.body.textContent ?? "";
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) =>
      element.textContent?.trim() === label || element.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

function screenInput(label: string) {
  const found = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!found) throw new Error(`Missing input: ${label}`);
  return found;
}

async function click(label: string) {
  const target = button(label);
  expect(target.disabled).toBe(false);
  await act(async () => target.click());
}

// The mocked modules read `state`, so every test starts by replacing all of it.
// Antigravity is off until turned on; these computers have it on unless a test says otherwise.
const ANTIGRAVITY_ON = {
  [ProviderInstanceId.make("antigravity")]: {
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
  },
};

function setup(
  providers: ReadonlyArray<ServerProvider>,
  providerInstances: object = ANTIGRAVITY_ON,
  permissions?: NonNullable<AuthSessionState["permissions"]>,
) {
  const session: AuthSessionState = {
    authenticated: true,
    ...(permissions ? { permissions } : {}),
    scopes: [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthProvidersManageScope,
      AuthTerminalOperateScope,
    ],
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
  };
  state.session = Atom.make<SessionResult>(AsyncResult.success(session)).pipe(Atom.keepAlive);
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>(providers).pipe(Atom.keepAlive);
  state.config = Atom.make({
    cwd: "/Users/dev",
    environment: { platform: { os: "darwin" } },
    keybindings: [],
    settings: { providerInstances, projectSettingsOverrides: {} },
  }).pipe(Atom.keepAlive);
  state.installs.clear();
  state.auths.clear();
  const ok = AsyncResult.success(undefined);
  for (const command of [
    state.refreshProviders,
    state.mutateProviderInstance,
    state.cancelProviderInstall,
    state.respondProviderAuth,
    state.completeProviderAuth,
    state.cancelProviderAuth,
    state.openTerminal,
    state.writeTerminal,
    state.closeTerminal,
  ]) {
    command.mockReset().mockResolvedValue(ok);
  }
  state.startProviderInstall
    .mockReset()
    .mockImplementation(async ({ input }: { input: { instanceId: string } }) => {
      const started = install({ operationId: `${input.instanceId}-install` });
      setInstall(input.instanceId, started);
      return AsyncResult.success(started);
    });
  state.startProviderAuth.mockReset();
  state.openExternal.mockReset().mockResolvedValue(undefined);
}

// Each sign-in starts with the interaction the test gives that agent.
function signInsStartWith(interactions: Record<string, Partial<ProviderAuthState>>) {
  state.startProviderAuth.mockImplementation(
    async ({ input }: { input: { instanceId: string } }) => {
      const started = signIn(input.instanceId, interactions[input.instanceId] ?? {});
      setAuth(input.instanceId, started);
      return AsyncResult.success(started);
    },
  );
}

async function mountWelcome() {
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WelcomePage environmentId={primaryId} onDone={() => {}} />
    </RegistryContext.Provider>,
  );
}

const claudeBrowser = (acceptsCallback: boolean): Partial<ProviderAuthState> => ({
  methods: [
    { id: "claudeai", name: "Claude subscription", description: null, type: "agent" },
    { id: "console", name: "Anthropic Console", description: null, type: "agent" },
    { id: "sso", name: "Single sign-on", description: null, type: "agent" },
  ],
  interaction: {
    type: "browser",
    id: "browser",
    url: "https://claude.ai/oauth/authorize?code=true",
    requiresConsent: false,
    acceptsCallback,
  },
});
const codexDeviceCode: Partial<ProviderAuthState> = {
  interaction: {
    type: "deviceCode",
    id: "device",
    url: "https://auth.openai.com/codex/device",
    userCode: "K7QF-2MXD",
  },
};

it("starts with three closed rows, then installs every agent at once and opens the first", async () => {
  setup([
    agent("antigravity", "Antigravity", notInstalled),
    agent("codex", "Codex", notInstalled),
    agent("claudeAgent", "Claude Code", notInstalled),
  ]);
  await using _screen = await mountWelcome();

  expect(pageText()).toContain("Set up your agents. Choose one agent to start.");
  const names = [...document.querySelectorAll("span.font-medium")].map((node) => node.textContent);
  expect(names.slice(0, 3)).toEqual(["Claude Code", "Codex", "Antigravity"]);
  // Projects wait for an agent.
  expect(pageText()).toContain("Import projects · after your first agent is ready");
  expect(pageText()).not.toContain("Bring in your projects");
  expect(state.startProviderInstall).not.toHaveBeenCalled();

  await click("Set up all");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalledTimes(3));
  expect(pageText()).toContain("Install Claude Code");
  expect(pageText()).toContain("Step 1 of 2");
  await act(async () => {
    setInstall(
      "codex",
      install({ operationId: "codex-install", downloadedBytes: 96e6, totalBytes: 160e6 }),
    );
  });
  // Codex waits its turn, and its row still shows its install.
  expect(pageText()).toContain("Installing · 96 of 160 MB");
  await click("Show command");
  expect(pageText()).toContain("curl -fsSL https://claude.ai/install.sh | bash");
  expect(pageText()).not.toMatch(NO_CHATGPT_CONNECTION);
});

it("signs in to Claude Code with a pasted code, opening claude.ai only when asked", async () => {
  setup([
    agent("claudeAgent", "Claude Code", signedOut),
    agent("codex", "Codex", notInstalled),
    agent("antigravity", "Antigravity", notInstalled),
  ]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  await using _screen = await mountWelcome();

  await click("Sign in: Claude Code");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledOnce());
  expect(state.startProviderAuth.mock.calls[0]![0].input).toEqual({
    instanceId: "claudeAgent",
    callbackMode: "client",
  });
  await vi.waitFor(() => expect(pageText()).toContain("Step 2 of 3"));
  expect(pageText()).toContain("Installed · 1.0.0");
  expect(pageText()).toContain("This opens claude.ai in a new tab.");
  expect(state.openExternal).not.toHaveBeenCalled();
  expect(state.startProviderInstall).not.toHaveBeenCalled();

  await click("Open claude.ai");
  expect(state.openExternal).toHaveBeenCalledWith("https://claude.ai/oauth/authorize?code=true");
  expect(pageText()).toContain("claude.ai opened");
  expect(pageText()).toContain("Step 3 of 3");
  await userEvent.type(screenInput("Code from claude.ai"), "pasted-code#state");
  await click("Finish");
  expect(state.completeProviderAuth).toHaveBeenCalledWith({
    environmentId: primaryId,
    input: {
      instanceId: "claudeAgent",
      flowId: "claudeAgent-flow",
      callbackUrl: "pasted-code#state",
    },
  });

  await act(async () => {
    setAuth("claudeAgent", signIn("claudeAgent", { phase: "succeeded" }));
    setProviders([
      agent("claudeAgent", "Claude Code", { auth: { status: "authenticated", label: "Max plan" } }),
      agent("codex", "Codex", notInstalled),
      agent("antigravity", "Antigravity", notInstalled),
    ]);
  });
  expect(pageText()).toContain("Agents · 1 agent ready.");
  expect(pageText()).toContain("Max plan");
  // Projects open once an agent is ready.
  expect(pageText()).toContain("Bring in your projects");
  expect(state.openExternal).toHaveBeenCalledOnce();
});

it("offers a copyable sign-in link when the browser blocks the pop-up", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  state.openExternal.mockImplementation(createLocalApi().shell.openExternal);
  await using _screen = await mountWelcome();
  using _blockedPopup = vi.spyOn(window, "open").mockReturnValue(null);
  using writeText = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Denied."));
  using _execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
  using copyFailed = vi.spyOn(console, "error").mockImplementation(() => {});

  await click("Sign in: Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("This opens claude.ai in a new tab."));
  await click("Open claude.ai");
  await vi.waitFor(() => expect(pageText()).toContain("Could not open the sign-in page."));
  await click("Copy link");
  await vi.waitFor(() => expect(copyFailed).toHaveBeenCalled());
  expect(document.querySelector('input[aria-label="Code from claude.ai"]')).toBeNull();

  writeText.mockResolvedValue(undefined);
  await click("Copy link");
  await vi.waitFor(() => screenInput("Code from claude.ai"));
  expect(writeText).toHaveBeenLastCalledWith("https://claude.ai/oauth/authorize?code=true");
  // The row still says what to do with the copied link.
  expect(pageText()).toContain("Copy the link and open it in your browser.");
  expect(pageText()).not.toContain("claude.ai opened");
});

it("opens the next agent once one is ready: a device code for Codex", async () => {
  setup([
    agent("claudeAgent", "Claude Code", signedOut),
    agent("codex", "Codex", signedOut),
    agent("antigravity", "Antigravity"),
  ]);
  signInsStartWith({ claudeAgent: claudeBrowser(true), codex: codexDeviceCode });
  await using _screen = await mountWelcome();

  await click("Set up all");
  await vi.waitFor(() => expect(pageText()).toContain("Sign in at claude.ai"));
  expect(pageText()).toContain("Installed · up next");
  expect(state.startProviderAuth).toHaveBeenCalledOnce();

  await act(async () => {
    setAuth("claudeAgent", signIn("claudeAgent", { phase: "succeeded" }));
    setProviders([
      agent("claudeAgent", "Claude Code"),
      agent("codex", "Codex", signedOut),
      agent("antigravity", "Antigravity"),
    ]);
  });
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(pageText()).toContain("K7QF-2MXD"));
  expect(pageText()).toContain("Copy your code");
  await click("Copy code");
  expect(pageText()).toContain("Enter it at auth.openai.com");
  expect(pageText()).toContain(
    "First time? Turn on device code sign-in in ChatGPT security settings.",
  );
  expect(state.openExternal).not.toHaveBeenCalled();
  await click("Open auth.openai.com");
  expect(state.openExternal).toHaveBeenCalledWith("https://auth.openai.com/codex/device");
  expect(pageText()).toContain("This page updates when you are done.");
  expect(pageText()).not.toMatch(NO_CHATGPT_CONNECTION);
});

it("has two steps when the sign-in page finishes the sign-in on this machine", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(false) });
  await using _screen = await mountWelcome();

  await click("Sign in: Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("Step 2 of 2"));
  expect(pageText()).not.toContain("Paste the code");
  await click("Open claude.ai");
  expect(pageText()).toContain("Finish signing in at claude.ai.");
});

it("shows why an install failed and tries again on Retry", async () => {
  setup([agent("claudeAgent", "Claude Code", notInstalled), agent("codex", "Codex")]);
  await using _screen = await mountWelcome();

  await click("Install: Claude Code");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalledOnce());
  await act(async () =>
    setInstall(
      "claudeAgent",
      install({ operationId: "claudeAgent-install", phase: "failed", message: "No network." }),
    ),
  );
  await vi.waitFor(() => expect(pageText()).toContain("No network."));
  await click("Retry");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalledTimes(2));
});

it("offers the server's other sign-in methods and a terminal, and restarts with the one picked", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  await using _screen = await mountWelcome();

  await click("Sign in: Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("Sign in at claude.ai"));
  expect(pageText()).not.toContain("Anthropic Console");
  await click("Other ways to sign in");
  button("Single sign-on");
  button("Use a terminal");
  await click("Anthropic Console");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledTimes(2));
  expect(state.cancelProviderAuth).toHaveBeenCalledOnce();
  expect(state.startProviderAuth.mock.calls[1]![0].input.methodId).toBe("console");
});

it("stops a sign-in that was still starting when setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  const started = Promise.withResolvers<unknown>();
  state.startProviderAuth.mockReturnValue(started.promise);
  await using _screen = await mountWelcome();

  await click("Sign in: Claude Code");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledOnce());
  await click("Cancel setup: Claude Code");
  expect(state.cancelProviderAuth).not.toHaveBeenCalled();
  await act(async () => started.resolve(AsyncResult.success(signIn("claudeAgent", {}))));
  await vi.waitFor(() =>
    expect(state.cancelProviderAuth).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { instanceId: "claudeAgent", flowId: "claudeAgent-flow" },
    }),
  );
});

it("keeps the sign-in a second Set up was given when the cancelled start answers late", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  state.startProviderAuth.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await using _screen = await mountWelcome();

  await click("Sign in: Claude Code");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledOnce());
  await click("Cancel setup: Claude Code");
  await click("Sign in: Claude Code");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledTimes(2));
  // The server gives the running flow to both starts.
  const flow = AsyncResult.success(signIn("claudeAgent", {}));
  await act(async () => first.resolve(flow));
  await act(async () => second.resolve(flow));
  expect(state.cancelProviderAuth).not.toHaveBeenCalled();
});

it("stops an install that was still starting when setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", notInstalled), agent("codex", "Codex")]);
  const started = Promise.withResolvers<unknown>();
  state.startProviderInstall.mockReturnValueOnce(started.promise);
  await using _screen = await mountWelcome();

  await click("Install: Claude Code");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalledOnce());
  await click("Cancel setup: Claude Code");
  expect(state.cancelProviderInstall).not.toHaveBeenCalled();
  await act(async () =>
    started.resolve(AsyncResult.success(install({ operationId: "claudeAgent-install" }))),
  );
  await vi.waitFor(() =>
    expect(state.cancelProviderInstall).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { instanceId: "claudeAgent", operationId: "claudeAgent-install" },
    }),
  );
});

it("shows why an install could not start, and never treats or stops another instance's install as its own", async () => {
  setup([agent("codex", "Codex", notInstalled), agent("claudeAgent", "Claude Code")]);
  const busy = "Another Codex install is running on this computer. Try again when it finishes.";
  state.startProviderInstall.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error(busy))),
  );
  await using _screen = await mountWelcome();

  // The driver's install stream shows an install another Codex instance started.
  await act(async () => setInstall("codex", install({ operationId: "codex-work-install" })));
  expect(pageText()).not.toContain("Installing");
  await click("Install: Codex");
  await vi.waitFor(() => expect(pageText()).toContain(busy));
  expect(pageText()).not.toContain("Installing");
  button("Retry");
  await click("Cancel setup: Codex");
  await act(async () => {});
  expect(state.cancelProviderInstall).not.toHaveBeenCalled();
});

it("leaves the install step when Antigravity's install stream goes back to its managed runtime", async () => {
  setup([agent("antigravity", "Antigravity", notInstalled), agent("claudeAgent", "Claude Code")]);
  signInsStartWith({});
  await using _screen = await mountWelcome();

  await click("Install: Antigravity");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalled());
  state.refreshProviders.mockClear();
  // The operation's own end never reaches the page: the stream shows the managed runtime again.
  await act(async () => setInstall("antigravity", install({ operationId: null, phase: "idle" })));
  await vi.waitFor(() => expect(state.refreshProviders).toHaveBeenCalled());
  expect(pageText()).not.toContain("Installing");
  expect(state.startProviderAuth).not.toHaveBeenCalled();
  await act(async () =>
    setProviders([
      agent("antigravity", "Antigravity", signedOut),
      agent("claudeAgent", "Claude Code"),
    ]),
  );
  // The sign-in step is current: it starts by itself.
  await vi.waitFor(() =>
    expect(state.startProviderAuth.mock.calls[0]?.[0].input.instanceId).toBe("antigravity"),
  );
});

it("keeps a sign-in handed to a terminal from starting again by itself", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex", signedOut)]);
  // Welcome reopens while a sign-in it started earlier still runs.
  setAuth("claudeAgent", signIn("claudeAgent", claudeBrowser(true)));
  await using _screen = await mountWelcome();

  await click("Sign in: Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("Sign in at claude.ai"));
  await click("Other ways to sign in");
  await click("Use a terminal");
  expect(state.cancelProviderAuth).toHaveBeenCalledWith({
    environmentId: primaryId,
    input: { instanceId: "claudeAgent", flowId: "claudeAgent-flow" },
  });
  await act(async () => setAuth("claudeAgent", signIn("claudeAgent", { phase: "cancelled" })));
  await vi.waitFor(() => expect(pageText()).toContain("Sign-in stopped."));
  expect(state.startProviderAuth).not.toHaveBeenCalled();
  button("Start again");
  // Set up all queues Codex behind it; Claude Code's sign-in still waits for a click.
  await click("Set up all");
  expect(pageText()).toContain("Sign-in stopped.");
  expect(state.startProviderAuth).not.toHaveBeenCalled();
});

it("offers Set up again for a finished agent whose status changes, keeping the open one", async () => {
  setup([
    agent("claudeAgent", "Claude Code", signedOut),
    agent("codex", "Codex", signedOut),
    agent("antigravity", "Antigravity"),
  ]);
  signInsStartWith({ claudeAgent: claudeBrowser(true), codex: codexDeviceCode });
  await using _screen = await mountWelcome();

  await click("Set up all");
  await vi.waitFor(() => expect(pageText()).toContain("Sign in at claude.ai"));
  await act(async () =>
    setProviders([
      agent("claudeAgent", "Claude Code"),
      agent("codex", "Codex", signedOut),
      agent("antigravity", "Antigravity"),
    ]),
  );
  await vi.waitFor(() => expect(pageText()).toContain("K7QF-2MXD"));
  await act(async () =>
    setProviders([
      agent("claudeAgent", "Claude Code", signedOut),
      agent("codex", "Codex", signedOut),
      agent("antigravity", "Antigravity"),
    ]),
  );
  expect(pageText()).toContain("K7QF-2MXD");
  button("Sign in: Claude Code");
});

it("does not restart a sign-in with another method once setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  await using _screen = await mountWelcome();

  await click("Sign in: Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("Sign in at claude.ai"));
  const stopped = Promise.withResolvers<unknown>();
  state.cancelProviderAuth.mockReturnValue(stopped.promise);
  await click("Other ways to sign in");
  await click("Anthropic Console");
  await click("Cancel setup: Claude Code");
  await act(async () => stopped.resolve(AsyncResult.success(undefined)));
  expect(state.startProviderAuth).toHaveBeenCalledOnce();
});

it("signs in through the terminal on a server that cannot sign in for the user", async () => {
  setup([
    agent("claudeAgent", "Claude Code", { ...signedOut, setup: undefined }),
    agent("codex", "Codex"),
  ]);
  await using _screen = await mountWelcome();

  await click("Set up: Claude Code");
  await click("Open terminal");
  await vi.waitFor(() => expect(state.writeTerminal).toHaveBeenCalledOnce());
  expect(state.writeTerminal.mock.calls[0]![0].input.data).toBe("claude auth login");
  expect(state.startProviderAuth).not.toHaveBeenCalled();
});

it("keeps a signed-in ChatGPT account ready, and moves a signed-out one to the Codex CLI", async () => {
  const codexWork = ProviderInstanceId.make("codex-work");
  const managed = {
    [ProviderInstanceId.make("codex")]: {
      driver: ProviderDriverKind.make("codex"),
      config: { setupMode: "managed" },
    },
    [codexWork]: {
      driver: ProviderDriverKind.make("codex"),
      enabled: false,
      config: { setupMode: "managed" },
    },
  };
  setup(
    [agent("codex", "Codex", { auth: { status: "authenticated", label: "Pro plan" } })],
    managed,
  );
  {
    await using _screen = await mountWelcome();
    expect(pageText()).toContain("Pro plan");
    expect(pageText()).not.toMatch(NO_CHATGPT_CONNECTION);
  }

  setup(
    [
      agent("codex", "Codex", { ...signedOut, ...chatGptPaths }),
      agent("codex", "Codex Work", { ...signedOut, instanceId: codexWork }),
    ],
    managed,
  );
  await using _screen = await mountWelcome();
  await click("Set up: Codex");
  await vi.waitFor(() => expect(state.mutateProviderInstance).toHaveBeenCalledOnce());
  const saved = () =>
    state.mutateProviderInstance.mock.lastCall![0].input.providerInstanceMutation.instance;
  expect(saved().config).toMatchObject({ setupMode: "existing" });

  // Turn on only enables a second account; it keeps its ChatGPT account mode.
  await click("Add more agents");
  await click("Turn on: Codex Work");
  await vi.waitFor(() => expect(state.mutateProviderInstance).toHaveBeenCalledTimes(2));
  expect(saved()).toMatchObject({ enabled: true, config: { setupMode: "managed" } });
});

it("follows the Codex CLI install after Set up moves a signed-out ChatGPT account to the CLI", async () => {
  type Instances = Record<string, { readonly config?: { readonly setupMode?: string } }>;
  type Config = { readonly settings: { readonly providerInstances: Instances } };
  type Mutation = { readonly instanceId: string; readonly instance: Instances[string] };
  const codex = agent("codex", "Codex", { ...notInstalled, ...chatGptPaths });
  setup([codex, agent("claudeAgent", "Claude Code")], {
    [ProviderInstanceId.make("codex")]: {
      driver: ProviderDriverKind.make("codex"),
      config: { setupMode: "managed" },
    },
  });
  const config = state.config as Atom.Writable<Config>;
  state.mutateProviderInstance.mockImplementation(
    async ({ input }: { input: { providerInstanceMutation: Mutation } }) => {
      const { instanceId, instance } = input.providerInstanceMutation;
      const current = appAtomRegistry.get(config);
      appAtomRegistry.set(config, {
        ...current,
        settings: {
          ...current.settings,
          providerInstances: { ...current.settings.providerInstances, [instanceId]: instance },
        },
      });
      return AsyncResult.success(undefined);
    },
  );
  // The server streams the installer of the mode the instance had when the page subscribed.
  const empty = () =>
    Atom.make(AsyncResult.success<ProviderInstallState | null>(null)).pipe(Atom.keepAlive);
  const managedStream = empty();
  const cliStream = empty();
  state.installs.set(
    "codex",
    Atom.make((get) =>
      get(
        appAtomRegistry.get(config).settings.providerInstances.codex?.config?.setupMode ===
          "managed"
          ? managedStream
          : cliStream,
      ),
    ).pipe(Atom.keepAlive),
  );
  state.startProviderInstall.mockImplementation(async () => {
    const started = install({ operationId: "codex-install" });
    appAtomRegistry.set(cliStream, AsyncResult.success(started));
    return AsyncResult.success(started);
  });
  await using _screen = await mountWelcome();

  await click("Set up: Codex");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalledOnce());
  state.refreshProviders.mockClear();
  await act(async () =>
    appAtomRegistry.set(
      cliStream,
      AsyncResult.success(install({ operationId: "codex-install", phase: "succeeded" })),
    ),
  );
  await vi.waitFor(() =>
    expect(state.refreshProviders).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { instanceId: "codex" },
    }),
  );
  expect(pageText()).not.toContain("Installing");
});

it("guides setup on the selected computer without a terminal and refreshes credentials", async () => {
  const computer = EnvironmentId.make("office");
  const claude = agent("claudeAgent", "Claude Code", notInstalled);
  const codex = agent("codex", "Codex", signedOut);
  const disabled = agent("antigravity", "Antigravity", { enabled: false, status: "disabled" });
  setup([claude, codex, disabled]);
  signInsStartWith({ codex: codexDeviceCode });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ComputerAgents environmentId={computer} />
    </RegistryContext.Provider>,
  );
  expect(pageText()).toContain("Not installed");
  expect(pageText()).toContain("Installed · Not signed in");
  expect(pageText()).toContain("Disabled");
  expect(pageText()).not.toContain("Set up all");
  await click("Refresh");
  expect(state.refreshProviders).toHaveBeenLastCalledWith({
    environmentId: computer,
    input: { refreshModels: true, reloadSecrets: true },
  });
  await click("Install: Claude Code");
  expect(state.startProviderInstall).toHaveBeenCalledWith({
    environmentId: computer,
    input: { instanceId: "claudeAgent" },
  });
  await click("Cancel setup: Claude Code");
  expect(pageText()).not.toContain("Installing…");
  await click("Sign in: Codex");
  expect(state.startProviderAuth).toHaveBeenCalledWith({
    environmentId: computer,
    input: expect.objectContaining({ instanceId: "codex" }),
  });
  await expect.element(screen.getByText("K7QF-2MXD")).toBeVisible();
  await act(async () => setProviders([claude, agent("codex", "Codex"), disabled]));
  await expect.element(screen.getByText("Ready")).toBeVisible();
  expect(state.openTerminal).not.toHaveBeenCalled();
});

it("shows details for an unverified agent and keeps checking distinct from ready", async () => {
  setup([
    agent("claudeAgent", "Claude Code", { status: "warning", auth: { status: "unknown" } }),
    agent("codex", "Codex", { ...notInstalled, status: "warning" }),
    agent("antigravity", "Antigravity", { ...notInstalled, setup: undefined }),
  ]);
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ComputerAgents environmentId={primaryId} />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("Checking…")).toBeVisible();
  expect(pageText()).not.toContain("Ready");
  await expect.element(screen.getByRole("link", { name: "Details: Claude Code" })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Details: Antigravity" })).toBeVisible();
  expect(state.startProviderAuth).not.toHaveBeenCalled();
  expect(state.openTerminal).not.toHaveBeenCalled();
});

it("checks Git and prepares only the selected project with consent, then rechecks agent readiness", async () => {
  const projectId = ProjectId.make("website");
  const tools = { platform: "darwin", git: "2.54.0", node: "24.0.0", npm: "11.0.0" };
  const project = {
    projectId,
    repository: "ready",
    fingerprint: "version-1",
    copyEnabled: false,
    approved: false,
    dependencies: [{ kind: "missing", manager: "npm" }],
  };
  const prepared = {
    ...project,
    copyEnabled: true,
    approved: true,
    dependencies: [{ kind: "ready", manager: "npm" }],
  };
  setup([agent("claudeAgent", "Claude Code", notInstalled), agent("codex", "Codex", signedOut)]);
  let installed = false;
  state.checkComputer.mockImplementation(async (_id, cmd) => {
    if (cmd.action === "install-git") {
      installed = true;
      return { installer: "started" };
    }
    if (cmd.action === "prepare") return { tools, project: prepared, agentReady: false };
    return installed
      ? { tools, project, agentReady: false }
      : {
          tools: { ...tools, git: null },
          project: { ...project, repository: "no-git" },
          agentReady: false,
        };
  });
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Checklist
        environmentId={primaryId}
        current={projectId}
        label="Office Mac"
        projects={[{ id: projectId, title: "Website", workspaceRoot: "/code/web" }]}
        select={() => {}}
        close={() => {}}
      />
    </RegistryContext.Provider>,
  );
  await expect.element(page.getByRole("button", { name: "Install Git" })).toBeVisible();
  expect(state.checkComputer.mock.calls.every(([, cmd]) => cmd.action === "check")).toBe(true);
  await click("Install Git");
  await click("Check again");
  await expect.element(page.getByText("Git 2.54.0 is installed")).toBeVisible();
  for (const [repository, message] of [
    ["not-repository", /no saved version yet\. The Board can save a first one/],
    ["no-commit", /no saved version yet\. The Board can save a first one/],
    ["ignored", /Git ignores one of this project’s package files/],
    ["unchecked", /Could not verify the project files/],
  ] as const) {
    state.checkComputer.mockResolvedValueOnce({
      tools,
      project: { ...project, repository },
      agentReady: false,
    });
    await click("Check again");
    await expect.element(page.getByText(message)).toBeVisible();
    expect(pageText()).not.toContain("Save your package file changes");
  }
  await click("Check again");
  await click("Install dependencies");
  expect(state.checkComputer).toHaveBeenLastCalledWith(
    primaryId,
    { action: "prepare", projectId, fingerprint: "version-1" },
    expect.any(AbortSignal),
  );
  await expect.element(page.getByText("npm dependencies are installed.")).toBeVisible();
  expect(pageText()).not.toContain("This computer is ready");
  state.checkComputer.mockResolvedValueOnce({ tools, project: prepared, agentReady: true });
  await act(async () => setProviders([agent("codex", "Codex")]));
  await expect.element(page.getByText("This computer is ready for this project.")).toBeVisible();
  await click("Stop copying packages");
  expect(state.checkComputer).toHaveBeenLastCalledWith(
    primaryId,
    { action: "disable", projectId },
    expect.any(AbortSignal),
  );
  expect(state.openTerminal).not.toHaveBeenCalled();
});

const permissions = [
  "environment:maintain",
  "access:write",
  "filesystem:read",
  "filesystem:write",
  "terminal:operate",
  "orchestration:read",
  "orchestration:operate",
] as const;
it.each([true, false])(
  "offers ownership only to a browser allowed to claim (%s)",
  async (eligible) => {
    setup([], {}, permissions);
    const current = ProjectId.make("website");
    const failure = new FactoryRolesError({
      reason: "not_found",
      message: "unregistered",
      initialOwnerRequired: true,
      ...(eligible ? { initialOwnerClaim: true } : {}),
    });
    using _identity = vi
      .spyOn(factoryRolesEnvironment, "whoami")
      .mockReturnValue(
        Atom.make(AsyncResult.failure<never, FactoryRolesError>(Cause.fail(failure))),
      );
    state.checkComputer.mockResolvedValue({
      tools: { git: "2.54.0" },
      project: { projectId: current, repository: "ready", dependencies: [] },
      browserReady: false,
      canInstallBrowser: false,
    });
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <Checklist
          environmentId={primaryId}
          current={current}
          label={undefined}
          projects={[]}
          select={() => {}}
          close={() => {}}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText(/This computer needs a browser/)).toBeVisible();
    const claim = screen.getByText("Continue to ownership");
    const ask = screen.getByText(/Ask the project owner to install it/);
    await expect.element(eligible ? claim : ask).toBeVisible();
    if (eligible) {
      // The step that is next comes first, before the checks that wait for it.
      const order = claim
        .element()
        .compareDocumentPosition(screen.getByText(/is installed/).element());
      expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect((eligible ? ask : claim).query()).toBeNull();
    expect(screen.getByText("Install browser").query()).toBeNull();
  },
);

it("keeps checking a manual restart through an outage without repeating the switch", async () => {
  setup([], {}, permissions);
  const tools = { git: "2.54.0" };
  const webChecks = { enabled: false, building: false, managed: false, saved: false };
  state.checkComputer
    .mockReset()
    .mockResolvedValueOnce({ tools, webChecks })
    .mockResolvedValueOnce({ tools, webChecks: { ...webChecks, saved: true } })
    .mockResolvedValue({ error: "unavailable" });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <TeamProjectSetup environmentId={primaryId} />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("Turn on building and web checks")).toBeVisible();
  using _timers = fakeTimers();
  await click("Turn on building and web checks");
  expect(screen.getByText("Waiting for the server to come back").query()).toBeTruthy();
  expect(button("Choose folder").disabled).toBe(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(9999);
  });
  expect(state.checkComputer).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20001);
  });
  expect(screen.getByText(/server is running at the same address/).query()).toBeTruthy();
  await click("Check again");
  state.checkComputer.mockResolvedValue({
    tools,
    webChecks: { ...webChecks, saved: true, enabled: true, building: true },
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10000);
  });
  expect(button("Choose folder").disabled).toBe(false);
  expect(screen.getByText("3. Choose your project").query()).toBeTruthy();
  expect(state.checkComputer.mock.calls.filter(([, cmd]) => cmd.action !== "check")).toHaveLength(
    1,
  );
});

it("follows the server's own restart and opens the folder list once", async () => {
  setup([], {}, permissions);
  const tools = { git: "2.54.0" };
  const webChecks = {
    enabled: false,
    building: false,
    managed: false,
    saved: false,
    restarting: false,
    restarts: true,
  };
  const on = { ...webChecks, enabled: true, building: true, saved: true, canTurnOff: true };
  const chat = (environmentId: string, activeRunId: string | null) => ({
    environmentId,
    source: { activeRunId },
  });
  state.threads = [chat("primary", "run"), chat("primary", null), chat("elsewhere", "run")];
  state.checkComputer
    .mockReset()
    .mockResolvedValueOnce({ tools, webChecks })
    .mockResolvedValueOnce({
      tools,
      webChecks: { ...webChecks, saved: true, restarting: true, restartPending: true },
    })
    .mockResolvedValue({ error: "unavailable" });
  const setupCard = () =>
    render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <TeamProjectSetup environmentId={primaryId} />
      </RegistryContext.Provider>,
    );
  const palette = () => useCommandPaletteStore.getState();
  {
    await using screen = await setupCard();
    await expect.element(screen.getByText(/ordinary chats on this server/)).toBeVisible();
    await expect.element(screen.getByText(/1 chat is working now/)).toBeVisible();
    using _timers = fakeTimers();
    await click("Turn on and choose a folder");
    expect(pageText()).toContain("The server is restarting by itself.");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(state.checkComputer).toHaveBeenCalledTimes(5);
    expect(palette().open).toBe(false);
    state.checkComputer.mockResolvedValue({ tools, webChecks: on });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(palette()).toMatchObject({ open: true, openIntent: { environmentId: primaryId } });
    await act(async () => dispatchCommandPalette({ _tag: "SetOpen", open: false }));
    expect(pageText()).not.toContain("ordinary chats on this server.");
    const off = page.getByText("Turn off building").element() as HTMLElement;
    expect(off.checkVisibility()).toBe(false);
    const closed = page.getByText("Building and web checks are on").element() as HTMLElement;
    await act(async () => closed.click());
    expect(off.checkVisibility()).toBe(true);
    await click("Turn off building");
    expect(state.checkComputer).toHaveBeenLastCalledWith(
      primaryId,
      { action: "building-off" },
      expect.anything(),
    );
    expect(palette().open).toBe(false);
  }
  await using screen = await setupCard();
  await expect.element(screen.getByText("Building and web checks are on")).toBeVisible();
  expect(palette().open).toBe(false);
  state.threads = [];
});

it("asks for a restart by hand when the saved choice changed another way", async () => {
  setup([], {}, permissions);
  const webChecks = { enabled: false, building: false, managed: false, saved: true };
  state.checkComputer.mockReset().mockResolvedValue({
    tools: { git: "2.54.0" },
    webChecks: { ...webChecks, restarting: true, restarts: true, restartPending: false },
  });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <TeamProjectSetup environmentId={primaryId} />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText(/Stop the server and start it again/)).toBeVisible();
  expect(pageText()).not.toContain("by itself");
});

it("turns on web checks alone without going on to a folder", async () => {
  setup([], {}, permissions);
  const tools = { git: "2.54.0" };
  const webChecks = {
    enabled: false,
    building: true,
    managed: false,
    saved: false,
    restarting: false,
    restarts: true,
  };
  state.checkComputer
    .mockReset()
    .mockResolvedValueOnce({ tools, webChecks })
    .mockResolvedValueOnce({
      tools,
      webChecks: { ...webChecks, saved: true, restarting: true, restartPending: true },
    })
    .mockResolvedValue({ tools, webChecks: { ...webChecks, enabled: true, saved: true } });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <TeamProjectSetup environmentId={primaryId} />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("Turn on web checks")).toBeVisible();
  using _timers = fakeTimers();
  await click("Turn on web checks");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(pageText()).toContain("Building and web checks are on");
  expect(useCommandPaletteStore.getState().open).toBe(false);
});

it("says that building could not be turned on and does not go on to the folder", async () => {
  setup([], {}, permissions);
  const tools = { git: "2.54.0" };
  const webChecks = {
    enabled: false,
    building: false,
    managed: false,
    saved: false,
    restarting: false,
    restarts: true,
  };
  state.checkComputer
    .mockReset()
    .mockResolvedValueOnce({ tools, webChecks })
    .mockResolvedValueOnce({
      tools,
      webChecks: { ...webChecks, saved: true, restarting: true, restartPending: true },
    })
    .mockResolvedValue({ tools, webChecks: { ...webChecks, failed: true } });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <TeamProjectSetup environmentId={primaryId} />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("Turn on and choose a folder")).toBeVisible();
  using _timers = fakeTimers();
  await click("Turn on and choose a folder");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(screen.getByRole("alert").query()?.textContent).toContain(
    "Building could not be turned on.",
  );
  expect(useCommandPaletteStore.getState().open).toBe(false);
  expect(button("Turn on and choose a folder").disabled).toBe(false);
});

it.each([
  "orchestration:operate",
  "orchestration:read",
  "access:write",
  "filesystem:write",
  "terminal:operate",
])("hides setup without %s", async (missing) => {
  setup(
    [],
    {},
    permissions.filter((scope) => scope !== missing),
  );
  const projectId = ProjectId.make("website");
  state.checkComputer.mockResolvedValue({
    tools: { git: "2.54.0" },
    project: { projectId, repository: "ready", dependencies: [] },
    browserReady: false,
    canInstallBrowser: true,
  });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Checklist
        environmentId={primaryId}
        current={projectId}
        label={undefined}
        projects={[]}
        select={() => {}}
        close={() => {}}
      />
      <ComputerSetupButton environmentId={primaryId} />
      <TeamProjectSetup environmentId={primaryId} />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText(/This computer needs a browser/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Install browser" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Computer setup" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Choose folder" }).query()).toBeNull();
});

it("requires a working web build tool before reporting project readiness", async () => {
  setup([agent("codex", "Codex")]);
  const projectId = ProjectId.make("website");
  const healthy = {
    tools: { git: "2.54.0" },
    project: { projectId, repository: "ready", dependencies: [] },
    agentReady: true,
    browserReady: true,
  } as const;
  state.checkComputer
    .mockResolvedValueOnce({
      ...healthy,
      webChecksOptIn: true,
    })
    .mockResolvedValueOnce({
      ...healthy,
      webChecks: { desktop: true, building: false, enabled: false, managed: false, saved: false },
    })
    .mockResolvedValueOnce({
      ...healthy,
      webChecks: { desktop: true, building: false, enabled: false, managed: false, saved: true },
    })
    .mockResolvedValueOnce({
      ...healthy,
      webChecksOptIn: true,
      webChecksCommand: "anduril up --web-checks",
    })
    .mockResolvedValueOnce({ ...healthy, webVerifierDisabledBy: "web" })
    .mockResolvedValueOnce({ ...healthy, isolationProblem: "Install bubblewrap" })
    .mockResolvedValueOnce({ ...healthy, webToolProblem: "npm" })
    .mockResolvedValue(healthy);
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Checklist
        environmentId={primaryId}
        current={projectId}
        label={undefined}
        projects={[]}
        select={() => {}}
        close={() => {}}
      />
    </RegistryContext.Provider>,
  );
  const ready = screen.getByText("This computer is ready for this project.");
  await expect
    .element(
      screen.getByText(/Ask the server administrator to turn on web checks in Computer setup/),
    )
    .toBeVisible();
  expect(ready.query()).toBeNull();
  await click("Check again");
  await expect.element(screen.getByText("Turn on building and web checks")).toBeVisible();
  await expect.element(screen.getByText(/Let agents build changes on this server/)).toBeVisible();
  await expect.element(screen.getByText(/quit and reopen the desktop app/)).toBeVisible();
  await click("Turn on building and web checks");
  await expect.element(screen.getByText(/Saved. Quit and reopen the desktop app/)).toBeVisible();
  expect(screen.getByText(/Stop the server/).query()).toBeNull();
  expect(ready.query()).toBeNull();
  await click("Check again");
  await expect.element(screen.getByText("anduril up --web-checks")).toBeVisible();
  expect(ready.query()).toBeNull();
  await click("Check again");
  await expect.element(screen.getByText(/turns off web checks/)).toBeVisible();
  expect(screen.getByText(/--web-checks/).query()).toBeNull();
  expect(ready.query()).toBeNull();
  await click("Check again");
  await expect.element(screen.getByText("Install bubblewrap")).toBeVisible();
  expect(ready.query()).toBeNull();
  await click("Check again");
  await expect.element(screen.getByText(/couldn’t start npm/)).toBeVisible();
  expect(ready.query()).toBeNull();
  await click("Check again");
  await expect.element(ready).toBeVisible();
});

it("withdraws agent and project readiness through a pending or failed refresh", async () => {
  setup([agent("codex", "Codex")]);
  const projectId = ProjectId.make("website");
  state.checkComputer.mockResolvedValue({
    tools: { git: "2.54.0" },
    project: { projectId, repository: "ready", dependencies: [] },
    agentReady: true,
  });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Checklist
        environmentId={primaryId}
        current={projectId}
        label={undefined}
        projects={[]}
        select={() => {}}
        close={() => {}}
      />
    </RegistryContext.Provider>,
  );
  const ready = screen.getByText("This computer is ready for this project.");
  await expect.element(ready).toBeVisible();
  const refresh = Promise.withResolvers<unknown>();
  state.refreshProviders.mockReturnValueOnce(refresh.promise);
  await click("Refresh");
  expect(ready.query()).toBeNull();
  expect(screen.getByText("Ready", { exact: true }).query()).toBeNull();
  await act(async () => refresh.resolve(AsyncResult.failure(Cause.fail("offline"))));
  await expect.element(screen.getByText("Could not refresh agents. Try again.")).toBeVisible();
  expect(ready.query()).toBeNull();
  expect(screen.getByText("Ready", { exact: true }).query()).toBeNull();
  await click("Refresh");
  await expect.element(ready).toBeVisible();
});

it.each([true, false])(
  "after a restart, reopens setup only when something is left (ready: %s)",
  async (ready) => {
    setup([agent("codex", "Codex")]);
    const projectId = ProjectId.make("website");
    state.checkComputer.mockResolvedValue({
      tools: { git: "2.54.0" },
      project: { projectId, repository: ready ? "ready" : "no-git", dependencies: [] },
      agentReady: true,
    });
    const close = vi.fn();
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <Checklist
          environmentId={primaryId}
          current={projectId}
          label={undefined}
          projects={[]}
          select={() => {}}
          close={close}
          onlyIfNeeded
        />
      </RegistryContext.Provider>,
    );
    if (ready) {
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(screen.getByText("Computer setup").query()).toBeNull();
    } else {
      await expect.element(screen.getByText("Computer setup")).toBeVisible();
      expect(close).not.toHaveBeenCalled();
    }
  },
);

it("offers Get Git when another window has already opened the installer", async () => {
  setup([]);
  state.checkComputer
    .mockResolvedValueOnce({ tools: { git: null } })
    .mockResolvedValueOnce({ error: "busy" });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Checklist
        environmentId={primaryId}
        current={undefined}
        label={undefined}
        projects={[]}
        select={() => {}}
        close={() => {}}
      />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByRole("button", { name: "Install Git" })).toBeVisible();
  await click("Install Git");
  expect(pageText()).toContain("Finish the installer on this computer");
  await expect.element(screen.getByRole("button", { name: "Get Git" })).toBeVisible();
});
