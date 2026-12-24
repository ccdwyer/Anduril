import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  canonicalDefinitionSha256,
  canonicalSerialize,
  canonicalSerializeJson,
  canonicalSerializeYaml,
  canonicalizeJsonValue,
  computeSemanticDigest,
  parseCanonicalWorkflow,
  sha256Hex,
} from "./CanonicalSerializer.ts";

const PROJECT_A = ProjectId.make("proj-alpha");
const WF_ID = WorkflowDefId.make("wf-release");
const SHA_ACTION = "c".repeat(64) as Sha256Hex;

const makeDefinition = (): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: "Release Pipeline",
  description: 'Multi-line\ndescription with: colons & quotes "ok"',
  entryNodeId: WorkflowNodeId.make("n-step"),
  pinnedTemplates: { verifier: 2, builder: 1, refiner: 1 },
  nodes: [
    {
      nodeId: WorkflowNodeId.make("n-step"),
      kind: "step",
      label: "Refine",
      templateId: "refiner",
      budget: { maxTurns: 6, maxDurationMs: 60_000, maxCostUsd: 1.25 },
      extensions: { "x-zeta": true, "x-alpha": [1, "two", { nested: null }] },
    },
    {
      nodeId: WorkflowNodeId.make("n-trusted"),
      kind: "trusted_action",
      label: "Sign",
      trustedAction: {
        actionId: TrustedActionId.make("sign-bundle"),
        version: 1,
        contentSha256: SHA_ACTION,
        displayLabel: "Sign Bundle",
        editable: false,
      },
    },
  ],
  edges: [
    {
      edgeId: "e-1",
      fromNodeId: WorkflowNodeId.make("n-step"),
      toNodeId: WorkflowNodeId.make("n-trusted"),
      extensions: { "x-curve": "bezier" },
    },
  ],
  layout: {
    [WorkflowNodeId.make("n-trusted")]: { x: 240, y: 80 },
    [WorkflowNodeId.make("n-step")]: { x: 10, y: 20 },
  },
  extensions: {
    "x-ui-zoom": 1.25,
    "x-meta": { b: 2, a: 1 },
  },
});

describe("CanonicalSerializer", () => {
  it("produces stable key ordering and identical SHA-256 regardless of object key order", () => {
    const defA = makeDefinition();
    // Same definition with keys inserted in reversed order
    const defB: WorkflowDefinitionV1 = {
      extensions: {
        "x-meta": { a: 1, b: 2 },
        "x-ui-zoom": 1.25,
      },
      layout: {
        [WorkflowNodeId.make("n-step")]: { y: 20, x: 10 },
        [WorkflowNodeId.make("n-trusted")]: { y: 80, x: 240 },
      },
      edges: defA.edges,
      nodes: defA.nodes,
      pinnedTemplates: { refiner: 1, builder: 1, verifier: 2 },
      entryNodeId: defA.entryNodeId,
      description: defA.description,
      name: defA.name,
      projectId: defA.projectId,
      version: defA.version,
      workflowId: defA.workflowId,
      schemaVersion: 1,
    };

    assert.strictEqual(canonicalSerializeJson(defA), canonicalSerializeJson(defB));
    assert.strictEqual(canonicalSerializeYaml(defA), canonicalSerializeYaml(defB));
    assert.strictEqual(canonicalDefinitionSha256(defA), canonicalDefinitionSha256(defB));
    assert.strictEqual(computeSemanticDigest(defA), computeSemanticDigest(defB));
    assert.strictEqual(sha256Hex("abc").length, 64);
    assert.deepStrictEqual(canonicalizeJsonValue({ b: 1, a: undefined, c: [2, 1] }), {
      b: 1,
      c: [2, 1],
    });
  });

  it.effect("round-trips JSON and YAML losslessly preserving extensions, layout, and nodeIds", () =>
    Effect.gen(function* () {
      const base = makeDefinition();
      const original = {
        ...base,
        extensions: { ...base.extensions, ["__proto__"]: { label: "Review me" } },
      };
      assert.notStrictEqual(
        canonicalDefinitionSha256(original),
        canonicalDefinitionSha256(base),
        "An own extension key was dropped from the reviewed digest",
      );
      const jsonText = canonicalSerialize(original, "json");
      const yamlText = canonicalSerialize(original, "yaml");

      const fromJson = yield* parseCanonicalWorkflow(jsonText, "json");
      const fromYaml = yield* parseCanonicalWorkflow(yamlText, "yaml");

      assert.strictEqual(canonicalDefinitionSha256(fromJson), canonicalDefinitionSha256(original));
      assert.strictEqual(canonicalDefinitionSha256(fromYaml), canonicalDefinitionSha256(original));
      assert.deepStrictEqual(fromJson.extensions, original.extensions);
      assert.deepStrictEqual(fromYaml.extensions, original.extensions);
      assert.deepStrictEqual(fromYaml.layout, original.layout);
      assert.deepStrictEqual(
        fromYaml.nodes.map((n) => n.nodeId),
        original.nodes.map((n) => n.nodeId),
      );

      // Invalid payload fails with FactoryAuthoringError(reason: "invalid_input")
      const badJsonErr = yield* Effect.flip(parseCanonicalWorkflow("{not valid json", "json"));
      assert.strictEqual(badJsonErr.reason, "invalid_input");

      const badSchemaErr = yield* Effect.flip(
        parseCanonicalWorkflow(JSON.stringify({ schemaVersion: 2 }), "json"),
      );
      assert.strictEqual(badSchemaErr.reason, "invalid_input");
    }),
  );

  it("keeps semantic digest stable across layout drags and sensitive to semantic edits", () => {
    const base = makeDefinition();
    const movedLayout: WorkflowDefinitionV1 = {
      ...base,
      layout: {
        [WorkflowNodeId.make("n-step")]: { x: 999, y: 500 },
        [WorkflowNodeId.make("n-trusted")]: { x: 1200, y: 500 },
      },
    };
    const changedNodes: WorkflowDefinitionV1 = {
      ...base,
      pinnedTemplates: { ...base.pinnedTemplates, refiner: 2 },
    };

    // Layout drag changes canonical file hash, but semantic execution digest stays identical.
    assert.notStrictEqual(canonicalDefinitionSha256(base), canonicalDefinitionSha256(movedLayout));
    assert.strictEqual(computeSemanticDigest(base), computeSemanticDigest(movedLayout));
    assert.notStrictEqual(computeSemanticDigest(base), computeSemanticDigest(changedNodes));
  });
});
