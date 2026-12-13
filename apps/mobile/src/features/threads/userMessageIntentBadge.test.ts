import { describe, expect, it } from "vite-plus/test";

import { resolveUserMessageIntentBadge } from "./userMessageIntentBadge";

describe("resolveUserMessageIntentBadge", () => {
  it.each([
    ["pending", "Steer · waiting to be read"],
    ["cancelled", "Steer · not read in this turn"],
    ["completed", "Steer"],
  ] as const)("labels a %s steer by whether the agent read it", (status, label) => {
    expect(resolveUserMessageIntentBadge("steer", status)?.label).toBe(label);
    expect(resolveUserMessageIntentBadge("promoted_queued_to_steer", status)?.label).toBe(label);
  });
});
