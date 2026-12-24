import { confirmDialogsFor } from "../../confirmDialog";
import { RegistryContext } from "@effect/atom-react";
import "../../index.css";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  createIntakeWorkflow,
  FactoryAuthoringError,
  type FactoryAuthoringSaveDraftInput,
  type WorkflowDefinitionV1,
  WorkflowDefId,
  WorkflowDraftId,
} from "@t3tools/contracts/factoryAuthoring";
import { VersionPublishBar } from "./VersionPublishBar";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  createPromptTemplateVersion,
  exportWorkflowDefinition,
  factoryAuthoringEnvironment,
  factoryTemplateEnvironment,
  publishWorkflowDraft,
  rollbackWorkflowVersion,
  runWorkflowDryRun,
  saveWorkflowDraft,
  validateWorkflowDefinition,
} from "./authoringRpc";
import { FactoryDPanels } from "./FactoryDPanels";
import { sha256Hex, workflowDefinitionDigest } from "./GraphSerializer";

const mayWrite = Atom.make(true);
const permission = vi
  .spyOn(factoryAuthoringEnvironment.publishDraft, "permissionAtom")
  .mockReturnValue(mayWrite);
const save = vi.hoisted(() => vi.fn());
const saveTemplate = vi.hoisted(() => vi.fn());
const dryRun = vi.hoisted(() => vi.fn());
const publishDraft = vi.hoisted(() => vi.fn());
const rollback = vi.hoisted(() => vi.fn());
vi.mock(import("./authoringRpc"), async (original) => ({
  ...(await original()),
  saveWorkflowDraft: save,
  createPromptTemplateVersion: saveTemplate,
  runWorkflowDryRun: dryRun,
  publishWorkflowDraft: publishDraft,
  rollbackWorkflowVersion: rollback,
  createAuthoringQueries: () =>
    ({
      listDefinitions: () => "definitions",
      listDrafts: () => "drafts",
      listEditorRoles: () => "roles",
      listTrustedActions: () => "actions",
      getDefinition: ({ input }: { input: { version: number } }) => `record:${input.version}`,
    }) as never,
}));
const queryTracker = vi.hoisted(() => ({
  responses: new Map<unknown, unknown>(),
  calls: 0,
  pending: "",
  failed: "",
  refresh: vi.fn(),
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
  useEnvironmentQuery: ((atom: unknown) => {
    queryTracker.calls += 1;
    return {
      data:
        atom === "actor-query"
          ? (queryTracker.responses.get(atom) ?? { principal: { actorId: "owner" } })
          : (queryTracker.responses.get(atom) ?? null),
      failure: null,
      isPending: queryTracker.pending === atom,
      error: queryTracker.failed === atom ? "Library offline" : null,
      refresh: () => queryTracker.refresh(atom),
    };
  }) as never,
}));

it("rechecks editor access when an operator becomes this project's owner in Designer", async () => {
  const project = (rolesByProject: Record<string, string[]>) => {
    queryTracker.responses.set("actor-query", {
      principal: { actorId: "operator", globalOperator: true, rolesByProject },
    });
    return (
      <FactoryDPanels
        projectId={ProjectId.make("alpha")}
        environmentId={EnvironmentId.make("env:operator")}
        actorRoles={["operator", "owner"]}
        defaultOpen
      />
    );
  };
  queryTracker.responses.set("roles", { callerRoles: [], callerCanViewEditor: true });
  queryTracker.refresh.mockClear();
  try {
    await using screen = await render(project({}));
    const starter = screen.getByTestId("intake-starter");
    expect(starter.query()).toBeNull();
    await screen.rerender(project({ other: ["owner"] }));
    expect(queryTracker.refresh).not.toHaveBeenCalledWith("roles");
    queryTracker.pending = "roles";
    await screen.rerender(project({ alpha: ["owner"] }));
    expect(queryTracker.refresh).toHaveBeenCalledWith("roles");
    expect(starter.query()).toBeNull();
    const checking = screen.getByText("Checking project access…");
    expect(checking.query()).not.toBeNull();
    queryTracker.pending = "";
    queryTracker.responses.set("roles", { callerRoles: ["owner"], callerCanViewEditor: true });
    await screen.rerender(project({ alpha: ["owner"] }));
    expect(checking.query()).toBeNull();
    expect(starter.element()).toBeVisible();
    expect(queryTracker.refresh.mock.calls.filter(([key]) => key === "roles")).toHaveLength(1);
  } finally {
    queryTracker.pending = "";
    queryTracker.responses.clear();
    queryTracker.refresh.mockClear();
  }
});

it.each([false, true])(
  "opens the Board default workflow link ahead of unrelated publications (published %s)",
  async (published) => {
    const projectId = ProjectId.make("alpha");
    const intake = createIntakeWorkflow(projectId);
    const other = { ...intake, workflowId: WorkflowDefId.make("check-notes"), version: 2 };
    const definitions = published ? [other, intake] : [other];
    if (published) {
      queryTracker.responses.set("drafts", {
        drafts: [
          {
            projectId,
            workflowId: intake.workflowId,
            draftId: "newer-draft",
            draftRevision: 1,
            baseVersion: 1,
            updatedBy: "other",
            definition: { ...intake, name: "Next draft" },
          },
        ],
      });
    }
    for (const definition of definitions) {
      queryTracker.responses.set(`record:${definition.version}`, {
        record: {
          definition,
          canonicalSha256: workflowDefinitionDigest(definition),
          isActive: true,
        },
      });
    }
    queryTracker.responses.set("definitions", {
      definitions: definitions.map((definition) => ({
        projectId,
        workflowId: definition.workflowId,
        activeVersion: definition.version,
        latestVersion: definition.version,
        canonicalSha256: workflowDefinitionDigest(definition),
      })),
    });
    try {
      await using screen = await render(
        <FactoryDPanels
          projectId={projectId}
          environmentId={EnvironmentId.make("env:default")}
          actorRoles={["owner"]}
          defaultOpen
        />,
        { router: "/#factory-default-workflow" },
      );
      const select = screen.getByTestId("factory-d-workflow-select");
      if (published) {
        expect(select.element()).toHaveValue(intake.workflowId);
        expect(screen.getByRole("combobox", { name: "Workflow draft" }).element()).toHaveValue("");
        expect(screen.getByTestId("intake-published").element()).toBeVisible();
        await userEvent.selectOptions(select, other.workflowId);
      } else {
        expect(screen.getByTestId("intake-starter").element()).toBeVisible();
        await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
      }
      expect(select.element()).toHaveValue(other.workflowId);
    } finally {
      queryTracker.responses.clear();
    }
  },
);

it("blocks editing an inconsistent active workflow until the saved graph reloads", async () => {
  const projectId = ProjectId.make("project-alpha");
  const definition = createIntakeWorkflow(projectId);
  const canonicalSha256 = workflowDefinitionDigest(definition);
  const changed = { ...definition, name: "Unexpected graph" };
  const panels = () => (
    <FactoryDPanels
      environmentId={EnvironmentId.make("env:d-test")}
      projectId={projectId}
      actorRoles={["owner"]}
      defaultOpen
    />
  );
  queryTracker.responses.set("definitions", {
    definitions: [
      {
        projectId,
        workflowId: definition.workflowId,
        activeVersion: 1,
        latestVersion: 1,
        canonicalSha256,
      },
    ],
  });
  try {
    queryTracker.responses.set("record:1", {
      record: { definition: changed, canonicalSha256, isActive: true },
    });
    await using screen = await render(panels());
    const canvas = screen.getByTestId("workflow-canvas-editor");
    const access = screen.getByRole("link", { name: "Review PM submission access" });
    expect(canvas.query()).toBeNull();
    expect(access.query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(queryTracker.refresh).toHaveBeenCalledWith("record:1");
    queryTracker.responses.set("record:1", {
      record: {
        definition: changed,
        canonicalSha256: workflowDefinitionDigest(changed),
        isActive: true,
      },
    });
    await screen.rerender(panels());
    expect(canvas.query()).toBeNull();
    queryTracker.responses.set("record:1", {
      record: { definition, canonicalSha256, isActive: false },
    });
    await screen.rerender(panels());
    expect(canvas.query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(queryTracker.refresh).toHaveBeenCalledWith("definitions");
    queryTracker.responses.set("drafts", {
      drafts: [
        {
          projectId,
          workflowId: definition.workflowId,
          draftId: "published-source",
          draftRevision: 1,
          baseVersion: 0,
          updatedBy: "owner",
          definition,
        },
      ],
    });
    queryTracker.responses.set("record:1", {
      record: { definition, canonicalSha256, isActive: true },
    });
    await screen.rerender(panels());
    await expect.element(canvas).toBeVisible();
    expect(screen.getByTestId("factory-d-workflow-select").element().textContent).not.toContain(
      "Draft",
    );
    expect(
      screen.getByRole("combobox", { name: "Workflow draft" }).element().textContent,
    ).toContain("published-source");
    expect(access.query()).not.toBeNull();
    queryTracker.failed = "record:1";
    await screen.rerender(panels());
    expect(screen.getByTestId("intake-published").query()).toBeNull();
  } finally {
    queryTracker.failed = "";
    queryTracker.responses.clear();
  }
});

it("reloads the inactive version cached by History when it becomes the active graph", async () => {
  const projectId = ProjectId.make("project-alpha");
  const original = createIntakeWorkflow(projectId);
  const revised = { ...original, version: 2, name: "Updated intake" };
  const record = (definition: typeof original, isActive: boolean) => ({
    definition,
    isActive,
    canonicalSha256: workflowDefinitionDigest(definition),
    publishedBy: "owner",
    publishedAtMs: 100,
  });
  const list = (active: typeof original) => ({
    definitions: [
      {
        projectId,
        workflowId: active.workflowId,
        activeVersion: active.version,
        latestVersion: 2,
        canonicalSha256: workflowDefinitionDigest(active),
      },
    ],
  });
  queryTracker.responses.set("definitions", list(revised));
  queryTracker.responses.set("record:1", { record: record(original, false) });
  queryTracker.responses.set("record:2", { record: record(revised, true) });
  rollback.mockResolvedValueOnce(
    AsyncResult.fail(
      new FactoryAuthoringError({
        reason: "active_version_conflict",
        message: "server message",
        pendingReviewRequests: ["Checkout banner"],
      }),
    ),
  );
  rollback.mockResolvedValueOnce(
    AsyncResult.fail(
      new FactoryAuthoringError({
        reason: "active_version_conflict",
        message: "Blocked",
        runningFeatures: [{ title: "Checkout review", key: "locked" }],
      }),
    ),
  );
  for (const key of ["first", "second"])
    rollback.mockResolvedValueOnce(
      AsyncResult.fail(
        new FactoryAuthoringError({
          reason: "running_features",
          message: "Confirm",
          runningFeatures: [{ title: "Feature B", key }],
        }),
      ),
    );
  const registry = AtomRegistry.make();
  rollback.mockImplementationOnce(async () => {
    queryTracker.refresh.mockImplementation((key: string) => {
      if (key === "definitions") queryTracker.responses.set(key, list(original));
      if (key === "record:1") queryTracker.responses.set(key, { record: record(original, true) });
      if (key === "record:2") queryTracker.responses.set(key, { record: record(revised, false) });
    });
    return AsyncResult.success({ previousVersion: 2, active: record(original, true) });
  });
  const panels = () => (
    <FactoryDPanels
      environmentId={EnvironmentId.make("env:rollback")}
      projectId={projectId}
      actorRoles={["owner"]}
      defaultOpen
    />
  );
  try {
    registry.set(mayWrite, false);
    await using screen = await render(
      <RegistryContext value={registry}>{panels()}</RegistryContext>,
    );
    const editor = screen.getByTestId("factory-d-panels");
    expect(editor.element().textContent).toContain("read-only connection");
    expect(screen.getByTestId("publish-bar-save-draft").query()).toBeNull();
    expect(screen.getByTestId("publish-bar-dry-run").query()).toBeNull();
    expect(screen.getByTestId("publish-bar-export-json").element()).toBeEnabled();
    expect(screen.getByTestId("publish-bar-validate").element()).toBeEnabled();
    expect(screen.getByRole("button", { name: "Design with agent" }).element()).toBeDisabled();
    expect(screen.getByTestId("workflow-library-new").element()).toBeDisabled();
    await userEvent.click(screen.getByTestId("workflow-library-history"));
    expect(screen.getByTestId("workflow-history-rollback").query()).toBeNull();
    registry.set(mayWrite, true);
    await expect.element(screen.getByLabelText("Reason for rollback")).toBeVisible();
    await userEvent.fill(screen.getByLabelText("Reason for rollback"), "Restore intake");
    const dialogs = confirmDialogsFor(window);
    using _host = { [Symbol.dispose]: dialogs.subscribe(() => {}) };
    await userEvent.click(screen.getByTestId("workflow-history-rollback"));
    await expect
      .element(screen.getByText(/Wait until these builds reach approval.*Checkout banner/))
      .toBeVisible();
    await userEvent.click(screen.getByTestId("workflow-history-rollback"));
    await expect
      .element(
        screen.getByText(
          /Wait until each of these features finishes or is stopped.*Checkout review/,
        ),
      )
      .toBeVisible();
    expect(dialogs.read().status).not.toBe("confirming");
    for (const answer of [false, true]) {
      await userEvent.click(screen.getByTestId("workflow-history-rollback"));
      await vi.waitFor(() =>
        expect(dialogs.read()).toMatchObject({
          status: "confirming",
          initialFocus: "cancel",
          message: expect.stringContaining("Feature B"),
        }),
      );
      dialogs.respond(dialogs.read(), answer);
      dialogs.completeClose(dialogs.read());
      if (!answer)
        await expect.element(screen.getByTestId("workflow-history-rollback")).toBeEnabled();
    }
    await vi.waitFor(() => expect(rollback).toHaveBeenCalledTimes(5));
    expect(rollback).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ confirmedFeatures: ["second"] }),
    );
    await expect
      .element(screen.getByTestId("publish-bar-active-version"))
      .toHaveTextContent("Active: v1");
    expect(screen.getByTestId("publish-bar-active-version").element().textContent).toContain(
      "Active: v1",
    );
  } finally {
    permission.mockReturnValue(mayWrite);
    queryTracker.refresh.mockReset();
    queryTracker.responses.clear();
  }
});

describe("FactoryDPanels (Wave 2 drop-in composite for FactoryDSlot)", () => {
  it("hides all authoring UI and skips authoring RPC queries for PM, developer, and gate_approver roles", async () => {
    queryTracker.calls = 0;

    await using screen = await render(
      <FactoryDPanels
        environmentId={EnvironmentId.make("env:d-test")}
        projectId={ProjectId.make("project-alpha")}
        actorRoles={["pm"]}
      />,
    );

    expect(screen.container.querySelector('[data-testid="factory-d-panels"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="workflow-canvas-editor"]')).toBeNull();
    expect(queryTracker.calls).toBe(0);

    // Keep all Wave 0 authoring/template RPC client wrappers verified and referenced.
    expect(typeof factoryAuthoringEnvironment.listDefinitions).toBe("function");
    expect(typeof factoryAuthoringEnvironment.getDefinition).toBe("function");
    expect(typeof factoryAuthoringEnvironment.listDrafts).toBe("function");
    expect(typeof factoryAuthoringEnvironment.listTrustedActions).toBe("function");
    expect(typeof factoryAuthoringEnvironment.listEditorRoles).toBe("function");
    expect(typeof factoryTemplateEnvironment.listTemplates).toBe("function");
    expect(typeof factoryTemplateEnvironment.getTemplateVersion).toBe("function");
    expect(typeof exportWorkflowDefinition).toBe("function");
    expect(typeof saveWorkflowDraft).toBe("function");
    expect(typeof validateWorkflowDefinition).toBe("function");
    expect(typeof publishWorkflowDraft).toBe("function");
    expect(typeof rollbackWorkflowVersion).toBe("function");
    expect(typeof runWorkflowDryRun).toBe("function");
    expect(typeof createPromptTemplateVersion).toBe("function");
  });

  it("renders admin authoring entry bar and unlocks WorkflowCanvasEditor for workflow_admin role", async () => {
    queryTracker.calls = 0;

    await using screen = await render(
      <FactoryDPanels
        environmentId={EnvironmentId.make("env:d-test")}
        projectId={ProjectId.make("project-alpha")}
        actorRoles={["workflow_admin"]}
      />,
    );

    await expect.element(screen.getByTestId("factory-d-panels")).toBeVisible();
    expect(queryTracker.calls).toBeGreaterThan(0);
    expect(screen.container.querySelector('[data-testid="workflow-canvas-editor"]')).toBeNull();

    await userEvent.click(screen.getByTestId("factory-d-toggle-canvas"));
    await expect.element(screen.getByTestId("workflow-canvas-editor")).toBeVisible();
    await expect
      .element(screen.getByTestId("publish-bar-workflow-id"))
      .toHaveTextContent("factory.intake.triage");
    await expect
      .element(screen.getByTestId("publish-bar-active-version"))
      .toHaveTextContent("Unpublished");
    await userEvent.fill(screen.getByTestId("inspector-label-input"), "Unsaved triage");
    await userEvent.click(screen.getByTestId("factory-d-toggle-canvas"));
    await userEvent.click(screen.getByTestId("factory-d-toggle-canvas"));
    await expect.element(screen.getByTestId("inspector-label-input")).toHaveValue("Unsaved triage");
  });
});

it("keeps unsaved edits when a server revision conflict is wrapped in an Effect cause", async () => {
  save.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(
        new FactoryAuthoringError({
          reason: "draft_conflict",
          message: "Draft changed",
          conflict: {
            draftId: WorkflowDraftId.make("release-review"),
            expectedBaseVersion: 1,
            currentLatestVersion: 1,
            expectedDraftRevision: 3,
            currentDraftRevision: 4,
            diffEntries: [
              {
                kind: "template_pin_modified",
                path: "pinnedTemplates.review",
                summary: "Review template changed",
                before: 2,
                after: 3,
              },
            ],
          },
        }),
      ),
    ),
  );
  await using screen = await render(
    <FactoryDPanels
      environmentId={EnvironmentId.make("env:d-test")}
      projectId={ProjectId.make("project-alpha")}
      actorRoles={["owner"]}
      defaultOpen
    />,
  );
  const input = screen.getByTestId("inspector-label-input");
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await userEvent.fill(input, "My local edits");
  await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
  await expect.element(screen.getByText("Review template changed")).toBeVisible();
  await userEvent.click(screen.getByTestId("draft-conflict-reload"));
  await expect.element(input).toHaveValue("My local edits");
  await userEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
  await expect.element(input).toHaveValue("My local edits");
  await userEvent.click(screen.getByTestId("draft-conflict-reload"));
  await userEvent.click(screen.getByRole("button", { name: "Discard local edits and reload" }));
  await expect.element(input).not.toHaveValue("My local edits");
});

it("keeps the saved canvas edits when another publication wins the race", async () => {
  let saved: WorkflowDefinitionV1 | undefined;
  let savedDraftId: WorkflowDraftId | undefined;
  save.mockImplementationOnce(
    async (_registry: unknown, _environment: unknown, input: FactoryAuthoringSaveDraftInput) => {
      saved = { ...input.definition, projectId: input.projectId };
      savedDraftId = input.draftId;
      return AsyncResult.success({
        draft: {
          draftId: input.draftId,
          workflowId: input.definition.workflowId,
          projectId: input.projectId,
          baseVersion: input.expectedBaseVersion,
          draftRevision: (input.expectedDraftRevision ?? 0) + 1,
          definition: saved,
          updatedBy: "owner",
          updatedAtMs: 2,
        },
      });
    },
  );
  dryRun.mockImplementationOnce(async () =>
    AsyncResult.success({
      report: {
        dryRunId: "reviewed",
        workflowId: saved!.workflowId,
        draftOrVersion: { kind: "draft", draftId: savedDraftId, draftRevision: 1 },
        canonicalSha256: workflowDefinitionDigest(saved!),
        sandboxIsolationVerified: true,
        status: "passed",
        stepTraces: [],
        fakeEffectReceipts: [],
        blockedEgressAttempts: 0,
      },
    }),
  );
  publishDraft.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(
        new FactoryAuthoringError({
          reason: "draft_conflict",
          message: "Another owner published first",
          conflict: {
            draftId: WorkflowDraftId.make("library-factory.intake.triage"),
            expectedBaseVersion: 0,
            currentLatestVersion: 1,
            expectedDraftRevision: 1,
            currentDraftRevision: 1,
            diffEntries: [
              {
                kind: "node_modified",
                path: "nodes.refine.label",
                summary: "Another owner renamed a step",
                before: "Refine",
                after: "Theirs",
              },
            ],
          },
        }),
      ),
    ),
  );
  await using screen = await render(
    <FactoryDPanels
      environmentId={EnvironmentId.make("env:d-test")}
      projectId={ProjectId.make("project-alpha")}
      actorRoles={["owner"]}
      defaultOpen
    />,
  );
  const input = screen.getByTestId("inspector-label-input");
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await userEvent.fill(input, "My saved edit");
  await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
  await userEvent.click(screen.getByTestId("publish-bar-dry-run"));
  await userEvent.click(screen.getByTestId("publish-bar-publish"));
  await userEvent.click(screen.getByRole("button", { name: "Confirm publish v1" }));
  await expect.element(screen.getByText("Another owner renamed a step")).toBeVisible();
  expect(publishDraft).toHaveBeenCalledOnce();
  await expect.element(input).toHaveValue("My saved edit");
  await userEvent.click(screen.getByTestId("draft-conflict-reload"));
  await userEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
  await expect.element(input).toHaveValue("My saved edit");
});

it.each([
  ["en", "Publish revision 3 as v2?", "Confirm publish v2"],
  ["es", "¿Publicar la revisión 3 como v2?", "Confirmar publicación de v2"],
] as const)(
  "asks for confirmation before publishing a saved revision (%s)",
  async (locale, review, confirm) => {
    const publish = vi.fn();
    await using screen = await render(
      <VersionPublishBar
        workflowId={WorkflowDefId.make("release-review")}
        draftRevision={3}
        activeVersion={1}
        baseVersion={1}
        publishedVersions={[1]}
        dirty={false}
        onPublish={publish}
      />,
      { locale },
    );
    await userEvent.click(screen.getByTestId("publish-bar-publish"));
    expect(publish).not.toHaveBeenCalled();
    expect(screen.getByRole("status").element().textContent).toContain(review);
    await userEvent.click(screen.getByRole("button", { name: confirm }));
    expect(publish).toHaveBeenCalledOnce();
  },
);

it.each(["save", "publish"])(
  "keeps the current canvas when another workflow finishes a %s",
  async (action) => {
    const projectId = ProjectId.make("project-alpha");
    const pending = Promise.withResolvers<void>();
    const drafts = ["first", "second"].map((id) => ({
      draftId: WorkflowDraftId.make(id + "-draft"),
      workflowId: WorkflowDefId.make(id),
      projectId,
      baseVersion: 0,
      draftRevision: 1,
      definition: {
        ...createIntakeWorkflow(projectId),
        workflowId: WorkflowDefId.make(id),
        name: id,
      },
      updatedBy: "owner",
      updatedAtMs: 1,
    }));
    queryTracker.responses.set("drafts", { drafts });
    const first = drafts[0]!;
    if (action === "save") {
      save.mockImplementationOnce(async () => {
        await pending.promise;
        return AsyncResult.success({ draft: { ...first, draftRevision: 2, updatedAtMs: 2 } });
      });
    } else {
      const canonicalSha256 = workflowDefinitionDigest(first.definition);
      dryRun.mockResolvedValueOnce(
        AsyncResult.success({
          report: {
            dryRunId: "reviewed",
            workflowId: first.workflowId,
            draftOrVersion: { kind: "draft", draftId: first.draftId, draftRevision: 1 },
            canonicalSha256,
            sandboxIsolationVerified: true,
            status: "passed",
            stepTraces: [],
            fakeEffectReceipts: [],
            blockedEgressAttempts: 0,
          },
        }),
      );
      publishDraft.mockImplementationOnce(async () => {
        await pending.promise;
        return AsyncResult.success({
          published: {
            definition: first.definition,
            canonicalSha256,
            reviewedDryRunId: "reviewed",
            isActive: true,
            publishedBy: "owner",
            publishedAtMs: 2,
          },
        });
      });
    }
    const dirty = vi.fn();
    try {
      await using screen = await render(
        <FactoryDPanels
          environmentId={EnvironmentId.make("env:d-test")}
          projectId={projectId}
          actorRoles={["owner"]}
          defaultOpen
          onDirtyChange={dirty}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
      const workflow = screen.getByTestId("factory-d-workflow-select");
      if (action === "publish") {
        await userEvent.click(screen.getByTestId("publish-bar-dry-run"));
        await userEvent.click(screen.getByTestId("publish-bar-publish"));
        await userEvent.click(screen.getByRole("button", { name: "Confirm publish v1" }));
      } else await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
      await userEvent.selectOptions(workflow, "second");
      const label = screen.getByTestId("inspector-label-input");
      if (action === "save") {
        await userEvent.fill(label, "In progress on second");
        expect(dirty).toHaveBeenLastCalledWith(true);
      }
      queryTracker.refresh.mockClear();
      pending.resolve();
      await vi.waitFor(() => expect(queryTracker.refresh).toHaveBeenCalledWith("drafts"));
      await expect.element(workflow).toHaveValue("second");
      if (action === "save") {
        expect(dirty).toHaveBeenLastCalledWith(true);
        await expect.element(label).toHaveValue("In progress on second");
      }
    } finally {
      pending.resolve();
      queryTracker.responses.clear();
    }
  },
);

it("keeps prompt edits until the server confirms the author's next template version", async () => {
  const projectId = ProjectId.make("project-alpha");
  const dirty = vi.fn();
  await using screen = await render(
    <FactoryDPanels
      environmentId={EnvironmentId.make("env:d-test")}
      projectId={projectId}
      actorRoles={["owner"]}
      defaultOpen
      onDirtyChange={dirty}
    />,
  );
  const body = "Review {{requestId}}";
  const receipt = (authorId: string, version: number) =>
    AsyncResult.success({
      template: {
        projectId,
        templateId: "refiner",
        body,
        contentSha256: sha256Hex(body),
        authorId,
        version,
        createdAtMs: 1,
      },
    });
  saveTemplate
    .mockResolvedValueOnce(receipt("another-editor", 2))
    .mockResolvedValueOnce(receipt("owner", 3))
    .mockResolvedValueOnce(receipt("owner", 2));
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await screen.getByTestId("canvas-tab-templates").click();
  const editor = screen.getByTestId("template-body-textarea");
  const submit = screen.getByTestId("template-save-version-button");
  await editor.fill(body);
  for (const version of [2, 3]) {
    await submit.click();
    expect(dirty).toHaveBeenLastCalledWith(true);
    expect(editor.element()).toHaveValue(body);
    expect(screen.getByTestId("template-pin-refiner-v" + version).query()).toBeNull();
    await expect.element(screen.getByTestId("template-error")).toBeVisible();
  }
  await submit.click();
  await expect.element(screen.getByTestId("template-pin-refiner-v2")).toBeVisible();
  expect(dirty).toHaveBeenLastCalledWith(false);
});

it("keeps a lane name and its original revision when a newer draft arrives before blur", async () => {
  const projectId = ProjectId.make("project-alpha");
  const definition = createIntakeWorkflow(projectId);
  const draft = {
    draftId: WorkflowDraftId.make("editing-lanes"),
    workflowId: definition.workflowId,
    projectId,
    baseVersion: 0,
    draftRevision: 1,
    definition,
    updatedBy: "owner",
    updatedAtMs: 1,
  };
  const dirty = vi.fn();
  const panels = () => (
    <FactoryDPanels
      environmentId={EnvironmentId.make("env:d-test")}
      projectId={projectId}
      actorRoles={["owner"]}
      defaultOpen
      onDirtyChange={dirty}
    />
  );
  try {
    queryTracker.responses.set("drafts", { drafts: [draft] });
    await using screen = await render(panels());
    await userEvent.click(screen.getByTestId("canvas-tab-pipeline"));
    const lane = screen.getByRole("textbox", { name: "Lane name 1" });
    const original = (lane.element() as HTMLInputElement).value;
    await userEvent.fill(lane, "Cancel this name");
    await userEvent.keyboard("{Escape}");
    await expect.element(lane).toHaveValue(original);
    expect(dirty).toHaveBeenLastCalledWith(false);
    await expect.element(screen.getByTestId("publish-bar-dry-run")).toBeEnabled();
    await userEvent.fill(lane, "Review design");
    await expect.element(lane).toHaveFocus();
    queryTracker.responses.set("drafts", { drafts: [{ ...draft, draftRevision: 2 }] });
    await screen.rerender(panels());
    await expect.element(lane).toHaveValue("Review design");
    expect(dirty).toHaveBeenLastCalledWith(true);
    await expect.element(screen.getByTestId("publish-bar-dry-run")).toBeDisabled();
    save.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Conflicting change"))));
    await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
    expect(save.mock.calls.at(-1)?.[2]).toMatchObject({
      expectedDraftRevision: 1,
      definition: {
        nodes: expect.arrayContaining([
          expect.objectContaining({
            extensions: expect.objectContaining({ factoryLaneName: "Review design" }),
          }),
        ]),
      },
    });
    await expect.element(lane).toHaveValue("Review design");
  } finally {
    queryTracker.responses.clear();
  }
});

it("keeps local changes until the save receipt matches the submitted graph", async () => {
  const projectId = ProjectId.make("project-alpha");
  const dirty = vi.fn();
  await using screen = await render(
    <FactoryDPanels
      environmentId={EnvironmentId.make("env:d-test")}
      projectId={projectId}
      actorRoles={["owner"]}
      defaultOpen
      onDirtyChange={dirty}
    />,
  );
  const input = screen.getByTestId("inspector-label-input");
  await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
  await userEvent.fill(input, "Edited locally");
  const receipt =
    (mismatch: "graph" | "author" | null) =>
    (
      _registry: unknown,
      _env: unknown,
      { definition, draftId }: Parameters<typeof saveWorkflowDraft>[2],
    ) =>
      AsyncResult.success({
        draft: {
          draftId,
          workflowId: definition.workflowId,
          projectId,
          baseVersion: 0,
          draftRevision: 1,
          definition:
            mismatch === "graph" ? { ...definition, name: "Someone else's draft" } : definition,
          updatedBy: mismatch === "author" ? "another-editor" : "owner",
          updatedAtMs: 1,
        },
      });
  save
    .mockImplementationOnce(receipt("graph"))
    .mockImplementationOnce(receipt("author"))
    .mockImplementationOnce(receipt(null));
  const submit = screen.getByTestId("publish-bar-save-draft");
  await userEvent.click(submit);
  expect(dirty).toHaveBeenLastCalledWith(true);
  await expect.element(input).toHaveValue("Edited locally");
  await expect.element(screen.getByTestId("canvas-notice")).toBeVisible();
  await userEvent.click(submit);
  expect(dirty).toHaveBeenLastCalledWith(true);
  await expect.element(input).toHaveValue("Edited locally");
  await userEvent.click(submit);
  const first = save.mock.calls.at(-3)?.[2];
  expect(first.draftId).toBeTruthy();
  expect(save.mock.calls.at(-1)?.[2]).toEqual(first);
  expect(dirty).toHaveBeenLastCalledWith(false);
  await expect.element(input).toHaveValue("Edited locally");
});

it("waits for an empty library before offering the intake starter and keeps edits on refresh failure", async () => {
  const panels = () => (
    <FactoryDPanels
      environmentId={EnvironmentId.make("slow-library")}
      projectId={ProjectId.make("project-alpha")}
      actorRoles={["owner"]}
      defaultOpen
    />
  );
  try {
    queryTracker.pending = "definitions";
    await using screen = await render(panels());
    const field = screen.getByTestId("inspector-label-input");
    expect(field.query()).toBeNull();
    await expect.element(screen.getByText("Loading versions…")).toBeVisible();
    queryTracker.pending = "drafts";
    await screen.rerender(panels());
    expect(field.query()).toBeNull();
    queryTracker.pending = "";
    queryTracker.failed = "drafts";
    await screen.rerender(panels());
    expect(field.query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(queryTracker.refresh).toHaveBeenCalledWith("drafts");
    queryTracker.failed = "";
    await screen.rerender(panels());
    await userEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    await userEvent.fill(field, "Keep this graph");
    queryTracker.failed = "definitions";
    await screen.rerender(panels());
    await expect.element(field).toHaveValue("Keep this graph");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(queryTracker.refresh).toHaveBeenCalledWith("definitions");
  } finally {
    queryTracker.failed = "";
    queryTracker.pending = "";
  }
});
