import {
  FactoryRequestId,
  NonNegativeInt,
  ProjectId,
  SlotId,
  TrimmedNonEmptyString,
  WorkerId,
  type RequestPlacementView,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { PlacementBadge } from "./PlacementBadge";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const REQ_1 = FactoryRequestId.make("req:place-1");

describe("PlacementBadge (C1-2 / C1-8)", () => {
  it("displays assigned worker, pool kind, affinity move reason, and real scheduler queue wait", async () => {
    const placement: RequestPlacementView = {
      requestId: REQ_1,
      projectId: PROJECT_ALPHA,
      preferredWorkerId: WorkerId.make("mac-runner-01"),
      activeWorkerId: WorkerId.make("mac-runner-02"),
      activeSlotId: SlotId.make("mac-runner-02:interactive:1"),
      activePoolKind: "interactive",
      lastReassignmentReason: "preferred_worker_draining",
      lastReassignmentMessage:
        "Moved from mac-runner-01 to mac-runner-02 (mac-runner-01 is draining).",
      queueWait: {
        requestId: REQ_1,
        projectId: PROJECT_ALPHA,
        requiredPool: "interactive",
        requiredCapabilities: ["os.macos", "ios.simulator"],
        waitingReason: TrimmedNonEmptyString.make(
          "Waiting for an iOS simulator. Both Mac slots are occupied.",
        ),
        occupiedCount: NonNegativeInt.make(2),
        totalMatchingSlots: NonNegativeInt.make(2),
        enqueuedAtMs: NonNegativeInt.make(1_700_000_000_000),
      },
      history: [],
    };

    await using screen = await render(<PlacementBadge placement={placement} />);

    await expect
      .element(screen.getByTestId("placement-active-worker"))
      .toHaveTextContent("mac-runner-02");
    await expect
      .element(screen.getByTestId("placement-pool-kind"))
      .toHaveTextContent("interactive");
    expect(screen.getByTestId("placement-preferred-worker").element().textContent).toContain(
      "mac-runner-01",
    );
    expect(screen.getByTestId("placement-reassignment-banner").element().textContent).toContain(
      "Moved from mac-runner-01 to mac-runner-02",
    );
    await expect
      .element(screen.getByTestId("placement-waiting-reason"))
      .toHaveTextContent("Waiting for an iOS simulator. Both Mac slots are occupied.");
    await expect
      .element(screen.getByTestId("placement-queue-occupancy"))
      .toHaveTextContent("interactive 2/2");
  });

  it("renders unassigned headless wait cleanly when no active worker is held", async () => {
    const placement: RequestPlacementView = {
      requestId: REQ_1,
      projectId: PROJECT_ALPHA,
      preferredWorkerId: null,
      activeWorkerId: null,
      activeSlotId: null,
      activePoolKind: null,
      lastReassignmentReason: null,
      lastReassignmentMessage: null,
      queueWait: {
        requestId: REQ_1,
        projectId: PROJECT_ALPHA,
        requiredPool: "headless",
        requiredCapabilities: ["os.linux", "node.build"],
        waitingReason: TrimmedNonEmptyString.make(
          "Waiting for a compatible headless worker (os.linux, node.build).",
        ),
        occupiedCount: NonNegativeInt.make(0),
        totalMatchingSlots: NonNegativeInt.make(0),
        enqueuedAtMs: NonNegativeInt.make(1_700_000_000_000),
      },
      history: [],
    };

    await using screen = await render(<PlacementBadge placement={placement} />);

    await expect
      .element(screen.getByTestId("placement-unassigned"))
      .toHaveTextContent("Unassigned");
    expect(
      screen.container.querySelector('[data-testid="placement-reassignment-banner"]'),
    ).toBeNull();
    await expect
      .element(screen.getByTestId("placement-queue-occupancy"))
      .toHaveTextContent("headless 0/0");
  });
});
