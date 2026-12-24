import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { defineIntakePlugin, type IntakePollPage } from "@t3tools/factory-intake-sdk";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeFakePluginHost } from "../../verification/fakes/FakeVerificationPorts.ts";
import { PluginHostPort } from "../../plugins/host/PluginHostPort.ts";
import { IntakePluginRegistryPort } from "./IntakePluginRegistryPort.ts";
import { IntakeStorePort } from "./IntakeStorePort.ts";
import * as PayloadRedactor from "../redaction/PayloadRedactor.ts";
import { runIntakeMigrations } from "./IntakeMigrations.ts";
import * as IntakePluginRegistry from "./IntakePluginRegistry.ts";
import {
  IntakePollerScheduler,
  formatProjectIntakeSecretEnvPrefix,
  isProjectScopedIntakeSecretEnvRef,
  layer,
  layerWith,
} from "./IntakePollerScheduler.ts";
import * as IntakeStore from "./IntakeStore.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

describe("C2-3 IntakePollerScheduler", () => {
  it.effect(
    "respects B2 PluginHostPort.isEnabled (pausing while preserving cursor) and honors rateLimitResetAtMs backoff",
    () => {
      let nowMs = 1_700_000_000_000;
      const seenCursors: Array<string | null> = [];
      let pollCount = 0;

      const plugin = defineIntakePlugin({
        manifest: {
          name: "factory.intake.poller-test",
          version: "1.0.0",
          kind: "intake",
          capabilities: ["intake.poll"],
          secretNames: ["POLL_TOKEN"],
          configSchema: { projectSlug: "string" },
        },
        keyDerivation: {
          incidentKeyField: "id",
          incidentKeyRule: "Vendor ID",
          occurrenceKeyRule: "initial:<ts>",
          triggerRules: { first_seen: "Initial", reopened: "Reopen", manual: "N/A" },
        },
        signatureScheme: { kind: "none", reason: "Poll only" },
        poll: (ctx) => {
          pollCount += 1;
          seenCursors.push(ctx.cursorToken);
          assert.strictEqual(ctx.secrets.POLL_TOKEN, "resolved-secret-value");
          if (ctx.cursorToken === null) {
            nowMs += 6_000; // The retry delay arrives with the response.
            return {
              events: [
                {
                  source: "poller-test",
                  incidentKey: "INC-1",
                  occurrenceKey: "initial:1",
                  trigger: "first_seen",
                  summary: "Error for alice@example.com with Bearer secret_token_1234567890",
                  sourceRecordUrl: "https://vendor.test/inc/1?api_key=leak999",
                  severity: "high",
                  observedAtMs: ctx.nowMs,
                  vendorEventId: "evt-1",
                  rawPayload: { email: "alice@example.com" },
                },
              ],
              nextCursorToken: "cur-after-page-1",
              hasMore: true,
              rateLimit: { retryAfterMs: 30_000, remaining: 0 },
            };
          }
          return {
            events: [
              {
                source: "poller-test",
                incidentKey: ctx.cursorToken === "cur-after-page-2" ? "INC-\uD800" : "INC-2",
                occurrenceKey: "initial:2",
                trigger: "first_seen",
                summary: "Second page incident",
                sourceRecordUrl: null,
                severity: "medium",
                observedAtMs: ctx.nowMs,
                vendorEventId: "evt-2",
                rawPayload: { page: 2 },
              },
            ],
            nextCursorToken: ctx.cursorToken === "cur-after-page-2" ? "bad" : "cur-after-page-2",
            hasMore: false,
          };
        },
      });

      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const fakeHost = makeFakePluginHost({ now: () => nowMs });
      const pluginHostLayer = Layer.succeed(PluginHostPort, PluginHostPort.of(fakeHost));
      const storeLayer = IntakeStore.layerWith({ now: () => nowMs }).pipe(Layer.provide(sqlite));
      const registryLayer = IntakePluginRegistry.layerWith({ initialAdapters: [plugin] }).pipe(
        Layer.provide(pluginHostLayer),
      );
      const pollerLayer = layerWith({
        installationId: "inst-poll",
        now: () => nowMs,
        resolveSecrets: () => Effect.succeed({ POLL_TOKEN: "resolved-secret-value" }),
      }).pipe(
        Layer.provide(
          Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer, pluginHostLayer),
        ),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        pluginHostLayer,
        storeLayer,
        registryLayer,
        PayloadRedactor.layer,
        pollerLayer,
      );

      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const host = yield* PluginHostPort;
        const store = yield* IntakeStorePort;
        const poller = yield* IntakePollerScheduler;

        yield* host.bindProject({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.poller-test",
          enabled: true,
          config: { projectSlug: "alpha" },
          secretBindings: { POLL_TOKEN: "ALPHA_POLL_TOKEN" },
        });

        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TRIGGER fail_backoff BEFORE INSERT ON factory_intake_cursors
          WHEN NEW.rate_limit_reset_at_ms IS NOT NULL
          BEGIN SELECT RAISE(ABORT, 'backoff write failed'); END`;
        const error = yield* Effect.flip(
          poller.pollOnce({ projectId: PROJECT_ALPHA, pluginName: plugin.manifest.name }),
        );
        assert.strictEqual(error.reason, "store");
        assert.isTrue(Option.isNone(yield* store.getCursor(PROJECT_ALPHA, plugin.manifest.name)));
        assert.isEmpty(yield* store.listWorkItems({ projectId: PROJECT_ALPHA }));
        yield* sql`DROP TRIGGER fail_backoff`;

        // 1. Retry redacts secrets, advances cursor, and records 30s rate-limit backoff.
        const first = (yield* poller.pollAllEnabled({ projectId: PROJECT_ALPHA }))[0]!;
        assert.strictEqual(first.status, "polled");
        assert.strictEqual(first.ingestedCount, 1);
        assert.strictEqual(first.cursor.cursorToken, "cur-after-page-1");
        assert.strictEqual(first.cursor.rateLimitResetAtMs, nowMs + 30_000);
        assert.strictEqual(pollCount, 2);

        const stored1 = yield* store.listWorkItems({ projectId: PROJECT_ALPHA });
        assert.strictEqual(stored1.length, 1);
        assert.isFalse(stored1[0]!.redactedSummary.includes("alice@example.com"));
        assert.isFalse(stored1[0]!.redactedSummary.includes("secret_token_1234567890"));
        assert.isFalse(stored1[0]!.sourceRecordUrl!.includes("leak999"));

        // 2. While within rateLimitResetAtMs window, polling is skipped cleanly.
        nowMs += 10_000;
        const backedOff = yield* poller.pollOnce({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.poller-test",
        });
        assert.strictEqual(backedOff.status, "rate_limited");
        assert.strictEqual(backedOff.retryAfterMs, 20_000);
        assert.strictEqual(pollCount, 2);

        // 3. Disable plugin via B2 PluginHostPort -> polling pauses while preserving cursor_token!
        nowMs += 30_000;
        yield* host.setEnabled(PROJECT_ALPHA, "factory.intake.poller-test", false);
        const paused = yield* poller.pollOnce({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.poller-test",
        });
        assert.strictEqual(paused.status, "paused_disabled");
        assert.strictEqual(paused.cursor.cursorToken, "cur-after-page-1");
        assert.strictEqual(pollCount, 2);

        const persistedCursor = yield* store.getCursor(PROJECT_ALPHA, "factory.intake.poller-test");
        assert.isTrue(Option.isSome(persistedCursor));
        assert.strictEqual(Option.getOrThrow(persistedCursor).cursorToken, "cur-after-page-1");

        // 4. Re-enable plugin -> resumes from the exact preserved cursor with 0 duplicates!
        yield* host.setEnabled(PROJECT_ALPHA, "factory.intake.poller-test", true);
        const resumedAll = yield* poller.pollAllEnabled({ projectId: PROJECT_ALPHA });
        assert.strictEqual(resumedAll.length, 1);
        assert.strictEqual(resumedAll[0]!.status, "polled");
        assert.strictEqual(resumedAll[0]!.ingestedCount, 1);
        assert.strictEqual(resumedAll[0]!.deduplicatedCount, 0);
        assert.strictEqual(resumedAll[0]!.cursor.cursorToken, "cur-after-page-2");
        assert.deepStrictEqual(seenCursors, [null, null, "cur-after-page-1"]);
        const invalid = yield* poller
          .pollOnce({
            projectId: PROJECT_ALPHA,
            pluginName: plugin.manifest.name,
          })
          .pipe(Effect.flip);
        assert.strictEqual(invalid.reason, "poll_failed");
        const unchanged = yield* store.getCursor(PROJECT_ALPHA, plugin.manifest.name);
        assert.strictEqual(Option.getOrThrow(unchanged).cursorToken, "cur-after-page-2");
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect.each([
    "timeout",
    "backoff",
    "missing page",
    "missing cursor",
    "lost continuation",
    "repeated continuation",
    "vendor backoff",
    "malformed continuation",
    "truncated continuation",
    "invalid delay",
  ] as const)("preserves the cursor after %s without PluginHostPort", (race) => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const storeLayer = IntakeStore.layer.pipe(Layer.provide(sqlite));
    const registryLayer = IntakePluginRegistry.layer;
    const pollerLayer = layer.pipe(
      Layer.provide(Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer)),
    );
    const testLayer = Layer.mergeAll(
      sqlite,
      storeLayer,
      registryLayer,
      PayloadRedactor.layer,
      pollerLayer,
    );

    return Effect.gen(function* () {
      yield* runIntakeMigrations();
      const registry = yield* IntakePluginRegistryPort;
      const poller = yield* IntakePollerScheduler;
      const started = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();

      yield* registry.registerAdapter(
        defineIntakePlugin({
          manifest: {
            name: "factory.intake.minimal",
            version: "1.0.0",
            kind: "intake",
            capabilities: ["intake.poll"],
            secretNames: [],
            configSchema: {},
          },
          keyDerivation: {
            incidentKeyField: "id",
            incidentKeyRule: "ID",
            occurrenceKeyRule: "v1",
            triggerRules: { first_seen: "first", reopened: "reopen", manual: "manual" },
          },
          signatureScheme: { kind: "none", reason: "Poll only" },
          poll: async ({ cursorToken }) => {
            if (cursorToken) {
              started.resolve();
              await reply.promise;
              if (race === "missing page") return JSON.parse("null") as IntakePollPage;
              if (race === "missing cursor")
                return JSON.parse('{"events":[],"hasMore":true}') as IntakePollPage;
              if (race === "lost continuation")
                return { events: [], nextCursorToken: null, hasMore: true };
              if (race === "repeated continuation")
                return { events: [], nextCursorToken: cursorToken, hasMore: true };
              if (race === "vendor backoff")
                return {
                  events: [],
                  nextCursorToken: cursorToken,
                  hasMore: true,
                  rateLimit: { retryAfterMs: 30_000 },
                };
              if (race === "malformed continuation")
                return { events: [], nextCursorToken: "c2-\ud800", hasMore: true };
              if (race === "truncated continuation")
                return { events: [], nextCursorToken: "c2\0tail", hasMore: true };
              if (race === "invalid delay")
                return JSON.parse(
                  '{"events":[],"hasMore":true,"nextCursorToken":"late","rateLimit":{"retryAfterMs":"1000"}}',
                ) as IntakePollPage;
            }
            return { events: [], nextCursorToken: cursorToken ? "late" : "c1", hasMore: false };
          },
        }),
      );

      const res = yield* poller.pollOnce({
        projectId: PROJECT_ALPHA,
        pluginName: "factory.intake.minimal",
      });
      assert.strictEqual(res.status, "polled");
      assert.strictEqual(res.cursor.cursorToken, "c1");
      const late = yield* Effect.forkChild(
        poller.pollOnce({ projectId: PROJECT_ALPHA, pluginName: "factory.intake.minimal" }).pipe(
          Effect.match({
            onSuccess: (result) => result.status,
            onFailure: (error) => error.reason,
          }),
        ),
      );
      yield* Effect.promise(() => started.promise);
      const store = yield* IntakeStorePort;
      if (race === "timeout") yield* TestClock.adjust(16_000);
      else if (race === "backoff") {
        yield* store.recordRateLimitBackoff({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.minimal",
          resetAtMs: 30_000,
        });
      }
      reply.resolve();
      assert.strictEqual(
        yield* Fiber.join(late),
        race === "backoff" ? "store" : race === "vendor backoff" ? "polled" : "poll_failed",
      );
      const cursor = yield* store.getCursor(PROJECT_ALPHA, "factory.intake.minimal");
      assert.strictEqual(Option.getOrThrow(cursor).cursorToken, "c1");
      assert.strictEqual(
        Option.getOrThrow(cursor).rateLimitResetAtMs,
        race === "backoff" || race === "vendor backoff" ? 30_000 : null,
      );
    }).pipe(Effect.provide(testLayer));
  });

  it.effect(
    "R2-S2-04 & R2-S2-20: enforces project-scoped env refs by default and clears permanently failing nextUrl after repeated 4xx",
    () => {
      let nowMs = 1_700_000_000_000;
      let calls = 0;
      const plugin = defineIntakePlugin({
        manifest: {
          name: "factory.intake.scoping-4xx",
          version: "1.0.0",
          kind: "intake",
          capabilities: ["intake.poll"],
          secretNames: ["TOKEN"],
          configSchema: {},
        },
        keyDerivation: {
          incidentKeyField: "id",
          incidentKeyRule: "ID",
          occurrenceKeyRule: "v1",
          triggerRules: { first_seen: "first", reopened: "reopen", manual: "manual" },
        },
        signatureScheme: { kind: "none", reason: "Poll only" },
        poll: async (ctx) => {
          calls += 1;
          if (ctx.cursorToken !== null) {
            const parsed = JSON.parse(ctx.cursorToken) as { readonly nextUrl?: string | null };
            if (parsed.nextUrl) {
              if (calls === 3) throw new Error("HTTP 503");
              throw new Error("Upstream API poll failed with HTTP 410. Private event details");
            }
          }
          return {
            events: [],
            nextCursorToken: JSON.stringify({
              nextUrl: calls === 1 ? "https://vendor.test/stale-page" : null,
              watermarkLastSeen: "2026-12-08T10:00:00.000Z",
            }),
            hasMore: calls === 1,
          };
        },
      });

      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const fakeHost = makeFakePluginHost({ now: () => nowMs });
      const pluginHostLayer = Layer.succeed(PluginHostPort, PluginHostPort.of(fakeHost));
      const storeLayer = IntakeStore.layerWith({ now: () => nowMs }).pipe(Layer.provide(sqlite));
      const registryLayer = IntakePluginRegistry.layerWith({ initialAdapters: [plugin] }).pipe(
        Layer.provide(pluginHostLayer),
      );
      const pollerLayer = layerWith({
        installationId: "inst-4xx",
        now: () => nowMs,
        maxConsecutive4xxBeforeCursorReset: 2,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer, pluginHostLayer),
        ),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        pluginHostLayer,
        storeLayer,
        registryLayer,
        PayloadRedactor.layer,
        pollerLayer,
      );

      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const host = yield* PluginHostPort;
        const store = yield* IntakeStorePort;
        const poller = yield* IntakePollerScheduler;

        // Non-project-scoped env ref is rejected by default secret resolution.
        yield* host.bindProject({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.scoping-4xx",
          enabled: true,
          config: {},
          secretBindings: { TOKEN: "FACTORY_INTAKE_OTHER_PROJECT_TOKEN" },
        });
        const scopedErr = yield* poller
          .pollOnce({ projectId: PROJECT_ALPHA, pluginName: "factory.intake.scoping-4xx" })
          .pipe(Effect.flip);
        assert.strictEqual(scopedErr.reason, "poll_failed");
        assert.include(scopedErr.message, "outside project scope");

        // R2-S2-04: Verify zero prefix/sanitization collisions across similar projectIds.
        const webPrefix = formatProjectIntakeSecretEnvPrefix("project:web");
        const webAdminPrefix = formatProjectIntakeSecretEnvPrefix("project:web-admin");
        const aDashB = formatProjectIntakeSecretEnvPrefix("a-b");
        const aUnderB = formatProjectIntakeSecretEnvPrefix("a_b");
        const aDotB = formatProjectIntakeSecretEnvPrefix("a.b");
        assert.isTrue(isProjectScopedIntakeSecretEnvRef("project:web", `${webPrefix}SENTRY_TOKEN`));
        assert.isFalse(
          isProjectScopedIntakeSecretEnvRef("project:web", `${webAdminPrefix}SENTRY_TOKEN`),
        );
        assert.isFalse(
          isProjectScopedIntakeSecretEnvRef(
            "project:web",
            "FACTORY_INTAKE_PROJECT_WEB_ADMIN_SENTRY_TOKEN",
          ),
        );
        assert.isTrue(isProjectScopedIntakeSecretEnvRef("a-b", `${aDashB}TOKEN`));
        assert.isFalse(isProjectScopedIntakeSecretEnvRef("a-b", `${aUnderB}TOKEN`));
        assert.isFalse(isProjectScopedIntakeSecretEnvRef("a-b", `${aDotB}TOKEN`));
        assert.isFalse(isProjectScopedIntakeSecretEnvRef("a", `${aUnderB}TOKEN`));

        // Rebind with unambiguous project-scoped env ref -> allowed!
        const alphaPrefix = formatProjectIntakeSecretEnvPrefix(PROJECT_ALPHA);
        yield* host.bindProject({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.scoping-4xx",
          enabled: true,
          config: {},
          secretBindings: { TOKEN: `${alphaPrefix}TOKEN` },
        });

        // Poll 1 commits a cursor with nextUrl.
        const p1 = yield* poller.pollOnce({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.scoping-4xx",
        });
        assert.strictEqual(p1.status, "polled");

        const failedPoll = poller
          .pollOnce({ projectId: PROJECT_ALPHA, pluginName: "factory.intake.scoping-4xx" })
          .pipe(Effect.flip);
        const failed = yield* failedPoll;
        assert.strictEqual(failed.reason, "poll_failed");
        assert.notInclude(failed.message, "Private event details");
        yield* failedPoll;
        yield* failedPoll;
        const afterOutage = yield* store.getCursor(PROJECT_ALPHA, plugin.manifest.name);
        assert.strictEqual(Option.getOrThrow(afterOutage).cursorToken, p1.cursor.cursorToken);

        // A second poller can advance the cursor between two failures on this worker.
        const nextPage = p1.cursor.cursorToken!.replace("stale-page", "another-page");
        yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: plugin.manifest.name,
          items: [],
          nextCursorToken: nextPage,
          advanceCursor: true,
          nowMs: ++nowMs,
        });
        yield* failedPoll;
        const afterAdvance = yield* store.getCursor(PROJECT_ALPHA, plugin.manifest.name);
        assert.strictEqual(Option.getOrThrow(afterAdvance).cursorToken, nextPage);
        yield* failedPoll;

        const cursorOpt = yield* store.getCursor(PROJECT_ALPHA, "factory.intake.scoping-4xx");
        assert.isTrue(Option.isSome(cursorOpt));
        const parsedCursor = JSON.parse(Option.getOrThrow(cursorOpt).cursorToken!) as {
          readonly nextUrl: string | null;
          readonly watermarkLastSeen: string | null;
        };
        assert.isNull(parsedCursor.nextUrl);
        assert.strictEqual(parsedCursor.watermarkLastSeen, "2026-12-08T10:00:00.000Z");

        // Subsequent poll now succeeds cleanly!
        const p4 = yield* poller.pollOnce({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.scoping-4xx",
        });
        assert.strictEqual(p4.status, "polled");
      }).pipe(Effect.provide(testLayer));
    },
  );
});
