import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { WorkflowDefinitionV1, WorkflowNodeId } from "@t3tools/contracts/factoryAuthoring";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { loadDefinitionToCanvas, serializeCanvasToDefinition } from "./GraphSerializer";
import { insertStep, pipelineLanes, renameLane, reorderSteps } from "./pipelineModel";

const id = (value: string) => WorkflowNodeId.make(value);
const a = id("a");
const b = id("b");
const gate = id("gate");
const c = id("c");

const decode = Schema.decodeUnknownSync(WorkflowDefinitionV1);
function graph() {
  return loadDefinitionToCanvas(
    decode({
      schemaVersion: 1,
      projectId: "demo",
      workflowId: "review",
      version: 1,
      entryNodeId: "route",
      layout: {},
      pinnedTemplates: { builder: 7 },
      nodes: [
        {
          kind: "branch",
          nodeId: "route",
          label: "Route",
          conditionExpr: "status",
          defaultEdgeTarget: a,
        },
        {
          kind: "step",
          nodeId: a,
          label: "Build",
          templateId: "builder",
          extensions: { factoryLaneName: "Prepare", model: "custom" },
        },
        { kind: "step", nodeId: b, label: "Check", role: "reviewer" },
        {
          kind: "approval_gate",
          nodeId: gate,
          label: "Release",
          approvalGate: {
            gateId: "release",
            requiredRole: "owner",
            promptTitle: "Ship?",
            removableOnlyWithPermission: "remove_approval_gate",
          },
        },
        { kind: "step", nodeId: c, label: "Deploy" },
      ],
      edges: [
        { edgeId: "pass", fromNodeId: "route", toNodeId: a, condition: "pass" },
        { edgeId: "build", fromNodeId: a, toNodeId: b },
        { edgeId: "review", fromNodeId: b, toNodeId: gate, extensions: { audit: true } },
        { edgeId: "approved", fromNodeId: gate, toNodeId: c },
      ],
    }),
  );
}

describe("Pipeline edits", () => {
  it("keeps explicit and default routes together and preserves the owner gate across save and reload", () => {
    const original = graph();
    const moved = reorderSteps(original, b, a);
    const saved = serializeCanvasToDefinition(moved);
    expect(saved.nodes[0]).toMatchObject({ defaultEdgeTarget: b });
    expect(saved.nodes[1]).toMatchObject({
      templateId: "builder",
      extensions: { model: "custom" },
    });
    expect(saved.nodes[3]).toEqual(original.nodes[3]?.node);
    expect(saved.edges.map((e) => [e.fromNodeId, e.toNodeId])).toEqual([
      ["route", b],
      [b, a],
      [a, gate],
      [gate, c],
    ]);
    expect(saved.edges[2]?.extensions).toEqual({ audit: true });
    const loaded = loadDefinitionToCanvas(saved);
    expect(serializeCanvasToDefinition(loaded)).toEqual(saved);
    expect(pipelineLanes(loaded).map((l) => l.steps.map((s) => s.nodeId))).toEqual([
      ["route"],
      [b, a],
      [gate],
      [c],
    ]);
    expect(saved.nodes[2]?.extensions?.factoryLaneName).toBe("Prepare");
    const added = insertStep(loaded, a, "Audit", "builder", true);
    expect(added.pinnedTemplates.builder).toBe(7);
    expect(added.edges[2]).toMatchObject({ fromNodeId: "agent-1", toNodeId: gate });
    expect(reorderSteps(added, a, id("agent-1"))).toBe(added);
    expect(reorderSteps(added, a, c)).toBe(added);
    expect(renameLane(added, gate, "Hidden")).toBe(added);
    const disconnected = { ...original, entryNodeId: gate };
    expect(reorderSteps(disconnected, a, b)).toBe(disconnected);
    expect(insertStep(disconnected, b, "Audit", "reviewer", false)).toBe(disconnected);
  });

  it("refuses to transfer ambiguous routes, loop edges or dangling references to another agent", () => {
    const model = graph();
    const [pass, build, review, approved] = model.edges;
    for (const edges of [
      [pass!, build!, { ...review!, condition: pass!.condition! }, approved!],
      [...model.edges, { ...review!, edgeId: TrimmedNonEmptyString.make("bypass"), toNodeId: c }],
      [pass!, build!, { ...review!, toNodeId: a }, approved!],
      [pass!, build!, { ...review!, toNodeId: id("agent-1") }, approved!],
      [...model.edges, build!],
    ]) {
      const broken = { ...model, edges };
      expect(reorderSteps(broken, b, a)).toBe(broken);
      expect(insertStep(broken, b, "Audit", "reviewer", false)).toBe(broken);
    }
  });
});
