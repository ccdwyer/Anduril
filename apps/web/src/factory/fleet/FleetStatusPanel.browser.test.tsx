import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  FactoryCheckpointId,
  type CheckpointManifest,
} from "@t3tools/contracts/factoryCheckpoints";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  LeaseId,
  SlotId,
  WorkerId,
  LOCAL_COORDINATOR_WORKER_ID,
  type FactoryFleetGetSchedulerStateResult,
  type LeaseRecord,
  type WorkerDescriptor,
} from "@t3tools/contracts/factoryFleet";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { FleetStatusPanel } from "./FleetStatusPanel";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const HASH_64 = Sha256Hex.make("a".repeat(64));

const makeWorker = (overrides: Partial<WorkerDescriptor>): WorkerDescriptor => ({
  workerId: WorkerId.make("mac-runner-01"),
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
  clockOffsetMs: 4,
  clockUncertaintyMs: 2,
  ...overrides,
});

describe("FleetStatusPanel (C1-1 / C1-2 / C1-4)", () => {
  it.each(["local", "distributed"])(
    "expires each %s check-in while the panel stays open and restores fresh capacity on refresh",
    async (dispatch) => {
      const snapshot = 1_700_000_070_000;
      using _timers = fakeTimers({ now: snapshot });
      const offset = 120_000;
      const panel = (at: number, last: number) => (
        <FleetStatusPanel
          snapshotAtMs={at}
          serverOffsetMs={offset}
          workers={[
            makeWorker({
              workerId: WorkerId.make("older"),
              labels: { dispatch: TrimmedNonEmptyString.make(dispatch) },
              lastCheckInAtMs: last + offset,
            }),
            makeWorker({ workerId: WorkerId.make("newer"), lastCheckInAtMs: snapshot + offset }),
            makeWorker({
              workerId: WorkerId.make("paused"),
              labels: { dispatch: TrimmedNonEmptyString.make(dispatch) },
              status: "draining",
              lastCheckInAtMs: last + offset,
            }),
          ]}
          schedulerState={{
            queues: [],
            interactiveOccupied: 0,
            interactiveTotal: 2,
            headlessOccupied: 0,
            headlessTotal: 4,
          }}
        />
      );
      await using screen = await render(panel(snapshot, snapshot - 60_000));
      const older = screen.getByTestId("fleet-worker-status-older");
      const newer = screen.getByTestId("fleet-worker-status-newer");
      const paused = screen.getByTestId("fleet-worker-status-paused");
      const capacity = screen.getByTestId("fleet-headless-occupancy");
      expect(older.element().textContent).toBe("Ready");
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(older.element().textContent).toBe(
        dispatch === "distributed" ? "offline" : "Check health",
      );
      expect(paused.element().textContent).toBe(
        dispatch === "distributed" ? "Paused · offline" : "Paused",
      );
      expect(newer.element().textContent).toBe("Ready");
      expect(capacity.query()).toBeNull();
      await screen.rerender(panel(snapshot + 1, snapshot + 1));
      expect(older.element().textContent).toBe("Ready");
      expect(paused.element().textContent).toBe("Paused");
      expect(capacity.element().textContent).toContain("0/4");
    },
  );

  it("identifies paused worker pools until health recovers without obscuring a drain", async () => {
    const at = 1_700_000_010_000;
    using _timers = fakeTimers({ now: at });
    const panel = (overrides: Partial<WorkerDescriptor>) => (
      <FleetStatusPanel snapshotAtMs={at} workers={[makeWorker(overrides)]} schedulerState={null} />
    );
    await using screen = await render(panel({ blockedPools: ["interactive"] }));
    const status = screen.getByTestId("fleet-worker-status-mac-runner-01");
    expect(status.element().textContent).toBe("Interactive: Check health");
    await screen.rerender(panel({ blockedPools: ["headless"] }));
    expect(status.element().textContent).toBe("Headless: Check health");
    await screen.rerender(panel({ blockedPools: ["headless", "interactive"] }));
    expect(status.element().textContent).toBe("Check health");
    await screen.rerender(panel({ blockedPools: ["interactive"], status: "draining" }));
    expect(status.element().textContent).toBe("Paused");
    await screen.rerender(panel({}));
    expect(status.element().textContent).toBe("Ready");
  });

  it("shows this server's own worker by when it last ran, not as awaiting a check-in", async () => {
    const at = 1_700_000_010_000;
    using _timers = fakeTimers({ now: at });
    const panel = (overrides: Partial<WorkerDescriptor>) => (
      <FleetStatusPanel
        snapshotAtMs={at}
        timestampFormat="24-hour"
        schedulerState={null}
        workers={[
          makeWorker({
            workerId: LOCAL_COORDINATOR_WORKER_ID,
            hostName: TrimmedNonEmptyString.make("local-coordinator"),
            labels: {},
            lastCheckInAtMs: null,
            ...overrides,
          }),
        ]}
      />
    );
    await using screen = await render(panel({}));
    const row = screen.getByTestId(`fleet-worker-${LOCAL_COORDINATOR_WORKER_ID}`);
    const status = screen.getByTestId(`fleet-worker-status-${LOCAL_COORDINATOR_WORKER_ID}`);
    expect(status.element().textContent).toBe("Ready");
    expect(row.element().textContent).toContain("This server");
    expect(row.element().textContent).toContain("Runs steps on this server");
    expect(row.element().textContent).not.toContain("Last ran");
    expect(row.element().textContent).not.toContain("check-in");
    await screen.rerender(panel({ lastLeaseAtMs: NonNegativeInt.make(at - 60_000) }));
    expect(row.element().textContent).toContain("Last ran");
    await screen.rerender(panel({ status: "draining" }));
    expect(status.element().textContent).toBe("Paused");
  });

  it("stops claiming an expired lease is active until a renewed snapshot arrives", async () => {
    const at = 1_700_000_010_000;
    const offset = 120_000;
    using _timers = fakeTimers({ now: at });
    const workers = ["first", "second"].map((id) =>
      makeWorker({ workerId: WorkerId.make(id), lastCheckInAtMs: at + offset }),
    );
    const panel = (elapsed: number) => (
      <FleetStatusPanel
        snapshotAtMs={at + elapsed}
        serverOffsetMs={offset}
        workers={[
          ...workers,
          makeWorker({
            workerId: WorkerId.make("checks"),
            labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
            status: "draining",
          }),
        ]}
        schedulerState={{
          queues: [],
          projectCheckLeases: [
            {
              workerId: WorkerId.make("checks"),
              count: 2,
              nextExpiryAtMs: at + offset + elapsed + 100,
            },
          ],
          interactiveOccupied: 2,
          interactiveTotal: 2,
          headlessOccupied: 0,
          headlessTotal: 4,
        }}
        leases={workers.map(({ workerId }, index): LeaseRecord => ({
          workerId,
          leaseId: LeaseId.make(workerId),
          projectId: PROJECT_ALPHA,
          requestId: FactoryRequestId.make(workerId),
          runId: FactoryRunId.make(workerId),
          stepId: FactoryStepId.make("build"),
          slotId: SlotId.make(workerId),
          attemptId: FactoryAttemptId.make(workerId),
          poolKind: "interactive",
          emitterId: FactoryEmitterId.make(workerId),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          fenceToken: FactoryLeaseFence.make(1),
          acquiredAtMs: at + offset,
          expiresAtMs: at + offset + elapsed + 100 + index * 100,
          revokedAtMs: null,
          releasedAtMs: null,
        }))}
      />
    );
    await using screen = await render(panel(0));
    const first = screen.getByTestId("fleet-worker-first");
    const second = screen.getByTestId("fleet-worker-second");
    const checks = screen.getByTestId("fleet-worker-checks");
    expect(checks.element().textContent).toContain("Project leases: 2");
    const capacity = screen.getByTestId("fleet-interactive-occupancy");
    expect(first.element().textContent).toContain("Project leases: 1");
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(first.element().textContent).toContain("Project leases: Unknown");
    expect(second.element().textContent).toContain("Project leases: 1");
    expect(checks.element().textContent).toContain("Project leases: Unknown");
    expect(capacity.query()).toBeNull();
    await screen.rerender(panel(100));
    expect(checks.element().textContent).toContain("Project leases: 2");
    expect(first.element().textContent).toContain("Project leases: 1");
    expect(capacity.element().textContent).toContain("2/2");
  });

  it("renders pool occupancy, all worker statuses, isolation modes, and cross-host checkpoints", async () => {
    const workers: ReadonlyArray<WorkerDescriptor> = [
      makeWorker({ workerId: WorkerId.make("mac-01"), status: "active" }),
      makeWorker({
        workerId: WorkerId.make("linux-01"),
        hostName: TrimmedNonEmptyString.make("linux-web-01"),
        os: "linux",
        capabilities: ["os.linux", "browser.chromium", "node.build"],
        status: "draining",
        isolationMode: "one_worker_per_project",
      }),
      makeWorker({ workerId: WorkerId.make("mac-old"), status: "revoked" }),
      makeWorker({ workerId: WorkerId.make("mac-sleep"), status: "offline" }),
    ];

    const schedulerState: FactoryFleetGetSchedulerStateResult = {
      queues: [],
      interactiveOccupied: NonNegativeInt.make(1),
      interactiveTotal: NonNegativeInt.make(2),
      headlessOccupied: NonNegativeInt.make(3),
      headlessTotal: NonNegativeInt.make(6),
    };

    const checkpoints: ReadonlyArray<CheckpointManifest> = [
      {
        checkpointId: FactoryCheckpointId.make("ckpt:req-1:1"),
        projectId: PROJECT_ALPHA,
        requestId: FactoryRequestId.make("req:1"),
        runId: FactoryRunId.make("run:1"),
        stepId: FactoryStepId.make("step:1"),
        attemptId: FactoryAttemptId.make("att:1"),
        sourceWorkerId: WorkerId.make("mac-01"),
        sourceCommit: TrimmedNonEmptyString.make("deadbeef00112233"),
        dependencyLockHash: HASH_64,
        uncommittedDiffSha256: HASH_64,
        uncommittedDiffBytes: NonNegativeInt.make(2048),
        intentRevision: FactoryIntentRevision.make(1),
        turnSummary: "Saved clean checkpoint before host move.",
        openWaits: [],
        secretScanPassed: true,
        createdAtMs: NonNegativeInt.make(1_700_000_020_000),
      },
    ];

    await using screen = await render(
      <FleetStatusPanel
        snapshotAtMs={1_700_000_080_000}
        workers={workers}
        schedulerState={schedulerState}
        checkpoints={checkpoints}
      />,
    );

    await expect.element(screen.getByTestId("fleet-worker-count")).toHaveTextContent("3");
    expect(screen.getByTestId("fleet-interactive-occupancy").element().textContent).toContain(
      "1/2",
    );
    expect(screen.getByTestId("fleet-headless-occupancy").element().textContent).toContain("3/6");

    await expect
      .element(screen.getByTestId("fleet-worker-status-mac-01"))
      .toHaveTextContent("Check health");
    await expect
      .element(screen.getByTestId("fleet-worker-status-linux-01"))
      .toHaveTextContent("Paused");
    await expect
      .element(screen.getByTestId("fleet-worker-isolation-linux-01"))
      .toHaveTextContent("One worker per project");
    await expect
      .element(screen.getByTestId("fleet-worker-status-mac-old"))
      .toHaveTextContent("Removed");
    expect(screen.getByTestId("fleet-worker-status-mac-old").element().textContent).not.toContain(
      "History",
    );
    expect(screen.getByTestId("fleet-worker-mac-old").element().textContent).not.toContain(
      "Slots:",
    );
    await expect
      .element(screen.getByTestId("fleet-worker-status-mac-sleep"))
      .toHaveTextContent("offline");

    const ckptText = screen.getByTestId("fleet-checkpoint-ckpt:req-1:1").element().textContent;
    expect(ckptText).toContain("Secret scan passed");
    expect(ckptText).toContain("2048 B");
  });
});
