import { confirmDialogsFor } from "../../confirmDialog";
import "../../index.css";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import {
  createIntakeWorkflow,
  FactoryAuthoringError,
  WorkflowDraftId,
  type FactoryAuthoringSaveDraftInput,
} from "@t3tools/contracts/factoryAuthoring";
import type { FactoryRolesListProjectMembersResult } from "@t3tools/contracts/factoryRoles";
import * as Cause from "effect/Cause";
import { RegistryContext } from "@effect/atom-react";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { it, expect, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { workflowDefinitionDigest } from "./GraphSerializer";
import { FactoryDPanels } from "./FactoryDPanels";
import { PublishRecommendedWorkflow, useRecommendedWorkflow } from "./IntakeStarter";

const rpc = vi.hoisted(() => ({
  permission: undefined as Atom.Writable<boolean> | undefined,
  recheckingDrafts: false,
  drafts: [] as unknown[],
  recovered: null as { definitions: unknown[]; record: Record<string, unknown> } | null,
  ready: undefined as string | undefined,
  role: "owner",
  override: {} as Partial<NonNullable<FactoryRolesListProjectMembersResult["readiness"]>>,
  products: {} as Pick<
    FactoryRolesListProjectMembersResult,
    "projectProducts" | "mobileVerifiers" | "phoneChecks"
  >,
  members: null as unknown,
  validate: vi.fn(),
  save: vi.fn(),
  dryRun: vi.fn(),
  publish: vi.fn(),
  reloadDefinitions: vi.fn(),
  refresh: vi.fn(),
}));
// The workspace supplies the request control; this stands in for its New request button.
vi.mock(import("../ideation/StartFactoryRequest"), async (original) => ({
  ...(await original()),
  StartFactoryRequestLink: ({ startRequestId, primary }) =>
    startRequestId === "factory-new-request" && primary ? <button>New request</button> : null,
}));
function projectReadiness() {
  return {
    ...rpc.products,
    members: [
      { projectId: "project-first", actorId: "owner", roles: [rpc.role] },
      { projectId: "project-first", actorId: "other", roles: ["owner"] },
      { projectId: "different", actorId: "owner", roles: ["owner"] },
    ],
    readiness: {
      projectId: "project-first",
      actorId: "owner",
      workflowVersion: null,
      webBuild: rpc.ready,
      webVerifier: true,
      webPreview: true,
      previewHost: "local",
      execution: true,
      repository: true,
      worktree: true,
      proofStorage: "protected",
      defaultProvider: "configured",
      defaultPricing: { inputUsdPer1M: 1.5, outputUsdPer1M: 10 },
      localWorker: "on_demand",
      webBuildCommand: "node build.mjs",
      ...rpc.override,
    },
  };
}
vi.mock(import("./authoringRpc"), async (original) => {
  const real = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  rpc.permission = allowed;
  return {
    ...real,
    createAuthoringQueries: () =>
      ({
        ...real.createAuthoringQueries(),
        listDefinitions: () => "definitions-query",
        getDefinition: () => "definition-query",
        listDrafts: () => "drafts-query",
      }) as never,
    factoryAuthoringEnvironment: {
      ...real.factoryAuthoringEnvironment,
      publishDraft: { permissionAtom: () => allowed },
    } as never,
    validateWorkflowDefinition: rpc.validate,
    saveWorkflowDraft: rpc.save,
    publishWorkflowDraft: rpc.publish,
    runWorkflowDryRun: rpc.dryRun,
  };
});
vi.mock(import("../fleet/fleetRpc"), async (original) => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  rpc.members = Atom.make(() => AsyncResult.success(projectReadiness()));
  return {
    ...(await original()),
    factoryRolesEnvironment: {
      whoami: () => "actor-query",
      listProjectMembers: () => rpc.members,
    } as never,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => ({
    data:
      atom === "definitions-query" || atom === "definition-query"
        ? rpc.recovered
        : atom === "drafts-query"
          ? { drafts: rpc.drafts }
          : atom === "actor-query"
            ? { principal: { actorId: "owner" } }
            : atom === rpc.members && rpc.ready
              ? projectReadiness()
              : null,
    isPending: atom === "drafts-query" && rpc.recheckingDrafts,
    error: null,
    refresh: atom === "definitions-query" ? rpc.reloadDefinitions : rpc.refresh,
  })) as never,
}));

it("validates a new draft on the active server, displays its receipt and protects unsaved edits", async () => {
  const projectId = ProjectId.make("project-library");
  const environmentId = EnvironmentId.make("environment-library");
  const dirty = vi.fn();
  rpc.validate
    .mockResolvedValueOnce(
      AsyncResult.success({ result: { valid: false, issues: [{ message: "Unknown template" }] } }),
    )
    .mockResolvedValueOnce(AsyncResult.success({ result: { valid: true, issues: [] } }));
  rpc.save.mockImplementation(
    async (_registry: unknown, _environment: unknown, input: FactoryAuthoringSaveDraftInput) =>
      AsyncResult.success({
        draft: {
          projectId,
          draftId: input.draftId,
          updatedBy: "owner",
          definition: input.definition,
          workflowId: input.definition.workflowId,
          draftRevision: 1,
          baseVersion: 0,
        },
      }),
  );
  const registry = AtomRegistry.make();
  const panels = () => (
    <RegistryContext value={registry}>
      <FactoryDPanels
        projectId={projectId}
        environmentId={environmentId}
        actorRoles={["owner"]}
        defaultOpen
        onDirtyChange={dirty}
      />
    </RegistryContext>
  );
  await using screen = await render(panels());
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await userEvent.click(screen.getByTestId("workflow-library-new"));
  await userEvent.click(screen.getByTestId("workflow-template-review"));
  expect(dirty).toHaveBeenLastCalledWith(true);
  registry.set(rpc.permission!, false);
  await expect.element(screen.getByTestId("workflow-new-submit")).toBeDisabled();
  expect(screen.getByRole("button", { name: "Cancel" }).element()).toBeEnabled();
  registry.set(rpc.permission!, true);
  await expect.element(screen.getByTestId("workflow-new-submit")).toBeEnabled();
  expect(screen.getByTestId("workflow-new-id").element()).toHaveValue("review-only");
  await userEvent.click(screen.getByTestId("workflow-new-submit"));
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Unknown template");
  expect(rpc.save).not.toHaveBeenCalled();
  await userEvent.click(screen.getByTestId("workflow-new-submit"));
  await expect
    .element(screen.getByTestId("publish-bar-workflow-id"))
    .toHaveTextContent("review-only");
  expect(rpc.save).toHaveBeenCalledWith(
    expect.anything(),
    environmentId,
    expect.objectContaining({
      projectId,
      expectedBaseVersion: 0,
      expectedDraftRevision: 0,
      definition: expect.objectContaining({ workflowId: "review-only", projectId }),
    }),
  );
  expect(rpc.publish).not.toHaveBeenCalled();
  expect(dirty).toHaveBeenLastCalledWith(false);
  await userEvent.fill(screen.getByTestId("inspector-label-input"), "Unsaved edit");
  await expect.element(screen.getByTestId("workflow-library-import")).toBeDisabled();
  await expect.element(screen.getByTestId("factory-d-workflow-select")).toBeDisabled();
  expect(dirty).toHaveBeenLastCalledWith(true);
});

it("keeps the reviewed draft on mismatched publication and shows the confirmed graph before lists refresh", async () => {
  const projectId = ProjectId.make("project-receipt");
  const environmentId = EnvironmentId.make("environment-library");
  rpc.validate.mockResolvedValueOnce(AsyncResult.success({ result: { valid: true, issues: [] } }));
  rpc.save.mockImplementationOnce(
    async (_registry: unknown, _environment: unknown, input: FactoryAuthoringSaveDraftInput) => {
      const definition = input.definition;
      const draft = {
        projectId,
        draftId: input.draftId,
        updatedBy: "owner",
        definition,
        workflowId: definition.workflowId,
        draftRevision: 1,
        baseVersion: 0,
      };
      const report = {
        dryRunId: "review",
        workflowId: definition.workflowId,
        draftOrVersion: { kind: "draft", draftId: draft.draftId, draftRevision: 1 },
        status: "passed",
        sandboxIsolationVerified: true,
        canonicalSha256: workflowDefinitionDigest(definition),
        stepTraces: [],
        blockedEgressAttempts: 0,
      };
      rpc.dryRun.mockResolvedValueOnce(
        AsyncResult.fail(
          new FactoryAuthoringError({
            reason: "draft_conflict",
            message:
              "Save this draft again to assign its publication version before running the sandbox.",
          }),
        ),
      );
      for (const receipt of [
        { ...report, canonicalSha256: "0".repeat(64) },
        { ...report, draftOrVersion: { kind: "draft", draftId: "different" } },
        { ...report, draftOrVersion: { ...report.draftOrVersion, draftRevision: 2 } },
        { ...report, status: "failed" },
        { ...report, sandboxIsolationVerified: false },
        report,
      ])
        rpc.dryRun.mockResolvedValueOnce(AsyncResult.success({ report: receipt }));
      const published = {
        definition: { ...definition, version: 1 },
        isActive: true,
        canonicalSha256: report.canonicalSha256,
        publishedAtMs: 1,
        publishedBy: "owner",
        reviewedDryRunId: report.dryRunId,
      };
      for (const record of [
        { ...published, canonicalSha256: "0".repeat(64) },
        { ...published, isActive: false },
        { ...published, publishedBy: "another-editor" },
        { ...published, reviewedDryRunId: "other-review" },
        { ...published, definition: { ...definition, version: 2 } },
        { ...published, definition: { ...definition, version: 1, name: "Wrong graph" } },
      ])
        rpc.publish.mockResolvedValueOnce(AsyncResult.success({ published: record }));
      rpc.publish.mockResolvedValueOnce(
        AsyncResult.fail(
          new FactoryAuthoringError({
            reason: "authoring_forbidden",
            runningFeatures: [],
            message:
              "A project owner must confirm this workflow change while features are running.",
          }),
        ),
      );
      for (const key of ["cancelled", "current"])
        rpc.publish.mockResolvedValueOnce(
          AsyncResult.fail(
            new FactoryAuthoringError({
              reason: "running_features",
              message: "Check features",
              runningFeatures: [{ key, title: "Checkout" }],
            }),
          ),
        );
      rpc.publish.mockResolvedValueOnce(AsyncResult.success({ published }));
      return AsyncResult.success({ draft });
    },
  );
  await using screen = await render(
    <FactoryDPanels
      projectId={projectId}
      environmentId={environmentId}
      actorRoles={["owner"]}
      defaultOpen
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await userEvent.click(screen.getByTestId("workflow-library-new"));
  await userEvent.click(screen.getByTestId("workflow-template-review"));
  await userEvent.click(screen.getByTestId("workflow-new-submit"));
  const publish = screen.getByTestId("publish-bar-publish");
  expect(publish.element()).toBeDisabled();
  await userEvent.click(screen.getByTestId("publish-bar-dry-run"));
  expect(screen.getByTestId("canvas-notice").element().textContent).toContain(
    "Save this draft again",
  );
  expect(publish.element()).toBeDisabled();
  rpc.validate.mockResolvedValueOnce(
    AsyncResult.fail(
      new FactoryAuthoringError({
        reason: "validation_failed",
        message: "Select an available template.",
      }),
    ),
  );
  await userEvent.click(screen.getByTestId("publish-bar-validate"));
  expect(screen.getByTestId("canvas-notice").element().textContent).toContain(
    "Select an available template.",
  );
  for (let attempt = 0; attempt < 5; attempt++) {
    await userEvent.click(screen.getByTestId("publish-bar-dry-run"));
    expect(publish.element()).toBeDisabled();
    expect(rpc.publish).not.toHaveBeenCalled();
  }
  await userEvent.click(screen.getByTestId("publish-bar-dry-run"));
  await expect.element(publish).toBeEnabled();
  await userEvent.click(publish);
  const confirmation = screen.getByRole("button", { name: "Confirm publish v1" });
  await expect.element(confirmation).toBeEnabled();
  rpc.validate
    .mockResolvedValueOnce(
      AsyncResult.success({
        result: {
          valid: false,
          issues: [
            { severity: "error", code: "dangling_template_ref", message: "Template removed" },
          ],
        },
      }),
    )
    .mockResolvedValueOnce(
      AsyncResult.fail(
        new FactoryAuthoringError({
          reason: "validation_failed",
          message: "Cannot check templates.",
        }),
      ),
    )
    .mockResolvedValueOnce(AsyncResult.success({ result: { valid: true, issues: [] } }));
  await userEvent.click(screen.getByTestId("publish-bar-validate"));
  expect(screen.getByTestId("publish-bar-validation-result").element().textContent).toContain(
    "Template removed",
  );
  expect(confirmation.query()).toBeNull();
  expect(publish.element()).toBeDisabled();
  expect(rpc.publish).not.toHaveBeenCalled();
  await userEvent.click(screen.getByTestId("publish-bar-validate"));
  expect(screen.getByTestId("canvas-notice").element().textContent).toContain(
    "Cannot check templates.",
  );
  expect(publish.element()).toBeDisabled();
  await userEvent.click(screen.getByTestId("publish-bar-validate"));
  await expect.element(publish).toBeEnabled();
  const confirm = async () => {
    await userEvent.click(publish);
    await userEvent.click(screen.getByRole("button", { name: "Confirm publish v1" }));
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    await confirm();
    expect(screen.getByTestId("canvas-notice").query()?.textContent).toContain("Could not confirm");
    expect(publish.query()).not.toBeNull();
  }
  await confirm();
  await expect
    .element(screen.getByTestId("canvas-notice"))
    .toHaveTextContent(
      "A project owner must confirm this workflow change while features are running.",
    );
  const dialogs = confirmDialogsFor(window);
  using _host = { [Symbol.dispose]: dialogs.subscribe(() => {}) };
  for (const answer of [false, true]) {
    await confirm();
    await vi.waitFor(() =>
      expect(dialogs.read()).toMatchObject({
        status: "confirming",
        initialFocus: "cancel",
        message: expect.stringContaining("Checkout"),
      }),
    );
    dialogs.respond(dialogs.read(), answer);
    dialogs.completeClose(dialogs.read());
    if (!answer) await expect.element(publish).toBeEnabled();
  }
  await vi.waitFor(() => expect(rpc.publish).toHaveBeenCalledTimes(10));
  expect(rpc.publish).toHaveBeenLastCalledWith(
    expect.anything(),
    environmentId,
    expect.objectContaining({
      confirmedFeatures: ["current"],
      reviewedDryRunId: "review",
      expectedCanonicalSha256: workflowDefinitionDigest(rpc.save.mock.calls.at(-1)?.[2].definition),
      expectedDraftRevision: 1,
    }),
  );
  expect(publish.query()).toBeNull();
  expect(screen.getByTestId("publish-bar-active-version").element().textContent).toContain(
    "Active: v1",
  );
  expect(screen.getByTestId("publish-bar-workflow-id").element().textContent).toContain(
    "review-only",
  );
});

const starterPublicationCases = [
  "fresh",
  "resumed",
  "resaved",
  "fresh + draft",
  "resumed + draft",
  "browse",
  "lost reply",
  "narrow Swedish",
  "narrow Russian",
];
it.each(starterPublicationCases)("publishes the PM default with one action (%s)", async (mode) => {
  const projectId = ProjectId.make("project-first");
  const environmentId = EnvironmentId.make("env:first");
  const definition = createIntakeWorkflow(projectId);
  const digest = workflowDefinitionDigest(definition);
  const draftId = "library-" + definition.workflowId;
  const resumed = !mode.startsWith("fresh");
  const draftRevision = mode === "resaved" ? 2 : 1;
  const previousSaves = rpc.save.mock.calls.length;
  if (resumed)
    rpc.drafts = [
      {
        projectId,
        draftId,
        definition,
        updatedBy: "previous-owner",
        workflowId: definition.workflowId,
        draftRevision,
        baseVersion: 0,
      },
    ];
  const calls: string[] = [];
  const actions: string[] = [];
  const anotherDraft = mode.endsWith("+ draft") || mode === "browse";
  if (anotherDraft) {
    rpc.drafts.unshift({
      projectId,
      draftId: "library-review-notes",
      workflowId: "review-notes",
      definition: { ...definition, workflowId: "review-notes", name: "Check release notes" },
      updatedBy: "previous-owner",
      draftRevision: 1,
      baseVersion: 0,
    });
  }
  rpc.validate.mockImplementationOnce(() => {
    calls.push("validate");
    return AsyncResult.success({ result: { valid: true, issues: [] } });
  });
  if (!resumed)
    rpc.save.mockImplementationOnce((_r, _env, input: FactoryAuthoringSaveDraftInput) => {
      calls.push("save");
      expect(input).toMatchObject({
        projectId,
        draftId,
        definition,
        expectedBaseVersion: 0,
        expectedDraftRevision: 0,
      });
      return AsyncResult.success({
        draft: {
          projectId,
          draftId: input.draftId,
          definition,
          updatedBy: "owner",
          workflowId: definition.workflowId,
          draftRevision: 1,
          baseVersion: 0,
        },
      });
    });
  rpc.dryRun.mockImplementationOnce((_r, _env, input) => {
    calls.push("dry run");
    expect(input).toMatchObject({
      projectId,
      draftId,
      expectedDraftRevision: draftRevision,
    });
    return AsyncResult.success({
      report: {
        dryRunId: "starter-review",
        workflowId: definition.workflowId,
        draftOrVersion: { kind: "draft", draftId: input.draftId, draftRevision },
        canonicalSha256: digest,
        status: "passed",
        sandboxIsolationVerified: true,
        stepTraces: [],
        fakeEffectReceipts: [],
        blockedEgressAttempts: 0,
      },
    });
  });
  rpc.publish.mockImplementationOnce((_r, _env, input) => {
    calls.push("publish");
    rpc.override = { ...rpc.override, workflowVersion: PositiveInt.make(1) };
    expect(input).toEqual({
      projectId,
      draftId,
      expectedBaseVersion: 0,
      expectedDraftRevision: draftRevision,
      expectedCanonicalSha256: digest,
      reviewedDryRunId: "starter-review",
    });
    const published = {
      definition,
      canonicalSha256: digest,
      isActive: true,
      publishedBy: "owner",
      publishedAtMs: 1,
      reviewedDryRunId: "starter-review",
    };
    if (mode === "lost reply") {
      rpc.recovered = {
        definitions: [
          {
            projectId,
            workflowId: definition.workflowId,
            name: definition.name,
            latestVersion: 1,
            activeVersion: 1,
            canonicalSha256: digest,
          },
        ],
        record: published,
      };
      return AsyncResult.fail(new Error("Disconnected"));
    }
    return AsyncResult.success({ published });
  });
  const panels = () => (
    <FactoryDPanels
      projectId={projectId}
      environmentId={environmentId}
      actorRoles={["owner"]}
      defaultOpen
    />
  );
  rpc.ready = "missing";
  try {
    if (mode === "narrow Swedish" || mode === "narrow Russian") {
      const russian = mode === "narrow Russian";
      rpc.ready = "configured";
      await using screen = await render(<div style={{ width: 284 }}>{panels()}</div>, {
        locale: russian ? "ru" : "sv",
      });
      const card = screen.getByTestId("intake-starter");
      const button = card.getByRole("button", {
        name: russian
          ? "Опубликовать рекомендуемый процесс"
          : "Publicera rekommenderat arbetsflöde",
      });
      const action = button.element();
      expect(action.getBoundingClientRect().right).toBeLessThanOrEqual(
        card.getByRole("heading").element().getBoundingClientRect().right,
      );
      expect(action.scrollWidth).toBeLessThanOrEqual(action.clientWidth);
      await userEvent.click(button);
      const receipt = screen.getByTestId("intake-published").element();
      const access = screen
        .getByRole("link", {
          name: russian ? /Проверить права менеджеров/ : /Granska PM:s behörighet/,
        })
        .element();
      expect(access.getBoundingClientRect().right).toBeLessThanOrEqual(
        receipt.getBoundingClientRect().right,
      );
      expect(access.scrollWidth).toBeLessThanOrEqual(access.clientWidth);
      expect(calls).toEqual(["validate", "dry run", "publish"]);
      return;
    }
    await using screen = await render(panels());
    const card = screen.getByTestId("intake-starter");
    expect(card.query()).not.toBeNull();
    expect(card.element()).toBeVisible();
    const publish = card.getByRole("button", { name: "Publish recommended workflow" });
    expect(publish.query()).toBeNull();
    const setup = card.getByRole("link", { name: "Open project setup" });
    expect(setup.element().getAttribute("href")).toContain("factoryProject=project-first");
    expect(setup.element().getAttribute("href")).toMatch(/#factory-web-verifier$/);
    expect(calls).toEqual([]);
    rpc.ready = "configured";
    await screen.rerender(panels());
    screen.container.addEventListener(
      "click",
      (event) => {
        if (event.target instanceof Element) {
          const button = event.target.closest("button");
          if (button) actions.push(button.textContent.trim());
        }
      },
      { capture: true },
    );
    if (mode === "browse") {
      await userEvent.click(card.getByRole("button", { name: "Customize workflow" }));
      const workflow = screen.getByTestId("factory-d-workflow-select");
      await userEvent.selectOptions(workflow, "review-notes");
      expect(workflow.element()).toHaveValue("review-notes");
      await userEvent.click(screen.getByTestId("workflow-library-new"));
      expect(screen.getByRole("button", { name: "Use recommended workflow" }).query()).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
      const toggle = screen.getByTestId("factory-d-toggle-canvas");
      await userEvent.click(toggle);
      expect(screen.getByRole("button", { name: "Use recommended workflow" }).query()).toBeNull();
      await userEvent.click(toggle);
      await userEvent.click(screen.getByRole("button", { name: "Use recommended workflow" }));
      expect(workflow.element()).toHaveValue(definition.workflowId);
      expect(calls).toEqual([]);
    }
    const prepareCalls = resumed ? ["validate", "dry run"] : ["validate", "save", "dry run"];
    if (resumed) rpc.override = { defaultProvider: "unsupported" };
    await userEvent.click(publish);
    expect(calls).toEqual([...prepareCalls, "publish"]);
    expect(rpc.save.mock.calls).toHaveLength(previousSaves + (resumed ? 0 : 1));
    const status = screen.getByTestId("intake-published");
    if (mode === "lost reply") {
      await screen.rerender(panels());
      expect(screen.getByText(/This draft is based on an older version/).query()).toBeNull();
    }
    await expect.element(status).toBeVisible();
    const access = status.getByRole("link", { name: "Review PM submission access" });
    expect(access.query()).not.toBeNull();
    const href = access.element().getAttribute("href");
    expect(href).toContain("factoryProject=project-first");
    expect(href).toContain("env=env%3Afirst");
    expect(href).toContain("section=team#factory-submit-access");
    expect(actions).toEqual([
      ...(mode === "browse"
        ? [
            "Customize workflow",
            "New workflow",
            "Cancel",
            "Hide workflow canvas",
            "Open workflow canvas",
            "Use recommended workflow",
          ]
        : []),
      "Publish recommended workflow",
    ]);
    expect(calls).toEqual([...prepareCalls, "publish"]);
    const editor = screen.getByTestId("factory-d-panels");
    expect(editor.element()).not.toBeVisible();
    expect(status.element().textContent).toContain("Active version · v1");
    expect(status.element().textContent).toContain("SHA-256");
    expect(status.element().textContent).toContain(digest);
    expect(status.getByRole("button", { name: "New request" }).query()).not.toBeNull();
    const board = status.getByRole("link", { name: "Factory board" });
    expect(board.element().getAttribute("href")).toContain("factoryProject=project-first");
    expect(board.element().getAttribute("href")).toContain("env=env%3Afirst");
    expect(board.element().getAttribute("href")).toMatch(/#factory-new-request$/);
    if (rpc.recovered) {
      const publication = rpc.recovered.record;
      for (const other of [{ publishedBy: "another-owner" }, { reviewedDryRunId: "other-run" }]) {
        rpc.recovered.record = { ...publication, ...other };
        await screen.rerender(panels());
        expect(board.query()).toBeNull();
        expect(editor.element()).toBeVisible();
      }
      rpc.recovered.record = publication;
      await screen.rerender(panels());
    }
    const settings = status.getByRole("link", { name: "Enable a provider in Settings" });
    if (resumed) {
      expect(status.element().textContent).toContain("Your AI provider account");
      expect(status.element().textContent).toContain(
        "Ask the server administrator to connect a provider",
      );
      expect(settings.element().getAttribute("href")).toContain(
        "/settings/providers?environmentId=env%3Afirst",
      );
      rpc.override = { workflowVersion: PositiveInt.make(1), defaultPricing: null };
      await screen.rerender(panels());
      expect(status.element().textContent).toContain("choose a default model that has a price");
      expect(settings.query()).toBeNull();
      rpc.override = { workflowVersion: PositiveInt.make(1) };
      rpc.refresh.mockClear();
      await userEvent.click(status.getByRole("button", { name: "Refresh" }));
      expect(rpc.refresh).toHaveBeenCalled();
      await screen.rerender(panels());
    }
    expect(settings.query()).toBeNull();
    expect(status.element().textContent).not.toContain("Your AI provider account");
    for (const workflowVersion of [null, "unavailable", PositiveInt.make(2)] as const) {
      rpc.override = { workflowVersion };
      await screen.rerender(panels());
      expect(status.element().textContent).not.toContain("can queue approved work");
      expect(status.element().textContent).not.toContain("Active version · v1");
      rpc.refresh.mockClear();
      rpc.reloadDefinitions.mockClear();
      await userEvent.click(status.getByRole("button", { name: "Reload latest version" }));
      expect(rpc.refresh).toHaveBeenCalled();
      expect(rpc.reloadDefinitions).toHaveBeenCalled();
    }
    rpc.override = { workflowVersion: PositiveInt.make(1), webBuild: "disabled" };
    await screen.rerender(panels());
    const repair = status.getByRole("link", { name: "Open project setup" });
    expect(status.element().textContent).toContain(
      "A project owner must turn on the browser check",
    );
    expect(status.element().textContent).not.toContain("can queue approved work");
    expect(repair.element().getAttribute("href")).toMatch(/#factory-web-verifier$/);
    await userEvent.click(status.getByRole("button", { name: "Customize workflow" }));
    await expect.element(editor).toBeVisible();
    if (anotherDraft) {
      expect(screen.getByTestId("factory-d-workflow-select").element().textContent).toContain(
        "Check release notes",
      );
    }
    expect(repair.element().getAttribute("href")).toContain("factoryProject=project-first");
    rpc.override = { workflowVersion: PositiveInt.make(1), repository: false };
    await screen.rerender(panels());
    expect(repair.element().getAttribute("href")).toMatch(/#factory-repository$/);
    if (mode === "fresh") {
      for (const [setup, label, hash] of [
        [{ execution: false }, "Build switch", "factory-execution"],
        [{ proofStorage: "permissions" }, "Storage for build results", "factory-proof-storage"],
        [{ webPreview: false }, "Folder for app previews", "factory-web-preview"],
        [{ previewHost: "invalid" }, "Preview web address", "factory-preview-host"],
        [{ localWorker: "restricted" }, "Machine to run builds", "factory-capacity"],
      ] as const) {
        rpc.override = { workflowVersion: PositiveInt.make(1), ...setup };
        await screen.rerender(panels());
        expect(status.element().textContent).toContain("Active version · v1");
        expect(status.element().textContent).toContain(label);
        expect(status.element().textContent).toContain("Ask the server administrator");
        expect(status.element().textContent).not.toContain("can queue approved work");
        expect(repair.element().getAttribute("href")).toContain("#" + hash);
      }
    }
    rpc.override = { workflowVersion: PositiveInt.make(1) };
    await screen.rerender(panels());
    expect(repair.query()).toBeNull();
    expect(status.element().textContent).toContain("can queue approved work");
    expect(
      status.getByRole("link", { name: "Review PM submission access" }).query(),
    ).not.toBeNull();
    expect(calls).toEqual([...prepareCalls, "publish"]);
  } finally {
    rpc.recheckingDrafts = false;
    rpc.recovered = null;
    rpc.override = {};
    rpc.ready = undefined;
    rpc.drafts = [];
    rpc.validate.mockReset();
    rpc.dryRun.mockReset();
    rpc.publish.mockReset();
    rpc.save.mockReset();
  }
});

it("identifies who can unblock a starter before sending any mutations", async () => {
  const panels = () => (
    <FactoryDPanels
      projectId={ProjectId.make("project-first")}
      environmentId={EnvironmentId.make("env:first")}
      actorRoles={["owner"]}
      defaultOpen
    />
  );
  rpc.ready = "configured";
  const before = rpc.validate.mock.calls.length;
  try {
    rpc.override = { webVerifier: false, webVerifierDisabledBy: "web" };
    await using screen = await render(panels());
    const card = screen.getByTestId("intake-starter");
    const prepare = card.getByRole("button", { name: "Publish recommended workflow" });
    expect(prepare.query()).toBeNull();
    expect(card.element().textContent).toContain(
      "Ask the server administrator to turn on the browser check",
    );
    rpc.products = { projectProducts: { choice: "other", updatedAtMs: 1, phones: [] } };
    await screen.rerender(panels());
    expect(card.element().textContent).toContain("Turn on a project command in project setup.");
    rpc.role = "workflow_admin";
    await screen.rerender(panels());
    expect(card.element().textContent).toContain(
      "Ask a project owner to choose a project command.",
    );
    rpc.role = "owner";
    rpc.override = {
      projectCommandsReady: true,
      isolationProblem: "Install bubblewrap to isolate builds.",
    };
    await screen.rerender(panels());
    expect(prepare.query()).toBeNull();
    expect(card.element().textContent).toContain("Install bubblewrap");
    rpc.override = { projectCommandsReady: true, webToolProblem: "npm" };
    await screen.rerender(panels());
    expect(prepare.query()).toBeNull();
    expect(card.element().textContent).toContain("npm");
    rpc.override = { webVerifier: false, webVerifierDisabledBy: "web" };
    rpc.products = {
      projectProducts: { choice: "phone", updatedAtMs: 1, phones: ["ios"] },
      mobileVerifiers: { ios: null, android: "missing" },
      phoneChecks: { ios: null },
    };
    await screen.rerender(panels());
    expect(prepare.query()).not.toBeNull();
    expect(card.element().textContent).not.toContain("test the web page");
    rpc.products = {
      ...rpc.products,
      projectProducts: { choice: "both", updatedAtMs: 2, phones: ["ios"] },
    };
    await screen.rerender(panels());
    expect(prepare.query()).toBeNull();
    expect(card.element().textContent).toContain("turn on the browser check");
    rpc.override = { webVerifier: true };
    rpc.products = { ...rpc.products, mobileVerifiers: { ios: "disabled", android: "missing" } };
    await screen.rerender(panels());
    expect(prepare.query()).toBeNull();
    expect(
      card.getByRole("link", { name: "Open project setup" }).element().getAttribute("href"),
    ).toMatch(/#factory-phone-verifier$/);
    rpc.products = {};
    for (const [webBuild, reason] of [
      ["invalid", "Repair the web preset"],
      ["review", "Review the updated browser check settings"],
      ["unavailable", "Could not check the web preset"],
      ["disabled", "turn on the browser check in project setup"],
    ] as const) {
      rpc.override = { webBuild };
      await screen.rerender(panels());
      expect(prepare.query()).toBeNull();
      expect(card.element().textContent).toContain(reason);
      expect(card.element().textContent).not.toContain("factory.verifier.web");
    }
    for (const missing of [{ repository: false }, { worktree: false }]) {
      rpc.override = { ...missing, webBuild: "missing" };
      await screen.rerender(panels());
      expect(prepare.query()).toBeNull();
      expect(card.element().textContent).toContain("Confirm the repository and base branch");
      const setup = card.getByRole("link", { name: "Open project setup" });
      expect(setup.element().getAttribute("href")).toMatch(/#factory-repository$/);
      rpc.override = { ...missing, repositoryManaged: true };
      await screen.rerender(panels());
      expect(card.element().textContent).toContain(
        "Ask the server administrator to check the repository",
      );
      expect(card.element().textContent).not.toContain("Confirm the repository");
      expect(setup.element().getAttribute("href")).toMatch(/#factory-repository$/);
    }
    for (const [repositoryIssue, reason] of [
      ["origin", "Use a single origin push URL matching the repository."],
      ["branch", "Choose a local base branch with a commit."],
    ] as const) {
      rpc.override = { repository: false, repositoryIssue };
      await screen.rerender(panels());
      expect(prepare.query()).toBeNull();
      expect(card.element().textContent).toContain(reason);
      expect(card.element().textContent).not.toContain("detect the build command");
      expect(
        card.getByRole("link", { name: "Open project setup" }).element().getAttribute("href"),
      ).toMatch(/#factory-repository$/);
    }
    rpc.override = { webBuild: "missing" };
    await screen.rerender(panels());
    expect(card.element().textContent).toContain("A project owner must turn on the browser check");
    rpc.override = { projectId: ProjectId.make("different") };
    await screen.rerender(panels());
    expect(prepare.query()).toBeNull();
    expect(card.element().textContent).toContain("Project setup unavailable");
    rpc.override = { workflowVersion: PositiveInt.make(1) };
    await screen.rerender(panels());
    expect(prepare.query()).toBeNull();
    expect(card.getByRole("link", { name: "Open project setup" }).query()).toBeNull();
    expect(card.element().textContent).toContain("Active version · v1");
    rpc.reloadDefinitions.mockClear();
    await userEvent.click(card.getByRole("button", { name: "Reload latest version" }));
    expect(rpc.reloadDefinitions).toHaveBeenCalledOnce();
    rpc.override = { workflowVersion: "unavailable" };
    await screen.rerender(panels());
    expect(card.getByRole("link", { name: "Open project setup" }).query()).toBeNull();
    expect(card.element().textContent).toContain("Project setup unavailable");
    rpc.products = {};
    rpc.override = {};
    await screen.rerender(panels());
    await expect.element(prepare).toBeEnabled();
    const editor = screen.getByTestId("factory-d-panels");
    expect(editor.element()).not.toBeVisible();
    const customize = screen.getByRole("button", { name: "Customize workflow" });
    expect(customize.query()).not.toBeNull();
    await userEvent.click(customize);
    await expect.element(editor).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Design with agent" })).toBeVisible();
    expect(card.element()).not.toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Use recommended workflow" }));
    await expect.element(prepare).toBeEnabled();
    expect(editor.element()).not.toBeVisible();
    expect(rpc.validate.mock.calls).toHaveLength(before);
  } finally {
    rpc.ready = undefined;
    rpc.override = {};
  }
});

it("keeps the confirmed starter draft when the dry run disconnects and never publishes a mismatched retry", async () => {
  const projectId = ProjectId.make("project-first");
  const definition = createIntakeWorkflow(projectId);
  const digest = workflowDefinitionDigest(definition);
  const publishes = rpc.publish.mock.calls.length;
  rpc.save.mockClear();
  rpc.save.mockImplementationOnce((_r, _env, input) => {
    return AsyncResult.success({
      draft: {
        projectId,
        draftId: input.draftId,
        definition,
        updatedBy: "owner",
        workflowId: definition.workflowId,
        draftRevision: 1,
        baseVersion: 0,
      },
    });
  });
  for (const attempt of ["disconnect", "interrupted", "wrong revision", "ok"]) {
    rpc.validate.mockResolvedValueOnce(
      AsyncResult.success({ result: { valid: true, issues: [] } }),
    );
    rpc.dryRun.mockImplementationOnce((_r, _env, input) => {
      if (attempt === "disconnect") throw new Error("Server disconnected");
      if (attempt === "interrupted") return AsyncResult.failure(Cause.interrupt());
      return AsyncResult.success({
        report: {
          dryRunId: "retry",
          workflowId: definition.workflowId,
          draftOrVersion: {
            kind: "draft",
            draftId: input.draftId,
            draftRevision: attempt === "ok" ? 1 : 2,
          },
          canonicalSha256: digest,
          status: "passed",
          sandboxIsolationVerified: true,
        },
      });
    });
  }
  rpc.ready = "configured";
  try {
    const panels = () => (
      <FactoryDPanels
        projectId={projectId}
        environmentId={EnvironmentId.make("env:first")}
        actorRoles={["owner"]}
        defaultOpen
      />
    );
    await using screen = await render(panels());
    const card = screen.getByTestId("intake-starter");
    const publish = card.getByRole("button", { name: "Publish recommended workflow" });
    await userEvent.click(publish);
    await expect.element(card.getByRole("alert")).toHaveTextContent("Server disconnected");
    expect(screen.getByTestId("publish-bar-base-version").element().textContent).toContain("rev 1");
    expect(card.element().textContent).not.toContain(digest);
    await userEvent.click(publish);
    expect(card.getByRole("alert").element().textContent).toContain(
      "Preparation was interrupted. Prepare the workflow again to finish the checks.",
    );
    expect(card.element().textContent).not.toContain(digest);
    await userEvent.click(publish);
    await expect
      .element(card.getByRole("alert"))
      .toHaveTextContent(
        "The dry run did not match this workflow. Reload the draft and try again.",
      );
    expect(card.element().textContent).not.toContain(digest);
    const reload = card.getByRole("button", { name: "Reload latest version" });
    expect(reload.query()).not.toBeNull();
    rpc.reloadDefinitions.mockClear();
    await userEvent.click(reload);
    expect(rpc.reloadDefinitions).toHaveBeenCalledOnce();
    expect(card.getByRole("alert").query()).toBeNull();
    expect(rpc.publish.mock.calls).toHaveLength(publishes);
    // The dry run passes and the publication reply is lost: the passed review stays for a retry.
    rpc.publish.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    await userEvent.click(publish);
    rpc.recheckingDrafts = true;
    await screen.rerender(panels());
    rpc.recheckingDrafts = false;
    await screen.rerender(panels());
    expect(card.getByRole("alert").query()?.textContent).toContain("Could not confirm the version");
    expect(reload.query()).not.toBeNull();
    expect(card.element().textContent).toContain(digest);
    expect(publish.element()).toBeEnabled();
    expect(rpc.save).toHaveBeenCalledOnce();
    expect(rpc.publish.mock.calls).toHaveLength(publishes + 1);
    const runs = rpc.dryRun.mock.calls.length;
    rpc.role = "workflow_admin";
    await userEvent.click(publish);
    expect(rpc.publish.mock.calls).toHaveLength(publishes + 1);
    expect(card.element().textContent).toContain("Project owner review required");
    expect(card.getByRole("link", { name: "Open project setup" }).query()).toBeNull();
    const owners = card.getByRole("link", { name: "Project members" });
    expect(owners.element().getAttribute("href")).toContain("section=team#factory-submit-access");
    expect(card.element().textContent).toContain(digest);
    rpc.role = "owner";
    await userEvent.click(card.getByRole("button", { name: "Refresh" }));
    await screen.rerender(panels());
    await expect.element(publish).toBeEnabled();
    expect(owners.query()).toBeNull();
    // The project changed between review and the next scheduled readiness refresh.
    rpc.override = { webBuild: "disabled" };
    await userEvent.click(publish);
    expect(rpc.publish.mock.calls).toHaveLength(publishes + 1);
    expect(
      card.getByRole("link", { name: "Open project setup" }).element().getAttribute("href"),
    ).toMatch(/#factory-web-verifier$/);
    expect(card.element().textContent).toContain(digest);
    rpc.override = {};
    await screen.rerender(panels());
    await expect.element(publish).toBeEnabled();
    rpc.publish.mockImplementationOnce((_r, _env, input) =>
      AsyncResult.fail(
        new FactoryAuthoringError({
          reason: "draft_conflict",
          message: "Draft changed on another device.",
          conflict: {
            draftId: input.draftId,
            expectedBaseVersion: NonNegativeInt.make(0),
            currentLatestVersion: NonNegativeInt.make(0),
            expectedDraftRevision: NonNegativeInt.make(1),
            currentDraftRevision: NonNegativeInt.make(2),
            diffEntries: [],
          },
        }),
      ),
    );
    await userEvent.click(publish);
    expect(rpc.dryRun.mock.calls).toHaveLength(runs);
    expect(publish.query()).toBeNull();
    expect(card.element().textContent).toContain("The workflow changed");
    expect(screen.getByTestId("publish-bar-base-version").element().textContent).toContain("rev 1");
    rpc.refresh.mockClear();
    await userEvent.click(card.getByRole("button", { name: "Reload latest version" }));
    expect(rpc.refresh).toHaveBeenCalled();
    expect(rpc.publish.mock.calls).toHaveLength(publishes + 2);
    rpc.validate.mockResolvedValueOnce(
      AsyncResult.success({ result: { valid: true, issues: [] } }),
    );
    rpc.dryRun.mockResolvedValueOnce(
      AsyncResult.fail(
        new FactoryAuthoringError({
          reason: "draft_conflict",
          message: "The active version changed during validation.",
        }),
      ),
    );
    const previousRuns = rpc.dryRun.mock.calls.length;
    await userEvent.click(publish);
    expect(card.getByRole("button", { name: "Reload latest version" }).query()).not.toBeNull();
    expect(rpc.dryRun.mock.calls).toHaveLength(previousRuns + 1);
    expect(rpc.save).toHaveBeenCalledOnce();
  } finally {
    rpc.role = "owner";
    rpc.recheckingDrafts = false;
    rpc.override = {};
    rpc.ready = undefined;
  }
});

it("reopens a competing custom draft in the editor without replacing or reviewing it as the default", async () => {
  const projectId = ProjectId.make("project-first");
  const definition = { ...createIntakeWorkflow(projectId), name: "Billing rollout" };
  const panels = () => (
    <FactoryDPanels
      projectId={projectId}
      environmentId={EnvironmentId.make("env:first")}
      actorRoles={["owner"]}
      defaultOpen
    />
  );
  rpc.ready = "configured";
  rpc.save.mockClear();
  rpc.validate.mockResolvedValueOnce(AsyncResult.success({ result: { valid: true, issues: [] } }));
  rpc.save.mockResolvedValueOnce(
    AsyncResult.fail(
      new FactoryAuthoringError({
        reason: "draft_conflict",
        message: "A different owner saved a draft.",
      }),
    ),
  );
  const previousRuns = rpc.dryRun.mock.calls.length;
  try {
    await using screen = await render(panels());
    const card = screen.getByTestId("intake-starter");
    await userEvent.click(card.getByRole("button", { name: "Publish recommended workflow" }));
    await expect
      .element(card.getByRole("alert"))
      .toHaveTextContent("The workflow changed. Your request was blocked.");
    rpc.drafts = [
      {
        projectId,
        draftId: "library-" + definition.workflowId,
        workflowId: definition.workflowId,
        definition,
        draftRevision: 1,
        baseVersion: 0,
        updatedBy: "previous-owner",
      },
    ];
    await userEvent.click(card.getByRole("button", { name: "Reload latest version" }));
    await screen.rerender(panels());
    expect(card.query()).toBeNull();
    await expect
      .element(screen.getByTestId("factory-d-workflow-select"))
      .toHaveTextContent("Billing rollout · Draft");
    await expect
      .element(screen.getByText(/Review this saved draft.*default workflow for new PM requests/))
      .toBeVisible();
    expect(rpc.save).toHaveBeenCalledOnce();
    expect(rpc.dryRun.mock.calls).toHaveLength(previousRuns);
  } finally {
    rpc.ready = undefined;
    rpc.drafts = [];
  }
});

const checklistCases = [
  "published",
  "dry run mismatch",
  "conflict",
  "unconfirmed",
  "foreign draft",
] as const;
it.each(checklistCases)("publishes from the setup checklist in one action (%s)", async (mode) => {
  const projectId = ProjectId.make("project-first");
  const definition = createIntakeWorkflow(projectId);
  const digest = workflowDefinitionDigest(definition);
  const draftId = "library-" + definition.workflowId;
  const calls: string[] = [];
  const published = vi.fn();
  if (mode === "foreign draft")
    rpc.drafts = [
      {
        projectId,
        draftId: WorkflowDraftId.make("someone-else"),
        definition: { ...definition, name: "Edited intake" },
        updatedBy: "other",
        workflowId: definition.workflowId,
        draftRevision: 1,
        baseVersion: 0,
      },
    ];
  rpc.validate.mockImplementationOnce(() => {
    calls.push("validate");
    return AsyncResult.success({ result: { valid: true, issues: [] } });
  });
  rpc.save.mockImplementationOnce((_r, _env, input: FactoryAuthoringSaveDraftInput) => {
    calls.push("save");
    return AsyncResult.success({
      draft: {
        projectId,
        draftId: input.draftId,
        definition: input.definition,
        updatedBy: "owner",
        workflowId: definition.workflowId,
        draftRevision: 1,
        baseVersion: 0,
      },
    });
  });
  rpc.dryRun.mockImplementationOnce((_r, _env, input) => {
    calls.push("dry run");
    return AsyncResult.success({
      report: {
        dryRunId: "checklist-review",
        workflowId: definition.workflowId,
        draftOrVersion: { kind: "draft", draftId: input.draftId, draftRevision: 1 },
        canonicalSha256: mode === "dry run mismatch" ? "f".repeat(64) : digest,
        status: "passed",
        sandboxIsolationVerified: true,
        stepTraces: [],
        fakeEffectReceipts: [],
        blockedEgressAttempts: 0,
      },
    });
  });
  rpc.publish.mockImplementationOnce((_r, _env, input) => {
    calls.push("publish");
    expect(input).toEqual({
      projectId,
      draftId,
      expectedBaseVersion: 0,
      expectedDraftRevision: 1,
      expectedCanonicalSha256: digest,
      reviewedDryRunId: "checklist-review",
    });
    if (mode === "conflict")
      return AsyncResult.failure(
        Cause.fail(
          new FactoryAuthoringError({
            reason: "draft_conflict",
            message: "Another owner published first",
            conflict: {
              draftId: WorkflowDraftId.make(draftId),
              expectedBaseVersion: 0,
              currentLatestVersion: 1,
              expectedDraftRevision: 1,
              currentDraftRevision: 1,
              diffEntries: [],
            },
          }),
        ),
      );
    return AsyncResult.success({
      published: {
        definition,
        canonicalSha256: digest,
        isActive: true,
        publishedBy: mode === "unconfirmed" ? "other" : "owner",
        publishedAtMs: 1,
        reviewedDryRunId: "checklist-review",
      },
    });
  });
  const Publish = () => (
    <PublishRecommendedWorkflow
      workflow={useRecommendedWorkflow(EnvironmentId.make("env:first"), projectId, "owner")}
      onPublished={published}
    />
  );
  try {
    await using screen = await render(<Publish />);
    await userEvent.click(screen.getByRole("button", { name: "Publish recommended workflow" }));
    // Other tests leave app-level alerts on the page, so read this component's own alert.
    const alert = async (text: string) =>
      vi.waitFor(() =>
        expect(screen.container.querySelector("[role=alert]")?.textContent).toContain(text),
      );
    switch (mode) {
      case "published":
        await vi.waitFor(() => expect(published).toHaveBeenCalledOnce());
        expect(calls).toEqual(["validate", "save", "dry run", "publish"]);
        expect(screen.container.querySelector("[role=alert]")).toBeNull();
        break;
      case "dry run mismatch":
        await alert("The dry run did not match this workflow");
        expect(calls).toEqual(["validate", "save", "dry run"]);
        break;
      case "conflict":
        await alert("The workflow changed");
        expect(calls).toEqual(["validate", "save", "dry run", "publish"]);
        break;
      case "unconfirmed":
        await alert("Could not confirm the version change");
        expect(calls).toEqual(["validate", "save", "dry run", "publish"]);
        break;
      case "foreign draft":
        await alert("open in Designer");
        expect(calls).toEqual([]);
        break;
    }
    if (mode !== "published") expect(published).not.toHaveBeenCalled();
  } finally {
    rpc.drafts = [];
    rpc.validate.mockReset();
    rpc.save.mockReset();
    rpc.dryRun.mockReset();
    rpc.publish.mockReset();
  }
});
