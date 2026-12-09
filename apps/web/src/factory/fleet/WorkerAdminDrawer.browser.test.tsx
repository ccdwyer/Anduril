import {
  NonNegativeInt,
  TrimmedNonEmptyString,
  WorkerId,
  type WorkerDescriptor,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { WorkerAdminDrawer } from "./WorkerAdminDrawer";

const sampleWorker: WorkerDescriptor = {
  workerId: WorkerId.make("mac-01"),
  hostName: TrimmedNonEmptyString.make("mac-01.local"),
  os: "macos",
  labels: { pool: TrimmedNonEmptyString.make("mac-primary") },
  allowedProjectIds: null,
  capabilities: ["os.macos", "ios.simulator", "node.build"],
  interactiveSlotsTotal: NonNegativeInt.make(1),
  headlessSlotsTotal: NonNegativeInt.make(2),
  status: "active",
  isolationMode: "os_user_and_exclusive_slot",
  enrolledAtMs: NonNegativeInt.make(1_700_000_000_000),
  lastCheckInAtMs: NonNegativeInt.make(1_700_000_010_000),
  clockOffsetMs: 0,
  clockUncertaintyMs: 2,
};

describe("WorkerAdminDrawer (C1-1 operator-only controls & honest revocation)", () => {
  it("hides mutation controls for non-operators while showing the honest revocation guarantee", async () => {
    await using screen = await render(
      <WorkerAdminDrawer workers={[sampleWorker]} canManageFleet={false} defaultOpen />,
    );

    expect(screen.getByTestId("worker-revocation-honest-note").element().textContent).toContain(
      "cannot be cryptographically recalled",
    );
    await expect.element(screen.getByTestId("worker-admin-operator-only-notice")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="worker-admin-enroll-form"]')).toBeNull();
    expect(
      screen.container.querySelector('[data-testid="worker-revoke-button-mac-01"]'),
    ).toBeNull();
  });

  it("allows operators to enroll, update labels, drain, and revoke workers", async () => {
    const onEnrollWorker = vi.fn();
    const onUpdateLabels = vi.fn();
    const onDrainWorker = vi.fn();
    const onRevokeWorker = vi.fn();

    await using screen = await render(
      <WorkerAdminDrawer
        workers={[sampleWorker]}
        canManageFleet
        defaultOpen
        onEnrollWorker={onEnrollWorker}
        onUpdateLabels={onUpdateLabels}
        onDrainWorker={onDrainWorker}
        onRevokeWorker={onRevokeWorker}
      />,
    );

    // Enroll a Linux web-only worker.
    await userEvent.selectOptions(screen.getByTestId("enroll-os-select"), "linux");
    await userEvent.fill(screen.getByTestId("enroll-hostname-input"), "linux-web-02");
    await userEvent.click(screen.getByTestId("enroll-submit-button"));

    expect(onEnrollWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        hostName: "linux-web-02",
        os: "linux",
        capabilities: ["os.linux", "browser.chromium", "node.build"],
      }),
    );

    // Update labels.
    await userEvent.clear(screen.getByTestId("worker-labels-input-mac-01"));
    await userEvent.fill(
      screen.getByTestId("worker-labels-input-mac-01"),
      "pool=mac-primary, region=us-east",
    );
    await userEvent.click(screen.getByTestId("worker-labels-save-mac-01"));
    expect(onUpdateLabels).toHaveBeenCalledWith({
      workerId: "mac-01",
      labels: { pool: "mac-primary", region: "us-east" },
    });

    // Drain worker.
    await userEvent.fill(screen.getByTestId("worker-reason-input-mac-01"), "Scheduled OS update");
    await userEvent.click(screen.getByTestId("worker-drain-button-mac-01"));
    expect(onDrainWorker).toHaveBeenCalledWith({
      workerId: "mac-01",
      reason: "Scheduled OS update",
    });

    // Revoke worker.
    await userEvent.click(screen.getByTestId("worker-revoke-button-mac-01"));
    expect(onRevokeWorker).toHaveBeenCalledWith({
      workerId: "mac-01",
      reason: "Scheduled OS update",
    });
  });
});
