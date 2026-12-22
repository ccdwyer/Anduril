import { resolveUserMessageDelivery } from "@t3tools/client-runtime/user-message";
import { describe, expect, it } from "vite-plus/test";

import { resolveUserMessageIntentBadge } from "./userMessageIntentBadge";

describe("resolveUserMessageIntentBadge", () => {
  it.each([
    ["pending", "Steer · waiting to be read"],
    ["cancelled", "Steer · not read in this turn"],
    ["completed", "Steer"],
  ] as const)("labels a %s steer by whether the agent read it", (status, label) => {
    for (const intent of ["steer", "promoted_queued_to_steer"] as const) {
      const delivery = resolveUserMessageDelivery({ intent, status, continuesSteer: false });
      expect(resolveUserMessageIntentBadge(intent, delivery)?.label).toBe(label);
    }
  });
});
