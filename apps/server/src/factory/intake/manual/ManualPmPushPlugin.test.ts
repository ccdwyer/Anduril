import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString, formatIntakeIdempotencyKey } from "@t3tools/contracts";
import { runIntakeConformanceChecks } from "@t3tools/factory-intake-sdk";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { IntakeStorePort } from "../../c2/ports/IntakeStorePort.ts";
import { runIntakeMigrations } from "../core/IntakeMigrations.ts";
import * as IntakeStore from "../core/IntakeStore.ts";
import * as PayloadRedactor from "../redaction/PayloadRedactor.ts";
import {
  MANUAL_PM_PUSH_OCCURRENCE_KEY,
  MANUAL_PM_PUSH_PLUGIN_NAME,
  MANUAL_PM_PUSH_SOURCE,
  ManualPmPushService,
  layer,
  layerWith,
  manualPmPushPlugin,
  normalizeManualPmPush,
} from "./ManualPmPushPlugin.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

describe("C2-2 ManualPmPushPlugin", () => {
  it("passes @t3tools/factory-intake-sdk static conformance checks", () => {
    const conformance = runIntakeConformanceChecks(manualPmPushPlugin);
    assert.isTrue(
      conformance.passed,
      `Expected manualPmPushPlugin to pass conformance, got: ${JSON.stringify(conformance.issues)}`,
    );
    assert.strictEqual(manualPmPushPlugin.manifest.name, MANUAL_PM_PUSH_PLUGIN_NAME);
    assert.strictEqual(MANUAL_PM_PUSH_SOURCE, "manual");
    assert.strictEqual(MANUAL_PM_PUSH_OCCURRENCE_KEY, "v1");

    const normalized = normalizeManualPmPush(
      {
        projectId: PROJECT_ALPHA,
        title: TrimmedNonEmptyString.make("Fix checkout modal"),
        summary: "Modal overlaps CTA on small screens",
        severity: "medium",
        targetPlatforms: [TrimmedNonEmptyString.make("web"), TrimmedNonEmptyString.make("ios")],
        clientSubmissionId: TrimmedNonEmptyString.make("pm-sub-42"),
      },
      1_700_000_000_000,
    );
    assert.strictEqual(normalized.source, "manual");
    assert.strictEqual(normalized.incidentKey, "pm-sub-42");
    assert.strictEqual(normalized.occurrenceKey, "v1");
    assert.strictEqual(normalized.trigger, "manual");
    assert.isTrue(normalized.summary.includes("[web, ios]"));
  });

  it.effect(
    "redacts PII/tokens, enforces N11 key, persists atomically to SQLite + outbox, and deduplicates retries",
    () => {
      let nowMs = 1_700_000_000_000;
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const storeLayer = IntakeStore.layerWith({ now: () => nowMs }).pipe(Layer.provide(sqlite));
      const manualLayer = layerWith({
        installationId: "inst-manual",
        now: () => nowMs,
      }).pipe(Layer.provide(Layer.mergeAll(storeLayer, PayloadRedactor.layer)));
      const testLayer = Layer.mergeAll(sqlite, storeLayer, PayloadRedactor.layer, manualLayer);

      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const manual = yield* ManualPmPushService;
        const store = yield* IntakeStorePort;

        const submission = {
          projectId: PROJECT_ALPHA,
          title: TrimmedNonEmptyString.make("Broken checkout for pm@acme.io"),
          summary: "Repro fails with Bearer eyJhbGciOiJIUzI1NiJ9.supersecret.sig from 10.1.2.3",
          severity: "high" as const,
          targetPlatforms: [TrimmedNonEmptyString.make("web")],
          clientSubmissionId: TrimmedNonEmptyString.make("pm-sub-100"),
        };

        const first = yield* manual.submit(submission);
        assert.isFalse(first.deduplicated);
        assert.strictEqual(first.workItem.source, "manual");
        assert.strictEqual(first.workItem.incidentKey, "pm-sub-100");
        assert.strictEqual(first.workItem.occurrenceKey, "v1");
        assert.strictEqual(first.workItem.trigger, "manual");
        assert.strictEqual(
          first.workItem.idempotencyKey,
          formatIntakeIdempotencyKey({
            installationId: TrimmedNonEmptyString.make("inst-manual"),
            projectId: PROJECT_ALPHA,
            source: TrimmedNonEmptyString.make("manual"),
            incidentKey: TrimmedNonEmptyString.make("pm-sub-100"),
            occurrenceKey: TrimmedNonEmptyString.make("v1"),
            trigger: "manual",
          }),
        );
        assert.isFalse(first.workItem.redactedSummary.includes("pm@acme.io"));
        assert.isFalse(first.workItem.redactedSummary.includes("supersecret"));
        assert.isFalse(first.workItem.redactedSummary.includes("10.1.2.3"));
        assert.isAbove(first.workItem.externalPayloadRef.redactedFieldCount, 0);

        // Retrying the same clientSubmissionId converges on the exact same FactoryWorkItem + 1 outbox row.
        nowMs += 2_000;
        const retry = yield* manual.submit(submission);
        assert.isTrue(retry.deduplicated);
        assert.strictEqual(retry.workItem.workItemId, first.workItem.workItemId);
        assert.strictEqual(retry.workItem.occurrenceCount, 2);

        const outboxRows = yield* store.claimPendingOutbox({ limit: 10 });
        assert.strictEqual(outboxRows.length, 1);
        assert.strictEqual(outboxRows[0]!.workItemId, first.workItem.workItemId);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect("supports default layer cleanly", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const storeLayer = IntakeStore.layer.pipe(Layer.provide(sqlite));
    const manualLayer = layer.pipe(
      Layer.provide(Layer.mergeAll(storeLayer, PayloadRedactor.layer)),
    );
    const testLayer = Layer.mergeAll(sqlite, storeLayer, PayloadRedactor.layer, manualLayer);

    return Effect.gen(function* () {
      yield* runIntakeMigrations();
      const manual = yield* ManualPmPushService;
      const result = yield* manual.submit({
        projectId: PROJECT_ALPHA,
        title: TrimmedNonEmptyString.make("Add export CSV button"),
        summary: "PM request",
        severity: "low",
        targetPlatforms: [],
        clientSubmissionId: TrimmedNonEmptyString.make("pm-default-1"),
      });
      assert.isFalse(result.deduplicated);
      assert.strictEqual(result.workItem.source, "manual");
    }).pipe(Effect.provide(testLayer));
  });
});
