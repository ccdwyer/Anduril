import "../../index.css";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { SlotId, WorkerId, type RequestPlacementView } from "@t3tools/contracts/factoryFleet";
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
        "Moved from mac-runner-01 to mac-runner-02 (mac-runner-01 is paused).",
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

    await using screen = await render(
      <div style={{ width: 320 }}>
        <PlacementBadge placement={placement} />
      </div>,
    );
    const badge = screen.getByTestId("fleet-placement-badge").element();
    expect(badge.scrollWidth).toBeLessThanOrEqual(badge.clientWidth);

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
      .toHaveTextContent("interactive 2/2 occupied at last check");
  });

  it("separates the last worker from stale slot details after an assignment ends", async () => {
    const previous = {
      workerId: WorkerId.make("mac-runner-01"),
      slotId: SlotId.make("mac-runner-01:interactive:1"),
      poolKind: "interactive",
      fromWorkerId: null,
      reassignmentReason: null,
      reasonText: null,
      recordedAtMs: NonNegativeInt.make(1_700_000_000_000),
    } as const;
    const placement: RequestPlacementView = {
      requestId: REQ_1,
      projectId: PROJECT_ALPHA,
      preferredWorkerId: null,
      activeWorkerId: null,
      activeSlotId: previous.slotId,
      activePoolKind: previous.poolKind,
      lastReassignmentReason: null,
      lastReassignmentMessage: null,
      queueWait: null,
      history: [previous],
    };

    await using screen = await render(<PlacementBadge placement={placement} />);
    const badge = screen.getByTestId("fleet-placement-badge").element();
    expect(badge.textContent).toContain("Unassigned");
    expect(badge.textContent).toContain("Previous worker mac-runner-01");
    expect(badge.textContent).not.toContain("interactive");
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

    await using screen = await render(
      <div style={{ width: 320 }}>
        <PlacementBadge placement={placement} />
      </div>,
    );
    const badge = screen.getByTestId("fleet-placement-badge").element();
    expect(badge.scrollWidth).toBeLessThanOrEqual(badge.clientWidth);

    await expect
      .element(screen.getByTestId("placement-unassigned"))
      .toHaveTextContent("Unassigned");
    expect(
      screen.container.querySelector('[data-testid="placement-reassignment-banner"]'),
    ).toBeNull();
    await expect
      .element(screen.getByTestId("placement-queue-occupancy"))
      .toHaveTextContent("headless · No matching slots");
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Waiting for a compatible headless worker (os.linux, node.build).");
    expect(screen.container.querySelector("time")?.dateTime).toBe("2023-11-14T22:13:20.000Z");
    expect(screen.container.textContent).toContain("Ask a fleet admin");
  });
});
