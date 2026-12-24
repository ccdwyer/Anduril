import "../../index.css";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FactoryAuthoringSaveDraftInput } from "@t3tools/contracts/factoryAuthoring";
import { RegistryContext } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { it, vi, expect, onTestFinished } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { FactoryDPanels } from "./FactoryDPanels";
import { factoryAuthoringEnvironment } from "./authoringRpc";
import { parseSetupProposals } from "./setupProposals";

const writable = Atom.make(true);
vi.spyOn(factoryAuthoringEnvironment.publishDraft, "permissionAtom").mockReturnValue(writable);

const state = vi.hoisted(() => ({
  actor: "alice",
  identityError: false,
  lookupError: false,
  settings: undefined as "providers" | "member" | undefined,
  retryLookup: vi.fn(),
  cachedReader: null as ((atom: unknown) => unknown) | null,
  retryIdentity: vi.fn(),
  messages: [] as { role: "assistant" | "user"; text: string }[],
  refresh: vi.fn(),
  start: vi.fn(),
  send: vi.fn(),
  validate: vi.fn(),
  save: vi.fn(),
  publish: vi.fn(),
}));
vi.mock(import("./useSetupChat"), () => ({
  useSetupChat: (_env, _project, id) => ({
    agentLabel: "Project agent",
    messages: id
      ? state.messages.map((m, i) => ({ ...m, id: String(i), messageId: "msg-" + i }))
      : [],
    currentReplyId: String(state.messages.length - 1),
    busy: false,
    canSend: !state.lookupError && !state.settings,
    canOpen: !!id,
    error: state.lookupError
      ? "Could not verify your setup agent."
      : state.settings === "providers"
        ? "The project agent is unavailable. Check provider settings."
        : state.settings === "member"
          ? "Your selected model is unavailable. Update My setup agent and usage."
          : null,
    settings: state.settings,
    retryLookup: state.lookupError ? state.retryLookup : undefined,
    refresh: state.refresh,
    start: state.start,
    send: state.send,
  }),
}));
vi.mock(import("./authoringRpc"), async (original) => ({
  ...(await original()),
  validateWorkflowDefinition: state.validate,
  saveWorkflowDraft: state.save,
  publishWorkflowDraft: state.publish,
}));
vi.mock(import("../fleet/fleetRpc"), async (original) => ({
  ...(await original()),
  factoryRolesEnvironment: {
    whoami: () => "actor-query",
    listProjectMembers: () => "readiness-query",
  } as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => ({
    data:
      atom === "actor-query"
        ? state.identityError
          ? null
          : { principal: { actorId: state.actor } }
        : atom
          ? (state.cachedReader?.(atom) ?? null)
          : null,
    isPending: false,
    error: atom === "actor-query" && state.identityError ? "Offline" : null,
    refresh: atom === "actor-query" ? state.retryIdentity : vi.fn(),
  })) as never,
}));
const projectId = ProjectId.make("shop");
const environmentId = EnvironmentId.make("local-setup");
const build = {
  id: "checkout",
  evidence: ["package.json", "apps/checkout/tests.ts"],
  name: "Checkout changes",
  rationale: "The checkout package has a dedicated browser suite.",
  steps: [
    {
      role: "builder",
      label: "Implement and test",
      prompt: "Run pnpm test:checkout against the approved change.",
    },
    { role: "reviewer", label: "Inspect regressions", prompt: "Check the failed payment path." },
  ],
};
const review = {
  id: "audit",
  name: "Accessibility audit",
  rationale: "The UI package contains shared controls.",
  steps: [{ role: "reviewer", label: "Check focus", prompt: "Check keyboard focus." }],
};
const block = (items: unknown[]) => "\n```factory-workflows\n" + JSON.stringify(items) + "\n```";
it("binds proposals to the current repository and keeps the correct owner decision", () => {
  const proposals = parseSetupProposals(projectId, block([build, review]));
  expect(proposals[0]?.definition).toMatchObject({
    projectId,
    entryNodeId: "build",
    pinnedTemplates: { builder: 1 },
    edges: [
      { fromNodeId: "build", toNodeId: "reviewer-2" },
      { fromNodeId: "reviewer-2", toNodeId: "review" },
    ],
  });
  expect(proposals[0]?.definition.nodes.at(-1)).toMatchObject({
    approvalGate: { requiredRole: "owner", gateId: "release" },
  });
  expect(proposals[1]?.definition.nodes.at(-1)).toMatchObject({
    approvalGate: { requiredRole: "owner", gateId: "findings" },
  });
  for (const items of [
    [build, build],
    [build, { ...review, evidence: ["../outside"] }],
    [{ ...review, evidence: ["https://example.org"] }],
    [{ ...review, name: "Safe\u202ereview" }],
    [{ ...review, steps: [{ ...review.steps[0], label: "   " }] }],
    [{ ...build, projectId: "elsewhere" }],
    [{ ...review, steps: [] }],
    [{ ...build, steps: [...build.steps, ...build.steps] }],
    [{ ...review, steps: [{ ...review.steps[0], role: "trusted_action" }] }],
  ]) {
    expect(() => parseSetupProposals(projectId, block(items))).toThrow();
  }
  for (const text of [
    block([build]) + block([review]),
    block([build]) + "\nWithdrawn",
    block([review]).slice(0, -3),
  ]) {
    expect(() => parseSetupProposals(projectId, text)).toThrow();
  }
  expect(parseSetupProposals(projectId, "What should be reviewed?")).toEqual([]);
});
it("explains setup costs in the selected language before sending an optional goal", async () => {
  state.start.mockClear();
  await using screen = await render(
    <div style={{ width: 284 }}>
      <FactoryDPanels
        environmentId={environmentId}
        projectId={projectId}
        actorRoles={["owner"]}
        defaultOpen
      />
    </div>,
    { locale: "es" },
  );
  await screen.getByRole("button", { name: "Personalizar el flujo de trabajo" }).click();
  expect(screen.getByTestId("factory-d-toggle-canvas").element().textContent).toBe(
    "Ocultar lienzo del flujo de trabajo",
  );
  expect(screen.getByTestId("workflow-library-new").element().textContent).toBe(
    "Nuevo flujo de trabajo",
  );
  const design = screen.getByRole("button", { name: "Diseñar con un agente" });
  expect(design.query()).not.toBeNull();
  await design.click();
  expect(screen.container.textContent).toContain("Cada respuesta puede generar cargos");
  expect(screen.container.textContent).toContain("No incluyas secretos");
  const suggestion = screen.getByRole("button", { name: /Revisa los cambios/ });
  await suggestion.click();
  expect(screen.getByRole("textbox", { name: "Mensaje para el agente" }).element()).toHaveValue(
    suggestion.element().textContent,
  );
  const start = screen.getByRole("button", { name: "Iniciar conversación" }).element();
  const clear = screen.getByRole("button", { name: "Borrar", exact: true });
  const form = start.closest("form")!.getBoundingClientRect();
  expect(clear.element().getBoundingClientRect().left).toBeGreaterThanOrEqual(form.left);
  expect(start.getBoundingClientRect().right).toBeLessThanOrEqual(form.right);
  expect(start).toBeEnabled();
  expect(state.start).not.toHaveBeenCalled();
  await clear.click();
});

it("shows the setup conversation, proposal and template picker in German", async () => {
  const env = EnvironmentId.make("german-setup");
  const key = JSON.stringify(["factory-workflow-setup", env, projectId, state.actor]);
  window.sessionStorage.setItem(key, "factory-setup-german");
  onTestFinished(() => {
    state.messages = [];
  });
  state.messages = [
    { role: "user", text: "Inspect checkout." },
    { role: "assistant", text: "Which checks?" },
    { role: "user", text: "Payment failures." },
    { role: "assistant", text: block([build]) },
  ];
  await using screen = await render(
    <FactoryDPanels environmentId={env} projectId={projectId} actorRoles={["owner"]} defaultOpen />,
    { locale: "de" },
  );
  await userEvent.click(screen.getByRole("button", { name: "Workflow anpassen" }));
  await userEvent.click(screen.getByRole("button", { name: "Mit einem Agenten entwerfen" }));
  await expect.element(screen.getByRole("button", { name: "Antwort senden" })).toBeVisible();
  const setup = screen.container.textContent;
  for (const german of [
    "Chat öffnen",
    "Neues Gespräch",
    "Nachweise anfordern",
    "Anforderungen klären",
    "Enthält Codeänderungen",
    "Nachweise aus dem Repository",
    "Inhaber",
  ])
    expect(setup).toContain(german);
  for (const english of [
    "Open chat",
    "New conversation",
    "Ask for evidence",
    "Repository evidence",
  ])
    expect(setup).not.toContain(english);

  await userEvent.click(screen.getByRole("button", { name: "Zurück zum Designer" }));
  await userEvent.click(screen.getByTestId("workflow-library-new"));
  const library = screen.getByTestId("workflow-library").element().textContent;
  for (const german of ["Mit einer Vorlage beginnen", "Planen und bauen", "Workflow-Name"])
    expect(library).toContain(german);
  for (const english of ["Start from a template", "Plan and build", "Workflow name", "Owner"])
    expect(library).not.toContain(english);
});

function setupPanels() {
  const registry = AtomRegistry.make();
  const panels = () => (
    <RegistryContext value={registry}>
      <FactoryDPanels
        environmentId={environmentId}
        projectId={projectId}
        actorRoles={["owner"]}
        defaultOpen
      />
    </RegistryContext>
  );
  return { panels, setWritable: (value: boolean) => act(() => registry.set(writable, value)) };
}

it("retries setup agent lookup without discarding a typed goal or starting a turn", async () => {
  const { panels, setWritable } = setupPanels();
  state.lookupError = true;
  try {
    await using screen = await render(panels());
    await screen.getByRole("button", { name: "Customize workflow" }).click();
    await screen.getByRole("button", { name: "Design with agent" }).click();
    const field = screen.getByRole("textbox", { name: "Message your agent" });
    const start = screen.getByRole("button", { name: "Start conversation" });
    await field.fill("Check the test suite and require approval.");
    expect(start.element()).toBeDisabled();
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry.query()).not.toBeNull();
    await retry.click();
    expect(state.retryLookup).toHaveBeenCalledOnce();
    state.lookupError = false;
    state.settings = "providers";
    await screen.rerender(panels());
    const providers = screen.getByRole("link", { name: "Enable a provider in Settings" });
    expect(providers.element().getAttribute("href")).toContain(
      "/settings/providers?environmentId=local-setup",
    );
    expect(providers.element()).toHaveAttribute("target", "_blank");
    expect(start.element()).toBeDisabled();
    state.settings = "member";
    await screen.rerender(panels());
    expect(providers.query()).toBeNull();
    const member = screen.getByText("My setup agent and usage", { exact: true });
    expect(member.query()).not.toBeNull();
    expect(start.element()).toBeDisabled();
    await setWritable(false);
    expect(member.query()).toBeNull();
    await setWritable(true);
    state.settings = undefined;
    await screen.rerender(panels());
    expect(member.query()).toBeNull();
    expect(field.element()).toHaveValue("Check the test suite and require approval.");
    expect(start.element()).toBeEnabled();
    expect(state.start).not.toHaveBeenCalled();
  } finally {
    state.lookupError = false;
    state.settings = undefined;
  }
});

it("discusses repository rules, recovers from malformed suggestions and saves selected drafts separately", async () => {
  await page.viewport(1240, 820);
  state.start.mockImplementation(async (text: string) => {
    state.messages.push(
      { role: "user", text },
      {
        role: "assistant",
        text: "I found test:checkout in package.json and shared controls under packages/ui. Should a reviewer check payment failures before owner approval?",
      },
    );
    return { threadId: ThreadId.make("discovery"), messageId: "msg-0" };
  });
  state.send.mockImplementation(async (text: string) => {
    const messageId = "msg-" + state.messages.length;
    state.messages.push(
      { role: "user", text },
      {
        role: "assistant",
        text:
          state.messages.length === 2
            ? block([])
            : "I suggest separating checkout delivery from accessibility reviews. Both finish with an owner decision." +
              block([build, review]),
      },
    );
    if (state.messages.length === 6)
      state.messages.push({ role: "assistant", text: "Correction: wait for a revised set." });
    return { threadId: ThreadId.make("discovery"), messageId };
  });
  state.validate.mockResolvedValue(AsyncResult.success({ result: { valid: true, issues: [] } }));
  state.save.mockImplementation(
    async (_r: unknown, _e: unknown, x: FactoryAuthoringSaveDraftInput) =>
      AsyncResult.success({
        draft: {
          projectId,
          draftId: x.draftId,
          updatedBy: state.actor,
          definition: x.definition,
          workflowId: x.definition.workflowId,
          draftRevision: 1,
          baseVersion: 0,
        },
      }),
  );
  const { panels, setWritable } = setupPanels();
  await using screen = await render(panels());
  const click = (name: string) =>
    userEvent.click(screen.getByRole("button", { name, exact: true }));
  await click("Customize workflow");
  await click("Design with agent");
  expect(state.start).not.toHaveBeenCalled();
  const field = screen.getByRole("textbox", { name: "Message your agent" });
  const requirements = "Build and review each change. ".repeat(270) + "Keep owner approval.";
  await userEvent.fill(field, requirements);
  expect(field.element()).toHaveValue(requirements);
  expect(field.element()).toHaveAttribute("aria-invalid", "true");
  const limit = screen.getByRole("alert").element();
  expect(limit.textContent).toContain("characters or fewer");
  expect(limit.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    field.element().getBoundingClientRect().top,
  );
  expect(screen.getByRole("button", { name: "Start conversation" }).element()).toBeDisabled();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(state.start).not.toHaveBeenCalled();
  await userEvent.fill(field, "Automate checkout changes and accessibility reviews.");
  await setWritable(false);
  expect(screen.getByRole("button", { name: "Start conversation" }).element()).toBeDisabled();
  expect(state.start).not.toHaveBeenCalled();
  await setWritable(true);
  expect(field.element()).toHaveValue("Automate checkout changes and accessibility reviews.");
  await click("Start conversation");
  expect(state.start).toHaveBeenCalledWith(
    expect.stringContaining("Inspect the repository read-only"),
  );
  await expect.element(screen.getByText(/I found test:checkout/)).toBeVisible();
  await userEvent.fill(field, "Yes, and keep the accessibility review separate.");
  await click("Send reply");
  expect(screen.getByRole("alert").element().textContent).toContain("could not be read");
  await click("Prepare repair request");
  expect(state.send).toHaveBeenCalledTimes(1);
  await expect.element(field).toHaveFocus();
  expect((field.element() as HTMLTextAreaElement).value).toContain("factory-workflows");
  await click("Send reply");
  await expect.element(screen.getByText(/Earlier suggestions are out of date/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Create draft" }).query()).toBeNull();
  await click("Prepare repair request");
  await click("Send reply");
  await expect.element(screen.getByText("Checkout changes")).toBeVisible();
  await expect.element(screen.getByText("apps/checkout/tests.ts")).toBeVisible();
  await expect.element(screen.getByText(/No files cited/)).toBeVisible();
  await click("Ask for evidence");
  await expect.element(screen.getByRole("button", { name: "Create intake draft" })).toBeDisabled();
  await click("Clear");
  expect(state.save).not.toHaveBeenCalled();
  // The project intake route is reserved, and only a code-producing workflow can fill it.
  const intake = screen.getByRole("button", { name: "Create intake draft" });
  expect(intake.all()).toHaveLength(1);
  await setWritable(false);
  expect(intake.element()).toBeDisabled();
  expect(state.save).not.toHaveBeenCalled();
  await setWritable(true);
  await userEvent.click(intake);
  await expect
    .element(screen.getByTestId("publish-bar-workflow-id"))
    .toHaveTextContent("factory.intake.triage");
  expect(state.validate.mock.calls[0]?.[2].definition).toEqual(
    state.save.mock.calls[0]?.[2].definition,
  );
  expect(state.save.mock.calls[0]?.[2]).toMatchObject({
    projectId,
    expectedBaseVersion: 0,
    expectedDraftRevision: 0,
    definition: {
      projectId,
      workflowId: "factory.intake.triage",
      entryNodeId: "build",
      nodes: [
        { role: "builder", extensions: { prompt: build.steps[0]!.prompt } },
        { role: "reviewer" },
        { nodeId: "review", approvalGate: { gateId: "release", requiredRole: "owner" } },
      ],
    },
  });
  // Saving switches to the canvas. Clearing tab storage must not discard the active conversation.
  window.sessionStorage.removeItem(
    JSON.stringify(["factory-workflow-setup", environmentId, projectId, state.actor]),
  );
  await click("Design with agent");
  expect(screen.getByRole("log").query()).not.toBeNull();
  expect(intake.query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Create draft" }).first());
  await expect.element(screen.getByTestId("publish-bar-workflow-id")).toHaveTextContent("checkout");
  await click("Design with agent");
  await expect.element(screen.getByText(/already in the library/)).toBeVisible();
  await click("Request new ID for checkout");
  expect((field.element() as HTMLTextAreaElement).value).toContain("checkout");
  expect(state.send).toHaveBeenCalledTimes(3);
  await click("Clear");
  await click("Create draft");
  await expect.element(screen.getByTestId("publish-bar-workflow-id")).toHaveTextContent("audit");
  expect(state.save).toHaveBeenCalledTimes(3);
  expect(state.publish).not.toHaveBeenCalled();
  await click("Design with agent");
  await click("New conversation");
  expect(state.start).toHaveBeenCalledTimes(1);
  await expect.element(screen.getByText("Start conversation")).toBeVisible();
});

it("keeps superseded suggestions unavailable across remounts until the new reply arrives", async () => {
  const env = EnvironmentId.make("delayed-setup");
  const key = JSON.stringify(["factory-workflow-setup", env, projectId, state.actor]);
  window.sessionStorage.setItem(key, "factory-setup-delayed");
  state.messages = [
    { role: "user", text: "Inspect checkout." },
    { role: "assistant", text: "Which checks?" },
    { role: "user", text: "Payment failures." },
    { role: "assistant", text: block([build]) },
  ];
  state.send.mockResolvedValueOnce({
    threadId: ThreadId.make("factory-setup-delayed"),
    messageId: "msg-6",
  });
  const panels = (
    <FactoryDPanels environmentId={env} projectId={projectId} actorRoles={["owner"]} defaultOpen />
  );
  await using screen = await render(panels);
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  const open = () => userEvent.click(screen.getByRole("button", { name: "Design with agent" }));
  const create = screen.getByRole("button", { name: "Create draft", exact: true });
  await open();
  await expect.element(create).toBeEnabled();
  await userEvent.fill(
    screen.getByRole("textbox", { name: "Message your agent" }),
    "Audit instead.",
  );
  await userEvent.click(screen.getByRole("button", { name: "Send reply" }));
  await expect.element(screen.getByRole("textbox", { name: "Message your agent" })).toHaveValue("");
  expect(create.query()).toBeNull();

  await screen.rerender(null);
  await screen.rerender(panels);
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await open();
  await expect.element(screen.getByRole("log")).toBeVisible();
  expect(create.query()).toBeNull();

  const reply = screen.getByRole("textbox", { name: "Message your agent" });
  const sendReply = screen.getByRole("button", { name: "Send reply" });
  await userEvent.fill(reply, "One more change");
  expect(sendReply.element().hasAttribute("disabled")).toBe(true);
  const count = state.send.mock.calls.length;
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(state.send).toHaveBeenCalledTimes(count);
  await expect.element(reply).toHaveValue("One more change");
  state.messages.push(
    { role: "user", text: "Another device's request" },
    { role: "assistant", text: block([build]) },
  );
  await screen.rerender(
    <FactoryDPanels environmentId={env} projectId={projectId} actorRoles={["owner"]} defaultOpen />,
  );
  expect(sendReply.element().hasAttribute("disabled")).toBe(true);
  expect(create.query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));
  expect(state.refresh).toHaveBeenCalledOnce();
  expect(state.send).toHaveBeenCalledTimes(count);
  await expect.element(reply).toHaveValue("One more change");
  state.messages.push(
    { role: "user", text: "Audit instead." },
    { role: "assistant", text: block([review]) },
  );
  await screen.rerender(
    <FactoryDPanels environmentId={env} projectId={projectId} actorRoles={["owner"]} defaultOpen />,
  );
  await expect.element(sendReply).toBeEnabled();
  await expect.element(reply).toHaveValue("One more change");
  // After confirmation the next snapshot may no longer contain the old message.
  state.messages = [
    { role: "user", text: "Newest goals" },
    { role: "assistant", text: "What should I review?" },
    { role: "user", text: "Accessibility" },
    { role: "assistant", text: block([review]) },
  ];
  await userEvent.click(screen.getByRole("button", { name: "Clear", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "Back to designer" }));
  await open();
  await expect.element(screen.getByText("Accessibility audit")).toBeVisible();
  await expect.element(create).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "New conversation" }));
});

it("does not restore another member’s setup conversation in the same tab", async () => {
  const env = EnvironmentId.make("member-switch");
  const key = JSON.stringify(["factory-workflow-setup", env, projectId, "alice"]);
  window.sessionStorage.setItem(key, "factory-setup-alice");
  state.messages = [{ role: "user", text: "Alice's brief" }];
  const panels = () => (
    <FactoryDPanels environmentId={env} projectId={projectId} actorRoles={["owner"]} defaultOpen />
  );
  try {
    await using screen = await render(panels());
    await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    const open = () => userEvent.click(screen.getByRole("button", { name: "Design with agent" }));
    await open();
    await expect.element(screen.getByText("Alice's brief")).toBeVisible();
    state.actor = "bob";
    await screen.rerender(panels());
    await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    await open();
    expect(screen.getByText("Alice's brief").query()).toBeNull();
    await expect.element(screen.getByText("Start conversation")).toBeVisible();
  } finally {
    state.actor = "alice";
    window.sessionStorage.removeItem(key);
  }
});

it("keeps edits private and restores them after a failed identity lookup", async () => {
  const env = EnvironmentId.make("identity-retry");
  const panels = () => (
    <FactoryDPanels environmentId={env} projectId={projectId} actorRoles={["owner"]} defaultOpen />
  );
  try {
    await using screen = await render(panels());
    await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    const field = screen.getByTestId("inspector-label-input");
    await userEvent.fill(field, "Alice's unsaved edit");
    state.identityError = true;
    await screen.rerender(panels());
    await expect.element(field).not.toBeVisible();
    expect(screen.getByRole("alert").element().textContent).toContain(
      "Could not verify workflow permissions.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    state.identityError = false;
    await screen.rerender(panels());
    await expect.element(field).toHaveValue("Alice's unsaved edit");
    expect(state.retryIdentity).toHaveBeenCalledOnce();
    state.actor = "bob";
    await screen.rerender(panels());
    await expect.element(field).not.toHaveValue("Alice's unsaved edit");
  } finally {
    state.actor = "alice";
    state.identityError = false;
  }
});

it("drops cached editor permissions when a second member opens the same project", async () => {
  const env = EnvironmentId.make("member-cache");
  const panels = () => (
    <FactoryDPanels environmentId={env} projectId={projectId} actorRoles={["owner"]} defaultOpen />
  );
  const cache = new Map<unknown, { callerCanViewEditor: boolean }>();
  state.cachedReader = (atom) => {
    if (!cache.has(atom)) cache.set(atom, { callerCanViewEditor: state.actor === "alice" });
    return cache.get(atom);
  };
  try {
    await using screen = await render(panels());
    await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    const canvas = screen.getByTestId("workflow-canvas-editor");
    await expect.element(canvas).toBeVisible();
    state.actor = "bob";
    await screen.rerender(panels());
    expect(canvas.query()).toBeNull();
  } finally {
    state.actor = "alice";
    state.cachedReader = null;
  }
});

it("ignores a late save from the previous member when guarding unsaved changes", async () => {
  const env = EnvironmentId.make("late-save");
  const dirty = vi.fn();
  const pending = Promise.withResolvers<void>();
  state.save.mockImplementationOnce(
    async (_r: unknown, _e: unknown, input: FactoryAuthoringSaveDraftInput) => {
      await pending.promise;
      return AsyncResult.success({
        draft: {
          projectId,
          draftId: "alice-draft",
          updatedBy: "alice",
          definition: input.definition,
          workflowId: input.definition.workflowId,
          draftRevision: 1,
          baseVersion: 0,
        },
      });
    },
  );
  const panels = () => (
    <FactoryDPanels
      environmentId={env}
      projectId={projectId}
      actorRoles={["owner"]}
      defaultOpen
      onDirtyChange={dirty}
    />
  );
  try {
    await using screen = await render(panels());
    await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    const field = screen.getByTestId("inspector-label-input");
    await userEvent.fill(field, "Alice's draft");
    await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
    await expect.element(field).toBeDisabled();
    state.actor = "bob";
    await screen.rerender(panels());
    await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    await userEvent.fill(field, "Bob's unsaved edit");
    expect(dirty).toHaveBeenLastCalledWith(true);
    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    expect(dirty).toHaveBeenLastCalledWith(true);
    await expect.element(field).toHaveValue("Bob's unsaved edit");
  } finally {
    pending.resolve();
    state.actor = "alice";
  }
});

it("does not create a workflow under another member after pending validation", async () => {
  const env = EnvironmentId.make("late-validation");
  const pending = Promise.withResolvers<void>();
  state.validate.mockImplementationOnce(async () => {
    await pending.promise;
    return AsyncResult.success({ result: { valid: true, issues: [] } });
  });
  const panels = () => (
    <FactoryDPanels environmentId={env} projectId={projectId} actorRoles={["owner"]} defaultOpen />
  );
  const before = state.save.mock.calls.length;
  try {
    await using screen = await render(panels());
    await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    await userEvent.click(screen.getByRole("button", { name: "New workflow", exact: true }));
    await userEvent.click(screen.getByTestId("workflow-template-plan"));
    await userEvent.click(screen.getByTestId("workflow-new-submit"));
    expect(state.validate).toHaveBeenLastCalledWith(expect.anything(), env, expect.anything());
    state.actor = "bob";
    await screen.rerender(panels());
    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    expect(state.save).toHaveBeenCalledTimes(before);
  } finally {
    pending.resolve();
    state.actor = "alice";
  }
});
