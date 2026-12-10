import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString, formatIntakeIdempotencyKey } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakeWorkflowStarter } from "../../c2/fakes/FakeC2Ports.ts";
import { IntakeStoreError, IntakeStorePort } from "../../c2/ports/IntakeStorePort.ts";
import { runIntakeMigrations } from "./IntakeMigrations.ts";
import { IntakeOutboxWorker, layer, layerWith } from "./IntakeOutboxWorker.ts";
import * as IntakeStore from "./IntakeStore.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const makeItem = (incidentKey: string, observedAtMs: number) => ({
  projectId: PROJECT_ALPHA,
  source: "bugsnag",
  incidentKey,
  occurrenceKey: "initial:2026-12-08T00:00:00Z",
  trigger: "first_seen" as const,
  idempotencyKey: formatIntakeIdempotencyKey({
    installationId: TrimmedNonEmptyString.make("inst-crash"),
    projectId: PROJECT_ALPHA,
    source: TrimmedNonEmptyString.make("bugsnag"),
    incidentKey: TrimmedNonEmptyString.make(incidentKey),
    occurrenceKey: TrimmedNonEmptyString.make("initial:2026-12-08T00:00:00Z"),
    trigger: "first_seen",
  }),
  redactedSummary: `Crash ${incidentKey}`,
  sourceRecordUrl: `https://app.bugsnag.com/errors/${incidentKey}`,
  externalPayloadRef: {
    digestSha256: "e".repeat(64),
    redactedFieldCount: 1,
    vendorEventId: TrimmedNonEmptyString.make(`evt-${incidentKey}`),
  },
  severity: "high" as const,
  observedAtMs,
});

describe("C2-3 IntakeOutboxWorker crash-safety (R20)", () => {
  it.effect(
    "guarantees strictly 1 work item and 1 workflow run across crash-before-commit, crash-after-commit-before-start, and crash-after-start-before-ack",
    () => {
      let nowMs = 1_700_000_000_000;
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const starter = makeFakeWorkflowStarter({ clock: { now: () => nowMs } });
      const storeLayer = IntakeStore.layerWith({
        now: () => nowMs,
        staleClaimTimeoutMs: 10_000,
      }).pipe(Layer.provide(sqlite));
      const workerLayer = layerWith({ now: () => nowMs }).pipe(
        Layer.provide(Layer.mergeAll(storeLayer, starter.layer)),
      );
      const envLayer = Layer.mergeAll(sqlite, storeLayer, starter.layer, workerLayer);

      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const sql = yield* SqlClient.SqlClient;
        const store = yield* IntakeStorePort;
        const worker = yield* IntakeOutboxWorker;

        // Scenario 1: Crash before commit (atomic rollback inside BEGIN IMMEDIATE).
        // Simulate a mid-transaction crash via a temporary SQLite trigger aborting the outbox insert.
        yield* sql`
          CREATE TEMP TRIGGER fail_before_commit_once
          BEFORE INSERT ON factory_intake_outbox
          WHEN NEW.project_id = 'project-alpha'
          BEGIN
            SELECT RAISE(ABORT, 'simulated_crash_before_commit');
          END
        `;
        const crashedCommit = yield* store
          .ingestBatchAtomic({
            projectId: PROJECT_ALPHA,
            pluginName: "factory.intake.bugsnag",
            items: [makeItem("ERR-BEFORE-COMMIT", nowMs)],
            nextCursorToken: "cur-1",
            advanceCursor: true,
          })
          .pipe(Effect.flip);
        assert.strictEqual(crashedCommit.reason, "store");

        // Nothing committed: 0 work items, 0 outbox rows, 0 cursor advancement.
        assert.strictEqual((yield* store.listWorkItems({ projectId: PROJECT_ALPHA })).length, 0);
        assert.isTrue(
          Option.isNone(yield* store.getCursor(PROJECT_ALPHA, "factory.intake.bugsnag")),
        );
        yield* sql`DROP TRIGGER temp.fail_before_commit_once`;

        // Replay delivery after restart -> strictly 1 work item and 1 workflow run.
        const recovered1 = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [makeItem("ERR-BEFORE-COMMIT", nowMs)],
          nextCursorToken: "cur-1",
          advanceCursor: true,
        });
        assert.strictEqual(recovered1.createdCount, 1);
        const drain1 = yield* worker.drainOnce();
        assert.strictEqual(drain1.dispatchedCount, 1);
        assert.strictEqual(drain1.deduplicatedCount, 0);
        assert.strictEqual(starter.runsById.size, 1);

        // Scenario 2: Crash after commit, before WorkflowStarter.startWorkflow.
        nowMs += 1_000;
        const committed2 = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [makeItem("ERR-AFTER-COMMIT", nowMs)],
          nextCursorToken: "cur-2",
          advanceCursor: true,
        });
        assert.strictEqual(committed2.createdCount, 1);
        // Simulate restart & duplicate connector delivery BEFORE the outbox worker has run.
        nowMs += 1_000;
        const replayBeforeStart = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [makeItem("ERR-AFTER-COMMIT", nowMs)],
          nextCursorToken: "cur-2",
          advanceCursor: true,
        });
        assert.strictEqual(replayBeforeStart.createdCount, 0);
        assert.strictEqual(replayBeforeStart.deduplicatedCount, 1);
        assert.strictEqual(replayBeforeStart.outboxIds.length, 0);

        // Now worker boots after restart and drains outbox -> strictly 1 workflow run for ERR-AFTER-COMMIT.
        const drain2 = yield* worker.drainOnce();
        assert.strictEqual(drain2.claimedCount, 1);
        assert.strictEqual(drain2.dispatchedCount, 1);
        assert.strictEqual(starter.runsById.size, 2);

        // Scenario 3: Crash after WorkflowStarter.startWorkflow, before markOutboxDispatched ack.
        nowMs += 1_000;
        const committed3 = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [makeItem("ERR-AFTER-START", nowMs)],
          nextCursorToken: "cur-3",
          advanceCursor: true,
        });
        assert.strictEqual(committed3.createdCount, 1);

        // Wrap store so markOutboxDispatched fails once (simulating crash right after startWorkflow).
        const crashingAckStore: IntakeStorePort["Service"] = {
          ...store,
          markOutboxDispatched: () =>
            Effect.fail(
              new IntakeStoreError({
                reason: "store",
                message: "simulated_crash_before_ack",
              }),
            ),
        };
        const crashingWorkerLayer = layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(IntakeStorePort, IntakeStorePort.of(crashingAckStore)),
              starter.layer,
            ),
          ),
        );

        const partialDrain = yield* Effect.gen(function* () {
          const crashWorker = yield* IntakeOutboxWorker;
          return yield* crashWorker.drainOnce({ nowMs });
        }).pipe(Effect.provide(crashingWorkerLayer));

        assert.strictEqual(partialDrain.claimedCount, 1);
        assert.strictEqual(partialDrain.dispatchedCount, 0);
        assert.strictEqual(partialDrain.failedCount, 1);
        assert.strictEqual(partialDrain.failures[0]!.stage, "mark_dispatched");
        // Workflow run WAS started before crash (total 3 runs across all 3 incidents).
        assert.strictEqual(starter.runsById.size, 3);

        // After restart and stale-claim expiry, healthy worker reclaims the row, calls startWorkflow
        // with the exact N11 idempotencyKey -> upstream deduplicates (still strictly 3 runs total!)
        // and marks outbox + workItem dispatched cleanly.
        nowMs += 15_000;
        const recovered3 = yield* worker.drainOnce();
        assert.strictEqual(recovered3.claimedCount, 1);
        assert.strictEqual(recovered3.dispatchedCount, 1);
        assert.strictEqual(recovered3.deduplicatedCount, 1);
        assert.strictEqual(recovered3.failedCount, 0);
        assert.strictEqual(starter.runsById.size, 3);

        const allItems = yield* store.listWorkItems({ projectId: PROJECT_ALPHA });
        assert.strictEqual(allItems.length, 3);
        for (const item of allItems) {
          assert.isNotNull(item.workflowRunId);
        }

        const item3Opt = yield* store.getWorkItem(committed3.workItems[0]!.workItemId);
        assert.isTrue(Option.isSome(item3Opt));
        assert.strictEqual(
          Option.getOrThrow(item3Opt).workflowRunId,
          recovered3.dispatchedRunIds[0],
        );
      }).pipe(Effect.provide(envLayer));
    },
  );
});
