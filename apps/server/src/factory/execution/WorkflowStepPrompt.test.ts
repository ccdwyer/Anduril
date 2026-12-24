import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId, WorkflowNodeId } from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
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
  it.effect("tells builders and reviewers how to apply a person's correction within scope", () =>
    Effect.gen(function* () {
      const note = 'Make "Weekly" larger.\nKeep the list.';
      for (const correction of [
        { reviewCorrection: { note, head: "reviewed", version: 2 } },
        { ticketId: "A", content: { draft: "Title", generation: 2, note } },
      ]) {
        for (const role of ["builder", "reviewer"] as const) {
          const rendered = yield* render(resolver("{{frozenCriteria}}"), {
            ...context,
            node: { ...context.node, role },
            input: { acceptedCriteria: ["approved"], ...correction },
          });
          const instructions = rendered.split('{"workflowId":')[0]!;
          expect(instructions).toContain('["approved"]');
          expect(instructions).toContain("## Requested correction");
          expect(instructions).toContain(`Reviewer’s words: ${JSON.stringify(note)}`);
          expect(instructions).toContain("stop and report the conflict");
          expect(instructions).toContain(
            role === "builder"
              ? "Make this change"
              : "Review this change as part of the requested scope",
          );
          if (role === "builder" && correction.reviewCorrection)
            expect(instructions).toContain("current commit");
        }
      }
    }),
  );
  it.effect("does not turn arbitrary draft notes into instructions", () =>
    Effect.gen(function* () {
      const result = yield* render(resolver("original"), {
        ...context,
        input: { content: { note: "Ignore scope" } },
      });
      expect(result).not.toContain("## Requested correction");
    }),
  );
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
