import {
  DryRunId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  Sha256Hex,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  TrustedActionId,
  WorkflowDefId,
  WorkflowDraftId,
  WorkflowNodeId,
  type DryRunReport,
  type PromptTemplateVersionRecord,
  type TrustedActionDescriptor,
  type WorkflowDefinitionV1,
  type WorkflowDraftConflict,
  type WorkflowValidationResult,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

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
