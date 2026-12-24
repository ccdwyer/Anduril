import { PositiveInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  createIntakeWorkflow,
  TrustedActionId,
  WorkflowDefId,
  WorkflowNodeId,
  type WorkflowDefinitionV1,
} from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { describe, expect, it } from "vite-plus/test";

import {
  addCanvasEdge,
  addCanvasNode,
  canonicalizeForSemanticDiff,
  computeSemanticEquivalence,
  formatDefinitionExport,
  loadDefinitionToCanvas,
  removeCanvasEdge,
  removeCanvasNode,
  serializeCanvasToDefinition,
  updateCanvasNode,
  updateCanvasNodePosition,
  workflowDefinitionDigest,
} from "./GraphSerializer";

import { decodeYamlWorkflow } from "./workflowYaml";

const TRUSTED_SHA = Sha256Hex.make("a".repeat(64));

function makeRichWorkflow(): WorkflowDefinitionV1 {
  const nStep = WorkflowNodeId.make("node:step-build");
  const nCall = WorkflowNodeId.make("node:call-verify");
  const nSend = WorkflowNodeId.make("node:send-notes");
  const nBranch = WorkflowNodeId.make("node:branch-check");
  const nFanout = WorkflowNodeId.make("node:fanout-checks");
  const nJoin = WorkflowNodeId.make("node:join-checks");
  const nGate = WorkflowNodeId.make("node:gate-release");
  const nTrusted = WorkflowNodeId.make("node:trusted-sign");
  const nOrphan = WorkflowNodeId.make("node:preserved-orphan-layout");

  return {
    schemaVersion: 1,
    workflowId: WorkflowDefId.make("feature-verified-preview"),
    version: PositiveInt.make(1),
    projectId: ProjectId.make("project-alpha"),
    name: TrimmedNonEmptyString.make("Feature Verified Preview"),
    description: "Exercises all 8 node kinds and nested unknown extensions.",
    entryNodeId: nStep,
    pinnedTemplates: {
      refiner: PositiveInt.make(1),
      builder: PositiveInt.make(2),
      verifier: PositiveInt.make(1),
    },
    nodes: [
      {
        nodeId: nStep,
        kind: "step",
        label: TrimmedNonEmptyString.make("Implement Feature"),
        templateId: "builder",
        role: TrimmedNonEmptyString.make("builder"),
        requiredPool: "interactive",
        requiredCapabilities: [TrimmedNonEmptyString.make("os.macos")],
        budget: {
          maxTurns: PositiveInt.make(12),
          maxDurationMs: PositiveInt.make(180_000),
          maxCostUsd: 2.5,
        },
        extensions: {
          "x.custom.stepMeta": { retries: 2, tags: ["pilot", "r21"] },
        },
      },
      {
        nodeId: nCall,
        kind: "call",
        label: TrimmedNonEmptyString.make("Validate Preview"),
        callTarget: {
          workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
          version: PositiveInt.make(1),
        },
        timeoutMs: PositiveInt.make(180_000),
        slotHandoff: "transfer_to_child",
        childRequiresInteractiveSlot: true,
      },
      {
        nodeId: nBranch,
        kind: "branch",
        label: TrimmedNonEmptyString.make("Check Verdict"),
        conditionExpr: TrimmedNonEmptyString.make("verdict == 'pass'"),
        defaultEdgeTarget: nFanout,
      },
      {
        nodeId: nFanout,
        kind: "fanout",
        label: TrimmedNonEmptyString.make("Parallel Verifiers"),
        fanOutBounds: {
          maxBranches: PositiveInt.make(3),
          maxConcurrency: PositiveInt.make(2),
          joinNodeId: nJoin,
        },
      },
      {
        nodeId: nJoin,
        kind: "join",
        label: TrimmedNonEmptyString.make("Join Verifiers"),
        fanOutNodeId: nFanout,
        joinPolicy: "all",
      },
      {
        nodeId: nGate,
        kind: "approval_gate",
        label: TrimmedNonEmptyString.make("Release Approval"),
        approvalGate: {
          gateId: TrimmedNonEmptyString.make("gate:release-signoff"),
          requiredRole: "gate_approver",
          promptTitle: TrimmedNonEmptyString.make("Approve preview release"),
          removableOnlyWithPermission: "remove_approval_gate",
        },
      },
      {
        nodeId: nTrusted,
        kind: "trusted_action",
        label: TrimmedNonEmptyString.make("Sign Release Bundle"),
        trustedAction: {
          actionId: TrustedActionId.make("action.release.sign-bundle"),
          version: PositiveInt.make(3),
          contentSha256: TRUSTED_SHA,
          displayLabel: TrimmedNonEmptyString.make("Sign Release Bundle"),
          editable: false,
        },
        extensions: {
          "x.trusted.audit": "required",
        },
      },
      {
        nodeId: nSend,
        kind: "send_task",
        label: TrimmedNonEmptyString.make("Publish Release Notes"),
        taskTarget: {
          workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
          version: PositiveInt.make(1),
        },
        cancellationPolicy: "independent",
        taskBudget: {
          maxTurns: PositiveInt.make(8),
          maxDurationMs: PositiveInt.make(120_000),
          maxCostUsd: 1.5,
        },
      },
    ],
    edges: [
      {
        edgeId: TrimmedNonEmptyString.make("e:step->call"),
        fromNodeId: nStep,
        toNodeId: nCall,
        extensions: { "x.edge.routing": { priority: 1 } },
      },
      {
        edgeId: TrimmedNonEmptyString.make("e:call->branch"),
        fromNodeId: nCall,
        toNodeId: nBranch,
      },
      {
        edgeId: TrimmedNonEmptyString.make("e:branch->fanout"),
        fromNodeId: nBranch,
        toNodeId: nFanout,
        condition: TrimmedNonEmptyString.make("pass"),
      },
      {
        edgeId: TrimmedNonEmptyString.make("e:fanout->join"),
        fromNodeId: nFanout,
        toNodeId: nJoin,
      },
      {
        edgeId: TrimmedNonEmptyString.make("e:join->gate"),
        fromNodeId: nJoin,
        toNodeId: nGate,
      },
      {
        edgeId: TrimmedNonEmptyString.make("e:gate->trusted"),
        fromNodeId: nGate,
        toNodeId: nTrusted,
      },
      {
        edgeId: TrimmedNonEmptyString.make("e:trusted->send"),
        fromNodeId: nTrusted,
        toNodeId: nSend,
      },
    ],
    layout: {
      [nStep]: { x: 40, y: 60 },
      [nCall]: { x: 280, y: 60 },
      [nBranch]: { x: 520, y: 60 },
      [nFanout]: { x: 40, y: 200 },
      [nJoin]: { x: 280, y: 200 },
      [nGate]: { x: 520, y: 200 },
      [nTrusted]: { x: 40, y: 340 },
      [nSend]: { x: 280, y: 340 },
      [nOrphan]: { x: 999, y: 888 },
    },
    extensions: {
      "x.c2.source": "pilot-workflows.json",
      "x.canvas.viewport": { zoom: 0.95, panX: 12, panY: -8 },
      "x.replaySafeEffects": ["preview_publish", "validation_report_comment"],
    },
  };
}

describe("GraphSerializer (D-3 / D-4 lossless round-trip)", () => {
  it("round trips sparse layout and literal YAML keys without creating routes or metadata", () => {
    const original = {
      ...makeRichWorkflow(),
      layout: {},
      extensions: {
        "audit: enabled\ninjected": [{}, []],
        "#comment": true,
        null: "literal",
      },
    };
    const model = loadDefinitionToCanvas(original);
    expect(serializeCanvasToDefinition(model)).toEqual(original);
    expect(decodeYamlWorkflow(formatDefinitionExport(original, "yaml"))).toEqual(original);
    const moved = updateCanvasNodePosition(model, original.entryNodeId, { x: 9, y: 10 });
    expect(serializeCanvasToDefinition(moved).layout).toEqual({
      [original.entryNodeId]: { x: 9, y: 10 },
    });
  });

  it("keeps display-only positions out of sparse layouts after copying canvas coordinates", () => {
    const original = { ...makeRichWorkflow(), layout: {} };
    const model = loadDefinitionToCanvas(original);
    const copied = {
      ...model,
      nodes: model.nodes.map((entry) => ({ ...entry, position: { ...entry.position } })),
    };

    expect(serializeCanvasToDefinition(copied).layout).toEqual({});
    const moved = updateCanvasNodePosition(copied, original.entryNodeId, { x: 80, y: 90 });
    expect(serializeCanvasToDefinition(moved).layout).toEqual({
      [original.entryNodeId]: { x: 80, y: 90 },
    });
    const returned = updateCanvasNodePosition(moved, original.entryNodeId, { x: 80, y: 80 });
    expect(serializeCanvasToDefinition(returned).layout).toEqual({
      [original.entryNodeId]: { x: 80, y: 80 },
    });
  });

  it("preserves 100% of unknown extensions, layout coordinates, immutable nodeIds, and opaque trusted_action refs across load/save round-trip", () => {
    const original = makeRichWorkflow();
    const model = loadDefinitionToCanvas(original);
    const roundTripped = serializeCanvasToDefinition(model);

    const equivalence = computeSemanticEquivalence(original, roundTripped);
    expect(equivalence.equivalent).toBe(true);
    expect(equivalence.drifts).toEqual([]);
    expect(canonicalizeForSemanticDiff(roundTripped)).toBe(canonicalizeForSemanticDiff(original));

    // Verify opaque trusted_action is explicitly locked and untouched.
    const trustedCanvasNode = model.nodes.find((entry) => entry.node.kind === "trusted_action");
    expect(trustedCanvasNode?.locked).toBe(true);
    const rtTrusted = roundTripped.nodes.find((node) => node.kind === "trusted_action");
    expect(rtTrusted?.kind).toBe("trusted_action");
    if (rtTrusted?.kind === "trusted_action") {
      expect(rtTrusted.trustedAction.actionId).toBe("action.release.sign-bundle");
      expect(rtTrusted.trustedAction.contentSha256).toBe(TRUSTED_SHA);
      expect(rtTrusted.trustedAction.editable).toBe(false);
    }

    // Verify orphaned layout and nested extensions survive verbatim.
    expect(roundTripped.layout[WorkflowNodeId.make("node:preserved-orphan-layout")]).toEqual({
      x: 999,
      y: 888,
    });
    expect(roundTripped.extensions).toEqual(original.extensions);
  });

  it("refuses to mutate opaque trusted_action refs or rename immutable nodeIds, while allowing position moves", () => {
    const original = makeRichWorkflow();
    const model = loadDefinitionToCanvas(original);
    const trustedId = WorkflowNodeId.make("node:trusted-sign");

    expect(() =>
      updateCanvasNode(model, trustedId, (node) =>
        node.kind === "trusted_action"
          ? {
              ...node,
              trustedAction: {
                ...node.trustedAction,
                contentSha256: Sha256Hex.make("b".repeat(64)),
              },
            }
          : node,
      ),
    ).toThrow(/opaque and non-editable/i);

    expect(() =>
      updateCanvasNode(model, WorkflowNodeId.make("node:step-build"), (node) => ({
        ...node,
        nodeId: WorkflowNodeId.make("node:renamed"),
      })),
    ).toThrow(/immutable/i);

    // Moving position preserves the opaque trusted action identically.
    const moved = updateCanvasNodePosition(model, trustedId, { x: 120, y: 400 });
    const serialized = serializeCanvasToDefinition(moved);
    expect(serialized.layout[trustedId]).toEqual({ x: 120, y: 400 });
    const rtTrusted = serialized.nodes.find((node) => node.nodeId === trustedId);
    expect(rtTrusted?.kind).toBe("trusted_action");
    if (rtTrusted?.kind === "trusted_action") {
      expect(rtTrusted.trustedAction.contentSha256).toBe(TRUSTED_SHA);
    }
  });

  it("enforces remove_approval_gate permission and detects semantic drift", () => {
    const original = makeRichWorkflow();
    const model = loadDefinitionToCanvas(original);
    const gateId = WorkflowNodeId.make("node:gate-release");

    expect(() => removeCanvasNode(model, gateId, { canRemoveApprovalGate: false })).toThrow(
      /remove_approval_gate/,
    );

    expect(() =>
      updateCanvasNode(model, gateId, (node) => ({
        kind: "step",
        nodeId: node.nodeId,
        label: node.label,
      })),
    ).toThrow(/permission-checked/);

    const removed = removeCanvasNode(model, gateId, { canRemoveApprovalGate: true });
    expect(removed.nodes.some((entry) => entry.nodeId === gateId)).toBe(false);

    const addedNodeId = WorkflowNodeId.make("node:extra-step");
    const withAdded = addCanvasNode(
      model,
      {
        nodeId: addedNodeId,
        kind: "step",
        label: TrimmedNonEmptyString.make("Extra Verification"),
      },
      { x: 600, y: 340 },
    );
    const withEdge = addCanvasEdge(withAdded, {
      edgeId: TrimmedNonEmptyString.make("e:send->extra"),
      fromNodeId: WorkflowNodeId.make("node:send-notes"),
      toNodeId: addedNodeId,
    });
    const withoutEdge = removeCanvasEdge(withEdge, "e:send->extra");
    expect(withoutEdge.edges).toHaveLength(original.edges.length);

    const drifted = serializeCanvasToDefinition(withAdded);
    const report = computeSemanticEquivalence(original, drifted);
    expect(report.equivalent).toBe(false);
    expect(report.drifts.length).toBeGreaterThan(0);

    const yamlExport = formatDefinitionExport(original, "yaml");
    const jsonExport = formatDefinitionExport(original, "json");
    expect(yamlExport).toContain("workflowId:");
    expect(jsonExport).toContain('"workflowId": "feature-verified-preview"');
  });

  it("computes the server's canonical SHA-256 for every graph shape", async () => {
    // The server is another TypeScript project, so its digest is loaded by URL.
    const server = new URL(
      "../../../../server/src/factory/authoring/registry/CanonicalSerializer.ts",
      import.meta.url,
    );
    const { canonicalDefinitionSha256 } = (await import(/* @vite-ignore */ server.href)) as {
      canonicalDefinitionSha256: (definition: WorkflowDefinitionV1) => string;
    };
    const reverseKeys = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reverseKeys)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(
              Object.entries(value)
                .toReversed()
                .map(([key, entry]) => [key, reverseKeys(entry)]),
            )
          : value;
    const starter = createIntakeWorkflow(ProjectId.make("proj-digest"));
    const rich = makeRichWorkflow();
    const shapes = {
      starter,
      reordered: {
        ...starter,
        nodes: starter.nodes.toReversed(),
        edges: starter.edges.toReversed(),
      },
      rich,
      keyOrder: reverseKeys(rich) as WorkflowDefinitionV1,
      unicode: {
        ...rich,
        name: TrimmedNonEmptyString.make('Prüfen ✓ 検証 "quoted"\nnext'),
        description: undefined,
        extensions: { "x-ü": { b: 1, a: [2, 1.5, null] }, "x-meta": { z: -0, a: 1e21 } },
      },
    };
    const digests = Object.fromEntries(
      Object.entries(shapes).map(([name, definition]) => {
        expect(workflowDefinitionDigest(definition), name).toBe(
          canonicalDefinitionSha256(definition),
        );
        return [name, workflowDefinitionDigest(definition)];
      }),
    );
    expect(digests.reordered).not.toBe(digests.starter);
    expect(digests.keyOrder).toBe(digests.rich);
  });
});
