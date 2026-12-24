import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  DryRunId,
  TrustedActionId,
  WorkflowDefId,
  WorkflowDraftId,
  WorkflowNodeId,
  type DryRunReport,
  type TrustedActionDescriptor,
  type WorkflowDefinitionV1,
  type WorkflowDraftConflict,
  type WorkflowValidationResult,
} from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { PromptTemplateVersionRecord } from "@t3tools/contracts/factoryPromptTemplates";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { describe, expect, it, vi } from "vite-plus/test";
import "../../index.css";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { computeSemanticEquivalence } from "./GraphSerializer";
import { WorkflowCanvasEditor } from "./WorkflowCanvasEditor";

const TRUSTED_SHA = Sha256Hex.make("f".repeat(64));

function makeSampleDefinition(): WorkflowDefinitionV1 {
  const nStep = WorkflowNodeId.make("step-build");
  const nGate = WorkflowNodeId.make("gate-approval");
  const nTrusted = WorkflowNodeId.make("trusted-sign");

  return {
    schemaVersion: 1,
    workflowId: WorkflowDefId.make("feature-verified-preview"),
    version: PositiveInt.make(2),
    projectId: ProjectId.make("project-alpha"),
    name: TrimmedNonEmptyString.make("Feature Verified Preview"),
    entryNodeId: nStep,
    pinnedTemplates: {
      refiner: PositiveInt.make(1),
      builder: PositiveInt.make(1),
    },
    nodes: [
      {
        nodeId: nStep,
        kind: "step",
        label: TrimmedNonEmptyString.make("Build Feature"),
        templateId: "builder",
        budget: {
          maxTurns: PositiveInt.make(10),
          maxDurationMs: PositiveInt.make(120_000),
          maxCostUsd: 1.75,
        },
        extensions: { "x.step.origin": "c2-pilot" },
      },
      {
        nodeId: nGate,
        kind: "approval_gate",
        label: TrimmedNonEmptyString.make("PM Approval Gate"),
        approvalGate: {
          gateId: TrimmedNonEmptyString.make("gate:pm-approval"),
          requiredRole: "pm",
          promptTitle: TrimmedNonEmptyString.make("Approve preview launch"),
          removableOnlyWithPermission: "remove_approval_gate",
        },
      },
      {
        nodeId: nTrusted,
        kind: "trusted_action",
        label: TrimmedNonEmptyString.make("Sign Artifact"),
        trustedAction: {
          actionId: TrustedActionId.make("action.sign.artifact"),
          version: PositiveInt.make(2),
          contentSha256: TRUSTED_SHA,
          displayLabel: TrimmedNonEmptyString.make("Sign Artifact"),
          editable: false,
        },
      },
    ],
    edges: [
      {
        edgeId: TrimmedNonEmptyString.make("e1"),
        fromNodeId: nStep,
        toNodeId: nGate,
      },
      {
        edgeId: TrimmedNonEmptyString.make("e2"),
        fromNodeId: nGate,
        toNodeId: nTrusted,
      },
    ],
    layout: {
      [nStep]: { x: 40, y: 40 },
      [nGate]: { x: 300, y: 40 },
      [nTrusted]: { x: 560, y: 40 },
    },
    extensions: {
      "x.pilot.graph": "feature-verified-preview",
      "x.nested": { preserved: true },
    },
  };
}

describe("WorkflowCanvasEditor (D-3..D-10 interactive canvas)", () => {
  it("navigates a long graph without editing and restores saved positions across zoom and history", async () => {
    await page.viewport(1440, 950);
    const sample = makeSampleDefinition();
    const nodes = Array.from({ length: 40 }, (_, index) => ({
      kind: "step" as const,
      nodeId: WorkflowNodeId.make("build-" + index),
      label: TrimmedNonEmptyString.make("Build package " + index),
      templateId: "builder" as const,
    }));
    const definition = {
      ...sample,
      entryNodeId: nodes[0]!.nodeId,
      nodes,
      layout: Object.fromEntries(
        nodes.map(({ nodeId }, i) => [nodeId, { x: 48 + i * 336, y: 48 }]),
      ),
      edges: nodes.slice(1).map(({ nodeId }, i) => ({
        edgeId: TrimmedNonEmptyString.make("link-" + i),
        fromNodeId: nodes[i]!.nodeId,
        toNodeId: nodeId,
      })),
    };
    const save = vi.fn((_draft: WorkflowDefinitionV1) => ({ draftRevision: 2 }));
    await using screen = await render(
      <WorkflowCanvasEditor definition={definition} onSaveDraft={save} />,
    );
    const undo = screen.getByRole("button", { name: "Undo" });
    await userEvent.click(screen.getByTestId("canvas-auto-layout"));
    await expect.element(undo).toBeDisabled();
    await expect.element(screen.getByTestId("canvas-port-build-0-next")).toBeDisabled();
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Jump to node" }),
      "build-34",
    );
    const card = screen.getByTestId("canvas-node-build-35");
    const select = screen.getByTestId("canvas-node-select-build-35");
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(select).toHaveFocus();
    await expect.element(undo).toBeDisabled();
    const box = screen.getByRole("region", { name: "Workflow graph" }).element();
    for (const name of ["Zoom in", "Zoom out", "Reset zoom"]) {
      await userEvent.click(screen.getByRole("button", { name }));
      const rect = card.element().getBoundingClientRect();
      expect(rect.left).toBeGreaterThan(box.getBoundingClientRect().left);
      expect(rect.right).toBeLessThan(box.getBoundingClientRect().right);
    }
    await expect.element(screen.getByTestId("canvas-edge-pill-link-34")).toBeVisible();
    await expect.element(screen.getByTestId("canvas-edge-pill-link-0")).not.toBeInTheDocument();
    await userEvent.keyboard("{Shift>}{ArrowDown}{/Shift}");
    await expect.element(card).toHaveAttribute("data-pos-y", "56");
    await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
    expect(save.mock.calls[0]?.[0].layout[WorkflowNodeId.make("build-35")]?.y).toBe(56);
    await userEvent.click(select);
    await userEvent.keyboard("{Control>}z{/Control}");
    await expect.element(card).toHaveAttribute("data-pos-y", "48");
    await expect.element(screen.getByTestId("publish-bar-dirty-badge")).toBeVisible();
    await userEvent.keyboard("{Control>}y{/Control}");
    await expect.element(card).toHaveAttribute("data-pos-y", "56");
    await expect.element(screen.getByTestId("publish-bar-dirty-badge")).not.toBeInTheDocument();
    await userEvent.keyboard("{Control>}z{/Control}{Shift>}{ArrowRight}{/Shift}");
    await expect.element(screen.getByRole("button", { name: "Redo" })).toBeDisabled();
  });

  it("requires explicit review before bypassing an approval and recovers the original route", async () => {
    await page.viewport(1440, 950);
    const save = vi.fn((_draft: WorkflowDefinitionV1) => ({ draftRevision: 2 }));
    await using screen = await render(
      <WorkflowCanvasEditor definition={makeSampleDefinition()} onSaveDraft={save} />,
    );
    const port = screen.getByTestId("canvas-port-step-build-next");
    await userEvent.click(port);
    await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
    await expect.element(screen.getByTestId("edge-add-button")).toBeDisabled();
    await userEvent.dragAndDrop(port, screen.getByTestId("canvas-node-select-trusted-sign"));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(page.getByRole("alertdialog").element().textContent).toContain("approval gate");
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
    await userEvent.selectOptions(screen.getByTestId("edge-to-select"), "trusted-sign");
    await userEvent.click(screen.getByTestId("edge-add-button"));
    await userEvent.click(page.getByRole("button", { name: "Confirm reroute" }));
    expect(screen.getByTestId("canvas-edge-pill-e1").element().textContent).toContain(
      "trusted-sign",
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
    expect(save.mock.calls[0]?.[0].edges).toEqual(makeSampleDefinition().edges);
  });

  it("does not let history remove a newly saved protected approval gate", async () => {
    const save = vi.fn((_draft: WorkflowDefinitionV1) => ({ draftRevision: 2 }));
    await using screen = await render(
      <WorkflowCanvasEditor definition={makeSampleDefinition()} onSaveDraft={save} />,
    );
    await userEvent.click(screen.getByTestId("palette-add-approval_gate"));
    await userEvent.selectOptions(screen.getByTestId("edge-to-select"), "trusted-sign");
    await userEvent.click(screen.getByTestId("edge-add-button"));
    await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
    expect(save.mock.calls[0]?.[0].edges.at(-1)?.fromNodeId).toBe("approval_gate-4");
    const undo = screen.getByRole("button", { name: "Undo" });
    await userEvent.click(undo);
    await userEvent.click(undo);
    await expect.element(screen.getByTestId("canvas-notice")).toBeVisible();
    await expect.element(screen.getByTestId("canvas-node-approval_gate-4")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Redo" }));
    await expect.element(screen.getByTestId("publish-bar-dirty-badge")).not.toBeInTheDocument();
  });

  it("persists lane order while preserving the downstream approval and trusted action", async () => {
    await page.viewport(1280, 850);
    const save = vi.fn((_draft: WorkflowDefinitionV1) => ({ draftRevision: 2 }));
    await using screen = await render(
      <WorkflowCanvasEditor definition={makeSampleDefinition()} onSaveDraft={save} />,
    );
    await userEvent.click(screen.getByTestId("canvas-tab-pipeline"));
    for (const [button, label] of [
      ["Add step", "Inspect request"],
      ["Add lane", "Check result"],
    ] as const) {
      await userEvent.click(screen.getByRole("button", { name: button, exact: true }));
      await userEvent.fill(screen.getByRole("textbox", { name: "Step name" }), label);
      await userEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    }
    await userEvent.dragAndDrop(
      screen.getByTestId("pipeline-step-agent-1"),
      screen.getByTestId("pipeline-step-step-build"),
    );
    await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
    const draft = save.mock.calls[0]![0];
    expect(draft.entryNodeId).toBe("agent-1");
    expect(Object.fromEntries(draft.edges.map((edge) => [edge.fromNodeId, edge.toNodeId]))).toEqual(
      {
        "agent-1": "step-build",
        "step-build": "agent-2",
        "agent-2": "gate-approval",
        "gate-approval": "trusted-sign",
      },
    );
    expect(draft.nodes.find((node) => node.nodeId === "agent-2")?.extensions?.factoryLaneName).toBe(
      "Check result",
    );
  });
  it("moves focus from a keyboard output activation to the destination picker", async () => {
    const sample = makeSampleDefinition();
    await using screen = await render(
      <WorkflowCanvasEditor definition={{ ...sample, edges: [] }} />,
    );
    await userEvent.click(screen.getByTestId("canvas-node-select-step-build"));
    await userEvent.keyboard("{Tab}");
    await expect.element(screen.getByTestId("canvas-port-step-build-next")).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByTestId("edge-to-select")).toHaveFocus();
    await expect.element(screen.getByTestId("edge-add-button")).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
  });

  it("moves cards and routes primitive branch values with pointer, keyboard, undo and redo", async () => {
    await page.viewport(1440, 950);
    const sample = makeSampleDefinition();
    const source = sample.entryNodeId;
    const definition: WorkflowDefinitionV1 = {
      ...sample,
      nodes: [
        { kind: "branch", nodeId: source, label: "Check result", conditionExpr: "input.status" },
        ...sample.nodes.slice(1),
      ],
      edges: [],
    };
    const save = vi.fn((_draft: WorkflowDefinitionV1) => ({ draftRevision: 2 }));
    await using screen = await render(
      <WorkflowCanvasEditor definition={definition} onSaveDraft={save} />,
    );
    const node = screen.getByTestId("canvas-node-select-step-build");
    const gate = screen.getByTestId("canvas-node-select-gate-approval");
    await userEvent.dragAndDrop(screen.getByTestId("canvas-port-step-build-success"), gate);
    await expect
      .element(screen.getByTestId("canvas-svg-edge-edge:step-build->gate-approval:1"))
      .toBeInTheDocument();
    const graphTab = screen.getByTestId("canvas-tab-graph");
    await expect.element(graphTab).toHaveTextContent("Visual Canvas · Nodes 3 · Routes 1");
    await userEvent.selectOptions(screen.getByTestId("edge-condition-select"), "blocked");
    await userEvent.selectOptions(screen.getByTestId("edge-to-select"), "trusted-sign");
    await userEvent.click(screen.getByTestId("edge-add-button"));
    await expect.element(graphTab).toHaveTextContent("Visual Canvas · Nodes 3 · Routes 2");
    await userEvent.click(screen.getByTestId("canvas-auto-layout"));
    await userEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
    await userEvent.dragAndDrop(node, gate);
    const card = screen.getByTestId("canvas-node-step-build");
    expect(Number(card.element().getAttribute("data-pos-x"))).toBeGreaterThan(200);
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await expect.element(card).toHaveAttribute("data-pos-x", "48");
    await userEvent.click(node);
    await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
    await expect.element(card).toHaveAttribute("data-pos-x", "56");
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await userEvent.click(screen.getByRole("button", { name: "Redo" }));
    await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
    expect(save.mock.calls[0]?.[0].edges.map((e) => [e.condition, e.toNodeId])).toEqual([
      ["success", "gate-approval"],
      ["blocked", "trusted-sign"],
    ]);
    expect(save.mock.calls[0]?.[0].layout[source]?.x).toBe(56);
  });
  it("rejects malformed simulated results and passes validated input to the sandbox", async () => {
    const run = vi.fn();
    await using screen = await render(
      <WorkflowCanvasEditor definition={makeSampleDefinition()} onDryRun={run} />,
    );
    await userEvent.click(screen.getByText("Dry run input"));
    const sample = screen.getByTestId("canvas-sample-input");
    await userEvent.fill(sample, '{"outputs":false}');
    await userEvent.click(screen.getByTestId("publish-bar-dry-run"));
    await expect.element(screen.getByTestId("canvas-notice")).toBeVisible();
    expect(run).not.toHaveBeenCalled();
    for (const invalid of [
      '{"outputs":{"step-build":{"passed":false,"pass\\u0065d":true}}}',
      '{"outputs":{"step-build":{"count":9007199254740993}}}',
    ]) {
      await userEvent.fill(sample, invalid);
      await userEvent.click(screen.getByTestId("publish-bar-dry-run"));
      expect(run).not.toHaveBeenCalled();
      expect(sample.element()).toHaveValue(invalid);
      await expect.element(screen.getByTestId("canvas-notice")).toBeVisible();
    }
    const payload = { outputs: { "step-build": { passed: true } }, status: "success" };
    await userEvent.fill(sample, JSON.stringify(payload));
    await userEvent.click(screen.getByTestId("publish-bar-dry-run"));
    expect(run).toHaveBeenCalledWith(expect.anything(), payload);
  });

  it("keeps edits after a failed save and prevents publishing or simulating a stale draft", async () => {
    await using screen = await render(
      <WorkflowCanvasEditor
        definition={makeSampleDefinition()}
        draftRevision={1}
        onSaveDraft={() => ({})}
        onDryRun={vi.fn()}
        onPublish={vi.fn()}
      />,
    );
    await userEvent.fill(screen.getByTestId("inspector-label-input"), "Unsaved build");
    await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
    await expect.element(screen.getByTestId("canvas-notice")).toBeVisible();
    await expect.element(screen.getByTestId("publish-bar-dirty-badge")).toBeVisible();
    await expect.element(screen.getByTestId("publish-bar-dry-run")).toBeDisabled();
    await expect.element(screen.getByTestId("publish-bar-publish")).toBeDisabled();
  });

  it("renders opaque locked trusted_action card, enforces lossless round-trip save, displays DraftConflictModal structural diff, and operates VersionPublishBar & PromptTemplateEditor", async () => {
    const definition = makeSampleDefinition();
    const conflict: WorkflowDraftConflict = {
      draftId: WorkflowDraftId.make("draft:1"),
      expectedBaseVersion: NonNegativeInt.make(1),
      currentLatestVersion: NonNegativeInt.make(2),
      expectedDraftRevision: NonNegativeInt.make(1),
      currentDraftRevision: NonNegativeInt.make(3),
      diffEntries: [
        {
          kind: "budget_modified",
          path: "nodes[step-build].budget",
          nodeId: WorkflowNodeId.make("step-build"),
          summary: "maxTurns changed from 8 to 10 by concurrent admin",
          before: { maxTurns: 8 },
          after: { maxTurns: 10 },
        },
      ],
    };

    const validationResult: WorkflowValidationResult = {
      valid: true,
      issues: [],
    };
    const dryRunReport: DryRunReport = {
      dryRunId: DryRunId.make("dryrun-42"),
      canonicalSha256: Sha256Hex.make("a".repeat(64)),
      workflowId: definition.workflowId,
      draftOrVersion: { kind: "version", version: PositiveInt.make(2) },
      status: "passed",
      stepTraces: [
        {
          seq: PositiveInt.make(1),
          nodeId: WorkflowNodeId.make("step-build"),
          nodeKind: "step",
          status: "completed",
          durationMs: NonNegativeInt.make(5),
          summary: "Simulated step",
        },
      ],
      fakeEffectReceipts: [],
      sandboxIsolationVerified: true,
      blockedEgressAttempts: NonNegativeInt.make(0),
      startedAtMs: NonNegativeInt.make(1_700_000_000_000),
      completedAtMs: NonNegativeInt.make(1_700_000_000_005),
      failureMessage: null,
    };

    const trustedActions: ReadonlyArray<TrustedActionDescriptor> = [
      {
        actionId: TrustedActionId.make("action.sign.artifact"),
        version: PositiveInt.make(2),
        scriptRelPath: TrimmedNonEmptyString.make("scripts/trusted/sign.ts"),
        contentSha256: TRUSTED_SHA,
        displayLabel: TrimmedNonEmptyString.make("Sign Artifact"),
        description: "Operator-verified artifact signer",
        registeredAtMs: NonNegativeInt.make(1_700_000_000_000),
      },
    ];

    const templates: ReadonlyArray<PromptTemplateVersionRecord> = [
      {
        projectId: definition.projectId,
        templateId: "refiner",
        version: PositiveInt.make(1),
        body: TrimmedNonEmptyString.make("Refine PM request cleanly."),
        contentSha256: Sha256Hex.make("1".repeat(64)),
        authorId: SteeringAuthorId.make("admin-1"),
        createdAtMs: NonNegativeInt.make(1_700_000_000_000),
        note: "Initial built-in version",
      },
    ];

    let capturedSaveDef: WorkflowDefinitionV1 | null = null;
    const onSaveDraft = vi.fn(async (saved: WorkflowDefinitionV1) => {
      capturedSaveDef = saved;
      return { conflict };
    });
    const onValidate = vi.fn(async () => validationResult);
    const onDryRun = vi.fn(async () => dryRunReport);
    const onPublish = vi.fn(async () => ({ activeVersion: PositiveInt.make(3) }));
    const onRollback = vi.fn(async () => undefined);
    const onCreateTemplateVersion = vi.fn(async () => undefined);

    await using screen = await render(
      <WorkflowCanvasEditor
        definition={definition}
        activeVersion={PositiveInt.make(2)}
        baseVersion={2}
        publishedVersions={[PositiveInt.make(1), PositiveInt.make(2)]}
        trustedActions={trustedActions}
        templates={templates}
        canRemoveApprovalGate={false}
        onSaveDraft={onSaveDraft}
        onValidate={onValidate}
        onDryRun={onDryRun}
        onPublish={onPublish}
        onRollback={onRollback}
        onCreateTemplateVersion={onCreateTemplateVersion}
      />,
    );

    // 1. Opaque trusted_action card shows lock badge, actionId, version, truncated sha256, non-editable.
    await expect
      .element(screen.getByTestId("trusted-action-lock-badge-trusted-sign"))
      .toBeVisible();
    expect(
      screen.getByTestId("trusted-action-lock-badge-trusted-sign").element().textContent,
    ).toContain("Locked · Trusted Action");
    expect(screen.getByTestId("trusted-action-id-trusted-sign").element().textContent).toContain(
      "action.sign.artifact",
    );
    expect(screen.getByTestId("trusted-action-sha-trusted-sign").element().textContent).toContain(
      "ffffffffffff…",
    );

    // Select trusted_action node -> inspector renders read-only notice with no editable inputs.
    await userEvent.click(screen.getByTestId("canvas-node-select-trusted-sign"));
    await expect
      .element(screen.getByTestId("trusted-action-readonly-notice-trusted-sign"))
      .toBeVisible();
    expect(screen.container.querySelector('[data-testid="inspector-label-input"]')).toBeNull();

    // Select approval_gate node -> shows protected permission badge and disabled Remove button.
    await userEvent.click(screen.getByTestId("canvas-node-select-gate-approval"));
    await expect.element(screen.getByTestId("inspector-approval-gate-permission")).toBeVisible();
    expect(
      screen.getByTestId("inspector-approval-gate-permission").element().textContent,
    ).toContain("remove_approval_gate: required (protected)");
    await expect.element(screen.getByTestId("inspector-remove-node-button")).toBeDisabled();

    // 2. Save draft -> lossless round-trip asserted + DraftConflictModal displays exact structural diff!
    await userEvent.click(screen.getByTestId("publish-bar-save-draft"));
    expect(onSaveDraft).toHaveBeenCalledTimes(1);
    expect(capturedSaveDef).not.toBeNull();
    expect(computeSemanticEquivalence(definition, capturedSaveDef!).equivalent).toBe(true);

    await expect.element(screen.getByTestId("draft-conflict-modal")).toBeVisible();
    expect(screen.getByTestId("draft-conflict-diff-entry-0").element().textContent).toContain(
      "maxTurns changed from 8 to 10 by concurrent admin",
    );
    await userEvent.click(screen.getByTestId("draft-conflict-dismiss"));

    // 3. VersionPublishBar controls: Validate, Dry Run, Publish, Rollback, Export JSON/YAML.
    await userEvent.click(screen.getByTestId("publish-bar-validate"));
    await expect.element(screen.getByTestId("publish-bar-validation-result")).toBeVisible();
    expect(screen.getByTestId("publish-bar-validation-result").element().textContent).toContain(
      "Validation passed",
    );

    await userEvent.click(screen.getByTestId("publish-bar-dry-run"));
    await expect.element(screen.getByTestId("publish-bar-dry-run-result")).toBeVisible();
    expect(screen.getByTestId("publish-bar-dry-run-result").element().textContent).toContain(
      "Sandbox isolated",
    );
    const review = screen.getByTestId("publish-bar-dry-run-result");
    expect(review.element().textContent).toContain("Passed");
    expect(review.element().textContent).toContain(dryRunReport.canonicalSha256);
    await userEvent.click(review.getByText("Workflow steps"));
    await expect.element(review.getByText("Simulated step")).toBeVisible();
    expect(review.element().textContent).toContain("step-build");

    await userEvent.click(screen.getByTestId("publish-bar-publish"));
    expect(onPublish).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByTestId("publish-bar-rollback-button"));
    expect(onRollback).toHaveBeenCalledWith(1, "rollback_from_canvas");

    await userEvent.click(screen.getByTestId("publish-bar-export-yaml"));
    await expect.element(screen.getByTestId("publish-bar-export-preview")).toBeVisible();
    expect(screen.getByTestId("publish-bar-export-preview").element().textContent).toContain(
      "feature-verified-preview",
    );

    // 4. Switch to Prompt Templates tab and create v2 of `refiner`.
    await userEvent.click(screen.getByTestId("canvas-tab-templates"));
    await expect.element(screen.getByTestId("prompt-template-editor")).toBeVisible();
    await expect.element(screen.getByTestId("template-version-refiner-v1")).toBeVisible();
    await userEvent.click(screen.getByTestId("template-save-version-button"));
    expect(onCreateTemplateVersion).toHaveBeenCalledTimes(1);
  });
});

it("clears stale previews on a failed export and keeps unsaved edits for retry", async () => {
  const output = vi
    .fn()
    .mockResolvedValueOnce("initial yaml")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce("retry json");
  await using screen = await render(
    <WorkflowCanvasEditor definition={makeSampleDefinition()} onExport={output} />,
  );
  await userEvent.fill(screen.getByTestId("inspector-label-input"), "Edited locally");
  await userEvent.click(screen.getByTestId("publish-bar-export-yaml"));
  await vi.waitFor(() =>
    expect(screen.getByTestId("publish-bar-export-preview").element().textContent).toContain(
      "initial yaml",
    ),
  );
  await userEvent.click(screen.getByTestId("publish-bar-export-json"));
  await vi.waitFor(() =>
    expect(screen.getByTestId("publish-bar-export-preview").query()).toBeNull(),
  );
  expect(screen.getByTestId("canvas-notice").element().textContent).toContain("Could not export");
  await expect.element(screen.getByTestId("inspector-label-input")).toHaveValue("Edited locally");
  await expect.element(screen.getByTestId("publish-bar-dirty-badge")).toBeVisible();
  await userEvent.click(screen.getByTestId("publish-bar-export-json"));
  await vi.waitFor(() =>
    expect(screen.getByTestId("publish-bar-export-preview").element().textContent).toContain(
      "retry json",
    ),
  );
  expect(screen.getByTestId("canvas-notice").query()).toBeNull();
});

it("keeps failed template edits across canvas tabs and guards the workflow until resolved", async () => {
  const dirty = vi.fn();
  await using screen = await render(
    <WorkflowCanvasEditor
      definition={makeSampleDefinition()}
      onEdit={dirty}
      onCreateTemplateVersion={async () => undefined}
      onSaveDraft={vi.fn()}
      onPublish={vi.fn()}
    />,
  );
  const templates = screen.getByTestId("canvas-tab-templates");
  const body = screen.getByTestId("template-body-textarea");
  const note = screen.getByTestId("template-note-input");
  const save = screen.getByTestId("publish-bar-save-draft");
  await userEvent.click(templates);
  await userEvent.fill(body, "Confirm {{requestId}}");
  await userEvent.fill(note, "Use the checkout policy");
  await userEvent.click(screen.getByTestId("template-save-version-button"));
  await expect.element(screen.getByTestId("template-error")).toBeVisible();
  await userEvent.click(screen.getByTestId("canvas-tab-graph"));
  await userEvent.click(templates);
  expect((body.element() as HTMLTextAreaElement).value).toBe("Confirm {{requestId}}");
  await expect.element(note).toHaveValue("Use the checkout policy");
  await expect.element(save).toBeDisabled();
  await expect.element(screen.getByTestId("publish-bar-publish")).toBeDisabled();
  expect(dirty).toHaveBeenLastCalledWith(true);
  await userEvent.click(screen.getByTestId("template-tab-builder"));
  await userEvent.fill(body, "Update the banner");
  await userEvent.click(screen.getByRole("button", { name: "Discard edits" }));
  await expect.element(save).toBeDisabled();
  await userEvent.click(screen.getByTestId("template-tab-refiner"));
  await userEvent.click(screen.getByRole("button", { name: "Discard edits" }));
  await expect.element(save).toBeEnabled();
  expect(dirty).toHaveBeenLastCalledWith(false);
});
