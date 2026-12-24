import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import type { FactoryActivityProjection } from "@t3tools/contracts/factory";
import { emptyFactoryActivityProjection } from "@t3tools/shared/factoryActivity";
import { describe, expect, it } from "vite-plus/test";

import { activityPanelView } from "./activityView";

// A runner with an open turn, last heard from at server time 100_000.
const projection = {
  ...emptyFactoryActivityProjection,
  cursor: 3,
  contact: { "session:s:t": { emitterEpoch: 1, lastContactAt: 100_000 } },
  activeTurns: { "a1:1": { emitterId: "session:s:t" } },
} as unknown as FactoryActivityProjection;

// The last frame arrived at client time 50_000, when the server clock read 100_000.
const state: FactoryActivityClientState = {
  projection,
  serverOffsetMs: 50_000,
  receivedAt: 50_000,
};

describe("activityPanelView", () => {
  it("ages into Contact lost while connected and no check-in arrives", () => {
    expect(activityPanelView(state, 50_000 + 45_000, false).state).toBe("contact_lost");
  });

  it("keeps the last known state while this browser is offline", () => {
    expect(activityPanelView(state, 50_000 + 45_000, true).state).not.toBe("contact_lost");
  });
});
