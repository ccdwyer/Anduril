import { assert, describe, it } from "@effect/vitest";
import {
  FactoryRequestId,
  FactoryRunId,
  ProjectId,
  TrimmedNonEmptyString,
  formatIntakeIdempotencyKey,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { IntakeStorePort, type IntakeBatchItemInput } from "../../c2/ports/IntakeStorePort.ts";
import { runIntakeMigrations } from "./IntakeMigrations.ts";
import {
  layer,
  layerWith,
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

        const runId = FactoryRunId.make("run:intake-42");
        const reqId = FactoryRequestId.make("req:intake-42");
        const dispatched = yield* store.markOutboxDispatched({
          outboxId: reclaimed[0]!.outboxId,
          workflowRunId: runId,
          requestId: reqId,
        });
        assert.strictEqual(dispatched.status, "dispatched");
        assert.strictEqual(dispatched.dispatchedRunId, runId);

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

  it.effect(
    "rolls back work items, cursor, and outbox atomically on invalid batch item or default layer",
    () =>
      Effect.gen(function* () {
        yield* runIntakeMigrations();
        const store = yield* IntakeStorePort;

        const err = yield* store
          .ingestBatchAtomic({
            projectId: PROJECT_ALPHA,
            pluginName: "factory.intake.sentry",
            items: [
              makeItem({ incidentKey: "VALID-1" }),
              makeItem({ incidentKey: "BAD-2", idempotencyKey: "invalid-non-n11" }),
            ],
            nextCursorToken: "should-not-commit",
            advanceCursor: true,
          })
          .pipe(Effect.flip);
        assert.strictEqual(err.reason, "invalid_input");

        assert.strictEqual((yield* store.listWorkItems({ projectId: PROJECT_ALPHA })).length, 0);
        assert.isTrue(
          Option.isNone(yield* store.getCursor(PROJECT_ALPHA, "factory.intake.sentry")),
        );
        assert.strictEqual((yield* store.listCursors({ projectId: PROJECT_ALPHA })).length, 0);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "R2-S2-15: coalesces Bugsnag initial:error:<id> fallback webhook with timestamped poll item into 1 work item",
    () =>
      Effect.gen(function* () {
        yield* runIntakeMigrations();
        const store = yield* IntakeStorePort;

        // Webhook arrives first with fallback occurrenceKey `initial:error:err-55`.
        const first = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [
            makeItem({
              source: "bugsnag",
              incidentKey: "err-55",
              occurrenceKey: "initial:error:err-55",
              trigger: "first_seen",
            }),
          ],
        });
        assert.strictEqual(first.createdCount, 1);

        // Poll arrives second with `initial:2026-12-08T10:00:00.000Z` -> MUST coalesce to 1 item!
        const second = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [
            makeItem({
              source: "bugsnag",
              incidentKey: "err-55",
              occurrenceKey: "initial:2026-12-08T10:00:00.000Z",
              trigger: "first_seen",
            }),
          ],
        });
        assert.strictEqual(second.createdCount, 0);
        assert.strictEqual(second.deduplicatedCount, 1);

        const items = yield* store.listWorkItems({ projectId: PROJECT_ALPHA });
        assert.strictEqual(items.length, 1);
        assert.strictEqual(items[0]!.occurrenceCount, 2);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
