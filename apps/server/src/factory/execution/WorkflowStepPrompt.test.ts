import {
  FactoryRunId,
  ProjectId,
  Sha256Hex,
  WorkflowDefId,
  WorkflowNodeId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";
import type { StepHandler } from "../interpreter/ControlFlowExecutor.ts";
import {
  PromptTemplateResolverPort,
  PromptTemplateResolveError,
} from "../steering/templates/promptTemplates.ts";
import { renderWorkflowStepPrompt } from "./WorkflowStepPrompt.ts";

const nodeId = WorkflowNodeId.make("review");
const context: Parameters<StepHandler>[0] = {
  runId: FactoryRunId.make("run-review"),
  node: { nodeId, kind: "step", role: "reviewer", label: "Review", templateId: "reviewer" },
  definition: {
    schemaVersion: 1,
    workflowId: WorkflowDefId.make("flow"),
    projectId: ProjectId.make("demo"),
    version: 1,
    entryNodeId: nodeId,
    nodes: [],
    edges: [],
    layout: {},
    pinnedTemplates: { reviewer: 2 },
  },
  pinnedTemplateVersion: 2,
  input: {
    requestId: "spoof",
    acceptedCriteria: ["approved"],
    frozenCriteria: "spoof",
    count: 0,
    enabled: false,
  },
  outputs: { build: "done" },
};
const resolver = (body: string, version = 2) =>
  PromptTemplateResolverPort.of({
    resolveLatest: () => Effect.die("unexpected latest lookup"),
    resolveVersion: (_, id) =>
      Effect.succeed({ id, version, body, contentSha256: Sha256Hex.make("a".repeat(64)) }),
  });
const render = (port: PromptTemplateResolverPort["Service"], step = context) =>
  renderWorkflowStepPrompt(step, "canonical", 4, port);

describe("published step prompt", () => {
  it.effect(
    "keeps interpreter identity and accepted criteria authoritative and preserves false and zero",
    () =>
      Effect.gen(function* () {
        const result = yield* render(
          resolver("{{requestId}} {{frozenCriteria}} {{count}} {{enabled}} {{outputs}}"),
        );
        expect(result.split("\n")[0]).toBe('canonical ["approved"] 0 false {"build":"done"}');
      }),
  );
  it.effect("reports every missing own binding once without echoing input", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        render(resolver("{{diff}} {{constructor}} {{diff}} {{warningsReport}}")),
      );
      expect(error.message).toContain(
        "input.constructor, input.diff, input.warningsReport for reviewer@2",
      );
      expect(error.message).not.toContain("spoof");
    }),
  );
  it.effect("rejects resolver substitution and hides store diagnostics", () =>
    Effect.gen(function* () {
      const mismatch = yield* Effect.flip(render(resolver("wrong", 3)));
      expect(mismatch.message).toContain("reviewer@2");
      const failure = yield* Effect.flip(
        render({
          ...resolver(""),
          resolveVersion: () =>
            Effect.fail(
              new PromptTemplateResolveError({ reason: "store", message: "private store detail" }),
            ),
        }),
      );
      expect(failure.message).toContain("reviewer@2");
      expect(failure.message).not.toContain("private store detail");
    }),
  );
  it.effect("does not silently inherit defaults from malformed overrides", () =>
    Effect.gen(function* () {
      for (const key of ["model", "providerFamily", "prompt"]) {
        const error = yield* Effect.flip(
          render(resolver(""), {
            ...context,
            node: { ...context.node, extensions: { [key]: false } },
          }),
        );
        expect(error.message).toContain(key);
      }
    }),
  );
});
