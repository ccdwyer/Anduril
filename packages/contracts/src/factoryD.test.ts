import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProjectId } from "./baseSchemas.ts";
import { FactoryRunId } from "./factory.ts";
import {
  DryRunId,
  DryRunReport,
  FACTORY_AUTHORING_WS_METHODS,
  FanOutBounds,
  TrustedActionId,
  TrustedActionRef,
  WorkflowDefId,
  WorkflowDefinitionV1,
  WorkflowDraftConflict,
  WorkflowDraftId,
  WorkflowNodeId,
} from "./factoryAuthoring.ts";
import {
  FACTORY_TEMPLATE_WS_METHODS,
  PromptRunPin,
  PromptTemplateVersionRecord,
} from "./factoryPromptTemplates.ts";
import { FactoryProjectRole, ProjectAccessAction } from "./factoryRoles.ts";
import { SteeringAuthorId } from "./factorySteering.ts";
import { WsRpcGroup } from "./rpc.ts";

const decodeDefinition = Schema.decodeUnknownExit(WorkflowDefinitionV1);
const decodeTrustedActionRef = Schema.decodeUnknownExit(TrustedActionRef);
const decodeFanOutBounds = Schema.decodeUnknownExit(FanOutBounds);
const decodeDraftConflict = Schema.decodeUnknownExit(WorkflowDraftConflict);
const decodeDryRunReport = Schema.decodeUnknownExit(DryRunReport);
const decodeTemplateRecord = Schema.decodeUnknownExit(PromptTemplateVersionRecord);
const decodePromptRunPin = Schema.decodeUnknownExit(PromptRunPin);
const isFactoryProjectRole = Schema.is(FactoryProjectRole);
const isProjectAccessAction = Schema.is(ProjectAccessAction);

describe("Milestone D contracts", () => {
  it("decodes a full WorkflowDefinitionV1 with all 8 node kinds and preserves lossless extensions", () => {
    const sha = "a".repeat(64);
    const decoded = decodeDefinition({
      schemaVersion: 1,
      workflowId: WorkflowDefId.make("wf-release"),
      version: 1,
      projectId: ProjectId.make("proj-1"),
      name: "Release Workflow",
      entryNodeId: WorkflowNodeId.make("n-step"),
      pinnedTemplates: { refiner: 1, builder: 2 },
      nodes: [
        {
          nodeId: "n-step",
          kind: "step",
          label: "Refine",
          templateId: "refiner",
          budget: { maxTurns: 8, maxDurationMs: 60_000, maxCostUsd: 1.25 },
        },
        {
          nodeId: "n-branch",
          kind: "branch",
          label: "Check Target",
          conditionExpr: "input.needsIos === true",
        },
        {
          nodeId: "n-fanout",
          kind: "fanout",
          label: "Verify Matrix",
          fanOutBounds: {
            maxBranches: 4,
            maxConcurrency: 2,
            joinNodeId: "n-join",
          },
        },
        {
          nodeId: "n-call",
          kind: "call",
          label: "Verify iOS",
          callTarget: { workflowName: "verify-ios", version: 1 },
          timeoutMs: 120_000,
          slotHandoff: "transfer_to_child",
          childRequiresInteractiveSlot: true,
        },
        {
          nodeId: "n-join",
          kind: "join",
          label: "Join Matrix",
          fanOutNodeId: "n-fanout",
          joinPolicy: "all",
        },
        {
          nodeId: "n-gate",
          kind: "approval_gate",
          label: "Release Approval",
          approvalGate: {
            gateId: "gate-release",
            requiredRole: "gate_approver",
            promptTitle: "Approve production release",
            removableOnlyWithPermission: "remove_approval_gate",
          },
        },
        {
          nodeId: "n-trusted",
          kind: "trusted_action",
          label: "Sign Artifact",
          trustedAction: {
            actionId: TrustedActionId.make("sign-release"),
            version: 1,
            contentSha256: sha,
            displayLabel: "Sign Release Bundle",
            editable: false,
          },
        },
        {
          nodeId: "n-send",
          kind: "send_task",
          label: "Publish Notes",
          taskTarget: { workflowName: "release-notes", version: 1 },
          cancellationPolicy: "independent",
          taskBudget: { maxTurns: 5, maxDurationMs: 30_000, maxCostUsd: 0.5 },
        },
      ],
      edges: [
        { edgeId: "e-1", fromNodeId: "n-step", toNodeId: "n-branch" },
        { edgeId: "e-2", fromNodeId: "n-branch", toNodeId: "n-fanout" },
        { edgeId: "e-3", fromNodeId: "n-fanout", toNodeId: "n-call" },
        { edgeId: "e-4", fromNodeId: "n-call", toNodeId: "n-join" },
        { edgeId: "e-5", fromNodeId: "n-join", toNodeId: "n-gate" },
        { edgeId: "e-6", fromNodeId: "n-gate", toNodeId: "n-trusted" },
        { edgeId: "e-7", fromNodeId: "n-trusted", toNodeId: "n-send" },
      ],
      layout: {
        "n-step": { x: 0, y: 0 },
        "n-branch": { x: 200, y: 0 },
      },
      extensions: {
        "x-canvas-zoom": 1.25,
        "x-vendor-meta": { preserved: true },
      },
    });

    expect(Exit.isSuccess(decoded)).toBe(true);
    if (Exit.isSuccess(decoded)) {
      expect(decoded.value.nodes).toHaveLength(8);
      expect(decoded.value.extensions).toEqual({
        "x-canvas-zoom": 1.25,
        "x-vendor-meta": { preserved: true },
      });
    }
  });

  it("enforces N13/D-4 TrustedActionRef opacity and D-5 required FanOutBounds", () => {
    const editableTrustedAction = decodeTrustedActionRef({
      actionId: "sign-release",
      version: 1,
      contentSha256: "b".repeat(64),
      displayLabel: "Sign",
      editable: true,
    });
    expect(Exit.isFailure(editableTrustedAction)).toBe(true);

    const badSha = decodeTrustedActionRef({
      actionId: "sign-release",
      version: 1,
      contentSha256: "not-hex",
      displayLabel: "Sign",
      editable: false,
    });
    expect(Exit.isFailure(badSha)).toBe(true);

    const unboundedFanOut = decodeFanOutBounds({
      maxBranches: 0,
      maxConcurrency: 2,
      joinNodeId: "n-join",
    });
    expect(Exit.isFailure(unboundedFanOut)).toBe(true);

    const missingJoin = decodeFanOutBounds({
      maxBranches: 4,
      maxConcurrency: 2,
    });
    expect(Exit.isFailure(missingJoin)).toBe(true);
  });

  it("validates D-7 WorkflowDraftConflict, D-8 DryRunReport, and D-2 prompt template schemas", () => {
    const conflict = decodeDraftConflict({
      draftId: WorkflowDraftId.make("draft-1"),
      expectedBaseVersion: 1,
      currentLatestVersion: 2,
      diffEntries: [
        {
          kind: "node_modified",
          path: "nodes[n-step].budget",
          nodeId: WorkflowNodeId.make("n-step"),
          summary: "Step budget changed in v2",
        },
      ],
    });
    expect(Exit.isSuccess(conflict)).toBe(true);

    const dryRun = decodeDryRunReport({
      dryRunId: DryRunId.make("dry-1"),
      workflowId: WorkflowDefId.make("wf-release"),
      draftOrVersion: { kind: "draft", draftId: WorkflowDraftId.make("draft-1") },
      status: "passed",
      stepTraces: [
        {
          seq: 1,
          nodeId: WorkflowNodeId.make("n-step"),
          nodeKind: "step",
          status: "completed",
          durationMs: 12,
          summary: "Simulated step",
        },
      ],
      fakeEffectReceipts: [
        {
          receiptId: "rcpt-1",
          nodeId: WorkflowNodeId.make("n-trusted"),
          effectKind: "http_egress_blocked",
          target: "http://127.0.0.1:9999/tripwire",
          blockedExternalEgress: true,
          summary: "Blocked outbound HTTP attempt",
        },
      ],
      sandboxIsolationVerified: true,
      blockedEgressAttempts: 1,
      startedAtMs: 1_700_000_000_000,
      completedAtMs: 1_700_000_000_050,
      failureMessage: null,
    });
    expect(Exit.isSuccess(dryRun)).toBe(true);

    const tpl = decodeTemplateRecord({
      projectId: ProjectId.make("proj-1"),
      templateId: "builder",
      version: 2,
      body: "Build {{task}} cleanly.",
      contentSha256: "c".repeat(64),
      authorId: SteeringAuthorId.make("admin-1"),
      createdAtMs: 1_700_000_000_000,
    });
    expect(Exit.isSuccess(tpl)).toBe(true);

    const pin = decodePromptRunPin({
      runId: FactoryRunId.make("run-1"),
      projectId: ProjectId.make("proj-1"),
      templateId: "builder",
      version: 2,
      contentSha256: "c".repeat(64),
      pinnedAtMs: 1_700_000_000_010,
    });
    expect(Exit.isSuccess(pin)).toBe(true);
  });

  it("includes D roles/actions in factoryRoles and registers all D RPCs in WsRpcGroup", () => {
    expect(isFactoryProjectRole("workflow_admin")).toBe(true);
    expect(isFactoryProjectRole("gate_approver")).toBe(true);
    expect(isProjectAccessAction("author_workflow")).toBe(true);
    expect(isProjectAccessAction("publish_workflow")).toBe(true);
    expect(isProjectAccessAction("remove_approval_gate")).toBe(true);
    expect(isProjectAccessAction("edit_prompt_templates")).toBe(true);

    for (const method of [
      ...Object.values(FACTORY_AUTHORING_WS_METHODS),
      ...Object.values(FACTORY_TEMPLATE_WS_METHODS),
    ]) {
      expect(WsRpcGroup.requests.has(method)).toBe(true);
    }
  });
});
