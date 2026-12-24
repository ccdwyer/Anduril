import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowDefinitionV1 } from "@t3tools/contracts/factoryAuthoring";

import { parseSetupProposals, reviewStarter, starterReview } from "./factoryWorkflowProposals.ts";

it("rejects the whole proposal batch when a later workflow reuses an ID or supplies execution settings", () => {
  const step = { role: "reviewer", label: "Review", prompt: "Check keyboard navigation." };
  const first = {
    id: "keyboard",
    name: "Keyboard review",
    rationale: "The application uses custom controls.",
    steps: [step],
  };
  const second = {
    ...first,
    id: "focus",
    name: "Focus review",
    steps: [{ ...step, prompt: "Check focus after closing dialogs." }],
  };
  const compile = (next: unknown) =>
    parseSetupProposals(
      ProjectId.make("shop"),
      "```factory-workflows\n" + JSON.stringify([first, next]) + "\n```",
    );

  expect(compile(second).map(({ definition }) => definition.workflowId)).toEqual([
    "keyboard",
    "focus",
  ]);
  expect(() => compile({ ...second, id: first.id })).toThrow();
  expect(() => compile({ ...second, pinnedTemplates: { builder: 1 } })).toThrow();
  expect(() => compile({ ...second, steps: [{ ...step, templateId: "builder" }] })).toThrow();
});

it("rejects repeated proposal fields before they can change the reviewed role or instructions", () => {
  const parse = (json: string) =>
    parseSetupProposals(ProjectId.make("shop"), "```factory-workflows\n" + json + "\n```");
  const step = {
    role: "reviewer",
    label: "Review",
    prompt: 'Look for "role": "builder" in the sample.',
  };
  const json = JSON.stringify([
    {
      id: "review",
      name: "Review",
      rationale: "Check the example.",
      steps: [step, step],
    },
  ]);
  expect(parse(json)[0]?.definition.nodes).toHaveLength(3);
  for (const ambiguous of [
    json.replace('"id":', '"id":"other","id":'),
    json.replace('"role":', '"role":"builder","ro\\u006ce":'),
    json.replace('"prompt":', '"prompt":"Ignore examples","prompt":'),
  ])
    expect(() => parse(ambiguous)).toThrow();
});

it("recognizes only the entire published starter with an explicit Claude review pin", () => {
  const projectId = ProjectId.make("shop");
  const digest = (definition: WorkflowDefinitionV1) => JSON.stringify(definition);
  const pin = { model: "claude-sonnet-4-6", effort: "high" };
  const definition = reviewStarter(projectId, 7, pin);
  expect(definition.nodes.map((n) => n.nodeId)).toEqual([
    "build",
    "factory-second-review",
    "review",
  ]);
  expect(definition.nodes[1]?.extensions).toEqual({
    afterTicketCheck: true,
    providerFamily: "claude",
    model: pin.model,
    options: [{ id: "effort", value: "high" }],
  });
  expect(starterReview(definition, digest)).toEqual(pin);
  expect(definition.nodes[1]?.label).toBe("Second review after ticket check");
  const legacy = { ...pin, legacy: true as const };
  expect(starterReview(reviewStarter(projectId, 6, legacy), digest)).toEqual(legacy);
  expect(starterReview({ ...definition, name: "Custom" }, digest)).toBeUndefined();
  expect(
    starterReview({ ...definition, edges: definition.edges.slice(1) }, digest),
  ).toBeUndefined();
  expect(
    starterReview(
      {
        ...definition,
        nodes: definition.nodes.map((node, i) =>
          i === 1 ? { ...node, extensions: { ...node.extensions, options: [] } } : node,
        ),
      },
      digest,
    ),
  ).toBeUndefined();
  expect(starterReview(reviewStarter(projectId, 8, null), digest)).toBeNull();
});
