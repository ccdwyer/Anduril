import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";

import { parseSetupProposals } from "./factoryWorkflowProposals.ts";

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
