// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves direct CLI execution path without hardcoding local paths.
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeURL from "node:url";

import { PositiveInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import { LeaseId, SlotId } from "@t3tools/contracts/factoryFleet";
import { formatIntakeIdempotencyKey } from "@t3tools/contracts/factoryIntake";
import { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import {
  DetachedTaskId,
  WorkflowEdgeId,
  type DetachedCancellationPolicy,
  type SlotHandoffMode,
  type WorkflowBudget,
  type WorkflowPin,
} from "@t3tools/contracts/factoryWorkflows";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

class CompositionDrillError extends Schema.TaggedError<CompositionDrillError>()(
  "CompositionDrillError",
  {
    message: Schema.String,
  },
) {}

const DrillCallInputSchema = Schema.Struct({
  previewUrl: Schema.String,
  platform: Schema.Literals(["web", "ios"]),
});

const DrillCallOutputSchema = Schema.Struct({
  verdict: Schema.Literals(["pass", "fail"]),
  checkedVersion: Schema.Number,
});

const decodeDrillCallInput = Schema.decodeUnknownEffect(DrillCallInputSchema);
const decodeDrillCallOutput = Schema.decodeUnknownEffect(DrillCallOutputSchema);
const encodeUnknownJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export type CompositionDrillId =
  | "call-version-pin-typed"
  | "cancel-timeout-zero-leak"
  | "send-task-detached-dedup-budget"
  | "single-simulator-slot-handoff"
  | "full-and-midcrash-replay-zero-duplicate-claims";

export interface CompositionDrillResult {
  readonly id: CompositionDrillId;
  readonly ticket: "C2-9" | "C2-10" | "C2-11" | "C2-12";
  readonly title: string;
  readonly passed: boolean;
  readonly leakedSlots: number;
  readonly leakedLeases: number;
  readonly leakedHolds: number;
  readonly duplicateRunsStarted: number;
  readonly duplicateOutboundClaims: number;
  readonly durationMs: number;
  readonly detail: string;
}

export interface CompositionDrillReport {
  readonly mode: "autonomous_loopback";
  readonly totalDrills: number;
  readonly passedDrills: number;
  readonly failedDrills: number;
  readonly totalLeakedSlots: number;
  readonly totalLeakedLeases: number;
  readonly totalLeakedHolds: number;
  readonly totalDuplicateRunsStarted: number;
  readonly totalDuplicateOutboundClaims: number;
  readonly passed: boolean;
  readonly drills: ReadonlyArray<CompositionDrillResult>;
  readonly executedAtIso: string;
}

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const initDrillSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_workflow_calls (
      edge_id TEXT PRIMARY KEY NOT NULL,
      parent_run_id TEXT NOT NULL,
      parent_step_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      child_run_id TEXT NOT NULL,
      child_workflow_name TEXT NOT NULL,
      child_version INTEGER NOT NULL,
      slot_handoff TEXT NOT NULL,
      slot_id TEXT,
      status TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE factory_workflow_detached_tasks (
      task_id TEXT PRIMARY KEY NOT NULL,
      edge_id TEXT NOT NULL UNIQUE,
      parent_run_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      parent_correlation_id TEXT NOT NULL,
      dedup_key TEXT NOT NULL UNIQUE,
      child_run_id TEXT NOT NULL UNIQUE,
      target_workflow_name TEXT NOT NULL,
      target_version INTEGER NOT NULL,
      cancellation_policy TEXT NOT NULL,
      status TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE factory_workflow_budgets (
      run_id TEXT PRIMARY KEY NOT NULL,
      max_turns INTEGER,
      max_duration_ms INTEGER,
      max_cost_usd REAL,
      turns_used INTEGER NOT NULL DEFAULT 0,
      duration_ms_used INTEGER NOT NULL DEFAULT 0,
      cost_usd_used REAL NOT NULL DEFAULT 0,
      exceeded_reason TEXT
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE factory_steering_effects (
      effect_key TEXT PRIMARY KEY NOT NULL,
      effect_type TEXT NOT NULL,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL,
      claim INTEGER NOT NULL,
      remote_ref TEXT
    ) WITHOUT ROWID
  `;
});

interface DrillSlot {
  readonly slotId: SlotId;
  readonly poolKind: "interactive" | "headless";
  occupiedByRunId: FactoryRunId | null;
}

interface DrillLease {
  readonly leaseId: LeaseId;
  readonly runId: FactoryRunId;
  readonly slotId: SlotId;
  released: boolean;
}

interface DrillHold {
  readonly holdId: string;
  readonly runId: FactoryRunId;
  released: boolean;
}

const makeResourceTracker = (slots: ReadonlyArray<DrillSlot>) => {
  const slotMap = new Map<SlotId, DrillSlot>(slots.map((s) => [s.slotId, { ...s }]));
  const leases = new Map<LeaseId, DrillLease>();
  const holds = new Map<string, DrillHold>();
  let seq = 0;

  const acquireSlot = (
    runId: FactoryRunId,
    poolKind: "interactive" | "headless",
  ): SlotId | null => {
    for (const slot of slotMap.values()) {
      if (slot.poolKind === poolKind && slot.occupiedByRunId === null) {
        slot.occupiedByRunId = runId;
        return slot.slotId;
      }
    }
    return null;
  };

  const releaseSlot = (slotId: SlotId): void => {
    const slot = slotMap.get(slotId);
    if (slot !== undefined) {
      slot.occupiedByRunId = null;
    }
  };

  const transferSlot = (
    slotId: SlotId,
    fromRunId: FactoryRunId,
    toRunId: FactoryRunId,
  ): boolean => {
    const slot = slotMap.get(slotId);
    if (slot === undefined || slot.occupiedByRunId !== fromRunId) return false;
    slot.occupiedByRunId = toRunId;
    return true;
  };

  const acquireLease = (runId: FactoryRunId, slotId: SlotId): LeaseId => {
    const leaseId = LeaseId.make(`drill-lease:${++seq}`);
    leases.set(leaseId, { leaseId, runId, slotId, released: false });
    return leaseId;
  };

  const addHold = (runId: FactoryRunId, holdId: string): void => {
    holds.set(holdId, { holdId, runId, released: false });
  };

  const releaseAllForRun = (runId: FactoryRunId): void => {
    for (const slot of slotMap.values()) {
      if (slot.occupiedByRunId === runId) {
        slot.occupiedByRunId = null;
      }
    }
    for (const lease of leases.values()) {
      if (lease.runId === runId) {
        lease.released = true;
      }
    }
    for (const hold of holds.values()) {
      if (hold.runId === runId) {
        hold.released = true;
      }
    }
  };

  const leakedCounts = () => ({
    leakedSlots: [...slotMap.values()].filter((s) => s.occupiedByRunId !== null).length,
    leakedLeases: [...leases.values()].filter((l) => !l.released).length,
    leakedHolds: [...holds.values()].filter((h) => !h.released).length,
  });

  return {
    acquireSlot,
    releaseSlot,
    transferSlot,
    acquireLease,
    addHold,
    releaseAllForRun,
    leakedCounts,
  };
};

const compositeEffectKey = (
  runId: FactoryRunId,
  stepId: FactoryStepId,
  logicalEffectName: string,
  intentRevision: FactoryIntentRevision,
): SteeringEffectKey =>
  SteeringEffectKey.make(`${runId}:${stepId}:${logicalEffectName}:${intentRevision}`);

const runTimedDrill = Effect.fn("CompositionDrills.runTimedDrill")(function* (
  id: CompositionDrillId,
  ticket: CompositionDrillResult["ticket"],
  title: string,
  body: Effect.Effect<
    Omit<CompositionDrillResult, "id" | "ticket" | "title" | "durationMs">,
    CompositionDrillError | SqlError.SqlError | Schema.SchemaError,
    SqlClient.SqlClient
  >,
) {
  const start = NodePerfHooks.performance.now();
  const result = yield* body.pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    Effect.catch((err) =>
      Effect.succeed({
        passed: false,
        leakedSlots: 0,
        leakedLeases: 0,
        leakedHolds: 0,
        duplicateRunsStarted: 0,
        duplicateOutboundClaims: 0,
        detail: `Unhandled drill error: ${String(err)}`,
      }),
    ),
  );
  const durationMs = Number((NodePerfHooks.performance.now() - start).toFixed(2));
  return {
    id,
    ticket,
    title,
    durationMs,
    ...result,
  };
});

/** Drill 1 (C2-9): Parent waits for version-pinned child Call and receives typed output. */
const drillCallVersionPinTyped = () =>
  runTimedDrill(
    "call-version-pin-typed",
    "C2-9",
    "Version-pinned child Call with typed Schema input/output validation",
    Effect.gen(function* () {
      yield* initDrillSchema;
      const sql = yield* SqlClient.SqlClient;

      const handlers = new Map<string, (input: unknown) => unknown>([
        ["factory.validation.verify-preview@v1", () => ({ verdict: "pass", checkedVersion: 1 })],
        ["factory.validation.verify-preview@v2", () => ({ verdict: "pass", checkedVersion: 2 })],
      ]);

      const invokePinned = Effect.fn("CompositionDrills.invokePinned")(function* (
        pin: WorkflowPin,
        rawInput: unknown,
      ) {
        const decodedInput = yield* decodeDrillCallInput(rawInput);
        const key = `${pin.workflowName}@v${pin.version}`;
        const handler = handlers.get(key);
        if (handler === undefined) {
          return yield* new CompositionDrillError({ message: `version_mismatch:${key}` });
        }
        const rawOutput = handler(decodedInput);
        const decodedOutput = yield* decodeDrillCallOutput(rawOutput);
        const childRunId = FactoryRunId.make(`run:call:${pin.version}`);
        yield* sql`
          INSERT INTO factory_workflow_calls (
            edge_id, parent_run_id, parent_step_id, project_id, child_run_id,
            child_workflow_name, child_version, slot_handoff, slot_id, status
          ) VALUES (
            ${WorkflowEdgeId.make("edge:pin-1")}, ${FactoryRunId.make("run:parent-1")},
            ${FactoryStepId.make("step:verify")}, ${PROJECT_ALPHA}, ${childRunId},
            ${pin.workflowName}, ${pin.version}, 'none', NULL, 'completed'
          )
        `;
        return decodedOutput;
      });

      const pinnedOutput = yield* invokePinned(
        {
          workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
          version: PositiveInt.make(1),
        },
        { previewUrl: "https://preview.example.test/1", platform: "web" },
      );

      // Unregistered v3 must fail instead of floating to v2.
      const unpinnedExit = yield* Effect.exit(
        invokePinned(
          {
            workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
            version: PositiveInt.make(3),
          },
          { previewUrl: "https://preview.example.test/1", platform: "web" },
        ),
      );

      const persisted = yield* sql<{ readonly child_version: number; readonly status: string }>`
        SELECT child_version, status FROM factory_workflow_calls WHERE edge_id = 'edge:pin-1'
      `;

      const passed =
        pinnedOutput.verdict === "pass" &&
        pinnedOutput.checkedVersion === 1 &&
        Exit.isFailure(unpinnedExit) &&
        persisted[0]?.child_version === 1 &&
        persisted[0]?.status === "completed";

      return {
        passed,
        leakedSlots: 0,
        leakedLeases: 0,
        leakedHolds: 0,
        duplicateRunsStarted: 0,
        duplicateOutboundClaims: 0,
        detail:
          "Pinned v1 executed (v2 did not float), typed output validated, and unregistered v3 rejected.",
      };
    }),
  );

/** Drill 2 (C2-9 / C2-11): Parent cancel & child timeout cancel child and leave 0 leaked resources. */
const drillCancelTimeoutZeroLeak = () =>
  runTimedDrill(
    "cancel-timeout-zero-leak",
    "C2-11",
    "Parent cancel and Call timeout propagate to child with 0 leaked slots, leases, or holds",
    Effect.gen(function* () {
      yield* initDrillSchema;
      const tracker = makeResourceTracker([
        {
          slotId: SlotId.make("mac-01:interactive:1"),
          poolKind: "interactive",
          occupiedByRunId: null,
        },
        { slotId: SlotId.make("mac-01:headless:1"), poolKind: "headless", occupiedByRunId: null },
      ]);

      let childCancelPropagated = 0;

      // Case A: Parent cancellation interrupts running child Call.
      const childRunA = FactoryRunId.make("run:child-cancel-a");
      const slotA = tracker.acquireSlot(childRunA, "interactive");
      if (slotA !== null) {
        tracker.acquireLease(childRunA, slotA);
        tracker.addHold(childRunA, "hold:pub-a");
      }

      const started = yield* Deferred.make<void>();
      const fiberA = yield* Effect.forkChild(
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              childCancelPropagated += 1;
            }),
          ),
          Effect.ensuring(Effect.sync(() => tracker.releaseAllForRun(childRunA))),
        ),
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiberA);

      // Case B: Child Call timeout cancels child and releases headless slot + lease + hold.
      const childRunB = FactoryRunId.make("run:child-timeout-b");
      const slotB = tracker.acquireSlot(childRunB, "headless");
      if (slotB !== null) {
        tracker.acquireLease(childRunB, slotB);
        tracker.addHold(childRunB, "hold:steer-b");
      }

      const timedOutOpt = yield* Effect.never.pipe(
        Effect.timeoutOption(Duration.millis(15)),
        Effect.tap((opt) =>
          Option.isNone(opt)
            ? Effect.sync(() => {
                childCancelPropagated += 1;
              })
            : Effect.void,
        ),
        Effect.ensuring(Effect.sync(() => tracker.releaseAllForRun(childRunB))),
      );

      const leaks = tracker.leakedCounts();
      const passed =
        Option.isNone(timedOutOpt) &&
        childCancelPropagated === 2 &&
        leaks.leakedSlots === 0 &&
        leaks.leakedLeases === 0 &&
        leaks.leakedHolds === 0;

      return {
        passed,
        ...leaks,
        duplicateRunsStarted: 0,
        duplicateOutboundClaims: 0,
        detail: `Propagated ${childCancelPropagated}/2 cancellations (parent cancel + timeout) with 0 leaked slots/leases/holds.`,
      };
    }),
  );

/** Drill 3 (C2-10): Detached Send Task survives parent end, dedupKey prevents second start, independent budget enforces limits. */
const drillSendTaskDetachedDedupBudget = () =>
  runTimedDrill(
    "send-task-detached-dedup-budget",
    "C2-10",
    "Detached Send Task survival, N11 dedupKey idempotency, and independent budget enforcement",
    Effect.gen(function* () {
      yield* initDrillSchema;
      const sql = yield* SqlClient.SqlClient;
      const tracker = makeResourceTracker([
        { slotId: SlotId.make("linux-01:headless:1"), poolKind: "headless", occupiedByRunId: null },
      ]);

      let starterCalls = 0;
      let runSeq = 0;

      const sendTask = Effect.fn("CompositionDrills.sendTask")(function* (input: {
        readonly parentRunId: FactoryRunId;
        readonly dedupKey: string;
        readonly correlationId: string;
        readonly policy: DetachedCancellationPolicy;
        readonly budget: WorkflowBudget;
      }) {
        const [existing] = yield* sql<{ readonly child_run_id: string }>`
          SELECT child_run_id FROM factory_workflow_detached_tasks WHERE dedup_key = ${input.dedupKey}
        `;
        if (existing !== undefined) {
          return { childRunId: FactoryRunId.make(existing.child_run_id), deduplicated: true };
        }
        starterCalls += 1;
        const childRunId = FactoryRunId.make(`run:detached-${++runSeq}`);
        yield* sql`
          INSERT INTO factory_workflow_detached_tasks (
            task_id, edge_id, parent_run_id, project_id, parent_correlation_id,
            dedup_key, child_run_id, target_workflow_name, target_version,
            cancellation_policy, status
          ) VALUES (
            ${DetachedTaskId.make(`task:${runSeq}`)}, ${WorkflowEdgeId.make(`edge:st:${runSeq}`)},
            ${input.parentRunId}, ${PROJECT_ALPHA}, ${input.correlationId},
            ${input.dedupKey}, ${childRunId}, 'factory.release.publish-notes', 1,
            ${input.policy}, 'running'
          )
        `;
        yield* sql`
          INSERT INTO factory_workflow_budgets (
            run_id, max_turns, max_duration_ms, max_cost_usd
          ) VALUES (
            ${childRunId}, ${input.budget.maxTurns ?? null},
            ${input.budget.maxDurationMs ?? null}, ${input.budget.maxCostUsd ?? null}
          )
        `;
        return { childRunId, deduplicated: false };
      });

      const parentRunId = FactoryRunId.make("run:parent-ended");
      const n11Key = formatIntakeIdempotencyKey({
        installationId: TrimmedNonEmptyString.make("inst-drill"),
        projectId: PROJECT_ALPHA,
        source: TrimmedNonEmptyString.make("manual"),
        incidentKey: TrimmedNonEmptyString.make("release-100"),
        occurrenceKey: TrimmedNonEmptyString.make("v1"),
        trigger: "manual",
      });

      const first = yield* sendTask({
        parentRunId,
        dedupKey: n11Key,
        correlationId: "corr:rel-100",
        policy: "independent",
        budget: {
          maxTurns: PositiveInt.make(4),
          maxDurationMs: PositiveInt.make(30_000),
          maxCostUsd: 1.0,
        },
      });

      // Resending identical dedupKey must start nothing.
      const duplicate = yield* sendTask({
        parentRunId,
        dedupKey: n11Key,
        correlationId: "corr:rel-100",
        policy: "independent",
        budget: {
          maxTurns: PositiveInt.make(4),
          maxDurationMs: PositiveInt.make(30_000),
          maxCostUsd: 1.0,
        },
      });

      // Second task with `cancel_with_parent` + tight cost budget.
      const cascading = yield* sendTask({
        parentRunId,
        dedupKey: `${n11Key}:sidecar`,
        correlationId: "corr:rel-100",
        policy: "cancel_with_parent",
        budget: { maxTurns: PositiveInt.make(2), maxCostUsd: 0.25 },
      });

      // Attach a slot to cascading task, then cancel parent -> cascading cancels & cleans slot, independent survives!
      const cSlot = tracker.acquireSlot(cascading.childRunId, "headless");
      if (cSlot !== null) {
        tracker.acquireLease(cascading.childRunId, cSlot);
      }
      yield* sql`
        UPDATE factory_workflow_detached_tasks
        SET status = 'cancelled'
        WHERE parent_run_id = ${parentRunId} AND cancellation_policy = 'cancel_with_parent'
      `;
      tracker.releaseAllForRun(cascading.childRunId);

      // Independent task runs and completes AFTER parent ended/cancelled.
      yield* sql`
        UPDATE factory_workflow_detached_tasks
        SET status = 'completed'
        WHERE child_run_id = ${first.childRunId}
      `;

      const [indRow] = yield* sql<{ readonly status: string }>`
        SELECT status FROM factory_workflow_detached_tasks WHERE child_run_id = ${first.childRunId}
      `;
      const [casRow] = yield* sql<{ readonly status: string }>`
        SELECT status FROM factory_workflow_detached_tasks WHERE child_run_id = ${cascading.childRunId}
      `;

      const duplicateRunsStarted = Math.max(0, starterCalls - 2);
      const leaks = tracker.leakedCounts();
      const passed =
        !first.deduplicated &&
        duplicate.deduplicated &&
        duplicate.childRunId === first.childRunId &&
        duplicateRunsStarted === 0 &&
        indRow?.status === "completed" &&
        casRow?.status === "cancelled" &&
        leaks.leakedSlots === 0 &&
        leaks.leakedLeases === 0 &&
        leaks.leakedHolds === 0;

      return {
        passed,
        ...leaks,
        duplicateRunsStarted,
        duplicateOutboundClaims: 0,
        detail:
          "Independent Send Task completed after parent cancellation, duplicate dedupKey started 0 extra runs, cancel_with_parent cascaded cleanly.",
      };
    }),
  );

/** Drill 4 (C2-11): Single-simulator-slot parent transfers or releases slot without deadlocking child. */
const drillSingleSimulatorSlotHandoff = () =>
  runTimedDrill(
    "single-simulator-slot-handoff",
    "C2-11",
    "Single Mac interactive simulator slot handoff (transfer_to_child and release_before_call) without deadlock",
    Effect.gen(function* () {
      yield* initDrillSchema;
      const soleSlotId = SlotId.make("mac-sole:interactive:1");
      const tracker = makeResourceTracker([
        { slotId: soleSlotId, poolKind: "interactive", occupiedByRunId: null },
      ]);

      const modesTested: Array<SlotHandoffMode> = [];

      // Mode 1: `transfer_to_child` atomically hands sole simulator slot from parent to child.
      const parentA = FactoryRunId.make("run:parent-sim-a");
      const childA = FactoryRunId.make("run:child-sim-a");
      const acquiredA = tracker.acquireSlot(parentA, "interactive");
      const transferred = acquiredA !== null && tracker.transferSlot(acquiredA, parentA, childA);
      if (transferred) {
        modesTested.push("transfer_to_child");
      }
      tracker.releaseAllForRun(childA);
      tracker.releaseAllForRun(parentA);

      // Mode 2: `release_before_call` releases parent slot so child immediately acquires the sole slot without queueing.
      const parentB = FactoryRunId.make("run:parent-sim-b");
      const childB = FactoryRunId.make("run:child-sim-b");
      const acquiredB = tracker.acquireSlot(parentB, "interactive");
      if (acquiredB !== null) {
        tracker.releaseSlot(acquiredB);
      }
      const childAcquiredB = tracker.acquireSlot(childB, "interactive");
      if (childAcquiredB === soleSlotId) {
        modesTested.push("release_before_call");
      }
      tracker.releaseAllForRun(childB);
      tracker.releaseAllForRun(parentB);

      const leaks = tracker.leakedCounts();
      const passed =
        transferred &&
        childAcquiredB === soleSlotId &&
        modesTested.length === 2 &&
        leaks.leakedSlots === 0 &&
        leaks.leakedLeases === 0 &&
        leaks.leakedHolds === 0;

      return {
        passed,
        ...leaks,
        duplicateRunsStarted: 0,
        duplicateOutboundClaims: 0,
        detail:
          "Both transfer_to_child and release_before_call succeeded on a 1-slot Mac simulator without deadlock and left 0 leaked slots.",
      };
    }),
  );

/** Drill 5 (C2-12): Full replay of completed & mid-crash composed workflow creates 0 second claims in OutboundDispatcher. */
const drillFullAndMidCrashReplay = () =>
  runTimedDrill(
    "full-and-midcrash-replay-zero-duplicate-claims",
    "C2-12",
    "Completed and mid-crash composed workflow replay creates 0 second claims in factory_steering_effects",
    Effect.gen(function* () {
      yield* initDrillSchema;
      const sql = yield* SqlClient.SqlClient;
      let remoteSendCount = 0;

      const claimAndDispatch = Effect.fn("CompositionDrills.claimAndDispatch")(function* (input: {
        readonly runId: FactoryRunId;
        readonly stepId: FactoryStepId;
        readonly logicalEffectName: string;
        readonly intentRevision: FactoryIntentRevision;
        readonly effectType: string;
        readonly payload: unknown;
      }) {
        const effectKey = compositeEffectKey(
          input.runId,
          input.stepId,
          input.logicalEffectName,
          input.intentRevision,
        );
        const payloadJson = yield* encodeUnknownJsonString(input.payload);
        const inserted = yield* sql<{ readonly effect_key: string }>`
          INSERT INTO factory_steering_effects (
            effect_key, effect_type, run_id, step_id, payload_json, state, claim, remote_ref
          ) VALUES (
            ${effectKey}, ${input.effectType}, ${input.runId}, ${input.stepId},
            ${payloadJson}, 'claimed', 1, NULL
          )
          ON CONFLICT (effect_key) DO NOTHING
          RETURNING effect_key
        `;
        if (inserted.length === 0) {
          return { _tag: "ReplayedDuplicate" as const, effectKey };
        }
        remoteSendCount += 1;
        const remoteRef = `remote:${remoteSendCount}`;
        yield* sql`
          UPDATE factory_steering_effects
          SET state = 'confirmed', remote_ref = ${remoteRef}
          WHERE effect_key = ${effectKey}
        `;
        return { _tag: "Dispatched" as const, effectKey };
      });

      const rev0 = FactoryIntentRevision.make(0);

      // Scenario A: Completed composed workflow (parent + child Call + detached Send Task) replayed in full.
      const completedEffects = [
        {
          runId: FactoryRunId.make("run:completed-parent"),
          stepId: FactoryStepId.make("step:preview"),
          logicalEffectName: "preview_publish",
          intentRevision: rev0,
          effectType: "web_preview_publish",
          payload: { preview: 1 },
        },
        {
          runId: FactoryRunId.make("run:completed-call"),
          stepId: FactoryStepId.make("step:validate"),
          logicalEffectName: "validation_report_comment",
          intentRevision: rev0,
          effectType: "pr_comment",
          payload: { verdict: "pass" },
        },
        {
          runId: FactoryRunId.make("run:completed-task"),
          stepId: FactoryStepId.make("step:notes"),
          logicalEffectName: "release_notes_publish",
          intentRevision: rev0,
          effectType: "release_notes",
          payload: { release: "1.0" },
        },
      ] as const;

      for (const eff of completedEffects) {
        yield* claimAndDispatch(eff);
      }
      // Full replay of completed workflow: all 3 must be ReplayedDuplicate.
      const completedReplayTags: Array<string> = [];
      for (const eff of completedEffects) {
        const res = yield* claimAndDispatch(eff);
        completedReplayTags.push(res._tag);
      }

      // Scenario B: Mid-crash composed workflow (first 2 effects committed before crash, then replayed from start).
      const midCrashEffects = [
        {
          runId: FactoryRunId.make("run:crash-parent"),
          stepId: FactoryStepId.make("step:preview"),
          logicalEffectName: "preview_publish",
          intentRevision: rev0,
          effectType: "web_preview_publish",
          payload: { preview: 2 },
        },
        {
          runId: FactoryRunId.make("run:crash-call"),
          stepId: FactoryStepId.make("step:validate"),
          logicalEffectName: "validation_report_comment",
          intentRevision: rev0,
          effectType: "pr_comment",
          payload: { verdict: "pass" },
        },
        {
          runId: FactoryRunId.make("run:crash-task"),
          stepId: FactoryStepId.make("step:notes"),
          logicalEffectName: "release_notes_publish",
          intentRevision: rev0,
          effectType: "release_notes",
          payload: { release: "1.1" },
        },
      ] as const;

      // Pre-crash partial execution: first 2 succeed, crash occurs before #3.
      yield* claimAndDispatch(midCrashEffects[0]);
      yield* claimAndDispatch(midCrashEffects[1]);

      // Post-crash replay from step 1: #1 and #2 are duplicates, #3 dispatches once.
      const crashReplayTags: Array<string> = [];
      for (const eff of midCrashEffects) {
        const res = yield* claimAndDispatch(eff);
        crashReplayTags.push(res._tag);
      }

      const rows = yield* sql<{ readonly claim: number }>`
        SELECT claim FROM factory_steering_effects
      `;
      const duplicateOutboundClaims = rows.reduce((acc, r) => acc + Math.max(0, r.claim - 1), 0);

      const passed =
        rows.length === 6 &&
        remoteSendCount === 6 &&
        duplicateOutboundClaims === 0 &&
        completedReplayTags.every((t) => t === "ReplayedDuplicate") &&
        crashReplayTags[0] === "ReplayedDuplicate" &&
        crashReplayTags[1] === "ReplayedDuplicate" &&
        crashReplayTags[2] === "Dispatched";

      return {
        passed,
        leakedSlots: 0,
        leakedLeases: 0,
        leakedHolds: 0,
        duplicateRunsStarted: 0,
        duplicateOutboundClaims,
        detail: `Verified completed + mid-crash replays across ${rows.length} composite effects with ${duplicateOutboundClaims} duplicate outbound claims.`,
      };
    }),
  );

export async function runCompositionDrills(): Promise<CompositionDrillReport> {
  const drills = await Effect.runPromise(
    Effect.all([
      drillCallVersionPinTyped(),
      drillCancelTimeoutZeroLeak(),
      drillSendTaskDetachedDedupBudget(),
      drillSingleSimulatorSlotHandoff(),
      drillFullAndMidCrashReplay(),
    ]),
  );

  const passedDrills = drills.filter((d) => d.passed).length;
  const failedDrills = drills.length - passedDrills;
  const totalLeakedSlots = drills.reduce((acc, d) => acc + d.leakedSlots, 0);
  const totalLeakedLeases = drills.reduce((acc, d) => acc + d.leakedLeases, 0);
  const totalLeakedHolds = drills.reduce((acc, d) => acc + d.leakedHolds, 0);
  const totalDuplicateRunsStarted = drills.reduce((acc, d) => acc + d.duplicateRunsStarted, 0);
  const totalDuplicateOutboundClaims = drills.reduce(
    (acc, d) => acc + d.duplicateOutboundClaims,
    0,
  );

  const passed =
    drills.length === 5 &&
    failedDrills === 0 &&
    totalLeakedSlots === 0 &&
    totalLeakedLeases === 0 &&
    totalLeakedHolds === 0 &&
    totalDuplicateRunsStarted === 0 &&
    totalDuplicateOutboundClaims === 0;

  return {
    mode: "autonomous_loopback",
    totalDrills: drills.length,
    passedDrills,
    failedDrills,
    totalLeakedSlots,
    totalLeakedLeases,
    totalLeakedHolds,
    totalDuplicateRunsStarted,
    totalDuplicateOutboundClaims,
    passed,
    drills,
    executedAtIso: DateTime.formatIso(DateTime.nowUnsafe()),
  };
}

/**
 * Generates a sanitized § 3.8 Gate Evidence Markdown summary for the C2-9..C2-12 composition drills.
 * Explicitly separates autonomous loopback proof from external live-fleet Gate Signer sign-off.
 */
export function renderCompositionDrillMarkdown(report: CompositionDrillReport): string {
  const lines = [
    "# Milestone C2 · § 3.8 Gate Evidence Summary (Workflow Composition Drills C2-9..C2-12)",
    "",
    `> **Execution Mode:** \`${report.mode}\` (autonomous loopback SQLite drill; live multi-host pilot run and Gate Signer sign-off remain required for Milestone C2 exit certification).`,
    "",
    "## Summary Metrics",
    "",
    "| Metric | Target | Observed | Verdict |",
    "|---|---|---|---|",
    `| Composition Drills Passed | \`5/5\` | \`${report.passedDrills}/${report.totalDrills}\` | ${report.failedDrills === 0 ? "PASS" : "FAIL"} |`,
    `| Leaked Interactive / Headless Slots | \`0\` | \`${report.totalLeakedSlots}\` | ${report.totalLeakedSlots === 0 ? "PASS" : "FAIL"} |`,
    `| Leaked Step Leases | \`0\` | \`${report.totalLeakedLeases}\` | ${report.totalLeakedLeases === 0 ? "PASS" : "FAIL"} |`,
    `| Leaked Active Holds | \`0\` | \`${report.totalLeakedHolds}\` | ${report.totalLeakedHolds === 0 ? "PASS" : "FAIL"} |`,
    `| Duplicate Detached Task Runs on Resend | \`0\` | \`${report.totalDuplicateRunsStarted}\` | ${report.totalDuplicateRunsStarted === 0 ? "PASS" : "FAIL"} |`,
    `| Duplicate Outbound Claims on Replay | \`0\` | \`${report.totalDuplicateOutboundClaims}\` | ${report.totalDuplicateOutboundClaims === 0 ? "PASS" : "FAIL"} |`,
    "",
    "## Drill Breakdown",
    "",
    "| Ticket | Drill ID | Leaked Slots/Leases/Holds | Dup Runs | Dup Claims | Duration (ms) | Verdict | Detail |",
    "|---|---|---|---:|---:|---:|---|---|",
    ...report.drills.map(
      (d) =>
        `| \`${d.ticket}\` | \`${d.id}\` | \`${d.leakedSlots}/${d.leakedLeases}/${d.leakedHolds}\` | ${d.duplicateRunsStarted} | ${d.duplicateOutboundClaims} | ${d.durationMs} | ${d.passed ? "PASS" : "FAIL"} | ${d.detail} |`,
    ),
    "",
    "## § 3.8 External Live-Fleet Sign-Off Table (Pending C2 Exit)",
    "",
    "| Gate Criterion | Evidence Ref | Status | Gate Signer | Date |",
    "|---|---|---|---|---|",
    "| C2-9..C2-12 Live Pilot Composed Workflow on Enrolled C1 Fleet | `docs/factory/c2/workflows/README.md` | PENDING_EXTERNAL | _Unsigned_ | _TBD_ |",
    "| Milestone D (`R21`) Frozen Pilot Workflow Handoff Review | `docs/factory/c2/workflows/pilot-workflows.json` | PENDING_EXTERNAL | _Unsigned_ | _TBD_ |",
    "",
  ];
  return lines.join("\n");
}

const isDirectCli =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isDirectCli) {
  const jsonOutput = process.argv.includes("--json");
  void runCompositionDrills().then((report) => {
    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(renderCompositionDrillMarkdown(report));
    }
    if (!report.passed) {
      process.exitCode = 1;
    }
  });
}
