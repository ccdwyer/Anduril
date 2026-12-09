import {
  FactoryAttemptId,
  FactoryCheckpointId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  NonNegativeInt,
  ProjectId,
  Sha256Hex,
  TrimmedNonEmptyString,
  WorkerId,
  type CheckpointManifest,
  type FactoryFleetGetSchedulerStateResult,
  type WorkerDescriptor,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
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
        workers={workers}
        schedulerState={schedulerState}
        checkpoints={checkpoints}
      />,
    );

    await expect.element(screen.getByTestId("fleet-worker-count")).toHaveTextContent("4");
    expect(screen.getByTestId("fleet-interactive-occupancy").element().textContent).toContain(
      "1/2",
    );
    expect(screen.getByTestId("fleet-headless-occupancy").element().textContent).toContain("3/6");

    await expect
      .element(screen.getByTestId("fleet-worker-status-mac-01"))
      .toHaveTextContent("active");
    await expect
      .element(screen.getByTestId("fleet-worker-status-linux-01"))
      .toHaveTextContent("draining");
    await expect
      .element(screen.getByTestId("fleet-worker-isolation-linux-01"))
      .toHaveTextContent("One worker per project");
    await expect
      .element(screen.getByTestId("fleet-worker-status-mac-old"))
      .toHaveTextContent("revoked");
    await expect
      .element(screen.getByTestId("fleet-worker-status-mac-sleep"))
      .toHaveTextContent("offline");

    const ckptText = screen.getByTestId("fleet-checkpoint-ckpt:req-1:1").element().textContent;
    expect(ckptText).toContain("secret-free");
    expect(ckptText).toContain("2048 B");
  });
});
