import { RemoteChatNotice } from "../FactoryChatTools";
import { AnswerAhead, BuilderQuestionStatus } from "../steering/BuilderQuestion";
import "../../index.css";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  FactoryAuthoringError,
  type FactoryAuthoringSaveDraftInput,
} from "@t3tools/contracts/factoryAuthoring";
import { PROJECT_CHECKS } from "@t3tools/contracts/factoryPlugins";
import { FactoryRolesError } from "@t3tools/contracts/factoryRoles";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProjectChecks } from "./ProjectCheckSettings";
import { FactoryAccessIssue, FactoryEntry } from "./FactoryEntry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useReducer, useSyncExternalStore } from "react";
import { it, expect, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { ComputerSetupHost } from "../../components/onboarding/ComputerSetupHost";
import { SidebarProvider } from "../../components/ui/sidebar";
import { environmentSession } from "../../state/session";
import { confirmDialogsFor } from "../../confirmDialog";
import FactoryWorkspace from "./FactoryWorkspace";
import { factoryAuthoringEnvironment } from "../authoring/authoringRpc";
import type { OperationsBoardProps } from "./OperationsBoard";

import { workflowDefinitionDigest } from "../authoring/GraphSerializer";

const reviewRpc = vi.hoisted(() => ({
  validate: vi.fn(),
  save: vi.fn(),
  dryRun: vi.fn(),
  publish: vi.fn(),
}));
vi.mock(import("../authoring/authoringRpc"), async (original) => {
  const rpc = await original();
  return {
    ...rpc,
    validateWorkflowDefinition: reviewRpc.validate.mockImplementation(
      rpc.validateWorkflowDefinition,
    ),
    saveWorkflowDraft: reviewRpc.save.mockImplementation(rpc.saveWorkflowDraft),
    runWorkflowDryRun: reviewRpc.dryRun.mockImplementation(rpc.runWorkflowDryRun),
    publishWorkflowDraft: reviewRpc.publish.mockImplementation(rpc.publishWorkflowDraft),
  };
});

const editable = Atom.make(true);
const readOnly = Atom.make(false);
vi.spyOn(factoryAuthoringEnvironment.publishDraft, "permissionAtom").mockImplementation(() =>
  state.allowed ? editable : readOnly,
);

vi.mock(import("./RepositorySetup"), () => ({
  RepositorySetup: ({
    canManage,
    environmentId,
    projectId,
    webBuildCommand,
    publishWorkflow,
    refresh,
  }) =>
    canManage ? (
      <span data-web-build={webBuildCommand} data-publish-workflow={String(!!publishWorkflow)}>
        Repository controls for {environmentId} / {projectId}
        {publishWorkflow && (
          <button
            onClick={async () => {
              await publishWorkflow();
              state.bound = true;
              state.webBuild = "configured";
              refresh(true);
              state.change();
            }}
          >
            Save the repository and publish
          </button>
        )}
      </span>
    ) : null,
}));
vi.mock(import("./OperationsBoard"), () => ({
  OperationsBoard: ({ onInspect }: Pick<OperationsBoardProps, "onInspect">) => (
    <button type="button" onClick={() => onInspect(FactoryRequestId.make("req"))}>
      Inspect board ticket
    </button>
  ),
}));
vi.mock(import("./RunExplorer"), () => ({
  RunExplorer: ({ projectId, requestId }: { projectId: string; requestId: string }) => (
    <div data-testid="run-explorer">{`${projectId}:${requestId}`}</div>
  ),
}));

vi.mock(import("../factoryHttp"), () => ({
  fetchFactoryHttp: async (_env, path) => {
    if (!state.allowed) {
      state.deniedRequest(path);
      return new Response(null, { status: 403 });
    }
    if (path === "/api/factory/identity")
      return Response.json({
        enabled: state.sso,
        authenticated: state.sso && !!state.actor,
        actorId: state.sso ? state.actor || null : null,
        expiresAtMs: null,
      });
    return Response.json({
      projectId: "alpha",
      actorId: "alice",
      members:
        state.ownerProject === "alpha"
          ? [{ actorId: "alice", displayName: "Alice", roles: ["owner"], locations: [] }]
          : [],
      inbox: [{ requestId: "req", holdSinceMs: 1000, unread: 0, assigned: 0, privateRevision: 0 }],
    });
  },
}));

vi.mock(import("../../components/onboarding/ComputerSetupDialog"), () => ({
  default: ({ close }) => <button onClick={close}>Finish setup</button>,
}));
const state = vi.hoisted(() => ({
  actor: "alice",
  sso: false,
  role: "owner",
  live: true,
  rootProject: "alpha",
  ownerProject: "alpha",
  ownerId: "olivia",
  ownerDisplayName: "Olivia",
  setupActor: "alice",
  publishStep: "",
  workflowVersion: null as number | "unavailable" | null,
  idleBuilder: undefined as string | undefined,
  signedIn: null as Atom.Atom<readonly import("@t3tools/contracts/server").ServerProvider[]> | null,
  webBuild: "missing" as string,
  plainSite: undefined as { leftOut: number; leftOutNames: string[] } | undefined,
  refusal: undefined as { reason: string; file?: string } | undefined,
  products: undefined as { choice: string; phones: string[]; updatedAtMs: number } | undefined,
  suggestion: undefined as string | null | undefined,
  mobileVerifierBindings: [] as string[],
  phoneChecks: {} as { ios?: string | null; android?: string | null },
  mobile: { ios: "server", android: "missing" } as Record<"ios" | "android", string | null>,
  phoneSetup: undefined as
    | import("@t3tools/contracts/factoryPlugins").PhoneSetupSuggestions
    | undefined,
  phoneCommands: undefined as { android?: string; ios?: string } | undefined,
  verifierSecrets: [] as object[],
  hostOs: "unknown",
  mobileBindings: [] as object[],
  mobilePlugins: [] as object[],
  maintain: false,
  issue: "",
  malformedPreset: false,
  olderWebDefinition: false,
  listVerifier: vi.fn(() => "workspace-verifier"),
  commandsReady: false,
  readinessVersion: 7,
  savedVersion: 7,
  savedCommand: "npm run build",
  webChecksOptIn: false,
  webChecksCommand: "anduril serve --web-checks",
  webToolProblem: undefined as string | undefined,
  browserReady: undefined as boolean | null | undefined,
  previewFolder: true,
  webOff: undefined as "web" | "all" | "both" | undefined,
  allowed: true,
  deniedRequest: vi.fn(),
  refreshSession: vi.fn(),
  noChatModel: false,
  command: "node build.mjs",
  queue: "allowed",
  requestAccess: { steer: "allowed", approve: "allowed" },
  submitterId: "olivia" as string | null,
  pms: [] as { actorId: string; displayName: string }[],
  save: vi.fn(),
  claim: vi.fn(),
  refreshPolicyMembers: vi.fn(),
  createChat: vi.fn(),
  offer: false,
  otherOperator: false,
  change: () => {},
  // Every mounted member check, so one refresh reaches the chat's access and setup queries alike.
  memberRefreshers: new Set<() => void>(),
  checking: false,
  provider: "unassigned" as string,
  isolationProblem: undefined as string | undefined,
  localWorker: "on_demand" as string,
  previewHost: "local" as string,
  proofStorage: "permissions" as string,
  deliveryAccess: "role_required" as string,
  execution: false,
  executionPinned: false,
  executionUnreadable: false,
  serverAllowed: true,
  bound: false,
  managed: false,
  repositoryIssue: "",
  prs: false,
  failure: null as FactoryRolesError | null,
  rosterFailure: null as FactoryRolesError | null,
  defaultModel: undefined as object | undefined,
  remoteBuilder: false,
  secondReview: undefined as object | undefined,
  modelChoices: undefined as object[] | undefined,
}));
const savedPreset = {
  schemaVersion: 1,
  platform: "web",
  presetId: "custom-web",
  buildCommand: "npm run build",
  previewCommand: "preview",
  targetUrl: "https://preview.invalid/",
  accountProvider: { mode: "none" },
  login: { mode: "none" },
};

function setup(role = "owner") {
  sessionStorage.clear();
  state.issue = "";
  state.malformedPreset = false;
  state.olderWebDefinition = false;
  state.commandsReady = false;
  state.readinessVersion = 7;
  state.savedVersion = 7;
  state.savedCommand = savedPreset.buildCommand;
  state.listVerifier.mockClear();
  state.actor = "alice";
  state.sso = false;
  state.role = role;
  state.live = true;
  state.rootProject = "alpha";
  state.ownerProject = "alpha";
  state.ownerId = "olivia";
  state.ownerDisplayName = "Olivia";
  state.setupActor = "alice";
  state.publishStep = "";
  state.workflowVersion = null;
  state.webBuild = "missing";
  state.idleBuilder = undefined;
  state.signedIn = null;
  state.products = undefined;
  state.suggestion = undefined;
  state.mobileVerifierBindings = [];
  state.phoneChecks = {};
  state.mobile = { ios: "server", android: "missing" };
  state.phoneSetup = undefined;
  state.phoneCommands = undefined;
  state.verifierSecrets = [];
  state.hostOs = "unknown";
  state.mobileBindings = [];
  state.mobilePlugins = [];
  state.maintain = false;
  state.isolationProblem = undefined;
  state.webChecksOptIn = false;
  state.webChecksCommand = "anduril serve --web-checks";
  state.webToolProblem = undefined;
  state.browserReady = undefined;
  state.previewFolder = true;
  state.webOff = undefined;
  state.allowed = true;
  state.deniedRequest.mockClear();
  state.refreshSession.mockReset();
  state.command = "node build.mjs";
  state.plainSite = undefined;
  state.refusal = undefined;
  state.queue = "allowed";
  state.requestAccess = { steer: "allowed", approve: "allowed" };
  state.submitterId = "olivia";
  state.pms = [];
  state.save.mockReset();
  state.claim.mockReset();
  state.refreshPolicyMembers.mockReset();
  state.offer = false;
  state.otherOperator = false;
  state.checking = false;
  state.provider = "unassigned";
  state.localWorker = "on_demand";
  state.previewHost = "local";
  state.proofStorage = "permissions";
  state.deliveryAccess = "role_required";
  state.execution = false;
  state.executionPinned = false;
  state.executionUnreadable = false;
  state.serverAllowed = true;
  state.bound = false;
  state.managed = false;
  state.repositoryIssue = "";
  state.prs = false;
  state.failure = null;
  state.rosterFailure = null;
  state.defaultModel = undefined;
  state.remoteBuilder = false;
  state.secondReview = undefined;
  state.modelChoices = undefined;
}
vi.mock(import("../authoring/IntakeStarter"), async (original) => {
  const real = await original();
  return {
    ...real,
    PublishRecommendedWorkflow: (props) =>
      state.publishStep ? (
        <button
          onClick={() => {
            state.workflowVersion = 1;
            props.onPublished();
          }}
        >
          {state.publishStep}
        </button>
      ) : (
        <real.PublishRecommendedWorkflow {...props} />
      ),
  };
});
vi.mock(import("./connectionRpc"), async (original) => {
  const rpc = await original();
  const { Atom } = await import("effect/reactivity");
  const yes = Atom.make(true);
  const no = Atom.make(false);
  return {
    ...rpc,
    connectionQueries: {
      save: { permissionAtom: () => (state.allowed ? yes : no) },
      setBuilds: { permissionAtom: () => (state.allowed ? yes : no) },
    } as never,
    createConnectionsQuery: (() => state.listVerifier) as never,
    saveConnection: state.save,
    saveModelPrice: state.save,
    saveBuilds: state.save,
  };
});
vi.mock(import("../../state/shell"), async (original) => ({
  ...(await original()),
  useEnvironmentShellStatus: () => (state.live ? "live" : "cached"),
}));
vi.mock(import("../useResolvedFactoryProjectRoles"), () => ({
  useResolvedFactoryProjectRoles: () => (state.role ? [state.role] : []) as never,
}));
vi.mock(import("../fleet/fleetRpc"), async (original) => {
  const rpc = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...rpc,
    setFactoryProjectRole: state.claim,
    factoryRolesEnvironment: {
      ...rpc.factoryRolesEnvironment,
      setProjectRole: { permissionAtom: () => allowed } as never,
      whoami: (() => "workspace-whoami") as never,
      listProjectMembers: (({
        input,
      }: {
        input: { readinessFor?: string; submissionFor?: string };
      }) =>
        input.submissionFor === state.actor
          ? "workspace-submission"
          : input.readinessFor === state.actor
            ? "workspace-setup"
            : "workspace-roster") as never,
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQueryRefresh: (query: unknown) => ({
    refresh:
      query === "workspace-roster"
        ? state.refreshPolicyMembers
        : query === environmentSession.sessionStateAtom(EnvironmentId.make("env"))
          ? state.refreshSession
          : vi.fn(),
    isPending: () => false,
  }),
  useEnvironmentQuery: function useQuery(query: unknown) {
    const [, refresh] = useReducer((revision: number) => revision + 1, 0);
    if (query === "workspace-verifier" && state.savedVersion === -1)
      return { error: "Unavailable", refresh };
    if (query === "workspace-verifier" && !state.savedVersion) return { isPending: true, refresh };
    if (query === "workspace-verifier")
      return {
        data: {
          plugins: [
            {
              name: "factory.verifier.web",
              kind: "verifier",
              version: "2",
              capabilities: ["browser.chromium"],
              configSchema: {
                type: "object",
                properties: {
                  buildCommand: { type: "string" },
                  ...(state.olderWebDefinition ? {} : { buildOutputDir: { type: "string" } }),
                },
              },
            },
            ...state.mobilePlugins,
          ],
          phoneSetup: state.phoneSetup,
          verifierSecrets: state.verifierSecrets,
          bindings: [
            {
              projectId: "alpha",
              pluginName: "factory.verifier.web",
              updatedAtMs: state.savedVersion,
              enabled: state.webBuild === "configured",
              config:
                state.issue === "command"
                  ? { ...savedPreset, buildCommand: "npm install" }
                  : state.issue === "url"
                    ? { ...savedPreset, targetUrl: "invalid" }
                    : state.issue === "preset"
                      ? state.malformedPreset
                        ? {}
                        : { ...savedPreset, buildCommand: "npm install", targetUrl: "invalid" }
                      : { ...savedPreset, buildCommand: state.savedCommand },
              secretBindings: { LOGIN: "PRIVATE_REF" },
            },
            ...state.mobileBindings,
          ],
        },
        isSuccess: true,
        refresh,
      };
    const memberCheck = query === "workspace-setup" || query === "workspace-submission";
    if (memberCheck) {
      state.memberRefreshers.add(refresh);
      state.change = () => state.memberRefreshers.forEach((rerender) => rerender());
    }
    const failure = (memberCheck && state.rosterFailure) || state.failure;
    return {
      data:
        query === "workspace-whoami"
          ? {
              principal: {
                actorId: state.actor,
                globalOperator: state.offer || state.otherOperator,
                rolesByProject: {
                  alpha: state.offer || state.otherOperator || !state.role ? [] : [state.role],
                },
              },
            }
          : query === "workspace-roster" ||
              query === "workspace-setup" ||
              query === "workspace-submission"
            ? {
                canBecomeOwner: state.offer,
                ...(state.idleBuilder ? { idleBuilder: state.idleBuilder } : {}),
                projectProducts: state.products,
                mobileVerifiers: state.mobile,
                phoneChecks: state.phoneChecks,
                members: [
                  {
                    projectId: state.ownerProject,
                    roles: ["owner"],
                    actorId: state.ownerId,
                    displayName: state.ownerDisplayName,
                  },
                  ...state.pms.map((pm) => ({ projectId: "alpha", roles: ["pm"], ...pm })),
                ],
                submitterId: state.submitterId,
                requestAccess: state.requestAccess,
                submission:
                  query === "workspace-submission"
                    ? { projectId: "alpha", actorId: state.setupActor, access: state.queue }
                    : undefined,
                readiness:
                  query === "workspace-setup"
                    ? {
                        actorId: state.setupActor,
                        workflowVersion: state.workflowVersion,
                        webBuild: state.webBuild,
                        projectCommandsReady: state.commandsReady,
                        suggestedProducts: state.suggestion,
                        mobileVerifierBindings: state.mobileVerifierBindings,
                        webBindingUpdatedAtMs:
                          state.webBuild === "missing" ? undefined : state.readinessVersion,
                        webBuildIssue: state.issue || undefined,
                        defaultProvider: state.provider,
                        isolationProblem: state.isolationProblem,
                        localWorker: state.localWorker,
                        previewHost: state.previewHost,
                        proofStorage: state.proofStorage,
                        pullRequestTarget: state.prs,
                        localRepository: !state.prs,
                        actions: {
                          queueBuild: state.queue,
                          publishPreview: "unavailable",
                          openPr: "allowed",
                          deliverPr: state.deliveryAccess,
                        },
                        defaultPricing:
                          state.provider === "configured"
                            ? { inputUsdPer1M: 1.5, outputUsdPer1M: 6, cachedInputUsdPer1M: 0.375 }
                            : null,
                        projectId: "alpha",
                        ...(state.defaultModel ? { defaultModel: state.defaultModel } : {}),
                        remoteBuilder: state.remoteBuilder,
                        ...(state.secondReview ? { secondReview: state.secondReview } : {}),
                        ...(state.modelChoices ? { modelChoices: state.modelChoices } : {}),
                        execution: state.execution,
                        ...(state.executionPinned ? { executionPinned: true } : {}),
                        ...(state.executionUnreadable ? { executionUnreadable: true } : {}),
                        ...(state.execution ? { executionUpdatedAtMs: 5 } : {}),
                        executionServerAllowed: state.serverAllowed,
                        ...(state.serverAllowed ? { executionServerUpdatedAtMs: 7 } : {}),
                        repository: state.bound,
                        repositoryManaged: state.managed,
                        repositoryIssue: state.repositoryIssue || undefined,
                        worktree: state.bound,
                        webVerifier: !state.webOff,
                        webVerifierDisabledBy: state.webOff,
                        webBuildCommand: state.command || undefined,
                        plainSite: state.plainSite,
                        plainSiteRefusal: state.refusal,
                        webPreview: state.bound && state.previewFolder,
                        webChecksOptIn: state.webChecksOptIn,
                        webChecksCommand: state.webChecksCommand,
                        phoneChecksCommands: state.phoneCommands,
                        webToolProblem: state.webToolProblem,
                        browserReady: state.browserReady,
                        pullRequests: state.prs,
                      }
                    : undefined,
              }
            : null,
      isPending: !state.live || (query === "workspace-setup" && state.checking),
      isSuccess: state.live && !failure,
      error: failure?.message ?? null,
      failure,
      refresh,
    };
  } as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (_environmentId: unknown, scope: string) =>
    scope === "environment:maintain" ? state.maintain : state.allowed,
  useEnvironmentScopeDenied: () => !state.allowed,
}));
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: () => state.createChat as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => new Map([["env", { settings: DEFAULT_SERVER_SETTINGS }]])) as never,
  useQuietThreadShell: (() => ({
    environmentId: "env",
    id: "req",
    projectId: state.rootProject,
    lineage: { rootThreadId: "req" },
  })) as never,
  readThreadShell: (() => ({
    environmentId: "env",
    id: "req",
    projectId: state.rootProject,
    lineage: { rootThreadId: "req" },
  })) as never,
  useProjects: (() => [
    {
      environmentId: "env",
      id: "alpha",
      title: "Checkout",
      defaultModelSelection: state.noChatModel
        ? null
        : { instanceId: "codex", model: "test-model" },
    },
    { environmentId: "remote", id: "alpha", title: "Remote checkout" },
    { environmentId: "env", id: "old", title: "Retired", archivedAt: "yesterday" },
    { environmentId: "other", id: "beta", title: "Private" },
  ]) as never,
}));
const localConnection = vi.hoisted(() => ({
  connected: true,
  refusedRouteIds: [] as string[],
  providers: new Map<string, readonly unknown[]>([["env", []]]),
  listeners: new Set<() => void>(),
}));
vi.mock(import("../../state/server"), async (original) => {
  const real = await original();
  return {
    ...real,
    environmentProvidersIgnoringCheckedAtAtom: ((environmentId) =>
      state.signedIn ??
      real.environmentProvidersIgnoringCheckedAtAtom(
        environmentId,
      )) as typeof real.environmentProvidersIgnoringCheckedAtAtom,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: { environment: { platform: { os: state.hostOs } } },
  })) as never,
  useEnvironmentProviders: (() =>
    useSyncExternalStore(
      (listener) => {
        localConnection.listeners.add(listener);
        return () => localConnection.listeners.delete(listener);
      },
      () => localConnection.providers,
    )) as never,
  useEnvironments: (() => ({
    environments: [
      { environmentId: "env", label: "Local", refusedRouteIds: localConnection.refusedRouteIds },
      { environmentId: "remote", label: "Staging", refusedRouteIds: [] },
    ],
  })) as never,
  useConnectedEnvironmentIds: (() =>
    localConnection.connected ? ["env", "remote"] : ["remote"]) as never,
}));
const workspace = (project = "alpha") => (
  <SidebarProvider>
    <FactoryWorkspace
      env="env"
      project={project}
      location={{ section: "designer", request: "req" }}
    />
  </SidebarProvider>
);

it("refreshes the sign-in label when a different actor takes over the open workspace", async () => {
  setup();
  state.sso = true;
  await using screen = await render(workspace());
  const alice = screen.getByText("Signed in as alice");
  await expect.element(alice).toBeVisible();
  state.actor = "jo";
  await screen.rerender(workspace());
  expect(alice.query()).toBeNull();
  await expect.element(screen.getByText("Signed in as jo")).toBeVisible();
  state.actor = "";
  state.role = "";
  await screen.rerender(workspace());
  await expect.element(screen.getByRole("button", { name: "Sign in with SSO" })).toBeVisible();
  expect(screen.getByText("Signed in as jo").query()).toBeNull();
});

it("tells a removed member on the open tab and where they land next, and no one else", async () => {
  setup("pm");
  const removed = "Your access to this project was removed.";
  await using screen = await render(workspace());
  expect(screen.container.textContent).not.toContain(removed);
  state.role = "";
  await screen.rerender(workspace());
  expect(screen.container.querySelector("[role=status]")?.textContent).toContain(removed);
  expect(screen.container.textContent).not.toContain("Ask a project owner for Factory access");
  await screen.rerender(<div />);
  await screen.rerender(workspace());
  expect(screen.container.querySelector("[role=status]")?.textContent).toContain(removed);
  state.actor = "jo";
  await screen.rerender(workspace());
  expect(screen.container.textContent).not.toContain(removed);
  expect(screen.container.textContent).toContain("Ask a project owner for Factory access");
  state.actor = "alice";
  state.role = "developer";
  await screen.rerender(workspace());
  expect(screen.container.textContent).not.toContain(removed);
});

it("tells a member on the open tab that their project role changed until they dismiss it", async () => {
  setup("pm");
  const changed = "Your project role changed to developer.";
  await using screen = await render(workspace());
  expect(screen.container.textContent).not.toContain("Your project role changed");
  state.role = "developer";
  await screen.rerender(workspace());
  await expect.element(screen.getByText(changed)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Got it" }));
  expect(screen.getByText(changed).query()).toBeNull();
  await screen.rerender(workspace());
  expect(screen.getByText(changed).query()).toBeNull();
});

it("offers the answer to a builder's question only to people who may answer", async () => {
  setup();
  const question = {
    threadId: ThreadId.make("builder"),
    askedAtMs: 1,
    answerByMs: new Date(2026, 11, 20, 20, 17).getTime(),
  };
  const environmentId = EnvironmentId.make("env");
  const strip = (viewed: string) => (
    <BuilderQuestionStatus
      environmentId={environmentId}
      question={question}
      viewedThreadId={ThreadId.make(viewed)}
    />
  );
  await using screen = await render(strip("pm-chat"));
  expect(screen.container.textContent).toMatch(
    /^The builder has a question · Answer · Answer by .*8:17.*\. After that, this build stops if it still waits for the answer\.$/,
  );
  expect(screen.getByRole("link", { name: "Answer" }).element().getAttribute("href")).toBe(
    "/env/builder",
  );
  // Already there: the question itself shows below.
  await screen.rerender(strip("builder"));
  expect(screen.getByRole("link").elements()).toEqual([]);
  state.allowed = false;
  await screen.rerender(strip("pm-chat"));
  expect(screen.container.textContent).toBe("The builder has a question");
  // The chat of a request behind that build says no more than its own status either.
  const behind = <AnswerAhead environmentId={environmentId} wait={{ building: "Sky", question }} />;
  await screen.rerender(behind);
  expect(screen.container.textContent).toBe("");
  state.allowed = true;
  await screen.rerender(<div>{behind}</div>);
  expect(screen.container.textContent).toMatch(
    /^ Answer by .*8:17.*\. After that, “Sky” stops if .* answer\. Answer$/,
  );
});

it("links a lost builder in chat to settlement for that request", async () => {
  setup();
  await using screen = await render(
    <RemoteChatNotice
      environmentId={EnvironmentId.make("env")}
      projectId={ProjectId.make("alpha")}
      requestId={FactoryRequestId.make("req")}
      operation={{ buildNotice: "remote_unknown", dispatchHold: "outcome_unknown", spendUsd: null }}
    />,
  );
  expect(screen.container.textContent).toContain("It may already have been charged.");
  expect(screen.container.textContent).toContain("Starting again can cost a second time.");
  expect(screen.getByRole("link", { name: "Run detail" }).element().getAttribute("href")).toBe(
    "/workflows?env=env&factoryProject=alpha&section=run&request=req",
  );
});

it("opens the run a board ticket inspects in Run detail and keeps the way back to the board", async () => {
  setup("pm");
  const at = (location: { section: "board" | "run"; request?: string }) => (
    <SidebarProvider>
      <FactoryWorkspace env="env" project="alpha" location={location} />
    </SidebarProvider>
  );
  await using screen = await render(at({ section: "board" }));
  await userEvent.click(screen.getByRole("button", { name: "Inspect board ticket" }));
  await vi.waitFor(() =>
    expect(screen.router?.state.location.search).toMatchObject({
      env: "env",
      factoryProject: "alpha",
      section: "run",
      request: "req",
    }),
  );
  await screen.rerender(at({ section: "run", request: "req" }));
  await expect.element(screen.getByTestId("run-explorer")).toHaveTextContent("alpha:req");
  expect(screen.getByRole("link", { name: "Board" }).element().getAttribute("href")).toContain(
    "section=board",
  );
});

it("explains read-only sign-in before sending a member request and recovers when granted", async () => {
  setup("");
  state.actor = "";
  state.sso = true;
  state.allowed = false;
  state.failure = new FactoryRolesError({
    reason: "not_found",
    message: "unregistered",
    signInRequired: true,
  });
  await using screen = await render(workspace());
  expect(state.deniedRequest).not.toHaveBeenCalled();
  expect(screen.container.textContent).toContain("read-only connection");
  expect(screen.container.textContent).not.toContain("Sign in with SSO");
  state.failure = null;
  await screen.rerender(workspace());
  expect(screen.getByRole("link", { name: "Join a Factory project" }).query()).toBeNull();
  state.refreshSession.mockImplementationOnce(() => {
    state.allowed = true;
  });
  await userEvent.click(screen.getByRole("button", { name: "Check access again" }));
  expect(state.refreshSession).toHaveBeenCalledOnce();
  await expect.element(screen.getByRole("button", { name: "Sign in with SSO" })).toBeVisible();
  expect(screen.container.textContent).not.toContain("read-only connection");
});

it.each([false, true])(
  "keeps read-only chats out of unavailable sign-in and invitation flows (SSO %s)",
  async (signInRequired) => {
    setup("");
    state.allowed = false;
    await using screen = await render(
      <FactoryAccessIssue
        environmentId={EnvironmentId.make("env")}
        chat={{ projectId: ProjectId.make("alpha"), requestId: FactoryRequestId.make("req") }}
        failure={
          new FactoryRolesError({
            reason: "not_found",
            message: "unregistered",
            ...(signInRequired ? { signInRequired: true } : {}),
          })
        }
        fallback="unavailable"
      />,
    );
    expect(screen.container.textContent).toContain("read-only connection");
    expect(screen.container.textContent).not.toContain("Sign in with SSO");
    expect(screen.container.textContent).not.toContain("invitation");
    expect(screen.getByRole("link", { name: "Open Factory workspace" }).query()).not.toBeNull();
  },
);

it("stops Team reads on a read-only connection and keeps Board readiness visible", async () => {
  setup("pm");
  state.allowed = false;
  await using screen = await render(
    <SidebarProvider>
      <FactoryWorkspace env="env" project="alpha" location={{ section: "team" }} />
    </SidebarProvider>,
  );
  expect(screen.container.textContent).toContain("read-only connection");
  expect(state.deniedRequest).not.toHaveBeenCalled();
  await screen.rerender(setupBoard());
  expect(screen.getByText("Project setup").query()).not.toBeNull();
  expect(state.deniedRequest).not.toHaveBeenCalled();
});

it("distinguishes an unconfigured Factory from a missing invitation without exposing a subject", async () => {
  setup("");
  state.failure = new FactoryRolesError({
    reason: "not_found",
    message: "unregistered",
    initialOwnerRequired: true,
    initialOwnerPairable: true,
  });
  await using screen = await render(workspace());
  const join = screen.getByRole("link", { name: "Join a Factory project" });
  expect(join.query()).toBeNull();
  expect(screen.container.textContent).toContain(
    "run anduril pair --first-owner on the computer running this server",
  );
  state.failure = new FactoryRolesError({
    reason: "not_found",
    message: "unregistered",
    signInRequired: true,
  });
  await screen.rerender(workspace());
  expect(screen.container.textContent).toContain("Sign in with SSO");
  expect(screen.container.textContent).not.toContain("invitation");
  expect(join.query()).toBeNull();
  state.failure = new FactoryRolesError({ reason: "not_found", message: "unregistered" });
  await screen.rerender(workspace());
  expect(screen.container.textContent).not.toContain("ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT");
  expect(screen.container.textContent).toContain("Settings → Access");
  expect(screen.container.textContent).toContain("anduril pair --recover-owner");
  expect(screen.container.textContent).toContain("project owner");
  expect(join.query()?.getAttribute("href")).toBe("/settings/access?machine=env#factory-join");
  state.failure = null;
  await screen.rerender(workspace());
  expect(join.query()?.getAttribute("href")).toBe("/settings/access?machine=env#factory-join");
  state.failure = new FactoryRolesError({ reason: "store", message: "internal" });
  await screen.rerender(workspace());
  expect(screen.container.textContent).toContain("Could not verify project access.");
  expect(join.query()).toBeNull();
  expect(screen.container.textContent).not.toContain("internal");
});

it("lets the configured initial operator become owner in Designer without leaving the editor", async () => {
  setup();
  state.ownerProject = "other";
  state.offer = true;
  state.claim.mockImplementation((_registry, _env, input) => {
    state.offer = false;
    state.ownerProject = "alpha";
    return Promise.resolve(AsyncResult.success({ member: { ...input, roles: ["owner"] } }));
  });
  await using screen = await render(workspace());
  const claim = screen.getByRole("button", { name: "Become owner of this project" });
  expect(claim.query()).not.toBeNull();
  expect(screen.container.textContent).toContain("Checkout");
  expect(screen.getByText("Project setup").query()).toBeNull();
  expect(state.claim).not.toHaveBeenCalled();
  const before = screen.router?.state.location.href;
  await userEvent.click(claim);
  expect(state.claim).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    actorId: "alice",
    role: "owner",
    becomeOwner: true,
  });
  await vi.waitFor(() => expect(claim.query()).toBeNull());
  expect(screen.router?.state.location.href).toBe(before);
  expect(screen.getByText("Project setup").query()).toBeNull();
});

it.each(["Designer", "chat", "Team"])(
  "takes a global operator to Team from %s without asking them to find another operator",
  async (surface) => {
    setup();
    state.ownerProject = "other";
    state.otherOperator = true;
    await using screen = await render(
      surface === "Designer" ? (
        workspace()
      ) : surface === "Team" ? (
        <SidebarProvider>
          <FactoryWorkspace env="env" project="alpha" location={{ section: "team" }} />
        </SidebarProvider>
      ) : (
        <FactoryEntry
          environmentId={EnvironmentId.make("env")}
          projectId={ProjectId.make("alpha")}
          requestId={FactoryRequestId.make("req")}
        />
      ),
    );
    await expect.element(screen.getByText("Assign a project owner first.")).toBeVisible();
    const status = screen
      .getByText("Assign a project owner first.")
      .query()
      ?.closest("[role=status]");
    expect(screen.container.textContent).not.toContain("Ask a global operator");
    expect(status?.querySelector("a")?.getAttribute("href")).toBe(
      "/workflows?env=env&factoryProject=alpha&section=team#factory-owner-role",
    );
    const link = status?.querySelector("a");
    expect(link?.target).toBe(surface === "Designer" ? "" : "_blank");
    if (surface !== "Designer") expect(link?.rel).toBe("noopener noreferrer");
    expect(state.claim).not.toHaveBeenCalled();
  },
);

it("explains how to assign this project's missing escalation owner before setup", async () => {
  setup("operator");
  state.ownerProject = "beta";
  await using screen = await render(workspace());
  expect(screen.container.textContent).toContain("No project owner");
  expect(screen.container.textContent).toContain("global operator");
  expect(screen.container.textContent).toContain("Team → Role Policies");
  state.ownerProject = "alpha";
  await userEvent.click(screen.getByRole("button", { name: "Refresh members" }));
  expect(screen.container.textContent).not.toContain("No project owner");
});

const setupBoard = () => (
  <SidebarProvider>
    <FactoryWorkspace env="env" project="alpha" location={{ section: "board" }} />
  </SidebarProvider>
);

it("uses the full phone width for setup without burying Refresh members", async () => {
  setup();
  const { innerWidth, innerHeight } = window;
  await page.viewport(390, 844);
  try {
    await using screen = await render(setupBoard());
    const heading = screen.getByText("Project setup");
    expect(heading.element().closest("details")?.open).toBe(true);
    const row = screen.container.querySelector("#factory-repository")!;
    const refresh = screen.getByRole("button", { name: "Refresh members" }).element();
    expect(row.clientWidth).toBeGreaterThanOrEqual(window.innerWidth - 32);
    expect(refresh.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      row.getBoundingClientRect().top,
    );
    expect(refresh.getBoundingClientRect().left).toBeGreaterThan(
      heading.element().getBoundingClientRect().right,
    );
    await userEvent.click(refresh);
    expect(row.closest("details")?.open).toBe(true);
  } finally {
    await page.viewport(innerWidth, innerHeight);
  }
});

it("leaves room for the setup checklist beside an open sidebar when the owner is missing", async () => {
  setup("operator");
  state.ownerProject = "other";
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  try {
    await using screen = await render(<div className="ml-64">{setupBoard()}</div>);
    expect(screen.container.textContent).toContain("No project owner");
    await userEvent.click(screen.getByText("Project setup"));
    const details = screen.getByText("Project setup").element().closest("details")!;
    const workers = screen.getByRole("link", { name: "Workers for remote checks" }).element();
    expect(details.clientWidth).toBeGreaterThan(details.parentElement!.clientWidth * 0.75);
    expect(workers.getBoundingClientRect().height).toBeLessThanOrEqual(40);
    expect(details.scrollWidth).toBeLessThanOrEqual(details.clientWidth + 1);
  } finally {
    await page.viewport(innerWidth, innerHeight);
  }
});

it("explains a missing chat model before an invited PM starts the first request", async () => {
  setup("pm");
  state.noChatModel = true;
  state.createChat.mockClear();
  const { innerWidth, innerHeight } = window;
  await page.viewport(320, 720);
  try {
    await using screen = await render(setupBoard());
    const control = screen.container.querySelector("#factory-new-request")!;
    expect(control.textContent).toContain("No chat model is available for new requests");
    expect(control.textContent).toContain("server administrator");
    expect(control.querySelector("a")?.getAttribute("href")).toBe(
      "/settings/providers?environmentId=env",
    );
    expect(control.scrollWidth).toBeLessThanOrEqual(control.clientWidth + 1);
    expect(screen.getByRole("button", { name: "New request" }).query()).toBeNull();
    state.noChatModel = false;
    await screen.rerender(setupBoard());
    expect(control.textContent).toContain("New request");
    expect(control.textContent).not.toContain("server administrator");
    expect(state.createChat).not.toHaveBeenCalled();
  } finally {
    state.noChatModel = false;
    await page.viewport(innerWidth, innerHeight);
  }
});

it("lets an administrator connect an AI account from the Board and refreshes the checklist", async () => {
  setup();
  state.maintain = true;
  state.noChatModel = true;
  state.modelChoices = [];
  try {
    await using screen = await render(
      <>
        {setupBoard()}
        <ComputerSetupHost />
      </>,
      { router: "/#factory-default-model" },
    );
    const connect = screen.getByRole("button", { name: "Connect an AI account" });
    const step = () => {
      const model = screen.container.querySelector("#factory-default-model")!;
      return connect.elements().filter((button) => model.contains(button));
    };
    await expect.poll(() => step().length).toBe(1);
    await expect.element(step()[0]!).toBeVisible();
    const control = screen.container.querySelector("#factory-new-request")!;
    expect(control.textContent).toContain("No AI account is ready");
    expect(control.textContent).not.toContain("Ask the server administrator");
    expect(control.querySelector("a")).toBeNull();
    await userEvent.click(connect.elements().find((button) => control.contains(button))!);
    state.modelChoices = [
      { providerFamily: "codex", model: "gpt-5-codex", label: "GPT-5 Codex", priced: true },
    ];
    await userEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    await expect.poll(() => step().length).toBe(0);
  } finally {
    state.noChatModel = false;
  }
});

it("keeps New request and its retry visible on a narrow Board", async () => {
  using _storage = { [Symbol.dispose]: () => window.sessionStorage.clear() };
  setup("pm");
  state.createChat.mockReset().mockResolvedValueOnce(AsyncResult.initial(false));
  await page.viewport(320, 720);
  try {
    await using screen = await render(setupBoard());
    const start = screen.getByRole("button", { name: "New request" });
    expect(start.element().getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    await start.click();
    await expect.element(screen.getByText(/Could not open the request/)).toBeVisible();
    expect(start.query()).toBeNull();
    const resume = screen.getByRole("button", { name: "Resume request" });
    expect(resume.element().getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
  } finally {
    await page.viewport(1360, 900);
  }
});

it("opens a real project chat for the first PM request without sending a turn", async () => {
  using _storage = { [Symbol.dispose]: () => window.sessionStorage.clear() };
  setup("pm");
  state.createChat
    .mockReset()
    .mockResolvedValueOnce(AsyncResult.initial(false))
    .mockResolvedValueOnce(AsyncResult.success({}));
  await using screen = await render(setupBoard());
  const start = screen.getByRole("button", { name: "New request" });
  expect(start.query()).not.toBeNull();
  await start.click();
  expect(screen.router?.state.location.pathname).toBe("/");
  const first = state.createChat.mock.calls[0]?.[0];
  expect(first).toMatchObject({
    environmentId: "env",
    input: {
      threadId: expect.any(String),
      projectId: "alpha",
      runtimeMode: "approval-required",
      modelSelection: { instanceId: "codex", model: "test-model" },
      branch: null,
      worktreePath: null,
    },
  });
  expect(first.input.message).toBeUndefined();
  state.live = false;
  await screen.rerender(setupBoard());
  expect(start.query()).toBeNull();
  state.live = true;
  await screen.rerender(setupBoard());
  expect(screen.getByText(/resume the same chat/).query()).not.toBeNull();
  await screen.rerender(
    <SidebarProvider>
      <FactoryWorkspace env="env" project="alpha" location={{ section: "team" }} />
    </SidebarProvider>,
  );
  expect(screen.getByText(/resume the same chat/).query()).toBeNull();
  await screen.rerender(setupBoard());
  expect(screen.getByText(/resume the same chat/).query()).not.toBeNull();
  await screen.getByRole("button", { name: "Resume request" }).click();
  expect(state.createChat.mock.calls[1]?.[0]).toEqual(first);
  await vi.waitFor(() =>
    expect(screen.router?.state.location.href).toBe(
      `/env/${first.input.threadId}#factory-plan-change`,
    ),
  );
});

it("keeps a request acknowledgement lost offline private to the initiating PM", async () => {
  using _storage = { [Symbol.dispose]: () => window.sessionStorage.clear() };
  setup("pm");
  const pending = Promise.withResolvers<unknown>();
  state.createChat
    .mockReset()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(AsyncResult.initial(false));
  await using screen = await render(setupBoard());
  const start = screen.getByRole("button", { name: "New request" });
  await start.click();
  const first = state.createChat.mock.calls[0]?.[0];
  state.live = false;
  state.actor = "";
  await screen.rerender(setupBoard());
  pending.resolve(AsyncResult.success({}));
  await pending.promise;
  expect(screen.router?.state.location.pathname).toBe("/");
  state.live = true;
  state.actor = "alice";
  await screen.rerender(setupBoard());
  await screen.getByRole("button", { name: "Resume request" }).click();
  expect(state.createChat.mock.calls[1]?.[0]).toEqual(first);
  state.actor = "jo";
  await screen.rerender(setupBoard());
  expect(screen.getByText(/resume the same chat/).query()).toBeNull();
  await start.click();
  expect(state.createChat.mock.calls[2]?.[0].input.threadId).not.toBe(first.input.threadId);
});

it("keeps the first-owner action in view before scrolling to a linked verifier", async () => {
  setup();
  state.offer = true;
  state.ownerProject = "other";
  const { innerWidth, innerHeight } = window;
  await page.viewport(390, 740);
  try {
    await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
    const panel = screen.getByText("Project setup").element().closest("details")!.parentElement!;
    const inView = (label: string) => {
      const button = screen.getByRole("button", { name: label }).element().getBoundingClientRect();
      const bounds = panel.getBoundingClientRect();
      expect(button.top).toBeGreaterThanOrEqual(bounds.top);
      expect(button.bottom).toBeLessThanOrEqual(bounds.bottom);
    };
    inView("Become owner of this project");
    state.offer = false;
    state.ownerProject = "alpha";
    await screen.rerender(setupBoard());
    inView("Turn on the browser check");
  } finally {
    await page.viewport(innerWidth, innerHeight);
  }
});

it("lets the initial operator take ownership in Team and refreshes members in one action", async () => {
  setup();
  state.offer = true;
  state.ownerProject = "other";
  state.claim.mockImplementation((_registry, _env, input) => {
    state.offer = false;
    state.ownerProject = "alpha";
    return Promise.resolve(AsyncResult.success({ member: { ...input, roles: ["owner"] } }));
  });
  await using screen = await render(
    <SidebarProvider>
      <FactoryWorkspace env="env" project="alpha" location={{ section: "team" }} />
    </SidebarProvider>,
  );
  await expect.element(screen.getByText("Members (0)", { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Ask a global operator");
  expect(screen.container.textContent).toContain("Checkout");
  expect(screen.container.textContent).toContain("manage access");
  expect(state.claim).not.toHaveBeenCalled();
  const claim = screen.getByRole("button", { name: "Become owner of this project" });
  await claim.click();
  expect(state.claim).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    actorId: "alice",
    role: "owner",
    becomeOwner: true,
  });
  await expect.element(screen.getByText("Members (1)", { exact: true })).toBeVisible();
  expect(claim.query()).toBeNull();
  expect(state.refreshPolicyMembers).toHaveBeenCalledTimes(1);
});

it("confirms first ownership on the Board in one action and keeps setup open", async () => {
  setup();
  state.offer = true;
  state.ownerProject = "other";
  state.claim.mockImplementation((_registry, _env, input) =>
    Promise.resolve(AsyncResult.success({ member: { ...input, roles: ["owner"] } })),
  );
  await using screen = await render(setupBoard());
  const button = screen.getByRole("button", { name: "Become owner of this project" });
  expect(button.query()).not.toBeNull();
  const request = screen.getByRole("button", { name: "New request" });
  expect(request.query()).toBeNull();
  const enable = screen.getByRole("button", { name: "Turn on the browser check" });
  expect(screen.container.textContent).not.toContain("Repository controls for");
  expect(enable.query()).toBeNull();
  expect(screen.container.textContent).not.toContain("Ask a project owner");
  expect(screen.container.textContent).not.toContain("Ask a global operator");
  expect(screen.container.textContent).toContain("Checkout");
  expect(screen.container.textContent).toContain("manage access");
  expect(state.claim).not.toHaveBeenCalled();
  await userEvent.click(button);
  expect(state.claim).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    actorId: "alice",
    role: "owner",
    becomeOwner: true,
  });
  expect(button.element()).toBeDisabled();
  expect(enable.query()).toBeNull();
  state.offer = false;
  state.ownerProject = "alpha";
  await act(state.change);
  expect(button.query()).toBeNull();
  await screen.rerender(setupBoard());
  expect(request.query()).not.toBeNull();
  expect(screen.container.textContent).toContain("Repository controls for env / alpha");
  expect(enable.query()).not.toBeNull();
  expect(screen.getByText("Project setup").element().closest("details")?.open).toBe(true);
});

it("identifies a session owner once in readiness and once in the PM warning", async () => {
  setup("pm");
  state.queue = "role_required";
  state.ownerId = "session:local-operator";
  state.ownerDisplayName = state.ownerId;
  state.submitterId = state.ownerId;
  await using screen = await render(setupBoard(), { router: "/#factory-submit-access" });
  const setupPanel = screen.getByText("Project setup").element().closest("details");
  const warning = screen.getByText(/Ask a project owner for permission to submit work/).element();
  expect(setupPanel?.textContent?.split(state.ownerId)).toHaveLength(2);
  expect(setupPanel?.textContent).toContain("Project owner (" + state.ownerId + ")");
  expect(warning.textContent).toContain("Project owner (" + state.ownerId + ")");
  expect(warning.textContent?.split(state.ownerId)).toHaveLength(2);
  state.requestAccess.steer = "role_required";
  await act(state.change);
  const policyWarning = screen.getByText(/To start a request, you need/).element();
  expect(policyWarning.textContent?.split("Project owner")).toHaveLength(2);
  expect(policyWarning.textContent).toContain("Project owner (" + state.ownerId + ")");
  state.ownerDisplayName = "Olivia";
  await act(state.change);
  expect(policyWarning.textContent).toContain("Project owner Olivia (" + state.ownerId + ")");
  const access = screen.container.querySelector("#factory-submit-access");
  expect(access?.textContent).toContain("Olivia (" + state.ownerId + ")");
  expect(access?.textContent?.split(state.ownerId)).toHaveLength(2);
});

it("names an owner once when their display name is their account ID in another case", async () => {
  setup("pm");
  state.queue = "role_required";
  state.ownerId = "owner";
  state.ownerDisplayName = "Owner";
  state.submitterId = state.ownerId;
  await using screen = await render(setupBoard(), { router: "/#factory-submit-access" });
  const setupPanel = screen.getByText("Project setup").element().closest("details");
  const warning = screen.getByText(/Ask a project owner for permission to submit work/).element();
  for (const text of [setupPanel?.textContent, warning.textContent]) {
    expect(text).toContain("Owner");
    expect(text).not.toContain("(owner)");
  }
});

it("routes an ownerless project's PM to a global operator until a project owner is assigned", async () => {
  setup("pm");
  state.ownerProject = "other";
  state.submitterId = null;
  state.queue = "role_required";
  await using screen = await render(setupBoard(), { router: "/#factory-submit-access" });
  expect(screen.container.textContent).toContain("Ask a global operator to assign");
  expect(screen.container.textContent).not.toContain("Ask a project owner");
  expect(screen.getByText("Project setup").element().closest("details")?.open).toBe(true);
  expect(screen.container.querySelector("#factory-submit-access")?.textContent).toContain("Assign");
  expect(screen.getByRole("button", { name: "Become owner of this project" }).query()).toBeNull();
  state.ownerProject = "alpha";
  await act(state.change);
  expect(screen.container.textContent).not.toContain("Ask a global operator to assign");
  expect(
    screen.getByText(/Ask a project owner for permission to submit work/).element().textContent,
  ).toContain("Olivia");
});

it("shows the PM who can grant submission before opening a new request", async () => {
  setup("pm");
  state.queue = "role_required";
  await using screen = await render(setupBoard());
  expect(screen.getByRole("button", { name: "New request" }).query()).not.toBeNull();
  expect(screen.getByText("Project setup").element().closest("details")?.open).toBe(false);
  const warning = screen.getByText(/Ask a project owner for permission to submit work/);
  expect(warning.query()).not.toBeNull();
  expect(warning.element()).toBeVisible();
  expect(warning.element().textContent).toContain("Olivia");
  expect(warning.element().textContent).not.toContain("(olivia)");
  state.setupActor = "other";
  await act(state.change);
  expect(warning.query()).toBeNull();
  state.setupActor = "alice";
  state.queue = "allowed";
  await act(state.change);
  expect(warning.query()).toBeNull();
  expect(screen.getByRole("button", { name: "New request" }).query()).not.toBeNull();
});

it("keeps the PM’s permission warning, owner and refresh inside a narrow chat", async () => {
  setup("pm");
  state.ownerId = "member-" + "a".repeat(64);
  state.requestAccess = { steer: "role_required", approve: "allowed" };
  const { innerWidth, innerHeight } = window;
  await page.viewport(390, 844);
  try {
    await using screen = await render(
      <div className="px-3">
        <FactoryEntry
          environmentId={EnvironmentId.make("env")}
          projectId={ProjectId.make("alpha")}
          requestId={FactoryRequestId.make("req")}
        />
      </div>,
    );
    const nav = screen.getByRole("navigation", { name: "Factory" }).element();
    const warning = screen.getByText(/To start a request, you need/).element();
    expect(warning.textContent).toContain(state.ownerId);
    expect(nav.scrollWidth).toBeLessThanOrEqual(nav.clientWidth);
    expect(warning.scrollWidth).toBeLessThanOrEqual(warning.clientWidth);
    const team = screen.getByRole("link", { name: "Team → Role Policies" }).element();
    expect(new Set(Array.from(team.getClientRects(), (rect) => rect.top)).size).toBe(1);
    expect(warning.querySelector("strong")!.getBoundingClientRect().right).toBeLessThanOrEqual(
      nav.getBoundingClientRect().right,
    );
    await expect.element(screen.getByRole("button", { name: "Refresh members" })).toBeVisible();
  } finally {
    await page.viewport(innerWidth, innerHeight);
  }
});

it.each(["Board", "chat"])(
  "warns before a PM starts a request without the required project permissions on the %s",
  async (surface) => {
    setup("pm");
    state.requestAccess = { steer: "role_required", approve: "allowed" };
    await using screen = await render(
      surface === "Board" ? (
        setupBoard()
      ) : (
        <FactoryEntry
          environmentId={EnvironmentId.make("env")}
          projectId={ProjectId.make("alpha")}
          requestId={FactoryRequestId.make("req")}
        />
      ),
    );
    const warning = screen.getByText(/To start a request, you need/);
    expect(warning.query()?.textContent).toContain("Steer work");
    expect(warning.element().textContent).toContain("Role Policies");
    const policy = warning.element().querySelector("a")!;
    expect(policy.hash).toBe("#factory-request-permissions");
    expect(policy.target).toBe(surface === "chat" ? "_blank" : "");
    if (surface === "chat") expect(policy.rel).toBe("noopener noreferrer");
    expect(warning.element().textContent).toContain("Olivia");
    expect(warning.element().textContent).not.toContain("(olivia)");
    const start = screen.getByRole("button", { name: "New request" });
    expect(start.query()).toBeNull();
    state.queue = "role_required";
    state.requestAccess = { steer: "allowed", approve: "role_required" };
    await act(state.change);
    expect(warning.element().textContent).toContain("Approve decisions");
    expect(screen.container.textContent).not.toContain("You can draft a brief");
    state.requestAccess = { steer: "allowed", approve: "allowed" };
    await act(state.change);
    expect(warning.query()).toBeNull();
    expect(screen.container.textContent).toContain("You can draft a brief");
    if (surface === "Board") expect(start.query()).not.toBeNull();
  },
);

it.each(["Board", "chat"])(
  "names the missing request permission on the %s without stale members",
  async (surface) => {
    setup("pm");
    state.rosterFailure = new FactoryRolesError({
      reason: "not_permitted",
      message: "private detail",
    });
    await using screen = await render(
      surface === "Board" ? (
        setupBoard()
      ) : (
        <FactoryEntry
          environmentId={EnvironmentId.make("env")}
          projectId={ProjectId.make("alpha")}
          requestId={FactoryRequestId.make("req")}
        />
      ),
    );
    expect(screen.container.textContent).toContain("ask a project owner to check Read requests");
    expect(screen.container.textContent).not.toContain("private detail");
    expect(screen.container.textContent).not.toContain("Olivia");
    state.rosterFailure = null;
    await act(state.change);
    expect(screen.container.textContent).not.toContain(
      "ask a project owner to check Read requests",
    );
  },
);

it("tells a PM in the chat, before the brief, that unfinished setup blocks queueing", async () => {
  setup("pm");
  let boardChecklist: string | null = null;
  {
    await using board = await render(setupBoard());
    boardChecklist = board.getByText("Project setup").element().closest("details")!.textContent;
  }
  await using screen = await render(
    <FactoryEntry
      environmentId={EnvironmentId.make("env")}
      projectId={ProjectId.make("alpha")}
      requestId={FactoryRequestId.make("req")}
    />,
  );
  const line = screen.getByText("Work can't be queued until setup is finished.", { exact: true });
  await expect.element(line).toBeVisible();
  const checklist = screen.getByText("Project setup").element().closest("details")!;
  expect(checklist.open).toBe(false);
  // The setup page's own words and controls for this member, nothing more.
  expect(checklist.textContent).toBe(boardChecklist);
  expect(checklist.textContent).toContain("Default workflow");
  expect(checklist.textContent).toContain(
    "Ask a project owner to publish the recommended workflow.",
  );
  expect(checklist.textContent).not.toContain("factory.intake.triage");
  for (const control of [
    "Turn on the browser check",
    "Customize workflow",
    "Repository controls",
    "Confirm ownership",
  ])
    expect(checklist.textContent).not.toContain(control);
  state.bound = true;
  state.workflowVersion = 1;
  state.webBuild = "configured";
  await act(state.change);
  // Server-side items do not refuse a queue; they stop the build later.
  expect(line.query()).toBeNull();
  await expect
    .element(
      screen.getByText("You can queue work, but builds won't complete until setup is finished.", {
        exact: true,
      }),
    )
    .toBeVisible();
  expect(screen.container.textContent).toContain("Your AI provider account");
  state.execution = true;
  state.provider = "configured";
  state.localWorker = "available";
  state.proofStorage = "protected";
  await act(state.change);
  expect(line.query()).toBeNull();
  expect(screen.container.textContent).not.toContain("Project setup");
});

it("warns the PM about submission in the original chat before writing a brief", async () => {
  // Setup is finished here, so the chat shows only the submission warning.
  readyProject("pm");
  state.queue = "role_required";
  await using screen = await render(
    <FactoryEntry
      environmentId={EnvironmentId.make("env")}
      projectId={ProjectId.make("alpha")}
      requestId={FactoryRequestId.make("req")}
    />,
  );
  expect(screen.container.textContent).toContain(
    "Ask a project owner for permission to submit work",
  );
  expect(screen.container.textContent).toContain("Olivia");
  expect(screen.container.textContent).not.toContain("Project setup");
  state.ownerProject = "other";
  await act(state.change);
  expect(screen.container.textContent).not.toContain("Olivia");
  expect(screen.container.textContent).not.toContain("Ask a project owner");
  expect(screen.container.textContent).toContain("Ask a global operator to assign");
  expect(screen.container.textContent).toContain("cannot submit");
  state.ownerProject = "alpha";
  state.queue = "allowed";
  await act(state.change);
  expect(screen.container.textContent).not.toContain("permission to submit work");
  state.queue = "read_only";
  await act(state.change);
  expect(screen.container.textContent).toContain("read-only connection");
});

it("links submission readiness to the selected project’s PM form", async () => {
  setup();
  state.submitterId = null;
  await using screen = await render(setupBoard(), { router: "/#factory-submit-access" });
  const row = screen.container.querySelector("#factory-submit-access");
  expect(row?.closest("details")?.open).toBe(true);
  expect(row?.textContent).toContain("Someone can submit work");
  expect(row?.textContent).not.toContain("Configured");
  const link = row?.querySelector("a");
  expect(link?.hash).toBe("#factory-submit-access");
  expect(link?.search).toContain("factoryProject=alpha");
  expect(link?.search).toContain("section=team");
  state.submitterId = "olivia";
  await act(state.change);
  expect(row?.textContent).toContain("Olivia");
  const dana = "member-" + "2f".repeat(16);
  state.pms = [{ actorId: dana, displayName: "Dana" }];
  state.submitterId = dana;
  await act(state.change);
  expect(row?.textContent).toContain("Dana");
  expect(row?.textContent).not.toContain(dana);
});

it("opens repository setup for the current owner from the intake link", async () => {
  setup();
  await using screen = await render(setupBoard(), { router: "/#factory-repository" });
  const row = screen.container.querySelector("#factory-repository");
  expect(row?.closest("details")?.open).toBe(true);
  expect(row?.textContent).toContain("Repository controls for env / alpha");
  expect(screen.container.textContent).not.toContain("Set repoPath");
  state.role = "pm";
  await act(state.change);
  expect(row?.textContent).not.toContain("Repository controls");
});

it("keeps the browser and detected build on the first visit to a clear website", async () => {
  setup();
  state.suggestion = "web";
  await using screen = await render(setupBoard(), { router: "/#factory-products" });
  await expect.element(screen.getByText("Project setup")).toBeInTheDocument();
  expect(screen.container.querySelector("#factory-products")?.textContent).toContain("Website");
  expect(screen.getByText("What does this project make?").query()).toBeNull();
  expect(screen.container.querySelector("#factory-web-verifier")).not.toBeNull();
  expect(screen.container.querySelector("[data-web-build]")?.getAttribute("data-web-build")).toBe(
    state.command,
  );
  expect(state.save).not.toHaveBeenCalled();
});

it("publishes the recommended workflow with the repository only once the workflow could run", async () => {
  setup();
  state.suggestion = "web";
  await using screen = await render(setupBoard(), { router: "/#factory-products" });
  await expect.element(screen.getByText("Project setup")).toBeInTheDocument();
  const repository = () => screen.container.querySelector("[data-publish-workflow]");
  expect(repository()?.getAttribute("data-publish-workflow")).toBe("true");
  state.products = { choice: "phone", phones: ["ios"], updatedAtMs: 42 };
  await act(state.change);
  expect(repository()?.getAttribute("data-publish-workflow")).toBe("false");
});

it("keeps the saved repository and shows why publishing failed on the guided step that follows", async () => {
  setup();
  state.maintain = true;
  state.suggestion = "web";
  reviewRpc.validate.mockResolvedValueOnce(
    AsyncResult.success({
      result: { valid: false, issues: [{ message: "The build step is missing." }] },
    }),
  );
  await using screen = await render(setupBoard());
  await userEvent.click(screen.getByRole("button", { name: "Save the repository and publish" }));
  await expect
    .element(screen.getByRole("button", { name: "Publish recommended workflow" }))
    .toBeVisible();
  await expect.element(screen.getByText("The build step is missing.")).toBeVisible();
  await expect.element(screen.getByText(/^Repository controls for/)).not.toBeVisible();
});

it("says on the Board when builds still run here although another computer is ready", async () => {
  readyProject();
  await using screen = await render(setupBoard());
  await expect.element(screen.getByText("Project setup")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Choose where builds run" }).query()).toBeNull();
  state.idleBuilder = "Workshop";
  await act(state.change);
  await expect
    .element(
      screen.getByText(/^Builds run on this server\. Workshop is ready to build this project\./),
    )
    .toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Choose where builds run" })).toBeVisible();
});

it("omits web check commands and disabled reasons for a phone-only project", async () => {
  readyProject();
  state.products = { choice: "phone", phones: ["ios"], updatedAtMs: 42 };
  state.mobile.ios = null;
  state.webOff = "all";
  state.webChecksOptIn = true;
  state.webChecksCommand = "anduril up --web-checks";
  await using screen = await render(setupBoard(), { router: "/#factory-phone-verifier" });
  await expect.element(screen.getByText("Phone check", { exact: true })).toBeInTheDocument();
  expect(screen.container.textContent).not.toContain("--web-checks");
  state.webOff = "web";
  state.webChecksOptIn = false;
  await act(state.change);
  expect(screen.container.textContent).not.toContain("turns off web checks");
});

it("opens the project choice from a web hold on a phone project without silently saving Both", async () => {
  readyProject();
  state.products = { choice: "phone", phones: ["ios"], updatedAtMs: 42 };
  state.mobile.ios = null;
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  await expect.element(screen.getByText("Project setup")).toBeInTheDocument();
  const help = screen.container.querySelector("#factory-web-verifier");
  expect(help?.textContent).toContain("This request needs a website check");
  expect(help?.closest("details")?.open).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Change project type to Both" }));
  expect(screen.getByRole("radio", { name: "Both" }).element()).toBeChecked();
  expect(state.save).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  expect(state.save.mock.calls.at(-1)?.[2]).toMatchObject({
    config: { choice: "both" },
    expectedUpdatedAtMs: 42,
  });
});

it("keeps an existing website setup without asking the owner to choose", async () => {
  readyProject();
  state.suggestion = "phone";
  await using screen = await render(setupBoard(), { router: "/#factory-products" });
  expect(screen.getByText("What does this project make?").query()).toBeNull();
  expect(screen.container.querySelector("#factory-web-verifier")).not.toBeNull();
  expect(screen.container.querySelector("#factory-phone-verifier")).toBeNull();
  expect(state.save).not.toHaveBeenCalled();
});

it("blocks workflow setup when project commands cannot run on this computer", async () => {
  setup();
  state.products = { choice: "other", phones: [], updatedAtMs: 1 };
  state.commandsReady = true;
  state.isolationProblem = "Install bubblewrap to isolate builds.";
  await using screen = await render(setupBoard(), { router: "/#factory-project-checks" });
  await expect.element(screen.getByText("Project setup")).toBeInTheDocument();
  const row = () => screen.container.querySelector("#factory-project-checks")!;
  const publish = screen.getByRole("button", { name: "Publish recommended workflow" });
  expect(row().textContent).toContain(state.isolationProblem);
  expect(publish.query()).toBeNull();
  state.isolationProblem = undefined;
  state.webToolProblem = "npm";
  await act(state.change);
  expect(row().textContent).toContain("couldn’t start npm");
  expect(publish.query()).toBeNull();
  state.webToolProblem = undefined;
  await act(state.change);
  expect(publish.query()).not.toBeNull();
});

it("explains loading and retry when required project checks cannot be read", async () => {
  setup();
  state.products = { choice: "other", phones: [], updatedAtMs: 1 };
  state.savedVersion = 0;
  await using screen = await render(setupBoard(), { router: "/#factory-project-checks" });
  await expect.element(screen.getByText("Loading project checks…")).toBeVisible();
  const row = () => screen.container.querySelector("#factory-project-checks")!;
  state.savedVersion = -1;
  await screen.rerender(setupBoard());
  expect(row().textContent).toContain("Couldn’t load project checks.");
  expect(row().textContent).toContain("Refresh");
});

it("requires an explicit product choice and acknowledgement before showing the project command step", async () => {
  setup();
  state.suggestion = null;
  state.save.mockImplementation((_registry, _environment, input) => {
    state.products = { choice: input.config.choice, phones: [], updatedAtMs: 10 };
    return Promise.resolve(AsyncResult.success({ binding: { ...input, updatedAtMs: 10 } }));
  });
  await using screen = await render(setupBoard(), { router: "/#factory-products" });
  const other = screen.getByRole("radio", { name: /Something else/ });
  await expect.element(other).not.toBeChecked();
  expect(screen.container.textContent).not.toContain("Suggested from your project");
  await userEvent.click(other);
  const save = screen.getByRole("button", { name: "Save", exact: true });
  await expect.element(save).toBeDisabled();
  expect(screen.container.textContent).toContain("Factory won’t open or test the project itself");
  expect(screen.container.textContent).not.toContain("The website won’t be checked");
  await userEvent.click(screen.getByRole("checkbox", { name: /I understand/ }));
  await userEvent.click(save);
  await screen.rerender(setupBoard());
  expect(state.save.mock.calls.at(-1)?.[2].config).toEqual({
    choice: "other",
    acknowledgeNoAppCheck: true,
  });
  expect(screen.container.querySelector("#factory-web-verifier")).toBeNull();
  expect(screen.container.querySelector("#factory-phone-verifier")).toBeNull();
  expect(screen.container.querySelector("#factory-project-checks")).not.toBeNull();
  expect(screen.getByRole("button", { name: "Publish recommended workflow" }).query()).toBeNull();
});

it.each(["phone", "both"])(
  "names the app checks skipped when overriding %s",
  async (suggestion) => {
    setup();
    state.suggestion = suggestion;
    await using screen = await render(setupBoard(), { router: "/#factory-products" });
    await userEvent.click(screen.getByRole("radio", { name: /Something else/ }));
    expect(screen.container.textContent).toContain("The phone app won’t be checked");
    expect(screen.container.textContent?.includes("The website won’t be checked")).toBe(
      suggestion === "both",
    );
    await expect.element(screen.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  },
);

it("keeps a phone suggestion unsaved and asks for both checks only after an owner chooses Both", async () => {
  setup();
  state.suggestion = "phone";
  state.mobile = { ios: null, android: "missing" };
  state.browserReady = false;
  state.save.mockImplementation((_registry, _environment, input) => {
    state.products = { choice: input.config.choice, phones: ["ios"], updatedAtMs: 10 };
    return Promise.resolve(AsyncResult.success({ binding: { ...input, updatedAtMs: 10 } }));
  });
  await using screen = await render(setupBoard(), { router: "/#factory-products" });
  await expect.element(screen.getByRole("radio", { name: "Phone app" })).toBeChecked();
  expect(state.save).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await screen.rerender(setupBoard());
  expect(screen.container.querySelector("#factory-web-verifier")).toBeNull();
  expect(screen.container.querySelector("#factory-web-preview")).toBeNull();
  expect(screen.container.querySelector("#factory-phone-verifier")?.textContent).toContain(
    "have not been checked",
  );
  expect(screen.getByRole("button", { name: "Publish recommended workflow" }).query()).toBeNull();
  state.phoneChecks = { ios: "future_problem" };
  await act(state.change);
  const phone = screen.container.querySelector("#factory-phone-verifier");
  expect(phone?.textContent).not.toContain("future_problem");
  expect(phone?.textContent).toContain("Check the phone settings on this computer and try again.");
  state.phoneChecks = { ios: "wda" };
  await act(state.change);
  expect(screen.container.querySelector("#factory-phone-verifier")?.textContent).toContain(
    "Start WebDriverAgent",
  );
  expect(screen.getByRole("button", { name: "Publish recommended workflow" }).query()).toBeNull();
  state.phoneChecks = { ios: null };
  await act(state.change);
  expect(screen.container.querySelector("#factory-phone-verifier")?.textContent).toContain(
    "Passed",
  );
  expect(
    screen.getByRole("button", { name: "Publish recommended workflow" }).query(),
  ).not.toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Change", exact: true }));
  await userEvent.click(screen.getByRole("radio", { name: "Both" }));
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await screen.rerender(setupBoard());
  expect(state.save.mock.calls.at(-1)?.[2]).toMatchObject({
    config: { choice: "both" },
    expectedUpdatedAtMs: 10,
  });
  expect(screen.container.querySelector("#factory-web-verifier")).not.toBeNull();
  expect(
    screen.getByRole("link", { name: "Finish the browser check" }).element().getAttribute("href"),
  ).toContain("#factory-web-verifier");
  expect(screen.getByRole("button", { name: "Publish recommended workflow" }).query()).toBeNull();
  state.browserReady = true;
  state.webBuild = "configured";
  state.mobile.ios = "disabled";
  await act(state.change);
  expect(
    screen.getByRole("link", { name: "Finish the phone check" }).element().getAttribute("href"),
  ).toContain("#factory-phone-verifier");
  expect(screen.getByRole("button", { name: "Publish recommended workflow" }).query()).toBeNull();
});

it.each([
  ["disabled", "Turn on the browser check"],
  ["review", "Approve and enable"],
  ["invalid", "Save and enable"],
])(
  "restores the %s web preset from the Board without replacing other settings",
  async (status, label) => {
    setup();
    state.webBuild = status;
    state.issue = status === "invalid" ? "command" : "";
    state.save.mockImplementation((_registry, _environment, input) => {
      state.webBuild = "configured";
      return Promise.resolve(AsyncResult.success({ binding: { ...input, updatedAtMs: 8 } }));
    });
    await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
    await expect
      .element(screen.getByText("factory.verifier.web", { exact: true }))
      .toBeInTheDocument();
    const row = screen.container.querySelector("#factory-web-verifier");
    const plugin = screen.getByText("factory.verifier.web", { exact: true }).element();
    expect(plugin.closest("details")?.open).toBe(false);
    expect(row?.textContent).not.toContain("PRIVATE_REF");
    if (status !== "invalid") {
      expect(row?.textContent).toContain(savedPreset.buildCommand);
      expect(row?.textContent).not.toContain(state.command);
    }
    if (status === "invalid") {
      expect(row?.textContent).toContain("Unsupported build command");
      await userEvent.click(screen.getByRole("button", { name: "Repair web preset" }));
      expect(row?.textContent).toContain("node build.mjs");
    }
    if (status === "review") {
      expect(row?.textContent).toContain("browser.chromium");
      expect(row?.textContent).toContain("v2");
    }
    const action = screen.getByRole("button", { name: label });
    expect(action.query()).not.toBeNull();
    expect(state.save).not.toHaveBeenCalled();
    await userEvent.click(action);
    expect(state.save).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
      projectId: "alpha",
      pluginName: "factory.verifier.web",
      enabled: true,
      expectedUpdatedAtMs: 7,
      config: {
        ...savedPreset,
        buildCommand: status === "invalid" ? "node build.mjs" : "npm run build",
      },
      secretBindings: { LOGIN: "PRIVATE_REF" },
    });
    expect(row?.textContent).toContain("Configured");
  },
);

it("offers an explicit upgrade for an existing second review", async () => {
  setup();
  state.workflowVersion = 1;
  state.provider = "configured";
  state.secondReview = { model: "claude-sonnet-4-6", effort: "high", legacy: true };
  state.modelChoices = [
    {
      providerFamily: "claude",
      model: "claude-sonnet-4-6",
      label: "Claude Sonnet",
      priced: true,
      canReview: true,
      efforts: [{ id: "high", label: "High" }],
    },
  ];
  await using screen = await render(setupBoard(), { router: "/#factory-default-model" });
  await expect
    .element(screen.getByLabelText("Ask another model to review each build"))
    .toBeChecked();
  await expect
    .element(screen.getByRole("button", { name: "Review after ticket checks" }))
    .toBeEnabled();
});

it("offers the isolated second review only with a priced Claude model", async () => {
  setup();
  state.workflowVersion = 1;
  state.provider = "configured";
  state.defaultModel = { providerFamily: "claude", model: "claude-opus-5-5", source: "server" };
  state.modelChoices = ["claude-opus-5-5", "claude-sonnet-4-6", "unpriced", "unavailable"].map(
    (model) => ({
      providerFamily: "claude",
      model,
      label: model === "claude-opus-5-5" ? "Claude Opus 5.5" : "Claude Sonnet 4.6",
      priced: model !== "unpriced",
      canReview: model !== "unavailable",
      efforts: [{ id: "high", label: "High", isDefault: true }],
    }),
  );
  await using screen = await render(setupBoard(), { router: "/#factory-default-model" });
  const toggle = screen.getByLabelText("Ask another model to review each build");
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  const picker = screen.getByLabelText("Review model");
  await expect.element(picker).toHaveValue("claude-sonnet-4-6");
  expect((picker.element() as HTMLSelectElement).options.length).toBe(2);
  await expect.element(screen.getByText(/a second look from another Claude model/i)).toBeVisible();
  let draft: FactoryAuthoringSaveDraftInput;
  reviewRpc.validate.mockResolvedValueOnce(
    AsyncResult.success({ result: { valid: true, issues: [] } }),
  );
  reviewRpc.save.mockImplementationOnce(async (_r, _e, input: FactoryAuthoringSaveDraftInput) => {
    draft = input;
    return AsyncResult.success({
      draft: {
        ...input,
        workflowId: input.definition.workflowId,
        baseVersion: input.expectedBaseVersion,
        draftRevision: 1,
        updatedBy: state.setupActor,
      },
    });
  });
  reviewRpc.dryRun.mockImplementationOnce(async () =>
    AsyncResult.success({
      report: {
        workflowId: draft.definition.workflowId,
        draftOrVersion: { kind: "draft", draftId: draft.draftId, draftRevision: 1 },
        status: "passed",
        sandboxIsolationVerified: true,
        canonicalSha256: workflowDefinitionDigest(draft.definition),
        dryRunId: "review-run",
      },
    }),
  );
  reviewRpc.publish.mockResolvedValueOnce(
    AsyncResult.fail(
      new FactoryAuthoringError({
        reason: "active_version_conflict",
        pendingReviewRequests: ["Update checkout"],
        message: "server message",
      }),
    ),
  );
  expect(screen.getByLabelText("Model").element().parentElement?.textContent).toContain(
    "Changes apply to work that hasn't started",
  );
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await expect
    .element(screen.getByText(/Wait until these builds reach approval.*Update checkout/))
    .toBeVisible();
  expect(reviewRpc.publish.mock.calls.at(-1)?.[2]).toMatchObject({
    reviewStarterVersion: 1,
    expectedBaseVersion: 1,
    reviewedDryRunId: "review-run",
  });
  expect(reviewRpc.save.mock.calls.at(-1)?.[2].definition.nodes[1].extensions).toEqual({
    afterTicketCheck: true,
    providerFamily: "claude",
    model: "claude-sonnet-4-6",
    options: [{ id: "effort", value: "high" }],
  });
  await userEvent.selectOptions(picker, "claude-opus-5-5");
  await expect.element(screen.getByText(/independent view/)).toBeVisible();
  await userEvent.click(toggle);
  await expect.element(picker).not.toBeInTheDocument();
});

it("lets an owner pick a priced default model, and retry when the save fails", async () => {
  setup();
  state.defaultModel = { providerFamily: "codex", model: "gpt-6.3-astra", source: "server" };
  state.modelChoices = [
    {
      providerFamily: "codex",
      model: "gpt-5-codex",
      label: "GPT-5 Codex",
      priced: true,
      efforts: [
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
      ],
    },
    { providerFamily: "codex", model: "gpt-6.3-astra", label: "GPT-6.3 Astra", priced: false },
    { providerFamily: "claude", model: "claude-opus-5-5", label: "Claude Opus 5.5", priced: true },
  ];
  state.save.mockRejectedValueOnce(new Error("connection lost"));
  state.save.mockResolvedValueOnce(
    AsyncResult.success({
      binding: { projectId: "alpha", pluginName: "factory.builder.model", enabled: true },
    }),
  );
  await using screen = await render(setupBoard(), { router: "/#factory-default-model" });
  const model = screen.getByLabelText("Model");
  await expect.element(model).toBeVisible();
  const row = screen.container.querySelector("#factory-default-model")!;
  expect(row.textContent).toContain("Now: GPT-6.3 Astra (Codex) · set by the server");
  expect(row.textContent).toContain(
    "Factory doesn't know the price of gpt-6.3-astra yet, so it can't keep track of build costs.",
  );
  const unpriced = screen.getByRole("option", { name: "GPT-6.3 Astra (no price yet)" });
  expect((unpriced.element() as HTMLOptionElement).disabled).toBe(true);
  const use = screen.getByRole("button", { name: "Use this model" });
  await expect.element(use).toBeDisabled();

  await userEvent.selectOptions(model, "codex:gpt-5-codex");
  const effort = screen.getByLabelText("Effort");
  await expect.element(effort).toHaveValue("medium");
  await expect
    .element(screen.getByRole("option", { name: "Medium (this model's default)" }))
    .toBeInTheDocument();
  await userEvent.selectOptions(effort, "high");
  await userEvent.selectOptions(model, "claude:claude-opus-5-5");
  await expect.element(effort).not.toBeInTheDocument();
  await userEvent.click(use);
  const failed = screen.getByText(/Couldn't save the model/);
  await expect.element(failed).toHaveAttribute("role", "alert");
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(state.save).toHaveBeenCalledTimes(2);
  expect(state.save).toHaveBeenLastCalledWith(expect.anything(), "env", {
    projectId: "alpha",
    pluginName: "factory.builder.model",
    enabled: true,
    expectedUpdatedAtMs: null,
    secretBindings: {},
    config: { providerFamily: "claude", model: "claude-opus-5-5" },
  });
  await expect.element(failed).not.toBeInTheDocument();
});

it("starts a first model choice on a recommended priced model and says whose account pays", async () => {
  setup();
  state.modelChoices = [
    { providerFamily: "codex", model: "gpt-6.3-astra", label: "GPT-6.3 Astra", priced: false },
    { providerFamily: "codex", model: "gpt-5-codex", label: "GPT-5 Codex", priced: true },
    { providerFamily: "claude", model: "claude-opus-5-5", label: "Claude Opus 5.5", priced: true },
  ];
  await using screen = await render(setupBoard(), { router: "/#factory-default-model" });
  await expect.element(screen.getByLabelText("Model")).toHaveValue("codex:gpt-5-codex");
  await expect
    .element(screen.getByRole("option", { name: "GPT-5 Codex (Recommended)" }))
    .toBeInTheDocument();
  await expect
    .element(screen.getByText("Builds are charged to the Codex account on this server."))
    .toBeVisible();
  await expect
    .element(screen.getByText("We recommend GPT-5 Codex. Use it, or choose another one."))
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Use this model" }));
  expect(state.save.mock.calls[0]?.[2].config).toEqual({
    providerFamily: "codex",
    model: "gpt-5-codex",
  });
});

it("keeps the paying account's email hidden until the owner asks to see it", async () => {
  setup();
  state.modelChoices = [
    { providerFamily: "codex", model: "gpt-5-codex", label: "GPT-5 Codex", priced: true },
  ];
  state.signedIn = Atom.make([
    {
      enabled: true,
      auth: { status: "authenticated", email: "payer@example.com", label: "ChatGPT Pro" },
      models: [{ slug: "gpt-5-codex", isDefault: true }],
    },
  ] as unknown as readonly import("@t3tools/contracts/server").ServerProvider[]);
  await using screen = await render(setupBoard(), { router: "/#factory-default-model" });
  await expect
    .element(screen.getByText(/^Builds are charged to the Codex account on this server\./))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("payer@example.com");
  await userEvent.click(screen.getByRole("button", { name: "Toggle account email visibility" }));
  await expect.element(screen.getByText("payer@example.com")).toBeVisible();
});

it.each(["medium", "high", "remote"])(
  "saves builder effort only for a non-default local choice (%s)",
  async (choice) => {
    setup();
    state.remoteBuilder = choice === "remote";
    state.modelChoices = [
      {
        providerFamily: "codex",
        model: "gpt-5-codex",
        label: "Codex",
        priced: true,
        efforts: [
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
    ];
    await using screen = await render(setupBoard(), { router: "/#factory-default-model" });
    await userEvent.selectOptions(screen.getByLabelText("Model"), "codex:gpt-5-codex");
    const effort = screen.getByLabelText("Effort");
    if (state.remoteBuilder) {
      await expect.element(effort).not.toBeInTheDocument();
      await expect.element(screen.getByText(/Remote workers use/)).toBeVisible();
    } else {
      await userEvent.selectOptions(effort, "high");
      if (choice === "medium") await userEvent.selectOptions(effort, choice);
    }
    await userEvent.click(screen.getByRole("button", { name: "Use this model" }));
    expect(state.save.mock.calls[0]?.[2].config).toEqual({
      providerFamily: "codex",
      model: "gpt-5-codex",
      ...(choice === "high" ? { effort: choice } : {}),
    });
  },
);

it("lets an owner switch builds once the server allows them, and does both for an administrator", async () => {
  setup();
  state.save.mockImplementation(async (_registry, _environment, input) => {
    if (input.scope === "server") state.serverAllowed = input.allowed;
    else {
      if (input.allowServer) state.serverAllowed = true;
      state.execution = input.enabled && state.serverAllowed;
    }
    return AsyncResult.success({ serverAllowed: state.serverAllowed, enabled: state.execution });
  });
  await using screen = await render(setupBoard(), { router: "/#factory-execution" });
  const row = () => screen.container.querySelector("#factory-execution")!;
  await expect.element(screen.getByRole("switch")).toBeVisible();
  expect(row().textContent).toContain(
    "When builds are on, AI agents run and edit code in this project's working copies. Turning them off stops new builds and checks, and refuses further messages from people, agents and scheduled tasks in chats that belong to this project's Factory work. A chat's or a workflow's first turn still runs. Work that already started may finish.",
  );
  expect(row().textContent).not.toContain("ANDURIL_FACTORY_EXECUTION_ENABLED");
  await userEvent.click(screen.getByRole("switch"));
  expect(state.save).toHaveBeenLastCalledWith(expect.anything(), "env", {
    scope: "project",
    projectId: "alpha",
    enabled: true,
    expectedUpdatedAtMs: null,
  });
  await expect.element(screen.getByRole("switch")).toBeChecked();
  await userEvent.click(screen.getByRole("switch"));
  expect(state.save).toHaveBeenLastCalledWith(
    expect.anything(),
    "env",
    expect.objectContaining({ enabled: false, expectedUpdatedAtMs: 5 }),
  );
  await expect.element(screen.getByRole("switch")).not.toBeChecked();

  // Until a server administrator allows builds, an owner can only ask.
  state.serverAllowed = false;
  await act(state.change);
  await expect
    .element(screen.getByText("Ask a server administrator to allow builds on this server."))
    .toBeVisible();
  expect(screen.container.querySelector('#factory-execution [role="switch"]')).toBeNull();

  // An owner who administers the server allows builds and switches them on in one click.
  state.maintain = true;
  await act(state.change);
  expect(screen.container.querySelector("#factory-provider a")?.getAttribute("href")).toBe(
    "/settings/providers?environmentId=env",
  );
  await expect
    .element(screen.getByText("Switching on also allows builds on this server."))
    .toBeVisible();
  await userEvent.click(screen.getByRole("switch"));
  expect(state.save).toHaveBeenLastCalledWith(expect.anything(), "env", {
    scope: "project",
    projectId: "alpha",
    enabled: true,
    expectedUpdatedAtMs: null,
    allowServer: true,
    expectedServerUpdatedAtMs: null,
  });
  await expect.element(screen.getByRole("switch")).toBeChecked();
  await userEvent.click(
    screen.getByRole("button", { name: "Stop allowing builds on this server" }),
  );
  expect(state.save).toHaveBeenLastCalledWith(expect.anything(), "env", {
    scope: "server",
    projectId: "alpha",
    allowed: false,
    expectedUpdatedAtMs: 7,
  });

  state.executionPinned = true;
  state.execution = true;
  await act(state.change);
  expect(screen.container.querySelector('#factory-execution [role="switch"]')).toBeNull();
  expect(row().textContent).toContain(
    "Switched on for every project by the server setting ANDURIL_FACTORY_EXECUTION_ENABLED. Remove it to let each project owner decide; the switches they saved apply again.",
  );

  // A setting that can't be read is its own state, and tells no one to remove it.
  state.execution = false;
  state.executionUnreadable = true;
  await act(state.change);
  expect(row().textContent).toContain(
    "Builds are off because the server setting couldn't be read. Ask a server administrator to check it.",
  );
  expect(row().textContent).not.toContain("Remove it");
});

it.each([false, true])(
  "only resets a structurally broken web preset (malformed %s)",
  async (malformed) => {
    setup();
    state.webBuild = "invalid";
    state.issue = "preset";
    state.malformedPreset = malformed;
    state.save.mockResolvedValue(AsyncResult.success({ binding: { enabled: false } }));
    await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
    const row = screen.container.querySelector("#factory-web-verifier");
    const warning = row?.textContent;
    await userEvent.click(screen.getByRole("button", { name: "Repair web preset" }));
    await userEvent.click(screen.getByRole("button", { name: "Save and enable" }));
    expect(state.save).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "env",
      expect.objectContaining({
        config: expect.objectContaining({
          presetId: malformed ? "web" : savedPreset.presetId,
          previewCommand: malformed
            ? "vite preview --host 127.0.0.1 --port 4173 --strictPort"
            : savedPreset.previewCommand,
          buildCommand: "node build.mjs",
          targetUrl: "http://127.0.0.1:4173/",
        }),
        secretBindings: { LOGIN: "PRIVATE_REF" },
        expectedUpdatedAtMs: 7,
      }),
    );
    expect(warning?.includes("replaces custom settings")).toBe(malformed);
    if (!malformed) {
      expect(warning).toContain("Unsupported build command");
      expect(warning).toContain("The preview URL must use HTTP or HTTPS.");
    }
  },
);

it("identifies a custom web build without printing its arguments before review", async () => {
  setup();
  state.webBuild = "review";
  state.savedCommand = "node generate.mjs --private=PRIVATE_ARG";
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  expect(row?.textContent).toContain("Custom build command");
  expect(row?.textContent).not.toContain("PRIVATE_ARG");
  expect(row?.textContent).not.toContain("PRIVATE_REF");
  expect(state.save).not.toHaveBeenCalled();
});

it("discards a cancelled web repair before offering the next detected settings", async () => {
  setup();
  state.webBuild = "invalid";
  state.issue = "preset";
  const result = Promise.withResolvers<unknown>();
  state.save.mockReturnValue(result.promise);
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const repair = screen.getByRole("button", { name: "Repair web preset" });
  const command = screen.getByRole("combobox", { name: "Web build command" });
  const url = screen.getByRole("textbox", { name: "Web preview URL" });
  await userEvent.click(repair);
  await userEvent.selectOptions(command, "npm run build");
  await userEvent.fill(url, "https://discarded.invalid/");
  await userEvent.click(screen.getByRole("button", { name: "Save and enable" }));
  expect(command.element()).toBeDisabled();
  expect(url.element()).toBeDisabled();
  await act(() => result.resolve(AsyncResult.success({ binding: { enabled: false } })));
  expect(screen.getByText(/Save unconfirmed/).query()).not.toBeNull();
  expect((url.element() as HTMLInputElement).value).toBe("https://discarded.invalid/");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  state.command = "npm ci && npm run build";
  await act(state.change);
  await userEvent.click(repair);
  expect((command.element() as HTMLSelectElement).value).toBe(state.command);
  expect((url.element() as HTMLInputElement).value).toBe("http://127.0.0.1:4173/");
  expect(screen.getByText(/Save unconfirmed/).query()).toBeNull();
  expect(state.save).toHaveBeenCalledOnce();
});

it("requires a valid preview URL before approving a broken preset under review", async () => {
  setup();
  state.webBuild = "review";
  state.issue = "url";
  state.save.mockResolvedValue(AsyncResult.success({ binding: { enabled: false } }));
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  expect(row?.textContent).toContain("The preview URL must use HTTP or HTTPS.");
  const approve = screen.getByRole("button", { name: "Approve and enable" });
  expect(approve.query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Repair web preset" }));
  const preview = screen.getByRole("textbox", { name: "Web preview URL" });
  await userEvent.fill(preview, "file:///preview");
  expect(approve.element()).toBeDisabled();
  await userEvent.fill(preview, "https://fixed.invalid/");
  await userEvent.click(approve);
  expect(state.save).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    "env",
    expect.objectContaining({
      config: { ...savedPreset, targetUrl: "https://fixed.invalid/" },
      expectedUpdatedAtMs: 7,
    }),
  );
  expect(row?.textContent).toContain("Save unconfirmed");
});

it("keeps the linked verifier action in view when the saved preset finishes loading", async () => {
  setup();
  state.webBuild = "review";
  state.savedVersion = 0;
  await page.viewport(760, 720);
  try {
    await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
    expect(screen.container.textContent).toContain("Checking web preset");
    state.savedVersion = 7;
    await act(state.change);
    const button = screen.getByRole("button", { name: "Approve and enable" }).element();
    const bounds = button.getBoundingClientRect();
    const panel = button.closest("details")!.parentElement!.getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(panel.top);
    expect(bounds.bottom).toBeLessThanOrEqual(panel.bottom);
  } finally {
    await page.viewport(1360, 900);
  }
});

it("directs a PM to the reviewer and blocks stale owner approvals", async () => {
  setup("pm");
  state.webBuild = "review";
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  expect(row?.textContent).toContain("Olivia");
  expect(row?.querySelector("a")?.getAttribute("href")).toContain("factory-web-verifier");
  expect(state.listVerifier).not.toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ kind: "verifier" }) }),
  );
  state.role = "owner";
  state.savedVersion = 8;
  await act(state.change);
  expect(row?.textContent).toContain("Refresh");
  expect(row?.textContent).not.toContain("Approve and enable");
  expect(state.save).not.toHaveBeenCalled();
});

it("opens the verifier from workflow setup and confirms the detected preset in one owner action", async () => {
  setup();
  state.save.mockImplementation((_registry, _environment, command) => {
    return Promise.resolve(AsyncResult.success({ binding: { ...command, updatedAtMs: 7 } }));
  });
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  await expect
    .element(screen.getByText("factory.verifier.web", { exact: true }))
    .toBeInTheDocument();
  const row = screen.container.querySelector("#factory-web-verifier");
  const plugin = screen.getByText("factory.verifier.web", { exact: true }).element();
  expect(plugin.closest("details")?.open).toBe(false);
  expect(row?.closest("details")?.open).toBe(true);
  expect(row?.textContent).toContain("factory.verifier.web");
  expect(row?.textContent).toContain("node build.mjs");
  expect(row?.textContent).not.toContain("Configured");
  expect(state.save).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Turn on the browser check" }));
  expect(state.save).toHaveBeenCalledTimes(1);
  expect(state.save).toHaveBeenCalledWith(expect.anything(), "env", {
    projectId: "alpha",
    pluginName: "factory.verifier.web",
    enabled: true,
    expectedUpdatedAtMs: null,
    secretBindings: {},
    config: expect.objectContaining({
      platform: "web",
      schemaVersion: 1,
      buildCommand: "node build.mjs",
      login: { mode: "none" },
      accountProvider: { mode: "none" },
    }),
  });
  const enable = screen.getByRole("button", { name: "Turn on the browser check" });
  expect(enable.element().hasAttribute("disabled")).toBe(true);
  state.webBuild = "configured";
  await act(state.change);
  expect(row?.textContent).toContain("Configured");
  expect(enable.query()).toBeNull();

  state.webBuild = "missing";
  await act(state.change);
  await expect.element(enable).toBeEnabled();
});

function readyProject(role = "owner") {
  setup(role);
  state.execution = true;
  state.bound = true;
  state.workflowVersion = 1;
  state.webBuild = "configured";
  state.provider = "configured";
  state.localWorker = "available";
  state.proofStorage = "protected";
}

it("keeps a bound mobile verifier optional and visible when its server switch is off", async () => {
  readyProject();
  state.mobileVerifierBindings = ["ios"];
  state.mobileBindings = [
    {
      projectId: "alpha",
      pluginName: "factory.verifier.ios",
      config: { buildCommand: "xcodebuild" },
    },
  ];
  await using screen = await render(setupBoard(), { router: "/#factory-ios-verifier" });
  const row = screen.container.querySelector("#factory-ios-verifier");
  expect(row?.textContent).toContain("ANDURIL_FACTORY_IOS_VERIFIER=1");
  expect(row?.querySelector("input")?.value).toBe("xcodebuild");
  // Both platforms always show, so a new owner can see why mobile verification is off.
  expect(screen.container.querySelector("#factory-android-verifier")?.textContent).toContain(
    "Not set up",
  );
  expect(readinessStart(row?.closest("details"))).not.toBeNull();
});

it.each(["ios", "android", "web"])(
  "opens setup at the requested verifier and keeps both mobile rows (%s)",
  async (platform) => {
    readyProject("pm");
    await using screen = await render(setupBoard(), {
      router: "/#factory-" + platform + "-verifier",
    });
    const row = screen.container.querySelector("#factory-" + platform + "-verifier");
    expect(row?.closest("details")?.open).toBe(true);
    expect(screen.container.querySelector("#factory-ios-verifier")?.textContent).toContain(
      "ANDURIL_FACTORY_IOS_VERIFIER=1",
    );
    expect(screen.container.querySelector("#factory-android-verifier")?.textContent).toContain(
      "factory.verifier.android",
    );
    expect(readinessStart(row?.closest("details"))).toBeVisible();
  },
);

it("shows both mobile verifier rows with their state, who finishes them, and an unread device", async () => {
  readyProject("pm");
  await using screen = await render(setupBoard());
  const ios = screen.container.querySelector("#factory-ios-verifier");
  const android = screen.container.querySelector("#factory-android-verifier");
  expect(ios?.textContent).toContain("Server administrator");
  expect(ios?.textContent).toContain(
    "Ask the server administrator to enable the iOS verifier and restart the server.",
  );
  expect(ios?.textContent).toContain("Simulator · Not checked");
  expect(android?.textContent).toContain("Olivia");
  expect(android?.textContent).toContain(
    "Ask a project owner to configure and enable factory.verifier.android for this project.",
  );
  expect(android?.textContent).toContain("Emulator · Not checked");
  expect(screen.container.querySelector("#factory-ios-verifier form")).toBeNull();
  state.mobile = { ios: null, android: "review" };
  await act(state.change);
  expect(ios?.textContent).toContain("Configured");
  // A configured preset says nothing about the device: it is read only when a build is verified.
  expect(ios?.textContent).toContain("Simulator · Not checked");
  expect(ios?.textContent).not.toMatch(/simulator · (ready|configured)/i);
  expect(android?.textContent).toContain("Olivia");
});

it("tells the server administrator what to set instead of asking them to ask themselves", async () => {
  setup("pm");
  state.maintain = true;
  state.bound = false;
  state.provider = "unassigned";
  await using screen = await render(setupBoard());
  const ios = screen.container.querySelector("#factory-ios-verifier");
  expect(ios?.textContent).toContain(
    "Set this in the server environment, then restart the server.",
  );
  expect(ios?.textContent).toContain("ANDURIL_FACTORY_IOS_VERIFIER=1");
  expect(ios?.textContent).not.toContain("Ask the server administrator");
  const preview = screen.getByText("Folder for app previews").element().nextElementSibling;
  expect(preview?.textContent).toContain(
    "Set it to a directory the server can write to, then restart the server.",
  );
  const provider = screen.getByText("Your AI provider account").element().nextElementSibling;
  expect(provider?.textContent).toContain(
    "Assign your project account in ANDURIL_FACTORY_MEMBER_PROVIDERS, then restart the server.",
  );
  for (const row of [preview, provider])
    expect(row?.textContent).not.toContain("Ask the server administrator");
  expect(screen.container.textContent).toContain(
    "Restart the server after changing server settings.",
  );
  expect(screen.container.textContent).toContain(
    "Restrict the server state directory to its owner.",
  );
  expect(screen.container.textContent).toContain(
    "For remote access, set ANDURIL_FACTORY_WEB_PREVIEW_BASE_URL, then restart the server.",
  );
  state.localWorker = "inactive";
  state.webOff = "web";
  await act(state.change);
  expect(screen.container.textContent).toContain(
    "Restore an active local worker with a headless build slot.",
  );
  expect(screen.container.textContent).toContain("Then restart the server.");
  const panel = screen.getByText("Project setup").element().closest("details");
  expect(panel?.textContent).not.toMatch(/ask the (server )?administrator/i);
});

it("lets an owner set up the iOS verifier from the checklist, and only an owner", async () => {
  readyProject("pm");
  state.mobile = { ios: "missing", android: "server" };
  await using pm = await render(setupBoard());
  expect(pm.container.querySelector("#factory-ios-verifier")?.textContent).toContain(
    "Ask a project owner to configure and enable factory.verifier.ios",
  );
  expect(pm.container.querySelector("#factory-ios-verifier form")).toBeNull();
});

it("shows iPhone build access only for Xcode steps on the connected Mac", async () => {
  readyProject();
  state.hostOs = "darwin";
  state.products = { choice: "phone", phones: ["ios", "android"], updatedAtMs: 1 };
  state.mobile = { ios: "review", android: "missing" };
  state.mobileBindings = [
    {
      projectId: "alpha",
      pluginName: "factory.verifier.ios",
      enabled: true,
      updatedAtMs: 1,
      config: { buildRecipe: { kind: "expo", configuration: "Debug" } },
    },
  ];
  await using screen = await render(setupBoard(), { router: "/#factory-ios-verifier" });
  const warning = screen.getByText(/The Xcode step of an iPhone build/);
  await expect.element(warning).toBeVisible();
  expect(warning.element().closest("#factory-ios-verifier")).toBeTruthy();
  const command = screen.getByLabelText("iOS build command");
  await userEvent.fill(command, "npm run xcodebuild");
  await userEvent.fill(screen.getByLabelText("Android build command"), "xcodebuild");
  expect(warning.query()).toBeNull();
  await userEvent.fill(command, "pod install && xcodebuild -scheme App");
  await expect.element(warning).toBeVisible();
  for (const os of ["linux", "windows", "unknown"]) {
    state.hostOs = os;
    await screen.rerender(setupBoard());
    expect(warning.query()).toBeNull();
  }
});

it("omits iPhone build access for web checks on a Mac", async () => {
  readyProject();
  state.hostOs = "darwin";
  state.products = { choice: "web", phones: [], updatedAtMs: 1 };
  await using screen = await render(setupBoard());
  expect(screen.container.textContent).not.toContain("The Xcode step of an iPhone build");
});

it("creates the iOS preset an owner fills in, with the simulator the driver requires", async () => {
  readyProject();
  state.mobile = { ios: "missing", android: "server" };
  state.save.mockImplementation((_registry, _environment, input) => {
    state.mobile = { ios: null, android: "server" };
    return Promise.resolve(AsyncResult.success({ binding: { ...input, updatedAtMs: 9 } }));
  });
  await using screen = await render(setupBoard(), { router: "/#factory-ios-verifier" });
  const row = screen.container.querySelector("#factory-ios-verifier");
  const save = screen.getByRole("button", { name: "Save and enable iOS verification" });
  await expect.element(save).toBeDisabled();
  await userEvent.fill(screen.getByLabelText("iOS build command"), "npx expo run:ios");
  await userEvent.fill(screen.getByLabelText("Bundle ID"), "com.example.app");
  await expect.element(save).toBeDisabled();
  await userEvent.fill(screen.getByLabelText("Simulator UDID"), "SIM-UDID-FIXTURE");
  const port = screen.getByLabelText("WebDriverAgent port (optional)");
  await userEvent.fill(port, "99999");
  await expect.element(save).toBeDisabled();
  await userEvent.fill(port, "8100");
  await userEvent.fill(screen.getByLabelText("App link schemes"), "checkout, example");
  await userEvent.fill(screen.getByLabelText("Launch URL (optional)"), "other://home");
  await expect.element(save).toBeDisabled();
  expect(row?.textContent).toContain("The launch URL must use one of the app link schemes.");
  await userEvent.fill(screen.getByLabelText("Launch URL (optional)"), "checkout://home");
  // The merge gate takes the app's folder from the build path; without one, every change counts.
  expect(row?.textContent).toContain(
    "If it is empty, the verifier uses ios/build/Build/Products/Release-iphonesimulator/App.app, and every change in the project counts as touching the app.",
  );
  const buildPath = screen.getByLabelText("App build path (optional)");
  for (const [path, problem] of [
    ["/Users/me/Phone.app", "Use a path inside the repository, without . or .."],
    ["apps/../Phone.app", "Use a path inside the repository, without . or .."],
    ["./apps/phone/ios/build/Phone.app", "Use a path inside the repository, without . or .."],
    ["apps/phone/ios/build/Phone", "The iOS build path must end in .app."],
  ] as const) {
    await userEvent.fill(buildPath, path);
    await expect.element(save).toBeDisabled();
    expect(row?.textContent).toContain(problem);
  }
  // With ios/ first there is no app folder above it, so the gate counts every change.
  const rootNote =
    "This app is at the repository root, so every change counts as touching the app.";
  await userEvent.fill(buildPath, "ios/build/Build/Products/Release-iphonesimulator/Phone.app");
  await expect.element(save).toBeEnabled();
  expect(row?.textContent).toContain(rootNote);
  await userEvent.fill(
    buildPath,
    "apps/phone/ios/build/Build/Products/Release-iphonesimulator/Phone.app",
  );
  expect(row?.textContent).not.toContain(rootNote);
  await userEvent.click(save);
  expect(state.save).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    pluginName: "factory.verifier.ios",
    enabled: true,
    expectedUpdatedAtMs: null,
    config: {
      schemaVersion: 1,
      presetId: "custom-ios",
      platform: "ios",
      buildCommand: "npx expo run:ios",
      bundleId: "com.example.app",
      simulatorUdid: "SIM-UDID-FIXTURE",
      wdaPort: 8100,
      appLinkSchemes: ["checkout", "example"],
      launchUrl: "checkout://home",
      appPath: "apps/phone/ios/build/Build/Products/Release-iphonesimulator/Phone.app",
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    },
  });
  await expect.element(screen.getByText("Simulator · Not checked")).toBeVisible();
  expect(row?.textContent).toContain("Configured");
});

it("lets an owner review an Android preset without dropping its other settings", async () => {
  readyProject();
  state.mobile = { ios: "server", android: "review" };
  const saved = {
    schemaVersion: 1,
    presetId: "team-android",
    platform: "android",
    buildCommand: "./gradlew assembleDebug",
    packageName: "com.example.app",
    appLinkSchemes: ["checkout"],
    emulatorSerial: "emulator-5556",
    resetMode: "wipe_data",
    accountProvider: { mode: "none" },
    login: { mode: "none" },
  };
  state.mobileBindings = [
    {
      projectId: "alpha",
      pluginName: "factory.verifier.android",
      updatedAtMs: 4,
      enabled: true,
      config: saved,
      secretBindings: { LOGIN: "PRIVATE_REF" },
    },
  ];
  state.save.mockResolvedValue(AsyncResult.success({ binding: { enabled: true } }));
  await using screen = await render(setupBoard(), { router: "/#factory-android-verifier" });
  const row = screen.container.querySelector("#factory-android-verifier");
  expect(row?.textContent).toContain("Project owner review required");
  expect(row?.textContent).not.toContain("PRIVATE_REF");
  await expect.element(screen.getByLabelText("Package name")).toHaveValue("com.example.app");
  await expect.element(screen.getByLabelText("Emulator serial")).toHaveValue("emulator-5556");
  // The verifier touches no emulator without a serial, so the form will not save without one.
  await userEvent.clear(screen.getByLabelText("Emulator serial"));
  await expect
    .element(screen.getByRole("button", { name: "Approve and enable Android verification" }))
    .toBeDisabled();
  await userEvent.type(screen.getByLabelText("Emulator serial"), "emulator-5556");
  expect(row?.textContent).toContain(
    "If it is empty, the verifier uses android/app/build/outputs/apk/release/app-release.apk, and every change in the project counts as touching the app.",
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Approve and enable Android verification" }),
  );
  expect(state.save).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    pluginName: "factory.verifier.android",
    enabled: true,
    expectedUpdatedAtMs: 4,
    config: saved,
    secretBindings: { LOGIN: "PRIVATE_REF" },
  });
});

it("restores the last phone command after a tool check fails", async () => {
  readyProject();
  state.mobile = { ios: null, android: "server" };
  state.mobileBindings = [
    {
      projectId: "alpha",
      pluginName: "factory.verifier.ios",
      enabled: true,
      updatedAtMs: 5,
      config: { buildCommand: "npx expo run:ios", bundleId: "app.example", simulatorUdid: "SIM" },
    },
  ];
  state.save.mockImplementation((_registry, _environment, input) => {
    const binding = { ...input, updatedAtMs: input.expectedUpdatedAtMs + 1 };
    state.mobileBindings = [binding];
    state.phoneChecks = { ios: "xcode" };
    return Promise.resolve(AsyncResult.success({ binding }));
  });
  await using screen = await render(setupBoard(), { router: "/#factory-ios-verifier" });
  await userEvent.click(screen.getByRole("button", { name: "Change iOS verification settings" }));
  await userEvent.fill(screen.getByLabelText("iOS build command"), "xcodebuild");
  await userEvent.click(screen.getByRole("button", { name: "Save and enable iOS verification" }));
  await act(state.change);
  expect(screen.container.querySelector("#factory-ios-verifier")?.textContent).toContain(
    "Install Xcode",
  );
  await userEvent.click(screen.getByRole("button", { name: "Restore previous command" }));
  expect(state.save).toHaveBeenLastCalledWith(
    expect.anything(),
    "env",
    expect.objectContaining({
      expectedUpdatedAtMs: 6,
      config: expect.objectContaining({ buildCommand: "npx expo run:ios" }),
    }),
  );
});

it("lets an owner turn a configured mobile verifier off, keeping its preset", async () => {
  readyProject();
  state.mobile = { ios: null, android: "server" };
  const saved = {
    schemaVersion: 1,
    presetId: "custom-ios",
    platform: "ios",
    buildCommand: "npx expo run:ios",
    bundleId: "com.example.app",
    simulatorUdid: "SIM-UDID-FIXTURE",
    appLinkSchemes: [],
    accountProvider: { mode: "none" },
    login: { mode: "none" },
  };
  state.mobileBindings = [
    {
      projectId: "alpha",
      pluginName: "factory.verifier.ios",
      updatedAtMs: 5,
      enabled: true,
      config: saved,
    },
  ];
  state.save.mockResolvedValue(AsyncResult.success({ binding: { enabled: false } }));
  await using screen = await render(setupBoard(), { router: "/#factory-ios-verifier" });
  await userEvent.click(screen.getByRole("button", { name: "Turn off iOS verification" }));
  expect(state.save).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Turn off", exact: true }));
  expect(state.save).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    pluginName: "factory.verifier.ios",
    enabled: false,
    expectedUpdatedAtMs: 5,
    config: saved,
  });
});

function readinessStart(panel: Element | null | undefined) {
  return (
    [...(panel?.querySelectorAll<HTMLElement>("a,button,span") ?? [])].find(
      (control) =>
        control.textContent?.trim() === "New request" ||
        control.textContent?.startsWith("Choose “New request” above"),
    ) ?? null
  );
}

it("keeps team requests on Team and explains only confirmed local delivery", async () => {
  readyProject("pm");
  state.prs = false;
  await using screen = await render(setupBoard());
  const team = screen.getByRole("button", { name: "Team request" });
  expect(team.query()).toBeNull();
  expect(screen.getByText(/update this folder/).element()).toBeVisible();
  state.requestAccess.steer = "role_required";
  await act(state.change);
  expect(screen.container.textContent).toContain("Steer work");
  const checklist = screen.getByText("Project setup").element().closest("details")!;
  expect(readinessStart(checklist)).toBeNull();
  expect(checklist.querySelector(":scope > span")?.textContent ?? "").not.toContain(
    "Permission check unavailable",
  );
  state.requestAccess.steer = "allowed";
  state.prs = true;
  await screen.rerender(setupBoard());
  expect(screen.getByText(/update this folder/).query()).toBeNull();
  await screen.rerender(
    <SidebarProvider>
      <FactoryWorkspace env="env" project="alpha" location={{ section: "team" }} />
    </SidebarProvider>,
  );
  await expect.element(team).toBeVisible();
});

it.each([390, 1280])(
  "keeps one keyboard-accessible request above a scrolling checklist at %i",
  async (width) => {
    await page.viewport(width, 844);
    try {
      readyProject();
      await using screen = await render(setupBoard());
      await userEvent.click(screen.getByText("Project setup"));
      const panel = screen.getByText("Project setup").element().closest("details")!;
      const scroller = panel.parentElement!;
      scroller.scrollTop = scroller.scrollHeight;
      await vi.waitFor(() => expect(readinessStart(panel)?.tagName).toBe("SPAN"));
      const button = screen.getByRole("button", { name: "New request" }).element();
      expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
      expect(button.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
      const invite = screen.getByRole("link", { name: "Invite a teammate" }).element();
      invite.focus();
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement).toBe(button);
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement).not.toBe(button);
    } finally {
      await page.viewport(1360, 900);
    }
  },
);

it("starts one empty chat from the header pointed to by the completed checklist", async () => {
  readyProject("pm");
  state.createChat.mockReset().mockResolvedValueOnce(AsyncResult.success({}));
  await using screen = await render(setupBoard());
  const setup = screen.getByText("Project setup");
  await userEvent.click(setup);
  await expect.element(screen.getByText(/Choose “New request” above/).first()).toBeVisible();
  expect(readinessStart(setup.element().closest("details"))).toBeVisible();
  const start = screen.getByRole("button", { name: "New request" }).element();
  expect(start).toBeVisible();
  expect(state.createChat).not.toHaveBeenCalled();
  await userEvent.click(start!);
  expect(state.createChat).toHaveBeenCalledTimes(1);
  const command = state.createChat.mock.calls[0]?.[0];
  expect(command.input.projectId).toBe("alpha");
  expect(command.input.message).toBeUndefined();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.href).toBe(
      `/env/${command.input.threadId}#factory-plan-change`,
    ),
  );
});

it("points a PM without submission access to the owner and the Team grant", async () => {
  readyProject("pm");
  state.queue = "role_required";
  state.createChat.mockReset();
  await using screen = await render(setupBoard());
  const summary = screen.getByText("Project setup");
  await userEvent.click(summary);
  expect(readinessStart(summary.element().closest("details"))).toBeNull();
  const access = screen.container.querySelector("#factory-submit-access");
  expect(access?.textContent).toContain("Olivia");
  expect(access?.textContent).not.toContain("(olivia)");
  expect(access?.textContent).toContain("Ask a project owner");
  expect(access?.querySelector("a")?.getAttribute("href")).toContain(
    "section=team#factory-submit-access",
  );
  expect(state.createChat).not.toHaveBeenCalled();
});

it.each([["busy", "Waiting for a build slot"]])(
  "distinguishes %s capacity from owner setup without claiming a free slot",
  async (status, notice) => {
    readyProject();
    state.localWorker = status;
    await using screen = await render(setupBoard(), { router: "/#factory-capacity" });
    const row = screen.container.querySelector("#factory-capacity")!;
    const summary = row.closest("details")!.querySelector("summary")!;
    expect(row.querySelector('[aria-label="Setup required"]')).toBeNull();
    expect(row.querySelector('[aria-label="Configured"]')).toBeNull();
    expect(row.textContent).not.toContain("Server administrator");
    expect(summary.textContent).toContain("10/11");
    expect(summary.textContent).toContain(notice);
    state.localWorker = "restricted";
    await act(state.change);
    expect(row.querySelector('[aria-label="Setup required"]')).not.toBeNull();
    expect(row.textContent).toContain("Server administrator");
    expect(summary.textContent).not.toContain(notice);
  },
);

it("finishes required setup without pull requests and notices missing ownership in place", async () => {
  readyProject();
  await using screen = await render(setupBoard());
  await expect.element(screen.getByText("Project setup")).toBeInTheDocument();
  const summary = screen.getByText("Project setup").element().closest("summary");
  expect(summary?.textContent).toContain("11/11");
  await userEvent.click(screen.getByText("Project setup"));
  const optional = screen.getByText("Optional", { exact: true }).element().nextElementSibling;
  expect(optional?.textContent).toContain("ANDURIL_FACTORY_GITHUB_PR_ENABLED=1");
  expect(optional?.textContent).toContain("owner/repository");
  state.previewFolder = false;
  state.previewHost = "invalid";
  await act(state.change);
  expect(optional?.textContent).toContain("Folder for app previews");
  expect(summary?.textContent).toContain("Ready to build");
  expect(summary?.textContent).toContain("11/11");
  const next = () => readinessStart(summary?.closest("details"));
  expect(next()?.textContent).toContain("New request");
  expect(screen.container.querySelectorAll("#factory-new-request button")).toHaveLength(1);
  state.localWorker = "on_demand";
  await act(state.change);
  expect(summary?.textContent).toContain("11/11");
  expect(next()).not.toBeNull();
  state.isolationProblem = "Install bubblewrap to isolate builds.";
  await act(state.change);
  expect(summary?.textContent).toContain("10/11");
  expect(screen.container.textContent).toContain(state.isolationProblem);
  expect(next()).toBeNull();
  state.isolationProblem = undefined;
  state.localWorker = "busy";
  await act(state.change);
  expect(next()).toBeNull();
  state.localWorker = "available";
  state.queue = "role_required";
  await act(state.change);
  expect(next()).toBeNull();
  state.queue = "allowed";
  state.role = "operator";
  await screen.rerender(setupBoard());
  expect(screen.container.querySelector("#factory-new-request")).toBeNull();
  expect(next()).toBeNull();
  state.role = "owner";
  state.prs = true;
  state.ownerProject = "other";
  await screen.rerender(setupBoard());
  expect(screen.container.querySelector("#factory-new-request")).not.toBeNull();
  expect(summary?.textContent).toContain("9/11");
  expect(next()).toBeNull();
  state.ownerProject = "alpha";
  state.webOff = "web";
  await act(state.change);
  expect(summary?.textContent).toContain("10/11");
});

it("orders project setup and links owners to the selected workflow and worker controls", async () => {
  setup();
  await using screen = await render(setupBoard());
  await userEvent.click(screen.getByText("Project setup"));
  const required = screen.getByText("Required", { exact: true }).element().nextElementSibling;
  const rows = [...(required?.querySelectorAll("dt") ?? [])];
  expect(rows.slice(0, 9).map((row) => row.textContent)).toEqual([
    "Project folder and branch",
    "Folder for build copies",
    "Browser check",
    "Default workflow",
    "Machine to run builds",
    "Your AI provider account",
    "Default model",
    "Project owner",
    "Someone can submit work",
  ]);
  const worker = rows[4]?.nextElementSibling;
  expect(worker?.textContent).not.toContain("Server administrator");
  expect(worker?.textContent).toContain("No need to add a worker");
  expect(worker?.textContent).toContain("registers on the first build with free build slots");
  expect(worker?.querySelector("a")?.textContent).toContain("Workers for remote checks");
  const links = [...(required?.querySelectorAll("a") ?? [])].map((link) => link.href);
  expect(rows[3]?.nextElementSibling?.querySelector("a")?.href).toContain(
    "env=env&factoryProject=alpha&section=designer#factory-default-workflow",
  );
  expect(
    links.some((href) =>
      href.includes("env=env&factoryProject=alpha&section=connections#factory-workers"),
    ),
  ).toBe(true);
  expect(required?.textContent).toContain("Server administrator");
  expect(required?.textContent).toContain("Olivia");
  expect(required?.textContent).not.toContain("(olivia)");
  state.localWorker = "restricted";
  await act(state.change);
  expect(worker?.textContent).toContain("Server administrator");
  expect(worker?.textContent).not.toContain("No need to add a worker");
  expect(worker?.textContent).toContain("allow this project");
});

it.each(["header", "inline"])(
  "refreshes browser readiness when setup closes from the %s",
  async (source) => {
    setup();
    state.maintain = true;
    state.webBuild = "configured";
    state.browserReady = false;
    await using screen = await render(
      <>
        {setupBoard()}
        <ComputerSetupHost />
      </>,
      { router: "/#factory-web-verifier" },
    );
    const row = screen.container.querySelector("#factory-web-verifier")!;
    expect(row.textContent).toContain("A browser is needed");
    const buttons = screen.getByRole("button", { name: "Computer setup" }).elements();
    const trigger = buttons.find((b) => row.contains(b) === (source === "inline"));
    expect(trigger).toBeDefined();
    await userEvent.click(trigger!);
    state.browserReady = true;
    await userEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    expect(row.textContent).toContain("Configured");
    expect(row.textContent).not.toContain("A browser is needed");
  },
);
it("connects an AI account from its step, for whoever may set up the computer", async () => {
  setup();
  state.provider = "unsupported";
  await using screen = await render(
    <>
      {setupBoard()}
      <ComputerSetupHost />
    </>,
    { router: "/#factory-default-model" },
  );
  const step = screen.getByText("Your AI provider account");
  await expect.element(step).toBeVisible();
  const row = () => step.element().nextElementSibling!;
  expect(row().textContent).toContain("Ask the server administrator to connect a provider");
  expect(row().querySelector("button")).toBeNull();
  state.maintain = true;
  await act(state.change);
  expect(row().textContent).not.toContain("Connect a provider");
  await userEvent.click(screen.getByRole("button", { name: "Connect an AI account" }));
  state.provider = "configured";
  await userEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  await expect.poll(() => row().textContent).toContain("Configured");
  // Another account cannot settle a server list that already names several.
  state.provider = "ambiguous";
  await act(state.change);
  expect(row().textContent).toContain("Several providers match");
});

it("waits for a cold browser launch without suggesting installation", async () => {
  setup();
  state.webBuild = "configured";
  state.browserReady = null;
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  await expect.element(screen.getByText("Checking the browser…")).toBeVisible();
  const row = screen.container.querySelector("#factory-web-verifier");
  expect(row?.textContent).toContain("Checking the browser…");
  expect(row?.textContent).not.toContain("Computer setup");
  expect(row?.textContent).not.toContain("Configured");
  state.browserReady = true;
  await act(state.change);
  expect(row?.textContent).toContain("Configured");
  state.webToolProblem = "npm";
  await act(state.change);
  expect(row?.textContent).toContain("couldn’t start npm");
  expect(row?.textContent).toContain("Computer setup");
  expect(row?.textContent).not.toContain("Configured");
  state.webToolProblem = "node 21.9.0";
  await act(state.change);
  expect(row?.textContent).toContain("install node 21.9.0");
  state.webToolProblem = undefined;
  state.browserReady = false;
  await act(state.change);
  expect(row?.textContent).toContain("A browser is needed");
  expect(row?.textContent).toContain("Computer setup");
});

it("keeps the web preset read-only for PMs and reports a server block even with a binding", async () => {
  setup("pm");
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  expect(row?.textContent).toContain("Ask a project owner");
  expect(row?.querySelector("button")).toBeNull();
  state.checking = true;
  await act(state.change);
  expect(row?.isConnected).toBe(true);
  state.checking = false;
  state.webBuild = "configured";
  await act(state.change);
  expect(row?.textContent).toContain("Configured");
  state.webOff = "web";
  await act(state.change);
  expect(row?.textContent).toContain("turns off web checks");
  expect(row?.textContent).not.toContain("--web-checks");
  state.webOff = "all";
  await act(state.change);
  expect(row?.textContent).toContain("environment setting");
  expect(row?.textContent).not.toContain("--web-checks");
  state.webChecksOptIn = true;
  await act(state.change);
  expect(row?.textContent).toContain("anduril serve --web-checks");
  state.webChecksCommand = "anduril up --web-checks --base-dir '/custom home'";
  await act(state.change);
  expect(row?.textContent).toContain(state.webChecksCommand);
  expect(row?.textContent).not.toContain("anduril serve");
  state.webOff = "both";
  await act(state.change);
  expect(row?.textContent).toContain("all checks and web checks");
  expect(row?.textContent).not.toContain("--web-checks");
  expect(row?.textContent).toContain("server administrator");
  expect(row?.textContent).not.toContain("Configured");
  state.role = "owner";
  state.webBuild = "missing";
  await act(state.change);
  expect(row?.querySelector("button")).toBeNull();
  expect(state.save).not.toHaveBeenCalled();
});

it("directs a read-only owner to the administrator for web preset changes", async () => {
  setup();
  state.allowed = false;
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  for (const stage of ["review", "disabled", "invalid", "missing"]) {
    state.webBuild = stage;
    await act(state.change);
    expect(row?.querySelector("button")).toBeNull();
    expect(row?.textContent).toContain("read-only connection");
    expect(row?.textContent).toContain("Server administrator");
    expect(row?.textContent).not.toContain("Ask a project owner");
    if (stage === "review") {
      expect(row?.querySelector("a")?.getAttribute("href")).toContain("factory-web-verifier");
    }
  }
  state.webBuild = "configured";
  await act(state.change);
  expect(row?.textContent).toContain("Configured");
  expect(row?.textContent).not.toContain("read-only connection");
  expect(state.save).not.toHaveBeenCalled();
});

it("points to the missing repository before asking for a build script", async () => {
  setup("owner");
  state.command = "";
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const verifier = screen.container.querySelector("#factory-web-verifier");
  expect(verifier?.textContent).not.toContain("Add a build script");
  const link = verifier?.querySelector("a");
  expect(link?.hash).toBe("#factory-repository");
  expect(link?.search).toContain("factoryProject=alpha");
  await userEvent.click(link!);
  await vi.waitFor(() => expect(screen.router?.state.location.hash).toBe("factory-repository"));
  state.managed = true;
  await act(state.change);
  expect(verifier?.textContent).toContain("Server administrator");
  state.bound = true;
  await act(state.change);
  expect(verifier?.textContent).toContain("Add a build script");
  expect(verifier?.querySelector("button")?.textContent).toBe("Refresh");
  state.command = "npm run build";
  await userEvent.click(verifier!.querySelector("button")!);
  expect(verifier?.textContent).toContain("Turn on the browser check");
  expect(state.save).not.toHaveBeenCalled();
});

it("says why a website cannot be opened as it is, then offers it without a build step", async () => {
  setup("owner");
  state.command = "";
  state.refusal = { reason: "folder", file: "public" };
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  // The reason comes before the repository step, so nobody confirms a folder that cannot work.
  expect(row?.textContent).toContain("The start page is in the folder public.");
  state.refusal = { reason: "package" };
  await act(state.change);
  expect(row?.textContent).toContain("package.json without a build script");
  // The server can be newer than this page.
  state.refusal = { reason: "from-a-later-server" };
  await act(state.change);
  expect(row?.textContent).toContain("or an index.html file at the top of the project");
  state.refusal = undefined;
  state.bound = true;
  state.plainSite = { leftOut: 1, leftOutNames: ["notes.docx"] };
  await act(state.change);
  expect(row?.textContent).toContain("No build step. Factory opens index.html as it is.");
  expect(row?.textContent).toContain("because it isn’t a web file: notes.docx");
  await userEvent.click(screen.getByRole("button", { name: "Turn on the browser check" }));
  expect(state.save.mock.calls[0]?.[2]).toMatchObject({ config: { buildCommand: "static" } });
});

it("moves a website without a build step to the build script it got later", async () => {
  setup();
  state.webBuild = "configured";
  state.savedCommand = "static";
  state.command = "npm run build";
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  await vi.waitFor(() => expect(row?.textContent).toContain("No build step"));
  expect(row?.textContent).toContain("This project has a build script now");
  await userEvent.click(
    screen.getByRole("button", { name: "Use this build command: npm run build" }),
  );
  expect(state.save.mock.calls[0]?.[2]).toMatchObject({
    config: { buildCommand: "npm run build" },
  });
});

it("says why a website it opened as it is no longer works that way", async () => {
  setup();
  state.webBuild = "configured";
  state.savedCommand = "static";
  state.command = "";
  state.refusal = { reason: "case", file: "Index.html" };
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  await vi.waitFor(() =>
    expect(row?.textContent).toContain(
      "The browser check can no longer open this project without a build step. " +
        "Index.html has to be named index.html, in small letters.",
    ),
  );
  // Nobody knows yet whether it still works.
  state.refusal = { reason: "unread" };
  await act(state.change);
  expect(row?.textContent).toContain("Git couldn’t list the committed files");
  expect(row?.textContent).not.toContain("can no longer open");
});

it("goes back from a build script to a website without a build step", async () => {
  setup();
  state.webBuild = "configured";
  state.savedCommand = "npm run build";
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  await userEvent.click(screen.getByRole("button", { name: "Change browser check settings" }));
  await userEvent.selectOptions(row!.querySelector("select")!, "No build step");
  await userEvent.click(screen.getByRole("button", { name: "Save settings" }));
  expect(state.save.mock.calls[0]?.[2]).toMatchObject({ config: { buildCommand: "static" } });
});

it("sends a PM to the right person for repository and worktree setup", async () => {
  setup("pm");
  await using screen = await render(setupBoard(), { router: "/#factory-repository" });
  const repository = screen.container.querySelector("#factory-repository");
  const worktree = screen.getByText("Folder for build copies").element().nextElementSibling;
  for (const row of [repository, worktree]) {
    expect(row?.textContent).toContain("Olivia");
    expect(row?.textContent).not.toContain("(olivia)");
    expect(row?.textContent).toContain("Ask a project owner");
    expect(row?.textContent).not.toContain("ANDURIL_FACTORY_");
  }
  state.managed = true;
  await act(state.change);
  for (const row of [repository, worktree]) {
    expect(row?.textContent).toContain("Server administrator");
    expect(row?.textContent).not.toContain("Olivia");
    expect(row?.textContent).toContain("ANDURIL_FACTORY_");
  }
  state.repositoryIssue = "origin";
  await act(state.change);
  expect(repository?.textContent).toContain(
    "Use a single origin push URL matching the repository.",
  );
  state.repositoryIssue = "branch";
  await act(state.change);
  expect(repository?.textContent).toContain("Choose a local base branch with a commit.");
  state.repositoryIssue = "";
  state.bound = true;
  await act(state.change);
  expect(repository?.textContent).toContain("Configured");
  expect(worktree?.textContent).toContain("Configured");
});

it.each([
  ["factory-execution", "Build switch"],
  ["factory-proof-storage", "Storage for build results"],
  ["factory-web-preview", "Folder for app previews"],
  ["factory-preview-host", "Preview web address"],
  ["factory-capacity", "Machine to run builds"],
])("opens the specific project setup item linked from Designer at %s", async (hash, label) => {
  setup("owner");
  await using screen = await render(setupBoard(), { router: "/#" + hash });
  await expect.element(screen.getByText(label)).toBeVisible();
  expect(screen.container.querySelector("#" + hash)?.textContent).toContain(label);
});

it("says builds need a Mac or Linux computer instead of a storage step on a Windows server", async () => {
  readyProject();
  state.hostOs = "windows";
  await using screen = await render(setupBoard());
  await expect.element(screen.getByText(/^Factory can't build on Windows yet\./)).toBeVisible();
  expect(screen.container.querySelector("#factory-proof-storage")).toBeNull();
  expect(screen.container.textContent).not.toContain("Ready to build");
  const capacity = screen.container.querySelector("#factory-capacity");
  expect(capacity?.textContent).toContain("Builds need a Mac or Linux computer.");
  expect(capacity?.textContent).not.toContain("build slot");
  const startsLater = screen.getByText(/The build starts when setup is finished\.$/);
  await expect.element(startsLater).not.toBeVisible();
  state.hostOs = "linux";
  await screen.rerender(setupBoard());
  expect(screen.container.querySelector("#factory-proof-storage")).not.toBeNull();
  expect(screen.container.textContent).toContain("Ready to build");
  expect(screen.container.textContent).not.toContain("can't build on Windows");
});

it("shows separate server setup fixes on the board and drops stale member checks", async () => {
  setup("pm");
  state.managed = true;
  await page.viewport(375, 740);
  const board = () => (
    <SidebarProvider>
      <FactoryWorkspace env="env" project="alpha" location={{ section: "board" }} />
    </SidebarProvider>
  );
  await using screen = await render(board());
  expect(screen.container.textContent).toContain("Project setup");
  await userEvent.click(screen.getByText("Project setup"));
  await expect.element(screen.getByText("Ask a project owner to switch builds on.")).toBeVisible();
  const panel = screen.getByText("Project setup").element().closest("details")!;
  expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth + 1);
  expect(screen.container.textContent).toContain("server administrator");
  expect(screen.container.textContent).toContain("ANDURIL_FACTORY_WORKTREE_ROOT");
  expect(screen.container.textContent).toContain("absolute path to the repository root");
  expect(screen.container.textContent).toContain("dedicated directory outside the repository");
  const worktree = screen.getByText("Folder for build copies").element().nextElementSibling;
  expect(worktree?.textContent).toContain("worktreeRoot");
  expect(worktree?.textContent).toContain("takes precedence");
  expect(screen.container.textContent).toContain(
    "Ask a project owner to publish the recommended workflow.",
  );
  expect(screen.container.textContent).not.toContain("factory.intake.triage");
  expect(screen.container.textContent).toContain(
    "Ask a project owner to configure the browser check",
  );
  expect(screen.container.textContent).toContain("ANDURIL_FACTORY_PROJECT_REPOS_JSON");
  expect(screen.container.textContent).toContain("ANDURIL_FACTORY_MEMBER_PROVIDERS");
  expect(screen.container.textContent).toContain("Ask a project owner to choose a default model.");
  expect(screen.container.textContent).toContain("registers on the first build");
  expect(screen.container.textContent).toContain("ANDURIL_FACTORY_WEB_PREVIEW_DIR");
  const preview = screen.getByText("Folder for app previews").element().nextElementSibling;
  expect(preview?.textContent).toContain(
    "Ask the server administrator to choose a directory the server can write to.",
  );
  expect(screen.container.textContent).toContain("only on the server");
  expect(screen.container.textContent).toContain("restrict the server state directory");
  expect(screen.container.textContent).toContain("Your project permissions");
  expect(screen.getByText("Open a pull request").element().nextElementSibling?.textContent).toBe(
    "Allowed",
  );
  expect(screen.container.textContent).toContain("owner/repository");
  expect(screen.container.textContent).toContain("grant this permission");
  expect(screen.container.textContent).toContain("Permission check unavailable");
  expect(screen.container.textContent).toContain("ANDURIL_FACTORY_GITHUB_PR_ENABLED=1");
  expect(screen.container.textContent).not.toContain("ANDURIL_FACTORY_VERIFIERS_ENABLED");
  state.execution = true;
  state.prs = true;
  state.workflowVersion = 4;
  state.webBuild = "configured";
  state.provider = "configured";
  state.localWorker = "busy";
  state.previewHost = "invalid";
  state.proofStorage = "protected";
  state.deliveryAccess = "read_only";
  await userEvent.click(screen.getByRole("button", { name: "Refresh members" }));
  expect(screen.container.textContent).not.toContain("switch builds on");
  expect(screen.container.textContent).toContain("factory.intake.triage v4");
  expect(screen.container.textContent).not.toContain("configure the browser check");
  expect(screen.container.textContent).not.toContain("ANDURIL_FACTORY_MEMBER_PROVIDERS");
  expect(screen.container.textContent).toContain("Price per million tokens in USD");
  expect(screen.container.textContent).toContain("0.375");
  expect(screen.container.textContent).toContain("All local build slots are busy");
  expect(screen.container.textContent).toContain("ANDURIL_FACTORY_WEB_PREVIEW_BASE_URL");
  expect(screen.container.textContent).toContain("without a query or fragment");
  expect(screen.container.textContent).toContain("Storage for build results");
  expect(screen.container.textContent).toContain("read-only connection");
  expect(screen.container.textContent).not.toContain("owner/repository");
  expect(screen.container.textContent).not.toContain("grant this permission");
  expect(screen.container.textContent).not.toContain("restrict the server state directory");
  expect(screen.container.textContent).not.toContain("registers on the first build");
  state.workflowVersion = "unavailable";
  state.webBuild = "invalid";
  state.previewHost = "external";
  await userEvent.click(screen.getByRole("button", { name: "Refresh members" }));
  expect(screen.container.textContent).toContain("Could not check the published workflow");
  expect(screen.container.textContent).toContain("supported build command");
  expect(screen.container.textContent).toContain("Reachability was not tested");
  expect(screen.container.textContent).not.toContain("factory.intake.triage v4");
  state.setupActor = "other";
  await userEvent.click(screen.getByRole("button", { name: "Refresh members" }));
  expect(screen.container.textContent).not.toContain("ANDURIL_FACTORY_WORKTREE_ROOT");
  expect(screen.container.textContent).toContain("Project setup unavailable");
});

it("preserves edits through cancellation and resync, then clears the request on a confirmed environment switch", async () => {
  setup();
  await page.viewport(1360, 900);
  await using screen = await render(workspace());
  await userEvent.click(screen.getByRole("button", { name: "Full screen" }));
  await expect.element(screen.getByRole("button", { name: "Exit full screen" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await expect.element(screen.getByTestId("workflow-library-new")).toBeVisible();

  expect(screen.getByRole("option", { name: "Private" }).query()).toBeNull();
  expect(screen.getByRole("link", { name: "Run detail" }).element().getAttribute("href")).toContain(
    "request=req",
  );
  await userEvent.click(screen.getByTestId("workflow-library-new"));
  await userEvent.click(screen.getByTestId("workflow-template-review"));
  await expect.element(screen.getByText("Unsaved changes", { exact: true }).first()).toBeVisible();
  await userEvent.fill(screen.getByTestId("workflow-new-id"), "draft-to-keep");
  const dialogs = confirmDialogsFor(window);
  const unsubscribe = dialogs.subscribe(() => {});
  using _host = { [Symbol.dispose]: unsubscribe };
  await userEvent.selectOptions(
    screen.getByRole("combobox", { name: "Project" }),
    "Remote checkout",
  );
  await vi.waitFor(() => expect(dialogs.read().status).toBe("confirming"));
  dialogs.respond(dialogs.read(), false);
  dialogs.completeClose(dialogs.read());
  expect(screen.router?.history.location.pathname).toBe("/");
  state.live = false;
  state.role = "";
  await screen.rerender(workspace());
  await expect.element(screen.getByText("Syncing projects…")).toBeVisible();
  expect(screen.getByRole("textbox").query()).toBeNull();
  state.live = true;
  state.role = "owner";
  await screen.rerender(workspace());
  await expect.element(screen.getByTestId("workflow-new-id")).toHaveValue("draft-to-keep");
  await expect.element(screen.getByTestId("workflow-new-id")).toBeVisible();
  await expect.element(screen.getByText("Unsaved changes", { exact: true }).first()).toBeVisible();
  await userEvent.selectOptions(
    screen.getByRole("combobox", { name: "Project" }),
    "Remote checkout",
  );
  await vi.waitFor(() => expect(dialogs.read().status).toBe("confirming"));
  dialogs.respond(dialogs.read(), true);
  dialogs.completeClose(dialogs.read());
  await vi.waitFor(() => expect(screen.router?.history.location.pathname).toBe("/workflows"));
  expect(Object.fromEntries(new URLSearchParams(screen.router?.history.location.search))).toEqual({
    env: "remote",
    factoryProject: "alpha",
    section: "board",
  });
});
it("keeps the owner's starter choice through a temporary disconnection without marking it dirty", async () => {
  setup();
  await using screen = await render(workspace());
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  const useStarter = screen.getByRole("button", { name: "Use recommended workflow" });
  expect(useStarter.element()).toBeVisible();
  state.live = false;
  state.role = "";
  await screen.rerender(workspace());
  expect(useStarter.query()?.checkVisibility() ?? false).toBe(false);
  state.live = true;
  state.role = "owner";
  await screen.rerender(workspace());
  expect(useStarter.element()).toBeVisible();
  expect(screen.getByText("Unsaved changes", { exact: true }).query()).toBeNull();
  state.role = "pm";
  await screen.rerender(workspace());
  expect(screen.container.querySelector('[data-testid="factory-d-panels"]')).toBeNull();
});

it("denies direct designer links for project PMs", async () => {
  setup("pm");
  await using screen = await render(workspace());
  await expect
    .element(screen.getByText("Ask a project owner for workflow authoring access."))
    .toBeVisible();
  expect(screen.getByRole("link", { name: "Designer" }).query()).toBeNull();
});

it.each(["en", "de"] as const)(
  "shows builder lessons to project owners only (%s)",
  async (locale) => {
    const lessons = () => (
      <SidebarProvider>
        <FactoryWorkspace env="env" project="alpha" location={{ section: "lessons" }} />
      </SidebarProvider>
    );
    const tab = locale === "de" ? "Lektionen" : "Lessons";
    setup();
    await using screen = await render(lessons(), { locale });
    await expect.element(screen.getByTestId("lessons-panel")).toBeVisible();
    expect(screen.getByRole("link", { name: tab }).element().getAttribute("href")).toContain(
      "section=lessons",
    );
    for (const role of ["pm", "operator", "developer"]) {
      state.role = role;
      await screen.rerender(lessons());
      await expect
        .element(
          screen.getByText(
            locale === "de"
              ? "Nur Projektinhaber prüfen Builder-Lektionen."
              : "Only project owners review builder lessons.",
          ),
        )
        .toBeVisible();
      expect(screen.getByRole("link", { name: tab }).query()).toBeNull();
      expect(screen.getByTestId("lessons-panel").query()).toBeNull();
    }
  },
);

it("drops foreign chat links and blocks archived projects even for an owner", async () => {
  setup();
  state.rootProject = "other-project";
  await using screen = await render(workspace());
  expect(screen.getByRole("button", { name: "Back to chat" }).query()).toBeNull();
  expect(screen.getByRole("link", { name: "Run detail" }).query()).toBeNull();
  expect(screen.getByRole("link", { name: "Board" }).element().getAttribute("href")).not.toContain(
    "request=",
  );
  await screen.rerender(workspace("old"));
  await expect.element(screen.getByText(/Project unavailable/)).toBeVisible();
  expect(screen.getByTestId("workflow-library-new").query()).toBeNull();
});

it("reports a moved chat when opened from a team alert without a request in the URL", async () => {
  setup("pm");
  await using screen = await render(
    <SidebarProvider>
      <FactoryWorkspace env="env" project="alpha" location={{ section: "team" }} />
    </SidebarProvider>,
  );
  const open = screen.getByRole("button", { name: "Open chat" });
  await expect.element(open).toBeVisible();
  state.rootProject = "moved";
  await userEvent.click(open);
  expect(screen.container.textContent).toContain("This chat is unavailable");
  expect(screen.router?.history.location.pathname).toBe("/");
});

it("rechecks project ownership when a chat is moved after the header rendered", async () => {
  setup();
  await using screen = await render(workspace());
  state.rootProject = "moved";
  await userEvent.click(screen.getByRole("button", { name: "Back to chat" }));
  await expect.element(screen.getByText(/This chat is unavailable/)).toBeVisible();
  expect(screen.router?.history.location.pathname).toBe("/");
});

it("drops the edited designer when refreshed access explicitly revokes authoring", async () => {
  setup();
  await using screen = await render(workspace());
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await userEvent.click(screen.getByTestId("workflow-library-new"));
  await userEvent.click(screen.getByTestId("workflow-template-review"));
  await userEvent.fill(screen.getByTestId("workflow-new-id"), "private-draft");
  state.role = "pm";
  await screen.rerender(workspace());
  await expect
    .element(screen.getByText("Ask a project owner for workflow authoring access."))
    .toBeVisible();
  expect(screen.container.querySelector('[data-testid="workflow-new-id"]')).toBeNull();
  expect(screen.getByText("Unsaved changes", { exact: true }).query()).toBeNull();
});

it("does not carry an unsaved workflow into a different owner's session", async () => {
  setup();
  await using screen = await render(workspace());
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await userEvent.click(screen.getByTestId("workflow-library-new"));
  await userEvent.click(screen.getByTestId("workflow-template-review"));
  await userEvent.fill(screen.getByTestId("workflow-new-id"), "alice-private");
  state.actor = "bob";
  await screen.rerender(workspace());
  expect(screen.container.querySelector('[data-testid="workflow-new-id"]')).toBeNull();
  expect(screen.getByText("Unsaved changes", { exact: true }).query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await expect.element(screen.getByTestId("workflow-library-new")).toBeVisible();
});

it("counts the on-demand local worker as capacity on a one-machine setup", async () => {
  readyProject();
  state.localWorker = "on_demand";
  await using screen = await render(setupBoard(), { router: "/#factory-capacity" });
  const row = screen.container.querySelector("#factory-capacity")!;
  const summary = row.closest("details")!.querySelector("summary")!;
  expect(row.querySelector('[aria-label="Configured"]')).not.toBeNull();
  expect(row.querySelector('[aria-label="Setup required"]')).toBeNull();
  expect(row.textContent).toContain("registers on the first build");
  expect(row.textContent).not.toContain("Capacity is still unknown");
  expect(summary.textContent).toContain("11/11");
});

it.each([
  ["en", "Project setup", "Turn on the browser check", "Default workflow", "browser"],
  ["en", "Project setup", "Publish recommended workflow", "Build switch", "workflow"],
  ["de", "Projekteinrichtung", "Browserprüfung einschalten", "Standardworkflow", "browser"],
  ["ja", "プロジェクト設定", "おすすめのワークフローを公開", "ビルドの切り替え", "workflow"],
] as const)(
  "keeps keyboard focus in guided setup in %s after %s / %s",
  async (locale, title, name, next, step) => {
    readyProject();
    state.maintain = true;
    state.workflowVersion = null;
    state.execution = false;
    if (step === "browser") {
      state.webBuild = "missing";
      state.save.mockImplementationOnce((_registry, _environment, input) => {
        state.webBuild = "configured";
        return AsyncResult.success({ binding: input });
      });
    } else state.publishStep = name;
    await using screen = await render(setupBoard(), { locale });
    const control = screen.getByRole("button", { name });
    await expect.element(screen.getByText(title)).toBeVisible();
    const checklist = screen.getByText(title).element().closest("details")!;
    if (!checklist.open) await userEvent.click(screen.getByText(title));
    control.element().focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe(next));
    await userEvent.keyboard("{Tab}");
    expect(checklist.contains(document.activeElement)).toBe(true);
  },
);

it("returns focus to a failed save and ignores a teammate completing that step", async () => {
  readyProject();
  state.maintain = true;
  state.webBuild = "missing";
  state.execution = false;
  const pending = Promise.withResolvers<unknown>();
  state.save.mockReturnValueOnce(pending.promise);
  await using screen = await render(setupBoard());
  const summary = screen.getByText("Project setup");
  await expect.element(summary).toBeVisible();
  if (!summary.element().closest("details")!.open) await summary.click();
  const button = screen.getByRole("button", { name: "Turn on the browser check" });
  button.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button).toBeDisabled();
  pending.reject(new Error("offline"));
  await expect.element(screen.getByText(/Save unconfirmed/)).toBeVisible();
  await expect.element(button).toHaveFocus();
  state.webBuild = "configured";
  await act(state.change);
  expect(document.activeElement?.tagName).not.toBe("H3");
});

it.each([true, false])(
  "finishes setup at New request unless focus moved away (moved: %s)",
  async (moved) => {
    readyProject();
    state.maintain = true;
    state.execution = false;
    const pending = Promise.withResolvers<unknown>();
    state.save.mockReturnValueOnce(pending.promise);
    await using screen = await render(
      <>
        <input aria-label="Draft" />
        {setupBoard()}
      </>,
    );
    const summary = screen.getByText("Project setup");
    await expect.element(summary).toBeVisible();
    if (!summary.element().closest("details")!.open) await summary.click();
    const toggle = screen.getByRole("switch");
    toggle.element().focus();
    await userEvent.keyboard(" ");
    expect(state.save).toHaveBeenCalledOnce();
    const field = screen.getByRole("textbox", { name: "Draft" });
    if (moved) await userEvent.fill(field, "typing");
    state.execution = true;
    pending.resolve(AsyncResult.success({ enabled: true, serverAllowed: true }));
    await expect.element(screen.getByText(/Ready to build/).first()).toBeVisible();
    const request = screen.container.querySelector("#factory-new-request button");
    expect(request).not.toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(moved ? field.element() : request));
  },
);

it("tells an owner how to publish the default workflow and names their next setup step", async () => {
  readyProject();
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight),
  };
  state.workflowVersion = null;
  state.execution = false;
  await using screen = await render(setupBoard());
  const summary = screen.getByText("Project setup").element().closest("summary")!;
  expect(summary.textContent).toContain("9/11");
  expect(summary.textContent).toContain("Next: Default workflow");
  // On a wide screen it opens by itself for the owner who has this step.
  await vi.waitFor(() => expect(summary.closest("details")?.open).toBe(true));
  await expect
    .element(screen.getByRole("button", { name: "Publish recommended workflow" }))
    .toBeVisible();
  const link = screen.getByRole("link", { name: "Customize workflow" });
  expect(link.element().getAttribute("href")).toContain(
    "section=designer#factory-default-workflow",
  );
  state.workflowVersion = 1;
  await act(state.change);
  expect(summary.textContent).toContain("10/11");
  // Builds are the owner's own switch now, so they come next.
  expect(summary.textContent).toContain("Next: Build switch");
});

it("guides a local owner from connecting an agent to consenting to builds on the server", async () => {
  readyProject();
  state.maintain = true;
  state.serverAllowed = false;
  state.provider = "unsupported";
  state.modelChoices = [];
  state.execution = false;
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight),
  };
  await using screen = await render(
    <>
      {setupBoard()}
      <ComputerSetupHost />
    </>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Connect an AI account" }));
  expect(screen.getByRole("switch").query()).toBeNull();
  state.provider = "configured";
  await userEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  await expect.element(screen.getByRole("switch")).toBeVisible();
  await expect
    .element(screen.getByText("Switching on also allows builds on this server."))
    .toBeVisible();
  expect(state.save).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Show all", exact: true }));
  await expect.element(screen.getByRole("heading", { name: "Optional" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Show less", exact: true }));
  await expect.element(screen.getByRole("switch")).toBeVisible();
  expect(state.save).not.toHaveBeenCalled();
});

it("keeps the link to the agents for an owner who may not set up the computer", async () => {
  readyProject();
  state.provider = "unsupported";
  state.modelChoices = [];
  await using screen = await render(setupBoard());
  const connect = screen.getByRole("link", { name: "Set up an agent" });
  await expect.element(connect).toBeVisible();
  expect(connect.element().getAttribute("href")).toBe("/welcome#agents:env");
  expect(screen.getByRole("button", { name: "Connect an AI account" }).query()).toBeNull();
});

it("orders setup so Next never offers a step before the step it depends on", async () => {
  readyProject();
  state.bound = false;
  state.workflowVersion = null;
  state.webBuild = "missing";
  await using screen = await render(setupBoard());
  const summary = screen.getByText("Project setup").element().closest("summary")!;
  expect(summary.textContent).toContain("Next: Project folder and branch");
  await userEvent.click(screen.getByText("Project setup"));
  const rows = summary.closest("details")!.textContent!;
  expect(rows.indexOf("Browser check")).toBeLessThan(rows.indexOf("Default workflow"));
  state.bound = true;
  await act(state.change);
  expect(summary.textContent).toContain("Next: Browser check");
  state.webBuild = "configured";
  await act(state.change);
  expect(summary.textContent).toContain("Next: Default workflow");
});

it("lets a browser signed in with a link made on the server's computer become the first owner in one action", async () => {
  setup("");
  state.failure = new FactoryRolesError({
    reason: "not_found",
    message: "unregistered",
    initialOwnerRequired: true,
    initialOwnerClaim: true,
  });
  state.claim.mockImplementation((_registry, _env, input) => {
    state.failure = null;
    return Promise.resolve(AsyncResult.success({ member: { ...input, roles: ["owner"] } }));
  });
  await using screen = await render(workspace());
  const claim = screen.getByRole("button", { name: "Become the first owner of this project" });
  await expect.element(claim).toBeVisible();
  expect(screen.container.textContent).toContain("link made on the computer running this server");
  expect(screen.container.textContent).toContain("administrator of this server");
  expect(screen.container.textContent).not.toContain("refused");
  await userEvent.click(claim);
  expect(state.claim).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    actorId: "owner",
    role: "owner",
    becomeOwner: true,
  });
  state.failure = new FactoryRolesError({
    reason: "not_found",
    message: "refused",
    initialOwnerRequired: true,
    initialOwnerRefused: true,
  });
  await screen.rerender(workspace());
  expect(claim.query()).toBeNull();
  expect(screen.container.textContent).toContain(
    "The server refused ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT",
  );
  expect(screen.container.textContent).toContain("identity provider subject");
});

it("opens unfinished setup for the owner who has the next step and keeps finished setup closed", async () => {
  setup();
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight),
  };
  await using screen = await render(setupBoard());
  const details = () => screen.getByText("Project setup").element().closest("details");
  await vi.waitFor(() => expect(details()?.open).toBe(true));
  readyProject();
  await using finished = await render(setupBoard());
  expect(finished.container.querySelector("details")?.open).toBe(false);
});

it("closes the checklist after the last guided step unless the owner asked to see every setting", async () => {
  readyProject();
  state.maintain = true;
  state.execution = false;
  await using screen = await render(setupBoard());
  const details = () => screen.getByText("Project setup").element().closest("details");
  await vi.waitFor(() => expect(details()?.open).toBe(true));
  await expect.element(screen.getByRole("button", { name: "Show all" })).toBeVisible();
  state.execution = true;
  await act(state.change);
  expect(details()?.open).toBe(false);
  expect(details()?.textContent).toContain("Ready to build");

  state.execution = false;
  await act(state.change);
  expect(details()?.open).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Show all" }));
  state.execution = true;
  await act(state.change);
  expect(details()?.open).toBe(true);
});

it("leads a PM with starting a request once setup is finished, and says who finishes it before", async () => {
  readyProject("pm");
  await using screen = await render(setupBoard());
  const summary = () => screen.getByText("Project setup").element().closest("summary");
  expect(summary()?.textContent?.startsWith("Ready to start a request")).toBe(true);
  expect(summary()?.textContent).toContain("11/11");
  state.execution = false;
  state.executionPinned = true;
  state.workflowVersion = null;
  await act(state.change);
  expect(summary()?.textContent).not.toContain("Ready to start a request");
  expect(summary()?.textContent).toContain("Waiting on");
  expect(summary()?.textContent).toContain("Server administrator");
  expect(summary()?.textContent).toContain("Olivia");
});

it("shows an owner's unfinished setup on a phone with the next action expanded", async () => {
  setup();
  const { innerWidth, innerHeight } = window;
  await page.viewport(390, 844);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight),
  };
  await using screen = await render(setupBoard());
  const summary = screen.getByText("Project setup").element().closest("summary")!;
  expect(summary.textContent).toContain("Next: Project folder and branch");
  expect(summary.closest("details")?.open).toBe(true);
  expect(summary.scrollWidth).toBeLessThanOrEqual(summary.clientWidth + 1);
  expect(summary.closest("details")?.hasAttribute("data-setup-required")).toBe(true);
  await userEvent.click(summary);
  expect(summary.closest("details")?.open).toBe(false);
});

const consequence =
  "Builds already verified but not yet approved will need Verify again. Approved builds are not affected.";

it("keeps a saved check editable and restores the previous command when the new tool is missing", async () => {
  setup();
  state.webBuild = "configured";
  state.savedCommand = "node build.mjs";
  state.save.mockImplementation(async (registry, env, command) => {
    state.savedCommand = command.config.buildCommand;
    state.webToolProblem = state.savedCommand === "npm run build" ? "npm" : undefined;
    state.readinessVersion = ++state.savedVersion;
    return AsyncResult.success({ binding: { ...command, updatedAtMs: state.savedVersion } });
  });
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const change = screen.getByRole("button", { name: "Change browser check settings" });
  await userEvent.click(change);
  await userEvent.selectOptions(
    screen.getByRole("combobox", { name: "Web build command" }),
    "npm run build",
  );
  await userEvent.click(screen.getByRole("button", { name: "Save settings" }));
  await act(state.change);
  expect(screen.container.querySelector("#factory-web-verifier")?.textContent).toContain(
    "couldn’t start npm",
  );
  await expect.element(change).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Restore previous command" }));
  expect(state.save).toHaveBeenLastCalledWith(
    expect.anything(),
    "env",
    expect.objectContaining({
      expectedUpdatedAtMs: 8,
      config: expect.objectContaining({ buildCommand: "node build.mjs" }),
    }),
  );
  state.browserReady = false;
  await act(state.change);
  await expect.element(change).toBeVisible();
  state.webBuild = "invalid";
  state.issue = "command";
  await act(state.change);
  await expect.element(screen.getByRole("button", { name: "Repair web preset" })).toBeVisible();
});

it("lets the owner change the web build command and output directory once the consequence is stated", async () => {
  setup();
  state.webBuild = "configured";
  state.save.mockResolvedValue(
    AsyncResult.success({
      binding: {
        projectId: "alpha",
        pluginName: "factory.verifier.web",
        enabled: true,
        updatedAtMs: 8,
      },
    }),
  );
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  expect(row?.textContent).toContain("npm run build");
  expect(row?.textContent).not.toContain(consequence);
  await userEvent.click(screen.getByRole("button", { name: "Change browser check settings" }));
  expect(row?.textContent).toContain(consequence);
  await userEvent.selectOptions(
    screen.getByRole("combobox", { name: "Web build command" }),
    "node build.mjs",
  );
  const output = screen.getByRole("textbox", { name: "Build output directory" });
  const save = screen.getByRole("button", { name: "Save settings" });
  for (const outside of ["../site", "/var/www"]) {
    await userEvent.fill(output, outside);
    expect(save.element()).toBeDisabled();
  }
  await userEvent.fill(output, "out");
  expect(state.save).not.toHaveBeenCalled();
  await userEvent.click(save);
  expect(state.save).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    pluginName: "factory.verifier.web",
    enabled: true,
    expectedUpdatedAtMs: 7,
    config: { ...savedPreset, buildCommand: "node build.mjs", buildOutputDir: "out" },
    secretBindings: { LOGIN: "PRIVATE_REF" },
  });
});

it("keeps the build command editable when this server's web verifier definition predates the output setting", async () => {
  setup();
  state.webBuild = "configured";
  state.olderWebDefinition = true;
  state.save.mockResolvedValue(
    AsyncResult.success({
      binding: {
        projectId: "alpha",
        pluginName: "factory.verifier.web",
        enabled: true,
        updatedAtMs: 8,
      },
    }),
  );
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  await userEvent.click(screen.getByRole("button", { name: "Change browser check settings" }));
  expect(row?.textContent).toContain(
    "This server’s web verifier definition is older than the build output setting, so builds use the dist folder.",
  );
  expect(row?.querySelector("input")).toBeNull();
  await userEvent.selectOptions(
    screen.getByRole("combobox", { name: "Web build command" }),
    "node build.mjs",
  );
  await userEvent.click(screen.getByRole("button", { name: "Save settings" }));
  expect(state.save).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    pluginName: "factory.verifier.web",
    enabled: true,
    expectedUpdatedAtMs: 7,
    config: { ...savedPreset, buildCommand: "node build.mjs" },
    secretBindings: { LOGIN: "PRIVATE_REF" },
  });
});

it("turns web verification off only after saying what happens to verified builds", async () => {
  setup();
  state.webBuild = "configured";
  state.save.mockResolvedValue(
    AsyncResult.success({
      binding: {
        projectId: "alpha",
        pluginName: "factory.verifier.web",
        enabled: false,
        updatedAtMs: 8,
      },
    }),
  );
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  await userEvent.click(screen.getByRole("button", { name: "Turn off the browser check" }));
  expect(row?.textContent).toContain("New builds will not be verified until it is turned back on.");
  expect(row?.textContent).toContain(consequence);
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(row?.textContent).not.toContain(consequence);
  await userEvent.click(screen.getByRole("button", { name: "Turn off the browser check" }));
  expect(state.save).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Turn off" }));
  expect(state.save).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    pluginName: "factory.verifier.web",
    enabled: false,
    expectedUpdatedAtMs: 7,
    config: savedPreset,
    secretBindings: { LOGIN: "PRIVATE_REF" },
  });
});

it("shows a PM the configured web verifier read-only with who can change it", async () => {
  setup("pm");
  state.webBuild = "configured";
  await using screen = await render(setupBoard(), { router: "/#factory-web-verifier" });
  const row = screen.container.querySelector("#factory-web-verifier");
  expect(row?.textContent).toContain("Only a project owner can change the browser check settings.");
  expect(row?.querySelectorAll("button")).toHaveLength(0);
  expect(state.listVerifier).not.toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ kind: "verifier" }) }),
  );
});

it("points someone with no owner path to `anduril pair` or, on a desktop host, the desktop app", async () => {
  setup("");
  const noOwner = (extra: Partial<ConstructorParameters<typeof FactoryRolesError>[0]> = {}) =>
    new FactoryRolesError({
      reason: "not_found",
      message: "unregistered",
      initialOwnerRequired: true,
      ...extra,
    });
  state.failure = noOwner({ initialOwnerPairable: true });
  await using screen = await render(workspace());
  expect(screen.container.textContent).toContain(
    "run anduril pair --first-owner on the computer running this server, then open the link it prints in this browser",
  );
  expect(screen.container.textContent).not.toContain("ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT");
  expect(screen.container.textContent).not.toContain("Restarting the server");
  // With an identity provider no link can claim ownership, so no command is offered.
  state.failure = noOwner({ initialOwnerSetup: "identity_provider" });
  await screen.rerender(workspace());
  expect(screen.container.textContent).toContain("signs people in with an identity provider");
  expect(screen.container.textContent).not.toContain("anduril pair");
  state.failure = noOwner({ initialOwnerSetup: "initial_owner" });
  await screen.rerender(workspace());
  expect(screen.container.textContent).toContain("restart the server so the setting takes effect");
  expect(screen.container.textContent).not.toContain("identity provider");
  // An older server says nothing about why, so the page claims no reason.
  state.failure = noOwner();
  await screen.rerender(workspace());
  expect(screen.container.textContent).toContain("If this server can't use that link");
  expect(screen.container.textContent).not.toContain("identity provider");
  state.failure = noOwner({ initialOwnerOnDesktopHost: true });
  await screen.rerender(workspace());
  expect(screen.container.textContent).toContain(
    "open this project in the Anduril desktop app on the computer running this server",
  );
  expect(screen.container.textContent).not.toContain("anduril pair");
  state.failure = noOwner({ initialOwnerOnDesktopHost: true, initialOwnerRefused: true });
  await screen.rerender(workspace());
  expect(screen.container.textContent).toContain("The server refused");
  expect(screen.container.textContent).not.toContain("anduril pair");
  state.failure = noOwner({ initialOwnerOnDesktopHost: true, initialOwnerClaim: true });
  await screen.rerender(workspace());
  await expect
    .element(screen.getByRole("button", { name: "Become the first owner of this project" }))
    .toBeVisible();
  expect(screen.container.textContent).toContain("You opened Anduril in the desktop app");
  expect(screen.container.textContent).not.toContain("anduril pair");
});

it("lets a chat session that may claim become the first owner without leaving the chat", async () => {
  setup("");
  state.claim.mockImplementation((_registry, _env, input) =>
    Promise.resolve(AsyncResult.success({ member: { ...input, roles: ["owner"] } })),
  );
  await using screen = await render(
    <FactoryAccessIssue
      environmentId={EnvironmentId.make("env")}
      chat={{ projectId: ProjectId.make("alpha"), requestId: FactoryRequestId.make("req") }}
      failure={
        new FactoryRolesError({
          reason: "not_found",
          message: "unregistered",
          initialOwnerRequired: true,
          initialOwnerClaim: true,
        })
      }
      fallback="unavailable"
    />,
  );
  const claim = screen.getByRole("button", { name: "Become the first owner of this project" });
  await expect.element(claim).toBeVisible();
  expect(screen.container.textContent).not.toContain("ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT");
  await userEvent.click(claim);
  expect(state.claim).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    actorId: "owner",
    role: "owner",
    becomeOwner: true,
  });
});

it("speaks to the project owner as the owner when they cannot submit work yet", async () => {
  setup("owner");
  state.ownerId = "alice";
  state.ownerDisplayName = "Alice";
  state.queue = "role_required";
  state.submitterId = null;
  await using screen = await render(setupBoard(), { router: "/#factory-submit-access" });
  expect(screen.container.textContent).toContain(
    "You can draft a brief. To submit it, give yourself submission access in Team → Role Policies.",
  );
  expect(screen.container.textContent).not.toContain("Ask a project owner");
  const access = screen.container.querySelector("#factory-submit-access");
  expect(access?.textContent).toContain("No one can submit work yet.");
  expect(access?.textContent).toContain("Review PM submission access");
});

it("names an expired sign-in instead of asking to reconnect", async () => {
  setup("owner");
  localConnection.connected = false;
  try {
    {
      await using screen = await render(workspace());
      await expect
        .element(screen.getByText("Reconnect this environment or choose another project."))
        .toBeVisible();
    }
    localConnection.refusedRouteIds = ["direct:local"];
    await using screen = await render(workspace());
    await expect
      .element(screen.getByText(/Your sign-in to Local expired or was revoked\./))
      .toBeVisible();
    expect(screen.container.textContent).toContain("anduril pair");
    expect(screen.container.textContent).not.toContain("Reconnect this environment");
  } finally {
    localConnection.connected = true;
    localConnection.refusedRouteIds = [];
  }
});

it("shows a provider check in progress as checking and clears it when the check lands", async () => {
  setup("owner");
  state.provider = "checking";
  await using screen = await render(setupBoard());
  await expect.poll(() => screen.container.textContent).toContain("Checking providers…");
  expect(screen.container.textContent).not.toContain("connect a provider");
  state.provider = "unsupported";
  localConnection.providers = new Map([["env", [{ instanceId: "codex" }]]]);
  for (const listener of localConnection.listeners) listener();
  await expect
    .poll(() => screen.container.textContent)
    .toContain("connect a provider that supports");
  expect(screen.container.textContent).not.toContain("Checking providers…");
  localConnection.providers = new Map([["env", []]]);
});

it("sends shared source folders only when the server's verifier accepts them", async () => {
  readyProject();
  state.mobile = { ios: "server", android: "disabled" };
  const saved = {
    schemaVersion: 1,
    presetId: "team-android",
    platform: "android",
    buildCommand: "./gradlew assembleDebug",
    packageName: "com.example.app",
    emulatorSerial: "emulator-5554",
    appLinkSchemes: [],
    apkPath: "apps/phone/android/app/build/outputs/apk/debug/app-debug.apk",
    sourcePaths: ["packages/shared"],
    accountProvider: { mode: "none" },
    login: { mode: "none" },
  };
  state.mobileBindings = [
    {
      projectId: "alpha",
      pluginName: "factory.verifier.android",
      updatedAtMs: 6,
      enabled: false,
      config: saved,
    },
  ];
  state.save.mockResolvedValue(AsyncResult.success({ binding: { enabled: true } }));
  {
    await using older = await render(setupBoard(), { router: "/#factory-android-verifier" });
    // An older server's verifier definition refuses the key, so the field stays hidden.
    await expect.element(older.getByLabelText("Package name")).toBeVisible();
    expect(older.getByLabelText("Shared source folders (optional)").query()).toBeNull();
  }
  state.mobilePlugins = [
    {
      name: "factory.verifier.android",
      kind: "verifier",
      version: "1.1.0",
      capabilities: [],
      configSchema: { type: "object", properties: { sourcePaths: { type: "array" } } },
    },
  ];
  await using screen = await render(setupBoard(), { router: "/#factory-android-verifier" });
  const folders = screen.getByLabelText("Shared source folders (optional)");
  await expect.element(folders).toHaveValue("packages/shared");
  const row = screen.container.querySelector("#factory-android-verifier");
  expect(row?.textContent).toContain("Changes under these folders also count as touching the app.");
  const save = screen.getByRole("button", { name: "Save and enable Android verification" });
  for (const bad of ["packages/shared, /etc", "packages/shared, .", "./packages/ui"]) {
    await userEvent.fill(folders, bad);
    await expect.element(save).toBeDisabled();
    expect(row?.textContent).toContain("Use folders inside the repository, without . or ..");
  }
  await userEvent.fill(folders, "packages/shared, packages/ui");
  await userEvent.click(save);
  expect(state.save).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env", {
    projectId: "alpha",
    pluginName: "factory.verifier.android",
    enabled: true,
    expectedUpdatedAtMs: 6,
    config: { ...saved, sourcePaths: ["packages/shared", "packages/ui"] },
  });
});

it("lets an administrator enter a missing server price without changing the default", async () => {
  setup();
  state.maintain = true;
  state.defaultModel = { providerFamily: "codex", model: "new-model", source: "server" };
  state.modelChoices = [{ ...state.defaultModel, label: "New", priced: false }];
  state.save.mockResolvedValueOnce(AsyncResult.success({ saved: true }));
  await using screen = await render(setupBoard(), { router: "/#factory-default-model" });
  await screen.getByText("Manage model prices for this server").click();
  const save = screen.getByRole("button", { name: "Save price" });
  await expect.element(save).toBeDisabled();
  await screen.getByLabelText("Input", { exact: true }).fill("8");
  await screen.getByLabelText("Cached input").fill("9");
  await screen.getByLabelText("Output", { exact: true }).fill("40");
  await expect.element(save).toBeDisabled();
  await screen.getByLabelText("Cached input").fill("0.00001");
  await expect.element(save).toBeDisabled();
  await screen.getByLabelText("Cached input").fill("0.4");
  await save.click();
  expect(state.save.mock.calls.at(-1)?.[2]).toEqual({
    providerFamily: "codex",
    model: "new-model",
    overrideBuiltIn: false,
    expectedUpdatedAtMs: null,
    price: { inputUsdPer1M: 8, cachedInputUsdPer1M: 0.4, outputUsdPer1M: 40 },
  });
});

it.each([true, false])(
  "shows the effective price and saved override state (override=%s)",
  async (active) => {
    setup();
    state.maintain = true;
    state.modelChoices = [
      {
        providerFamily: "codex",
        model: "new-model",
        label: "New",
        priced: true,
        builtInPrice: { inputUsdPer1M: 8, cachedInputUsdPer1M: 0.4, outputUsdPer1M: 40 },
        suppliedPrice: {
          inputUsdPer1M: 2,
          cachedInputUsdPer1M: 0.2,
          outputUsdPer1M: 6,
          updatedAtMs: 1,
          overrideBuiltIn: active,
        },
      },
    ];
    await using screen = await render(setupBoard(), { router: "/#factory-default-model" });
    await screen.getByText("Manage model prices for this server").click();
    const checkbox = screen.getByRole("checkbox", {
      name: "Replace the built-in price for all projects",
    });
    if (active) {
      await expect.element(checkbox).toBeChecked();
      await expect.element(screen.getByLabelText("Input", { exact: true })).toHaveValue(2);
      await expect.element(screen.getByRole("button", { name: "Save price" })).toBeEnabled();
      return;
    }
    await expect.element(checkbox).not.toBeChecked();
    await expect.element(screen.getByText(/Not in use/)).toBeVisible();
    await expect.element(screen.getByLabelText("Input", { exact: true })).toHaveValue(8);
    await expect.element(screen.getByLabelText("Cached input")).toHaveValue(0.4);
    await expect.element(screen.getByLabelText("Output", { exact: true })).toHaveValue(40);
    await expect.element(screen.getByRole("button", { name: "Save price" })).toBeDisabled();
  },
);

it("keeps project setup model and build controls off a read-only connection", async () => {
  setup();
  state.allowed = false;
  state.maintain = true;
  state.modelChoices = [
    { providerFamily: "codex", model: "gpt-5-codex", label: "GPT-5 Codex", priced: true },
  ];
  await using screen = await render(setupBoard(), { router: "/#factory-default-model" });
  await expect.element(screen.getByText("Project setup")).toBeVisible();
  for (const id of ["factory-default-model", "factory-execution"]) {
    const row = screen.container.querySelector("#" + id)!;
    expect.soft(row.querySelector("button,select,[role=switch]")).toBeNull();
    expect.soft(row.textContent).toContain("read-only connection");
  }
});

it("explains the missing npm lock and still lets the owner turn off an existing check", async () => {
  setup();
  const projectId = ProjectId.make("alpha");
  const props = {
    environmentId: EnvironmentId.make("env"),
    projectId,
    available: [],
    needsLock: true,
    reload: vi.fn(),
  };
  await using screen = await render(<ProjectChecks {...props} binding={undefined} />);
  expect(screen.container.textContent).toContain("committed package-lock.json");
  expect(screen.container.querySelector("button")).toBeNull();
  state.save.mockResolvedValueOnce(AsyncResult.success({}));
  await using active = await render(
    <ProjectChecks
      {...props}
      binding={{
        projectId,
        pluginName: PROJECT_CHECKS,
        enabled: true,
        config: { test: true, lint: true },
        secretBindings: {},
        updatedAtMs: 5,
      }}
    />,
  );
  await userEvent.click(active.getByRole("button", { name: "Run your tests" }));
  expect(state.save).toHaveBeenCalledWith(
    expect.anything(),
    "env",
    expect.objectContaining({ config: { test: false, lint: true }, enabled: true }),
  );
});
it("keeps the selected phone command under Required and preserves the service home", async () => {
  readyProject();
  state.maintain = true;
  state.products = { choice: "phone", phones: [], updatedAtMs: 1 };
  state.mobile.android = "server";
  state.phoneCommands = { android: "anduril up --android-checks --base-dir '/custom home'" };
  await using screen = await render(setupBoard(), { router: "/#factory-phone-verifier" });
  await userEvent.click(screen.getByText("Android settings", { exact: true }));
  const row = screen.container.querySelector("#factory-phone-verifier #factory-android-verifier");
  expect(row?.textContent).toContain(state.phoneCommands.android);
  expect(row?.textContent).not.toContain("ANDURIL_FACTORY");
  await expect
    .element(screen.getByRole("button", { name: "Copy command · Android" }))
    .toBeVisible();
  expect(screen.container.querySelector("#factory-ios-verifier")).toBeNull();
});
it("shows the source of a single value and asks which emulator to use before saving", async () => {
  readyProject();
  state.maintain = true;
  state.products = { choice: "phone", phones: [], updatedAtMs: 1 };
  state.phoneSetup = {
    commands: [{ value: "node build-android.mjs", source: "build-android.mjs" }],
    identifiers: [{ value: "com.example.shop", source: "android/app/build.gradle" }],
    devices: [
      { value: "emulator-5554", source: "adb devices" },
      { value: "emulator-5556", source: "adb devices" },
    ],
  };
  await using screen = await render(setupBoard(), { router: "/#factory-android-verifier" });
  await expect.element(screen.getByLabelText("Package name")).toHaveValue("com.example.shop");
  await expect
    .element(screen.getByLabelText("Android build command"))
    .toHaveValue("node build-android.mjs");
  await expect.element(screen.getByLabelText("Emulator serial")).toHaveValue("");
  const save = screen.getByRole("button", { name: "Save and enable Android verification" });
  await expect.element(save).toBeDisabled();
  expect(screen.container.textContent).toContain("To save, fill in Emulator serial.");
  expect(screen.container.textContent).toContain("From android/app/build.gradle");
  await userEvent.click(screen.getByRole("button", { name: /emulator-5556/ }));
  await expect.element(save).toBeEnabled();
  await userEvent.clear(screen.getByLabelText("Package name"));
  await expect.element(save).toBeDisabled();
  expect(screen.container.textContent).toContain("To save, fill in Package name.");
  expect(state.save).not.toHaveBeenCalled();
});
it("keeps Advanced open and the launch URL focused when a new phone setup becomes valid", async () => {
  readyProject();
  state.maintain = true;
  state.products = { choice: "phone", phones: [], updatedAtMs: 1 };
  state.phoneSetup = { commands: [], identifiers: [], devices: [] };
  await using screen = await render(setupBoard(), { router: "/#factory-android-verifier" });
  const summary = screen.getByText("Advanced", { exact: true });
  await expect.element(summary).toBeVisible();
  const details = summary.element().closest("details")!;
  expect(details.open).toBe(false);
  await userEvent.click(summary);
  await userEvent.fill(screen.getByLabelText("App link schemes"), "checkout");
  const url = screen.getByLabelText("Launch URL (optional)");
  await userEvent.fill(url, "checkout");
  await expect
    .element(screen.getByText("The launch URL must use one of the app link schemes."))
    .toBeVisible();
  await userEvent.fill(url, "checkout://home");
  expect(details.open).toBe(true);
  await expect.element(url).toHaveFocus();
  state.phoneSetup = undefined;
  await screen.rerender(setupBoard());
  state.phoneSetup = { commands: [], identifiers: [], devices: [] };
  await screen.rerender(setupBoard());
  expect(details.open).toBe(true);
  await expect.element(url).toHaveFocus();
});
it("keeps required sign-in credentials visible and collapses unused slots", async () => {
  readyProject();
  state.products = { choice: "phone", phones: ["android"], updatedAtMs: 1 };
  state.mobile.android = null;
  state.phoneChecks = { android: null };
  state.verifierSecrets = [
    "SIGN_IN_USERNAME",
    "SIGN_IN_PASSWORD",
    "REGISTRY_TOKEN",
    "SESSION_TOKEN",
  ].map((name) => ({
    name,
    variable: "EXAMPLE_" + name,
    pluginName: "factory.verifier.android",
    present: false,
    boundVariable: null,
  }));
  state.mobileBindings = [
    {
      projectId: "alpha",
      pluginName: "factory.verifier.android",
      enabled: true,
      updatedAtMs: 1,
      config: {
        login: {
          mode: "credentials",
          usernameSecretName: "SIGN_IN_USERNAME",
          passwordSecretName: "SIGN_IN_PASSWORD",
        },
      },
    },
  ];
  await using screen = await render(setupBoard(), { router: "/#factory-android-verifier" });
  const row = screen.container.querySelector("#factory-android-verifier")!;
  const optional = row.querySelector("details")!;
  expect(optional.open).toBe(false);
  expect(optional.textContent).toContain("REGISTRY_TOKEN");
  expect(optional.textContent).not.toContain("SIGN_IN_USERNAME");
  await expect.element(screen.getByText("SIGN_IN_USERNAME", { exact: true })).toBeVisible();
});
