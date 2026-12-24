import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  SlotId,
  WorkerId,
  type AffinityReassignmentReason,
  type WorkerDescriptor,
} from "@t3tools/contracts/factoryFleet";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as AffinityPolicy from "./AffinityPolicy.ts";
import { runSchedulerMigrations } from "./SchedulerMigrations.ts";

const PROJECT_A = ProjectId.make("proj:alpha");
const PROJECT_B = ProjectId.make("proj:beta");
const REQ_1 = FactoryRequestId.make("req:affinity-1");
const MAC_1 = WorkerId.make("mac-runner-01");
const MAC_2 = WorkerId.make("mac-runner-02");

const makeWorker = (
  workerId: WorkerId,
  overrides: Partial<WorkerDescriptor> = {},
): WorkerDescriptor => ({
  workerId,
  hostName: TrimmedNonEmptyString.make(`${workerId}.local`),
  os: "macos",
  labels: {},
  allowedProjectIds: null,
  capabilities: ["os.macos", "ios.simulator", "node.build"],
  interactiveSlotsTotal: 1,
  headlessSlotsTotal: 2,
  status: "active",
  isolationMode: "os_user_and_exclusive_slot",
  enrolledAtMs: 1_700_000_000_000,
  lastCheckInAtMs: null,
  clockOffsetMs: null,
  clockUncertaintyMs: null,
  ...overrides,
});

const testLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return AffinityPolicy.layer.pipe(Layer.provideMerge(sqlite));
};

describe("AffinityPolicy", () => {
  it("classifies all 7 AffinityReassignmentReason values with human-readable move summaries", () => {
    const draining = AffinityPolicy.classifyReassignment({
      preferredWorkerId: MAC_1,
      preferredWorker: makeWorker(MAC_1, { status: "draining" }),
      targetWorkerId: MAC_2,
      projectId: PROJECT_A,
      requiredCapabilities: ["os.macos", "ios.simulator"],
    });
    assert.strictEqual(draining.reason, "preferred_worker_draining");
    assert.strictEqual(
      draining.message,
      "Moved from mac-runner-01 to mac-runner-02 (mac-runner-01 is paused).",
    );

    const revoked = AffinityPolicy.classifyReassignment({
      preferredWorkerId: MAC_1,
      preferredWorker: makeWorker(MAC_1, { status: "revoked" }),
      targetWorkerId: MAC_2,
      projectId: PROJECT_A,
      requiredCapabilities: ["os.macos"],
    });
    assert.strictEqual(revoked.reason, "preferred_worker_revoked");
    assert.include(revoked.message, "mac-runner-01 was revoked");

    const offline = AffinityPolicy.classifyReassignment({
      preferredWorkerId: MAC_1,
      preferredWorker: makeWorker(MAC_1, { status: "offline" }),
      targetWorkerId: MAC_2,
      projectId: PROJECT_A,
      requiredCapabilities: ["os.macos"],
    });
    assert.strictEqual(offline.reason, "preferred_worker_offline");
    assert.include(offline.message, "mac-runner-01 is offline");

    const missing = AffinityPolicy.classifyReassignment({
      preferredWorkerId: MAC_1,
      preferredWorker: undefined,
      targetWorkerId: MAC_2,
      projectId: PROJECT_A,
      requiredCapabilities: ["os.macos"],
    });
    assert.strictEqual(missing.reason, "preferred_worker_offline");

    const capMismatch = AffinityPolicy.classifyReassignment({
      preferredWorkerId: MAC_1,
      preferredWorker: makeWorker(MAC_1, { capabilities: ["os.macos"] }),
      targetWorkerId: MAC_2,
      projectId: PROJECT_A,
      requiredCapabilities: ["os.macos", "ios.simulator"],
    });
    assert.strictEqual(capMismatch.reason, "capability_mismatch");

    const projectMismatch = AffinityPolicy.classifyReassignment({
      preferredWorkerId: MAC_1,
      preferredWorker: makeWorker(MAC_1, { allowedProjectIds: [PROJECT_B] }),
      targetWorkerId: MAC_2,
      projectId: PROJECT_A,
      requiredCapabilities: ["os.macos"],
    });
    assert.strictEqual(projectMismatch.reason, "capability_mismatch");

    const occupiedTimeout = AffinityPolicy.classifyReassignment({
      preferredWorkerId: MAC_1,
      preferredWorker: makeWorker(MAC_1, { status: "active" }),
      targetWorkerId: MAC_2,
      projectId: PROJECT_A,
      requiredCapabilities: ["os.macos"],
    });
    assert.strictEqual(occupiedTimeout.reason, "slot_occupied_timeout");
    assert.include(occupiedTimeout.message, "past grace window");

    const explicitReasons: ReadonlyArray<AffinityReassignmentReason> = [
      "lease_expired",
      "operator_override",
    ];
    for (const reason of explicitReasons) {
      const explicit = AffinityPolicy.classifyReassignment({
        preferredWorkerId: MAC_1,
        preferredWorker: makeWorker(MAC_1),
        targetWorkerId: MAC_2,
        projectId: PROJECT_A,
        requiredCapabilities: ["os.macos"],
        explicitReason: reason,
      });
      assert.strictEqual(explicit.reason, reason);
      assert.strictEqual(
        explicit.message,
        AffinityPolicy.formatReassignmentMessage(MAC_1, MAC_2, reason),
      );
    }
  });

  it.effect("persists sticky request affinity and ordered placement history in SQLite", () =>
    Effect.gen(function* () {
      yield* runSchedulerMigrations();
      const policy = yield* AffinityPolicy.AffinityPolicy;

      assert.isTrue(Option.isNone(yield* policy.getPreferredWorker(REQ_1)));

      const initial = yield* policy.setPreferredWorker({
        requestId: REQ_1,
        projectId: PROJECT_A,
        workerId: MAC_1,
        updatedAtMs: 1_000,
      });
      assert.strictEqual(initial.preferredWorkerId, MAC_1);

      const firstPlacement = yield* policy.recordPlacement({
        requestId: REQ_1,
        projectId: PROJECT_A,
        workerId: MAC_1,
        slotId: SlotId.make("mac-runner-01:interactive:1"),
        poolKind: "interactive",
        recordedAtMs: 1_500,
      });
      assert.isNull(firstPlacement.reassignmentReason);
      assert.isNull(firstPlacement.fromWorkerId);

      // Move to mac-runner-02 because mac-runner-01 is draining.
      const move = policy.evaluateReassignment({
        preferredWorkerId: MAC_1,
        preferredWorker: makeWorker(MAC_1, { status: "draining" }),
        targetWorkerId: MAC_2,
        projectId: PROJECT_A,
        requiredCapabilities: ["os.macos", "ios.simulator"],
      });

      const secondPlacement = yield* policy.recordPlacement({
        requestId: REQ_1,
        projectId: PROJECT_A,
        workerId: MAC_2,
        slotId: SlotId.make("mac-runner-02:interactive:1"),
        poolKind: "interactive",
        fromWorkerId: MAC_1,
        reassignmentReason: move.reason,
        recordedAtMs: 2_500,
      });
      assert.strictEqual(secondPlacement.reassignmentReason, "preferred_worker_draining");
      assert.strictEqual(
        secondPlacement.reasonText,
        "Moved from mac-runner-01 to mac-runner-02 (mac-runner-01 is paused).",
      );

      // Sticky affinity updated to new worker.
      const updatedAffinity = yield* policy.getPreferredWorker(REQ_1);
      assert.isTrue(Option.isSome(updatedAffinity));
      if (Option.isSome(updatedAffinity)) {
        assert.strictEqual(updatedAffinity.value.preferredWorkerId, MAC_2);
        assert.strictEqual(updatedAffinity.value.updatedAtMs, 2_500);
      }

      const history = yield* policy.getPlacementHistory(REQ_1);
      assert.strictEqual(history.projectId, PROJECT_A);
      assert.strictEqual(history.entries.length, 2);
      assert.strictEqual(history.entries[0]?.workerId, MAC_1);
      assert.strictEqual(history.entries[1]?.workerId, MAC_2);
      assert.strictEqual(history.entries[1]?.fromWorkerId, MAC_1);
      assert.strictEqual(history.entries[1]?.reassignmentReason, "preferred_worker_draining");
    }).pipe(Effect.provide(testLayer())),
  );
});
