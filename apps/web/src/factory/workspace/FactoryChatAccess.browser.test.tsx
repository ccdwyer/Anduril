import "../../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  type FactoryIdeationSessionView,
  FactoryIdeationError,
  FACTORY_IDEATION_WS_METHODS,
} from "@t3tools/contracts/factoryIdeation";
import { FACTORY_INTAKE_WS_METHODS } from "@t3tools/contracts/factoryIntake";
import { FactoryRolesError, FACTORY_ROLES_WS_METHODS } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { RegistryContext } from "@effect/atom-react";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dropConnection,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { PublishedStarterStatus } from "../authoring/IntakeStarter";
import { FactoryIdeationSlot } from "../ideation/FactoryIdeationSlot";
import { ChatIntake } from "../intake/ChatIntake";
import { factoryIntakeEnvironment } from "../intake/intakeRpc";
import { MobileVerifierNotice } from "../intake/MobileVerifierNotice";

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

// The shell subscription and its HTTP client outlive a test. This app must start with this chat.
it("reaches Factory sign-in from an existing chat in one action and retains the chat", async () => {
  const thread = threadWithHistory("factory-sign-in", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _access = answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
    Effect.fail(
      new FactoryRolesError({ reason: "not_found", signInRequired: true, message: "Sign in" }),
    ),
  );
  const send = window.fetch;
  using _http = vi.spyOn(window, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(url instanceof Request ? url.url : String(url), location.href).pathname;
    if (path === "/api/factory/identity")
      return Response.json({
        enabled: true,
        authenticated: false,
        actorId: null,
        expiresAtMs: null,
      });
    return send(url, init);
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const workspace = page.getByRole("link", { name: "Open Factory workspace" });
  await expect.element(workspace).toBeVisible();
  expect(workspace.element().closest('[role="status"]')?.textContent).toContain("Sign in with SSO");
  await userEvent.click(workspace);
  await expect.element(page.getByRole("button", { name: "Sign in with SSO" })).toBeVisible();
  expect(router.state.location.search).toMatchObject({
    env: ENVIRONMENT_ID,
    factoryProject: PROJECT_ID,
    section: "board",
    request: thread.id,
  });
  expect(workspace.query()).toBeNull();
});

const alice = SteeringAuthorId.make("alice");
const bob = SteeringAuthorId.make("bob");

/** Replies that wait while held. */
function gate() {
  const reply = { held: null as Promise<void> | null, waiting: 0 };
  return {
    reply,
    answer: <A,>(value: () => A) =>
      Effect.promise(async () => {
        reply.waiting++;
        await reply.held;
        reply.waiting--;
        return value();
      }),
    hold: () => {
      const held = Promise.withResolvers<void>();
      reply.held = held.promise;
      return async () => {
        reply.held = null;
        await act(() => held.resolve());
        await vi.waitFor(() => expect(reply.waiting).toBe(0));
      };
    },
  };
}

const approvedSession = (id: string): FactoryIdeationSessionView => ({
  sessionId: `ideation:${id}`,
  projectId: PROJECT_ID,
  requestId: id,
  ownerActorId: alice,
  stage: "ready_for_build",
  currentVersion: 1,
  intentRevision: 1,
  shortPathOfferedVersion: null,
  shortPathReason: null,
  shortPathSelected: false,
  yoloEnabled: false,
  yeetEnabled: false,
  yoloBuilt: false,
  yeetBuilt: false,
  yoloSensitive: [],
  ownerWaitStartedAtMs: null,
  updateWaitStartedAtMs: null,
  approvedDraftIds: [],
  frozenCriteria: [
    {
      platform: "web",
      criterionId: "greeting",
      title: "Welcome banner",
      setup: "",
      steps: [],
      expectedObservations: ["Welcome back"],
    },
  ],
  frozenCriteriaSha256: "a".repeat(64),
  createdAtMs: 0,
  updatedAtMs: 0,
  questions: [],
  versions: [],
  engineerNotes: [],
  annotations: [],
});

/** An open "New work item" form, filled from the brief Alice approved. Drafts outlive a test. */
async function approvedForm(chat: string) {
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const person = { id: alice, access: "allowed" as "allowed" | "role_required" | null };
  const { reply, answer, hold } = gate();
  stack.use(installFakeEnvironment([]));
  stack.use(
    answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
      answer(() => ({
        principal: {
          actorId: person.id,
          displayName: person.id,
          rolesByProject: { [PROJECT_ID]: ["pm"] },
          globalOperator: false,
        },
      })),
    ),
  );
  stack.use(
    answerRpc(FACTORY_ROLES_WS_METHODS.listProjectMembers, () =>
      answer(() => ({
        members: [],
        submission: { actorId: person.id, projectId: PROJECT_ID, access: person.access },
      })).pipe(
        Effect.filterOrFail(
          () => person.access !== null,
          () => new FactoryRolesError({ reason: "store", message: "Roles are unavailable" }),
        ),
      ),
    ),
  );
  stack.use(
    answerRpc(FACTORY_IDEATION_WS_METHODS.getSession, (input: { readonly requestId: string }) =>
      answer(() => ({ session: approvedSession(input.requestId) })),
    ),
  );
  const chatForm = (id: string) => (
    <RegistryContext value={registry}>
      <ChatIntake
        environmentId={ENVIRONMENT_ID}
        projectId={PROJECT_ID}
        requestId={FactoryRequestId.make(id)}
        defaultOpen
      />
    </RegistryContext>
  );
  const screen = stack.use(await render(chatForm(chat)));
  await screen.getByRole("button", { name: "Use approved brief" }).click();
  const title = screen.getByRole("textbox", { name: "Title" });
  await title.fill("Greet people");
  const field = title.element();
  expect(document.activeElement).toBe(field);
  const resources = stack.move();
  return {
    screen,
    person,
    field,
    title,
    reply,
    hold,
    show: (id: string) => screen.rerender(chatForm(id)),
    /** Repeats both checks as their timers do, and holds the replies until released. */
    recheck: async () => {
      const release = hold();
      await act(() => {
        registry.refresh(
          factoryRolesEnvironment.whoami({ environmentId: ENVIRONMENT_ID, input: {} }),
        );
        registry.refresh(
          factoryRolesEnvironment.listProjectMembers({
            environmentId: ENVIRONMENT_ID,
            input: { projectId: PROJECT_ID, submissionFor: alice },
          }),
        );
      });
      await vi.waitFor(() => expect(reply.waiting).toBe(2));
      return release;
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

it("keeps the field a member is typing in while their access is checked again", async () => {
  await using form = await approvedForm("recheck");
  const release = await form.recheck();
  expect(document.activeElement).toBe(form.field);
  await userEvent.keyboard(" by name");
  await release();
  expect(document.activeElement).toBe(form.field);
  expect(form.title.element()).toHaveProperty("value", "Greet people by name");
});

it.for([
  { end: "says no", access: "role_required", shown: "Ask a project owner for permission" },
  { end: "fails", access: null, shown: "Permission check unavailable" },
] as const)(
  "removes the form when a repeated access check $end",
  async ({ end, access, shown }) => {
    await using form = await approvedForm(end);
    const release = await form.recheck();
    form.person.access = access;
    await release();
    await vi.waitFor(() => expect(form.title.query()).toBeNull());
    expect(form.screen.container.textContent).toContain(shown);
  },
);

it.for([
  {
    name: "Open project setup",
    ask: { readinessFor: alice },
    status: (
      <PublishedStarterStatus
        environmentId={ENVIRONMENT_ID}
        projectId={PROJECT_ID}
        actorId={alice}
        version={1}
        onReload={() => {}}
      >
        Active version
      </PublishedStarterStatus>
    ),
  },
  {
    name: "Refresh",
    ask: { submissionFor: alice },
    status: (
      <MobileVerifierNotice
        environmentId={ENVIRONMENT_ID}
        projectId={PROJECT_ID}
        platform="ios"
        actorId={alice}
      />
    ),
  },
])(
  "keeps focus on “$name” while project access is checked again",
  async ({ name, ask, status }) => {
    using _environment = installFakeEnvironment([]);
    using stack = new DisposableStack();
    const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
    const held = Promise.withResolvers<void>();
    let checks = 0;
    using _members = answerRpc(FACTORY_ROLES_WS_METHODS.listProjectMembers, () =>
      Effect.promise(async () => {
        if (++checks > 1) await held.promise;
        const person = { actorId: alice, projectId: PROJECT_ID };
        return {
          members: [],
          submission: { ...person, access: "allowed" },
          mobileVerifiers: { ios: "missing", android: null },
          readiness: { ...person, workflowVersion: 1, execution: true },
        };
      }),
    );
    await using screen = await render(<RegistryContext value={registry}>{status}</RegistryContext>);
    const control = screen.getByText(name, { exact: true });
    await expect.element(control).toBeVisible();
    const element = control.element();
    if (!(element instanceof HTMLElement)) throw new Error("Not focusable");
    element.focus();
    await act(() =>
      registry.refresh(
        factoryRolesEnvironment.listProjectMembers({
          environmentId: ENVIRONMENT_ID,
          input: { projectId: PROJECT_ID, ...ask },
        }),
      ),
    );
    await vi.waitFor(() => expect(checks).toBe(2));
    expect(document.activeElement).toBe(element);
    held.resolve();
  },
);

it("waits for the running checks before it shows another chat's brief", async () => {
  await using form = await approvedForm("first");
  const brief = form.screen.getByRole("button", { name: "Use approved brief" });
  await form.show("second");
  await expect.element(brief).toBeVisible();
  await form.show("first");
  const release = await form.recheck();
  await form.show("second");
  expect(brief.query()).toBeNull();
  await release();
  await expect.element(brief).toBeVisible();
});

it("never shows one member's form while a new connection checks who is signed in", async () => {
  await using form = await approvedForm("reconnect");
  const release = form.hold();
  form.person.id = bob;
  dropConnection(new ConnectionTransientError({ reason: "transport", detail: "Dropped" }));
  await vi.waitFor(() => expect(form.reply.waiting).toBeGreaterThan(0));
  expect(form.title.query()).toBeNull();
  await release();
  await vi.waitFor(() =>
    expect(form.screen.container.textContent).toContain("Only the person who started this brief"),
  );
  expect(form.title.query()).toBeNull();
});

/** A new request with a brief typed, focused on "Continue to questions". */
async function typedBrief(chat: string) {
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const { reply, answer, hold } = gate();
  const permission = { access: "allowed" as "allowed" | "role_required" | null };
  const start = vi.fn(() =>
    answer(() => null).pipe(
      Effect.andThen(
        Effect.fail(new FactoryIdeationError({ reason: "store", message: "Not saved" })),
      ),
    ),
  );
  stack.use(installFakeEnvironment([]));
  stack.use(
    answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
      Effect.succeed({
        principal: {
          actorId: alice,
          displayName: alice,
          rolesByProject: { [PROJECT_ID]: ["pm"] },
          globalOperator: false,
        },
      }),
    ),
  );
  stack.use(
    answerRpc(FACTORY_ROLES_WS_METHODS.listProjectMembers, () =>
      answer(() => ({
        members: [],
        submission: { actorId: alice, projectId: PROJECT_ID, access: "allowed" },
        requestAccess: { steer: permission.access, approve: permission.access },
      })).pipe(
        Effect.filterOrFail(
          () => permission.access !== null,
          () => new FactoryRolesError({ reason: "store", message: "Roles are unavailable" }),
        ),
      ),
    ),
  );
  stack.use(
    answerRpc(FACTORY_IDEATION_WS_METHODS.getSession, () =>
      Effect.fail(new FactoryIdeationError({ reason: "not_found", message: "No request" })),
    ),
  );
  stack.use(answerRpc(FACTORY_IDEATION_WS_METHODS.startSession, start));
  const screen = stack.use(
    await render(
      <RegistryContext value={registry}>
        <FactoryIdeationSlot
          environmentId={ENVIRONMENT_ID}
          projectId={PROJECT_ID}
          requestId={FactoryRequestId.make(chat)}
          defaultOpen
        />
      </RegistryContext>,
    ),
  );
  await screen.getByTestId("factory-ideation-brief").fill("Greet returning customers");
  const button = screen.getByTestId("factory-ideation-start-btn");
  await expect.element(button).toBeEnabled();
  const element = button.element();
  if (!(element instanceof HTMLElement)) throw new Error("Not focusable");
  element.focus();
  const resources = stack.move();
  return {
    button,
    element,
    permission,
    start,
    reply,
    hold,
    recheck: async () => {
      const release = hold();
      await act(() =>
        registry.refresh(
          factoryRolesEnvironment.listProjectMembers({
            environmentId: ENVIRONMENT_ID,
            input: { projectId: PROJECT_ID, submissionFor: alice },
          }),
        ),
      );
      await vi.waitFor(() => expect(reply.waiting).toBe(1));
      return release;
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

it("keeps “Continue to questions” focused and enabled while access is checked again", async () => {
  await using brief = await typedBrief("continue");
  const release = await brief.recheck();
  expect(brief.element).toBeEnabled();
  expect(document.activeElement).toBe(brief.element);
  await release();
  expect(document.activeElement).toBe(brief.element);
});

it.for([
  { end: "says no", access: "role_required" },
  { end: "fails", access: null },
] as const)(
  "disables “Continue to questions” when a repeated access check $end",
  async ({ end, access }) => {
    await using brief = await typedBrief(`continue ${end}`);
    const release = await brief.recheck();
    brief.permission.access = access;
    await release();
    await expect.element(brief.button).toBeDisabled();
  },
);

it("disables “Continue to questions” until a new connection has checked access", async () => {
  await using brief = await typedBrief("continue reconnect");
  const release = brief.hold();
  dropConnection(new ConnectionTransientError({ reason: "transport", detail: "Dropped" }));
  await vi.waitFor(() => expect(brief.reply.waiting).toBeGreaterThan(0));
  await expect.element(brief.button).toBeDisabled();
  await release();
  await expect.element(brief.button).toBeEnabled();
});

it("sends one request for repeated presses and keeps focus while it is sent", async () => {
  await using brief = await typedBrief("continue twice");
  const release = brief.hold();
  await userEvent.keyboard("{Enter}{Enter} ");
  expect(document.activeElement).toBe(brief.element);
  expect(brief.element.getAttribute("aria-disabled")).toBe("true");
  await release();
  await vi.waitFor(() => expect(brief.element.getAttribute("aria-disabled")).toBeNull());
  expect(brief.start).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(brief.element);
});

it("keeps the receipt's “Refresh” focused through reloads, and reloads once per press", async () => {
  using _environment = installFakeEnvironment([]);
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const { reply, answer, hold } = gate();
  const requestId = FactoryRequestId.make("receipt");
  using _whoami = answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
    Effect.succeed({
      principal: {
        actorId: alice,
        displayName: alice,
        rolesByProject: { [PROJECT_ID]: ["pm"] },
        globalOperator: false,
      },
    }),
  );
  using _members = answerRpc(FACTORY_ROLES_WS_METHODS.listProjectMembers, () =>
    Effect.succeed({
      members: [],
      submission: { actorId: alice, projectId: PROJECT_ID, access: "allowed" },
    }),
  );
  using _session = answerRpc(FACTORY_IDEATION_WS_METHODS.getSession, () =>
    Effect.succeed({ session: approvedSession(requestId) }),
  );
  const reads = vi.fn(() => answer(() => ({ workItems: [], operations: [] })));
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, reads);
  await using screen = await render(
    <RegistryContext value={registry}>
      <ChatIntake
        environmentId={ENVIRONMENT_ID}
        projectId={PROJECT_ID}
        requestId={requestId}
        quick={{
          sessionId: `ideation:${requestId}`,
          revision: 1,
          hash: "a".repeat(64),
          queuedWorkItemId: "wi:one",
        }}
      />
    </RegistryContext>,
  );
  const button = screen.getByTestId("refresh-approved-work");
  await expect.element(button).toBeEnabled();
  const element = button.element();
  if (!(element instanceof HTMLElement)) throw new Error("Not focusable");
  element.focus();
  const settled = reads.mock.calls.length;

  const reloaded = hold();
  await act(() =>
    registry.refresh(
      factoryIntakeEnvironment.listWorkItems({
        environmentId: ENVIRONMENT_ID,
        input: { projectId: PROJECT_ID, requestId, includeOperations: true, controlsFor: alice },
      }),
    ),
  );
  await vi.waitFor(() => expect(reply.waiting).toBe(1));
  expect(element).toBeEnabled();
  expect(element.getAttribute("aria-disabled")).toBeNull();
  expect(document.activeElement).toBe(element);
  await reloaded();

  const pressed = hold();
  await userEvent.keyboard("{Enter}{Enter} ");
  await vi.waitFor(() => expect(reply.waiting).toBe(1));
  expect(element.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(element);
  await pressed();
  await vi.waitFor(() => expect(element.getAttribute("aria-disabled")).toBeNull());
  expect(reads).toHaveBeenCalledTimes(settled + 2);
  expect(document.activeElement).toBe(element);
});
