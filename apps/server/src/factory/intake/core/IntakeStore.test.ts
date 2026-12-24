import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkItemId, formatIntakeIdempotencyKey } from "@t3tools/contracts/factoryIntake";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as FactoryCoordinator from "../../FactoryCoordinator.ts";
import * as Statement from "effect/sql/Statement";
import * as SqlClient from "effect/sql/SqlClient";

import { IntakeStorePort, type IntakeBatchItemInput } from "./IntakeStorePort.ts";
import { readBoardOperations } from "./BoardOperations.testSupport.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import { runOrgPolicyMigrations } from "../../org/policies/OrgPolicyMigrations.ts";
import { FEATURE_WAIT } from "../../features/FeatureAdmission.ts";
import { FACTORY_FROZEN } from "../../steering/FactoryDrainControl.ts";
import { LOCAL_COORDINATOR_PAUSED } from "../../execution/LocalCoordinatorWorker.ts";
import { checkoutUnavailable } from "./RepositorySetup.ts";
import { waitingBuilders } from "../../distributed/BuilderChoice.ts";
import { runFleetMigrations } from "../../fleet/registry/FleetMigrations.ts";
import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import { runInterpreterMigrations } from "../../interpreter/InterpreterMigrations.ts";
import { runWorkflowCompositionMigrations } from "../../workflows/WorkflowCompositionMigrations.ts";
import { runIntakeMigrations } from "./IntakeMigrations.ts";
import {
  layer,
  layerWith,
  readBuildOccupancy,
  validateN11ItemIdempotencyKey,
  type IntakeStoreOptions,
} from "./IntakeStore.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const makeTestLayer = (options?: IntakeStoreOptions) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const store = (options === undefined ? layer : layerWith(options)).pipe(Layer.provide(sqlite));
  return Layer.mergeAll(sqlite, store);
};

const makeItem = (overrides?: Partial<IntakeBatchItemInput>): IntakeBatchItemInput => {
  const projectId = overrides?.projectId ?? PROJECT_ALPHA;
  const source = overrides?.source ?? "sentry";
  const incidentKey = overrides?.incidentKey ?? "ISSUE-42";
  const occurrenceKey = overrides?.occurrenceKey ?? "initial:2026-12-08T00:00:00Z";
  const trigger = overrides?.trigger ?? "first_seen";
  const idempotencyKey =
    overrides?.idempotencyKey ??
    formatIntakeIdempotencyKey({
      installationId: TrimmedNonEmptyString.make("inst-1"),
      projectId,
      source: TrimmedNonEmptyString.make(source),
      incidentKey: TrimmedNonEmptyString.make(incidentKey),
      occurrenceKey: TrimmedNonEmptyString.make(occurrenceKey),
      trigger,
    });
  return {
    projectId,
    source,
    incidentKey,
    occurrenceKey,
    trigger,
    idempotencyKey,
    redactedSummary: overrides?.redactedSummary ?? "Checkout crash on empty cart",
    sourceRecordUrl:
      overrides?.sourceRecordUrl === undefined
        ? "https://sentry.io/issues/42"
        : overrides.sourceRecordUrl,
    externalPayloadRef: overrides?.externalPayloadRef ?? {
      digestSha256: "c".repeat(64),
      redactedFieldCount: 3,
      vendorEventId: TrimmedNonEmptyString.make("evt-42"),
    },
    severity: overrides?.severity ?? "high",
    observedAtMs: overrides?.observedAtMs ?? 1_700_000_000_000,
    ...(overrides?.firstSeenAtMs === undefined ? {} : { firstSeenAtMs: overrides.firstSeenAtMs }),
    ...(overrides?.workflowName === undefined ? {} : { workflowName: overrides.workflowName }),
    ...(overrides?.workflowVersion === undefined
      ? {}
      : { workflowVersion: overrides.workflowVersion }),
  };
};

describe("C2-3 SQLite IntakeStore", () => {
  it("validates strict N11 idempotency key formatting", () => {
    const valid = makeItem();
    assert.isNull(validateN11ItemIdempotencyKey(valid));

    const badSegments = makeItem({ idempotencyKey: "not-n11" });
    assert.isNotNull(validateN11ItemIdempotencyKey(badSegments));

    const wrongTrigger = makeItem({
      idempotencyKey: formatIntakeIdempotencyKey({
        installationId: TrimmedNonEmptyString.make("inst-1"),
        projectId: PROJECT_ALPHA,
        source: TrimmedNonEmptyString.make("sentry"),
        incidentKey: TrimmedNonEmptyString.make("ISSUE-42"),
        occurrenceKey: TrimmedNonEmptyString.make("initial:2026-12-08T00:00:00Z"),
        trigger: "reopened",
      }),
    });
    assert.isNotNull(validateN11ItemIdempotencyKey(wrongTrigger));
  });

  it.effect(
    "announces intake without a request binding only after commit, through dispatch",
    () => {
      const services = FactoryCoordinator.layer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      );
      return Effect.scoped(
        Effect.gen(function* () {
          yield* runIntakeMigrations();
          const store = yield* IntakeStorePort;
          const sql = yield* SqlClient.SqlClient;
          const changes = yield* (yield* FactoryCoordinator.FactoryCoordinator).openBoardChanges;
          const ingest = (projectId: ProjectId) =>
            store.ingestBatchAtomic({
              projectId,
              pluginName: "sentry",
              items: [makeItem({ projectId })],
            });
          yield* sql
            .withTransaction(
              ingest(ProjectId.make("rolled-back")).pipe(Effect.andThen(Effect.fail("abort"))),
            )
            .pipe(Effect.ignore);
          yield* ingest(PROJECT_ALPHA);
          const [claim] = yield* store.claimPendingOutbox({ limit: 1 });
          yield* store.markOutboxDispatched({
            outboxId: claim!.outboxId,
            workflowRunId: FactoryRunId.make("started"),
          });
          assert.deepStrictEqual(
            yield* changes.pipe(Stream.take(3), Stream.runCollect),
            Array.from({ length: 3 }, () => ({ projectId: PROJECT_ALPHA })),
          );
        }),
      ).pipe(Effect.provide(layer.pipe(Layer.provideMerge(services))));
    },
  );

  it.effect("looks up inbox runs and chat history by key within the project", () =>
    Effect.gen(function* () {
      yield* runIntakeMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* IntakeStorePort;
      const requestId = FactoryRequestId.make("chat");
      const source = makeItem();
      yield* store.ingestBatchAtomic({
        projectId: PROJECT_ALPHA,
        nowMs: 1,
        pluginName: "sentry",
        items: [source],
      });
      yield* store.ingestBatchAtomic({
        projectId: PROJECT_ALPHA,
        nowMs: 2,
        pluginName: "sentry",
        items: [{ ...makeItem({ incidentKey: "second" }), requestId }],
      });
      const filter = { projectId: PROJECT_ALPHA, requestId };
      assert.lengthOf(yield* store.listWorkItems(filter), 1);
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runInterpreterMigrations();
      const plan = Effect.fn(function* (filter: Parameters<typeof store.listWorkItems>[0]) {
        const statements: Statement.Statement<unknown>[] = [];
        const items = yield* store.listWorkItems(filter).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement);
            return Effect.succeed(statement);
          }),
        );
        const rows = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${statements.at(-1)!}`;
        return { items, details: rows.map((row) => row.detail).join("\n") };
      });
      const inbox = yield* plan({ openOnly: true, oldestFirst: true, limit: 201 });
      assert.lengthOf(inbox.items, 2);
      assert.include(inbox.details, "factory_workflow_starter_by_key (idempotency_key=?");
      assert.include(inbox.details, "factory_execution_correlations_by_outer_run (outer_run_id=?");
      const chat = yield* plan(filter);
      assert.deepEqual(
        chat.items.map((item) => item.requestId),
        [requestId],
      );
      assert.include(chat.details, "factory_work_items_by_request (request_id=? AND project_id=?");
      const [claim] = yield* store.claimPendingOutbox({ nowMs: 2, limit: 1 });
      const runId = FactoryRunId.make("source-run");
      yield* sql`INSERT INTO factory_workflow_starter_runs
        (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
        SELECT ${runId},workflow_name,workflow_version,idempotency_key,project_id,'running',2
        FROM factory_intake_outbox WHERE idempotency_key=${source.idempotencyKey}`;
      yield* store.markOutboxDispatched({
        outboxId: claim!.outboxId,
        workflowRunId: runId,
        nowMs: 3,
      });
      const lookup = { projectId: PROJECT_ALPHA, requestId: FactoryRequestId.make(runId) };
      const dispatched = yield* plan(lookup);
      assert.deepEqual(
        dispatched.items.map((item) => item.idempotencyKey),
        [source.idempotencyKey],
      );
      assert.isNull(dispatched.items[0]!.requestId);
      assert.include(dispatched.details, "USING PRIMARY KEY (run_id=?)");
      assert.match(dispatched.details, /SEARCH w USING INDEX .* \(idempotency_key=\?\)/);
      assert.notInclude(dispatched.details, "factory_work_items_by_project_updated");
      assert.isEmpty(yield* store.listWorkItems({ ...lookup, projectId: ProjectId.make("beta") }));
      assert.deepEqual(yield* store.listWorkItems(filter), chat.items);

      yield* runFactorySteeringMigrations();
      yield* runOrgPolicyMigrations();
      yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
      yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,pm_thread_id,outer_run_id,
        interpreted_run_id,status,created_at_ms,updated_at_ms) VALUES ('source',${PROJECT_ALPHA},${runId},${runId},${runId},'inner','running',1,1)`;
      const operations = yield* readBoardOperations(sql, PROJECT_ALPHA, dispatched.items);
      assert.deepInclude(operations[0], {
        requestId: lookup.requestId,
        intake: "dispatched",
        execution: "running",
      });
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "waits for a removed builder without consuming an attempt until the owner chooses this server",
    () =>
      Effect.gen(function* () {
        yield* runIntakeMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runFleetMigrations();
        const store = yield* IntakeStorePort;
        const sql = yield* SqlClient.SqlClient;
        yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          nowMs: 1,
          pluginName: "sentry",
          items: [makeItem({})],
        });
        yield* sql`INSERT INTO factory_builder_choices VALUES(${PROJECT_ALPHA},'gone','Workshop','{}')`;
        assert.isEmpty(yield* store.claimPendingOutbox({ nowMs: 2, limit: 1 }));
        assert.deepEqual(yield* sql`SELECT status,attempts FROM factory_intake_outbox`, [
          { status: "pending", attempts: 0 },
        ]);
        yield* sql`DELETE FROM factory_builder_choices`;
        assert.lengthOf(yield* store.claimPendingOutbox({ nowMs: 3, limit: 1 }), 1);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "holds pending work without an attempt until the selected builder matches the project model, provider and effort",
    () =>
      Effect.gen(function* () {
        yield* runIntakeMigrations();
        yield* runFleetMigrations();
        yield* runFactoryExecutionMigrations();
        const sql = yield* SqlClient.SqlClient;
        const store = yield* IntakeStorePort;
        yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          nowMs: 1,
          pluginName: "sentry",
          items: [makeItem({})],
        });
        const route = JSON.stringify({
          projectId: PROJECT_ALPHA,
          workerId: "desk",
          model: "demo",
          capability: "node.build",
          contentSha256: "a".repeat(64),
        });
        yield* sql`INSERT INTO factory_fleet_workers (worker_id,host_name,os,labels_json,allowed_project_ids_json,capabilities_json,
      interactive_slots_total,headless_slots_total,status,isolation_mode,enrolled_at_ms)
      VALUES ('desk','Workshop','linux','{"dispatch":"distributed"}',json_array(${PROJECT_ALPHA}),'["node.build"]',0,1,'active','one_worker_per_project',0)`;
        yield* sql`INSERT INTO factory_builder_reports(worker_id,route,signed_in,reported_at_ms) VALUES('desk',${route},1,0)`;
        yield* sql`INSERT INTO factory_builder_choices VALUES(${PROJECT_ALPHA},'desk','Workshop',${route})`;
        yield* sql`CREATE TABLE factory_plugin_project_bindings(project_id TEXT,plugin_name TEXT,config_json TEXT,enabled INTEGER,requires_review INTEGER,updated_at_ms INTEGER)`;
        yield* sql`INSERT INTO factory_plugin_project_bindings VALUES(${PROJECT_ALPHA},'factory.builder.model','{}',1,0,0)`;
        const defaults = { providerFamily: "codex", model: "demo" };
        for (const change of [
          { providerFamily: "claude" },
          { model: "other" },
          { effort: "high" },
        ]) {
          yield* sql`UPDATE factory_plugin_project_bindings SET config_json=${JSON.stringify({ ...defaults, ...change })}`;
          assert.deepStrictEqual((yield* waitingBuilders(sql)).get(PROJECT_ALPHA), {
            name: "Workshop",
            requiredModel: change.model ?? defaults.model,
            builderModel: "demo",
            reason: "model",
          });
          assert.isEmpty(yield* store.claimPendingOutbox({ nowMs: 2, limit: 1 }));
        }
        assert.deepEqual(yield* sql`SELECT status,attempts FROM factory_intake_outbox`, [
          { status: "pending", attempts: 0 },
        ]);
        yield* sql`UPDATE factory_plugin_project_bindings SET config_json=${JSON.stringify(defaults)}`;
        assert.lengthOf(yield* store.claimPendingOutbox({ nowMs: 3, limit: 1 }), 1);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("keeps a pre-start claim first without occupying a builder", () =>
    Effect.gen(function* () {
      yield* runIntakeMigrations();
      const store = yield* IntakeStorePort;
      const enqueue = (projectId: ProjectId, nowMs: number) =>
        store.ingestBatchAtomic({
          projectId,
          nowMs,
          pluginName: "sentry",
          items: [makeItem({ projectId, incidentKey: String(nowMs) })],
        });
      yield* enqueue(PROJECT_ALPHA, 1);
      const [older] = yield* store.claimPendingOutbox({ nowMs: 2, limit: 1 });
      yield* enqueue(PROJECT_ALPHA, 3);
      const beta = ProjectId.make("beta");
      yield* enqueue(beta, 4);
      const claim = (nowMs: number) =>
        store.claimPendingOutbox({
          nowMs,
          limit: 1,
          orphanedBeforeMs: 5,
          activeProjects: new Map(
            ["one", "two"].map((id) => [ProjectId.make(id), WorkItemId.make(id)]),
          ),
        });
      assert.strictEqual((yield* claim(6))[0]?.projectId, beta);
      assert.isEmpty(yield* claim(7));
      assert.strictEqual((yield* claim(60_002))[0]?.outboxId, older!.outboxId);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("releases a waiting starter and its project before the claim expires", () =>
    Effect.gen(function* () {
      yield* runIntakeMigrations();
      yield* runWorkflowCompositionMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* IntakeStorePort;
      yield* store.ingestBatchAtomic({
        projectId: PROJECT_ALPHA,
        pluginName: "sentry",
        items: [makeItem()],
        nowMs: 1,
      });
      yield* store.claimPendingOutbox({ nowMs: 2, limit: 1 });
      yield* sql`INSERT INTO factory_workflow_starter_runs
        (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
        SELECT 'outer',workflow_name,workflow_version,idempotency_key,project_id,'pending',2 FROM factory_intake_outbox`;
      const occupancy = readBuildOccupancy(sql, new Map(), 3, 0);
      assert.isTrue((yield* occupancy).projects.has(PROJECT_ALPHA));
      for (const reason of [
        "[budget_cap_reached]",
        LOCAL_COORDINATOR_PAUSED,
        checkoutUnavailable,
        FACTORY_FROZEN,
        FEATURE_WAIT,
      ]) {
        yield* sql`UPDATE factory_workflow_starter_runs SET error_message=${reason}`;
        const { projects, running } = yield* occupancy;
        assert.strictEqual(projects.size, 0, reason);
        assert.strictEqual(running.size, 0, reason);
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect.each(["a".repeat(255), "a".repeat(256), "incident\0"] as const)(
    "keeps a retry stable across identifier encoding (%#)",
    (prefix) =>
      Effect.gen(function* () {
        yield* runIntakeMigrations();
        const store = yield* IntakeStorePort;
        const batch = {
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.sentry",
          items: [makeItem({ incidentKey: prefix + "🚀" })],
        };
        const first = yield* store.ingestBatchAtomic(batch);
        assert.strictEqual(first.createdCount, 1);
        assert.isTrue(first.workItems[0]!.incidentKey.isWellFormed());
        const retry = yield* store.ingestBatchAtomic(batch);
        assert.strictEqual(retry.deduplicatedCount, 1);
        assert.strictEqual(retry.workItems[0]!.workItemId, first.workItems[0]!.workItemId);
        assert.strictEqual(retry.workItems[0]!.incidentKey, first.workItems[0]!.incidentKey);
        const other = yield* store.ingestBatchAtomic({
          ...batch,
          items: [makeItem({ incidentKey: prefix + "🌎" })],
        });
        assert.strictEqual(other.createdCount, 1);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("recovers a previously shortened vendor ID only for the original payload", () =>
    Effect.gen(function* () {
      yield* runIntakeMigrations();
      const store = yield* IntakeStorePort;
      const prefix = "old".repeat(85) + "-";
      const ingest = (item: IntakeBatchItemInput) =>
        store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.sentry",
          items: [item],
        });
      const original = yield* ingest(makeItem({ incidentKey: prefix }));
      const recovered = yield* ingest(makeItem({ incidentKey: prefix + "first" }));
      assert.strictEqual(recovered.workItems[0]!.workItemId, original.workItems[0]!.workItemId);
      const other = makeItem({ incidentKey: prefix + "second" });
      const distinct = yield* ingest({
        ...other,
        externalPayloadRef: { ...other.externalPayloadRef, digestSha256: "a".repeat(64) },
      });
      assert.strictEqual(distinct.createdCount, 1);
      assert.lengthOf(yield* store.claimPendingOutbox({ limit: 3 }), 2);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "commits work items, cursor, and outbox atomically; increments occurrenceCount on duplicates without duplicating items or outbox",
    () => {
      let nowMs = 1_700_000_000_000;
      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const sql = yield* SqlClient.SqlClient;
        const store = yield* IntakeStorePort;

        const first = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.sentry",
          items: [makeItem({ observedAtMs: nowMs })],
          nextCursorToken: "cursor-page-1",
          advanceCursor: true,
        });
        assert.strictEqual(first.createdCount, 1);
        assert.strictEqual(first.deduplicatedCount, 0);
        assert.strictEqual(first.outboxIds.length, 1);
        assert.strictEqual(first.cursor.cursorToken, "cursor-page-1");
        assert.strictEqual(first.cursor.lastPolledAtMs, nowMs);
        assert.isTrue(first.cursor.enabled);

        // Duplicate delivery advances lastSeenAtMs & occurrenceCount without creating a second work item or outbox row.
        nowMs += 15_000;
        const replay = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.sentry",
          items: [makeItem({ observedAtMs: nowMs })],
          nextCursorToken: "cursor-page-2",
          advanceCursor: true,
        });
        assert.strictEqual(replay.createdCount, 0);
        assert.strictEqual(replay.deduplicatedCount, 1);
        assert.strictEqual(replay.outboxIds.length, 0);
        assert.strictEqual(replay.workItems[0]!.workItemId, first.workItems[0]!.workItemId);
        assert.strictEqual(replay.workItems[0]!.occurrenceCount, 2);
        assert.strictEqual(replay.workItems[0]!.lastSeenAtMs, nowMs);
        assert.strictEqual(replay.cursor.cursorToken, "cursor-page-2");

        // Reopened occurrence with distinct occurrenceKey + trigger creates a 2nd work item & 2nd outbox row.
        nowMs += 5_000;
        const reopened = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.sentry",
          items: [
            makeItem({
              occurrenceKey: "reopen:2026-12-09T00:00:00Z",
              trigger: "reopened",
              observedAtMs: nowMs,
            }),
          ],
          advanceCursor: false,
        });
        assert.strictEqual(reopened.createdCount, 1);
        assert.strictEqual(reopened.outboxIds.length, 1);
        assert.strictEqual(reopened.cursor.cursorToken, "cursor-page-2");

        const itemCount = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM factory_work_items
        `;
        const outboxCount = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM factory_intake_outbox
        `;
        assert.strictEqual(itemCount[0]!.count, 2);
        assert.strictEqual(outboxCount[0]!.count, 2);
      }).pipe(Effect.provide(makeTestLayer({ now: () => nowMs })));
    },
  );

  it.effect(
    "preserves cursor across disable/re-enable, tracks rate-limit backoff, and supports stale outbox claim reclaim",
    () => {
      let nowMs = 1_700_000_100_000;
      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const store = yield* IntakeStorePort;

        yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [makeItem({ source: "bugsnag", incidentKey: "ERR-9", observedAtMs: nowMs })],
          nextCursorToken: "bugsnag-cur-42",
          advanceCursor: true,
        });

        // Disable plugin via cursor update without advancing cursor -> cursorToken MUST be preserved.
        const disabled = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [],
          advanceCursor: false,
          enabled: false,
        });
        assert.isFalse(disabled.cursor.enabled);
        assert.strictEqual(disabled.cursor.cursorToken, "bugsnag-cur-42");

        // Record rate-limit backoff while preserving cursor token and enabled state.
        const backedOff = yield* store.recordRateLimitBackoff({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          resetAtMs: nowMs + 30_000,
        });
        assert.strictEqual(backedOff.cursorToken, "bugsnag-cur-42");
        assert.strictEqual(backedOff.backoffAttempt, 1);
        assert.strictEqual(backedOff.rateLimitResetAtMs, nowMs + 30_000);

        // Claim outbox -> simulate worker crash (never acked) -> after stale timeout, next claim reclaims the row.
        const firstClaim = yield* store.claimPendingOutbox({ limit: 10 });
        assert.strictEqual(firstClaim.length, 1);
        assert.strictEqual(firstClaim[0]!.attempts, 1);

        // Immediately claiming again yields 0 while claim is fresh.
        const whileFresh = yield* store.claimPendingOutbox({ limit: 10 });
        assert.strictEqual(whileFresh.length, 0);

        // Advance past staleClaimTimeoutMs -> reclaimed with attempts = 2.
        nowMs += 65_000;
        const reclaimed = yield* store.claimPendingOutbox({ limit: 10 });
        assert.strictEqual(reclaimed.length, 1);
        assert.strictEqual(reclaimed[0]!.outboxId, firstClaim[0]!.outboxId);
        assert.strictEqual(reclaimed[0]!.attempts, 2);
        const retryFailure = (expectedClaimedAtMs: number | null) =>
          store.markOutboxFailed!({
            outboxId: reclaimed[0]!.outboxId,
            expectedClaimedAtMs,
            terminal: false,
          }).pipe(
            Effect.match({
              onSuccess: (row) => row.status,
              onFailure: (error) => error.reason,
            }),
          );
        assert.strictEqual(yield* retryFailure(firstClaim[0]!.claimedAtMs), "conflict");
        assert.strictEqual(yield* retryFailure(reclaimed[0]!.claimedAtMs), "claimed");

        const runId = FactoryRunId.make("run:intake-42");
        const reqId = FactoryRequestId.make("req:intake-42");
        const dispatched = yield* store.markOutboxDispatched({
          outboxId: reclaimed[0]!.outboxId,
          workflowRunId: runId,
          requestId: reqId,
        });
        assert.strictEqual(dispatched.status, "dispatched");
        assert.strictEqual(dispatched.dispatchedRunId, runId);
        assert.strictEqual(yield* retryFailure(reclaimed[0]!.claimedAtMs), "conflict");

        const itemOpt = yield* store.getWorkItem(reclaimed[0]!.workItemId);
        assert.isTrue(Option.isSome(itemOpt));
        assert.strictEqual(Option.getOrThrow(itemOpt).workflowRunId, runId);
        assert.strictEqual(Option.getOrThrow(itemOpt).requestId, reqId);

        // Record verified webhook receipt.
        const receipt = yield* store.recordWebhookReceipt({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          deliveryId: "deliv-9",
          payloadSha256: "d".repeat(64),
          verified: true,
          workItemIds: [reclaimed[0]!.workItemId],
        });
        assert.isTrue(receipt.verified);
        assert.deepStrictEqual(receipt.workItemIds, [reclaimed[0]!.workItemId]);
      }).pipe(Effect.provide(makeTestLayer({ now: () => nowMs, staleClaimTimeoutMs: 60_000 })));
    },
  );

  it.effect.each([
    { idempotencyKey: "invalid-non-n11" },
    {
      idempotencyKey: makeItem({ incidentKey: "BAD-2" }).idempotencyKey.replace(
        "inst-1",
        "inst-\ud800",
      ),
    },
    { externalPayloadRef: { ...makeItem().externalPayloadRef, redactedFieldCount: 1e30 } },
    {
      incidentKey: "user@example.com",
      externalPayloadRef: {
        ...makeItem().externalPayloadRef,
        redactedFieldCount: Number.MAX_SAFE_INTEGER,
      },
    },
    { observedAtMs: 1e30 },
    { firstSeenAtMs: Number.POSITIVE_INFINITY },
    { firstSeenAtMs: -1 },
  ])("rejects invalid batch input %j before committing work items, cursor, or outbox", (invalid) =>
    Effect.gen(function* () {
      yield* runIntakeMigrations();
      const store = yield* IntakeStorePort;

      const err = yield* store
        .ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.sentry",
          items: [
            makeItem({ incidentKey: "VALID-1" }),
            makeItem({ incidentKey: "BAD-2", ...invalid }),
          ],
          nextCursorToken: "should-not-commit",
          advanceCursor: true,
        })
        .pipe(Effect.flip);
      assert.strictEqual(err.reason, "invalid_input");

      assert.strictEqual((yield* store.listWorkItems({ projectId: PROJECT_ALPHA })).length, 0);
      assert.isTrue(Option.isNone(yield* store.getCursor(PROJECT_ALPHA, "factory.intake.sentry")));
      assert.strictEqual((yield* store.listCursors({ projectId: PROJECT_ALPHA })).length, 0);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect.each([
    { source: "bugsnag", prefix: "error", incidentKey: "err-55", webhookFirst: true },
    { source: "bugsnag", prefix: "error", incidentKey: "a".repeat(250), webhookFirst: true },
    { source: "sentry", prefix: "issue", incidentKey: "b".repeat(250), webhookFirst: false },
    {
      source: "sentry",
      prefix: "issue",
      incidentKey: "c".repeat(250),
      webhookFirst: true,
      legacy: true,
    },
  ])(
    "coalesces $source fallback and timestamped occurrences (webhook first: $webhookFirst)",
    ({ source, prefix, incidentKey, webhookFirst, legacy }) =>
      Effect.gen(function* () {
        yield* runIntakeMigrations();
        const store = yield* IntakeStorePort;
        const webhook = `initial:${prefix}:${incidentKey}`;
        const poll = "initial:2026-12-08T10:00:00.000Z";
        const ingest = (occurrenceKey: string) =>
          store.ingestBatchAtomic({
            projectId: PROJECT_ALPHA,
            pluginName: `factory.intake.${source}`,
            items: [makeItem({ source, incidentKey, occurrenceKey })],
          });
        const first = yield* ingest(legacy ? webhook.slice(0, 256) : webhookFirst ? webhook : poll);
        assert.strictEqual(first.createdCount, 1);
        const second = yield* ingest(webhookFirst ? poll : webhook);
        assert.strictEqual(second.createdCount, 0);
        assert.strictEqual(second.deduplicatedCount, 1);

        const items = yield* store.listWorkItems({ projectId: PROJECT_ALPHA });
        assert.strictEqual(items.length, 1);
        assert.strictEqual(items[0]!.occurrenceCount, 2);
        assert.lengthOf(yield* store.claimPendingOutbox({ limit: 2 }), 1);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  // A claim from before this boot belongs to a dead process (one server per home). Once its step's
  // receipt is settled, replaying it sends no turn, so it need not wait out the stale timeout.
  it.effect.each([
    { name: "orphaned by a restart", early: true },
    { name: "claimed by this process", claimedAtMs: 350, early: false },
    { name: "run checkpointed since boot", runUpdatedAtMs: 350, early: false },
    { name: "receipt not yet settled", dispatch: "dispatched", early: false },
    { name: "turn completed", dispatch: "completed", early: false },
    { name: "debit still pending", debitPending: 1, early: false },
    { name: "option omitted", omitted: true, early: false },
  ] as const)(
    "reclaims a dead claim early only once its step's receipt is settled ($name)",
    (test) => {
      const claimedAtMs = "claimedAtMs" in test ? test.claimedAtMs : 100;
      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        yield* runWorkflowCompositionMigrations();
        yield* runInterpreterMigrations();
        yield* runFactoryExecutionMigrations();
        const sql = yield* SqlClient.SqlClient;
        const store = yield* IntakeStorePort;
        yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.sentry",
          items: [makeItem()],
        });
        const [claimed] = yield* store.claimPendingOutbox({ limit: 1, nowMs: claimedAtMs });
        const [outbox] = yield* sql<{ workflow_name: string; idempotency_key: string }>`
          SELECT workflow_name, idempotency_key FROM factory_intake_outbox`;
        yield* sql`INSERT INTO factory_workflow_starter_runs
          (run_id, workflow_name, version, idempotency_key, project_id, status, started_at_ms)
          VALUES ('outer', ${outbox!.workflow_name}, 1, ${outbox!.idempotency_key},
            ${PROJECT_ALPHA}, 'pending', 100)`;
        yield* sql`INSERT INTO factory_execution_correlations
          (correlation_id, project_id, request_id, outer_run_id, interpreted_run_id, status,
           created_at_ms, updated_at_ms)
          VALUES ('corr', ${PROJECT_ALPHA}, 'request', 'outer', 'interp', 'running', 100, 100)`;
        yield* sql`INSERT INTO factory_interpreter_runs
          (run_id, project_id, workflow_id, version, canonical_sha256, template_pins_json,
           node_ids_json, definition_snapshot_json, input_json, idempotency_key, status,
           current_node_id, completed_node_ids_json, execution_context_json, pinned_at_ms,
           started_at_ms, updated_at_ms)
          VALUES ('interp', ${PROJECT_ALPHA}, ${outbox!.workflow_name}, 1, ${"a".repeat(64)}, '{}',
            '["build"]', '{}', '{}', 'interp', 'running', 'build', '[]', '{}', 100, 100,
            ${"runUpdatedAtMs" in test ? test.runUpdatedAtMs : 100})`;
        const dispatch = "dispatch" in test ? test.dispatch : "interrupted";
        yield* sql`INSERT INTO factory_dispatch_outbox
          (dispatch_id, correlation_id, node_id, step_id, attempt_id, provider_family, model,
           status, project_id, request_id, input_digest, settled_at_ms, debit_pending,
           created_at_ms, updated_at_ms)
          VALUES ('disp', 'corr', 'build', 'build', 'interp:build', 'codex', 'gpt-5-codex',
            ${dispatch}, ${PROJECT_ALPHA}, 'request', 'digest',
            ${dispatch === "dispatched" ? null : 110},
            ${"debitPending" in test ? test.debitPending : 0}, 100, 110)`;
        const claim = (nowMs: number) =>
          store.claimPendingOutbox({
            limit: 1,
            nowMs,
            reclaimBeforeMs: nowMs,
            ...("omitted" in test ? {} : { orphanedBeforeMs: 300 }),
          });
        const early = yield* claim(400);
        if (test.early) {
          assert.strictEqual(early[0]?.outboxId, claimed!.outboxId);
          assert.strictEqual(early[0]?.attempts, 2);
          assert.strictEqual(early[0]?.claimedAtMs, 400);
          return;
        }
        assert.deepStrictEqual(early, []);
        const [row] = yield* sql<{ claimed_at_ms: number; attempts: number }>`
          SELECT claimed_at_ms, attempts FROM factory_intake_outbox`;
        assert.deepStrictEqual(row, { claimed_at_ms: claimedAtMs, attempts: 1 });
        if (dispatch === "dispatched") {
          yield* sql`UPDATE factory_dispatch_outbox SET status='interrupted', settled_at_ms=110`;
          assert.strictEqual((yield* claim(401))[0]?.attempts, 2);
          return;
        }
        // The stale timeout still reclaims it as before.
        assert.strictEqual((yield* claim(claimedAtMs + 60_001))[0]?.attempts, 2);
      }).pipe(Effect.provide(makeTestLayer({ staleClaimTimeoutMs: 60_000 })));
    },
  );
});
