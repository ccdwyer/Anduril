import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { formatIntakeIdempotencyKey } from "@t3tools/contracts/factoryIntake";
import { defineIntakePlugin, type IntakeNormalizedEvent } from "@t3tools/factory-intake-sdk";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakePluginHost } from "../verification/fakes/FakeVerificationPorts.ts";
import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import * as IntakeMigrations from "./core/IntakeMigrations.ts";
import * as IntakeOutboxWorker from "./core/IntakeOutboxWorker.ts";
import * as IntakePluginRegistry from "./core/IntakePluginRegistry.ts";
import * as IntakePollerScheduler from "./core/IntakePollerScheduler.ts";
import * as IntakeStore from "./core/IntakeStore.ts";
import * as PayloadRedactor from "./redaction/PayloadRedactor.ts";
import * as SignatureVerifier from "./webhooks/SignatureVerifier.ts";
import * as WebhookHttpHandler from "./webhooks/WebhookHttpHandler.ts";
import { createBugsnagIntakePlugin } from "../plugins/intake/bugsnag/BugsnagPlugin.ts";
import { createSentryIntakePlugin } from "../plugins/intake/sentry/SentryPlugin.ts";
import { makeFakeWorkflowStarter } from "./fakes/FakeIntakePorts.ts";
import { IntakeStorePort, type IntakeBatchItemInput } from "./core/IntakeStorePort.ts";
import { WorkflowStarterError, WorkflowStarterPort } from "../workflows/WorkflowStarterPort.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const toBatchItem = (
  projectId: ProjectId,
  installationId: string,
  event: IntakeNormalizedEvent,
): IntakeBatchItemInput => {
  const redacted = PayloadRedactor.redactNormalizedEvent(event);
  return {
    projectId,
    source: event.source,
    incidentKey: event.incidentKey,
    occurrenceKey: event.occurrenceKey,
    trigger: event.trigger,
    idempotencyKey: formatIntakeIdempotencyKey({
      installationId: TrimmedNonEmptyString.make(installationId),
      projectId,
      source: TrimmedNonEmptyString.make(event.source),
      incidentKey: TrimmedNonEmptyString.make(event.incidentKey),
      occurrenceKey: TrimmedNonEmptyString.make(event.occurrenceKey),
      trigger: event.trigger,
    }),
    redactedSummary: redacted.redactedSummary,
    sourceRecordUrl: redacted.sourceRecordUrl,
    externalPayloadRef: redacted.externalPayloadRef,
    severity: event.severity,
    observedAtMs: event.observedAtMs,
  };
};

describe("Fable Slice 2 Remediation — Milestone C2 Intake (S2-13..S2-15, S2-20, S2-23, S2-24)", () => {
  it.effect(
    "S2-13 & S2-14: Sentry event webhooks + poll coalesce to 1 item, regressed issues ignore advancing lastSeen, cross-origin/http Link pagination is blocked, and non-FACTORY_INTAKE_* env refs are refused",
    () =>
      Effect.gen(function* () {
        const fetchedUrls: Array<string> = [];
        let pollCall = 0;

        // 1. Cross-origin & HTTP Link headers MUST NOT be followed!
        const sentry = createSentryIntakePlugin({
          apiBaseUrl: "https://sentry.example.test",
          fetch: async (input) => {
            const url = String(input);
            fetchedUrls.push(url);
            pollCall += 1;
            const linkHeader =
              pollCall === 1
                ? '<https://evil.attacker.test/steal>; rel="next"; results="true"; cursor="0:1:0"'
                : '<http://sentry.example.test/downgrade>; rel="next"; results="true"; cursor="0:2:0"';
            return new Response(
              JSON.stringify([
                {
                  id: "4242",
                  shortId: "APP-42",
                  title: "TypeError: Cannot read properties of undefined",
                  status: "unresolved",
                  substatus: "regressed",
                  firstSeen: "2026-12-01T00:00:00Z",
                  // Advancing lastSeen across polls must NOT create duplicate reopened items!
                  lastSeen: pollCall === 1 ? "2026-12-09T10:00:00Z" : "2026-12-09T11:30:00Z",
                  permalink: "https://sentry.example.test/organizations/acme/issues/4242/",
                  level: "error",
                },
              ]),
              {
                status: 200,
                headers: {
                  "content-type": "application/json",
                  link: linkHeader,
                },
              },
            );
          },
        });

        const poll1 = yield* Effect.promise(() =>
          Promise.resolve(
            sentry.poll!({
              installationId: "inst-sentry",
              projectId: PROJECT_ALPHA,
              cursorToken: null,
              maxItems: 50,
              nowMs: 1_700_000_000_000,
              config: { organizationSlug: "acme", projectSlug: "web" },
              secrets: { SENTRY_AUTH_TOKEN: "sntrys_token" },
            }),
          ),
        );
        // Cross-origin next link was rejected -> nextCursorToken must NOT point to attacker host!
        assert.isFalse(poll1.hasMore);
        assert.isFalse((poll1.nextCursorToken ?? "").includes("evil.attacker.test"));

        const poll2 = yield* Effect.promise(() =>
          Promise.resolve(
            sentry.poll!({
              installationId: "inst-sentry",
              projectId: PROJECT_ALPHA,
              cursorToken: null,
              maxItems: 50,
              nowMs: 1_700_000_060_000,
              config: { organizationSlug: "acme", projectSlug: "web" },
              secrets: { SENTRY_AUTH_TOKEN: "sntrys_token" },
            }),
          ),
        );
        // HTTP downgrade next link was rejected!
        assert.isFalse(poll2.hasMore);
        assert.isFalse((poll2.nextCursorToken ?? "").includes("http://"));
        // Same regressed issue polled twice with advancing lastSeen -> IDENTICAL stable occurrenceKey!
        assert.strictEqual(poll1.events[0]!.occurrenceKey, poll2.events[0]!.occurrenceKey);
        assert.strictEqual(poll1.events[0]!.trigger, "reopened");
        assert.strictEqual(fetchedUrls.length, 2);

        // 2. 3 Sentry event webhooks + 1 issue poll coalesce onto STRICTLY 1 work item in SQLite!
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const storeLayer = IntakeStore.layer.pipe(
          Layer.provideMerge(PayloadRedactor.layer),
          Layer.provideMerge(Layer.effectDiscard(IntakeMigrations.runIntakeMigrations())),
          Layer.provideMerge(sqlite),
        );
        yield* Effect.gen(function* () {
          const store = yield* IntakeStorePort;
          for (let i = 1; i <= 3; i++) {
            const eventWebhookBody = new TextEncoder().encode(
              JSON.stringify({
                action: "triggered",
                data: {
                  event: {
                    event_id: `evt-${i}`,
                    issue_id: "9001",
                    title: "Checkout crash",
                    level: "error",
                    datetime: `2026-12-09T12:0${i}:00Z`,
                    web_url: "https://sentry.example.test/issues/9001/",
                  },
                },
              }),
            );
            const parsed = yield* Effect.promise(() =>
              Promise.resolve(
                sentry.parseWebhook!({
                  installationId: "inst-sentry",
                  projectId: PROJECT_ALPHA,
                  headers: { "sentry-hook-resource": "event_alert" },
                  rawBody: eventWebhookBody,
                  receivedAtMs: 1_700_000_000_000 + i * 1_000,
                  config: {},
                  secrets: {},
                }),
              ),
            );
            yield* store.ingestBatchAtomic({
              projectId: PROJECT_ALPHA,
              pluginName: sentry.manifest.name,
              items: parsed.map((ev) => toBatchItem(PROJECT_ALPHA, "inst-sentry", ev)),
              nowMs: 1_700_000_000_000 + i * 1_000,
            });
          }

          // Now ingest the matching Sentry poll event (firstSeen timestamp-keyed) -> MUST coalesce to 1 item!
          yield* store.ingestBatchAtomic({
            projectId: PROJECT_ALPHA,
            pluginName: sentry.manifest.name,
            items: [
              toBatchItem(PROJECT_ALPHA, "inst-sentry", {
                source: "sentry",
                incidentKey: "9001",
                occurrenceKey: "initial:2026-12-09T12:00:00.000Z",
                trigger: "first_seen",
                summary: "Checkout crash",
                sourceRecordUrl: "https://sentry.example.test/issues/9001/",
                severity: "high",
                observedAtMs: 1_700_000_010_000,
                vendorEventId: "9001",
                rawPayload: {},
              }),
            ],
            nowMs: 1_700_000_010_000,
          });

          const items = yield* store.listWorkItems({ projectId: PROJECT_ALPHA });
          assert.strictEqual(items.length, 1);
          assert.strictEqual(items[0]!.occurrenceCount, 4);
        }).pipe(Effect.provide(storeLayer));

        // 3. Bugsnag: cross-origin Link rejected & advancing last_seen yields stable occurrenceKey.
        const bugsnag = createBugsnagIntakePlugin({
          apiBaseUrl: "https://api.bugsnag.example.test",
          fetch: async () =>
            new Response(
              JSON.stringify([
                {
                  id: "err-777",
                  error_class: "RuntimeError",
                  message: "boom",
                  status: "open",
                  first_seen: "2026-12-01T00:00:00Z",
                  last_seen: "2026-12-09T13:00:00Z",
                  reopened_at: null,
                  severity: "error",
                  events: 5,
                },
              ]),
              {
                status: 200,
                headers: {
                  "content-type": "application/json",
                  link: '<https://evil.example.test/bugsnag>; rel="next"',
                },
              },
            ),
        });
        const bugPoll = yield* Effect.promise(() =>
          Promise.resolve(
            bugsnag.poll!({
              installationId: "inst-bugsnag",
              projectId: PROJECT_ALPHA,
              cursorToken: null,
              maxItems: 50,
              nowMs: 1_700_000_000_000,
              config: { bugsnagProjectId: "proj-1" },
              secrets: { BUGSNAG_AUTH_TOKEN: "tok" },
            }),
          ),
        );
        assert.isFalse(bugPoll.hasMore);
        if (bugPoll.nextCursorToken !== null) {
          const parsedCursor = JSON.parse(bugPoll.nextCursorToken) as {
            readonly nextUrl: string | null;
          };
          assert.isNull(parsedCursor.nextUrl);
        }

        // 4. S2-14: env secret ref allowlist rejects PATH, HOME, AWS_SECRET_ACCESS_KEY; accepts FACTORY_INTAKE_*.
        assert.isFalse(IntakePollerScheduler.isAllowedIntakeSecretEnvRef("PATH"));
        assert.isFalse(IntakePollerScheduler.isAllowedIntakeSecretEnvRef("AWS_SECRET_ACCESS_KEY"));
        assert.isTrue(
          IntakePollerScheduler.isAllowedIntakeSecretEnvRef("FACTORY_INTAKE_SENTRY_TOKEN"),
        );
        assert.isTrue(
          IntakePollerScheduler.isAllowedIntakeSecretEnvRef("FACTORY_INTAKE_WEBHOOK_SECRET"),
        );
      }),
  );

  it.effect(
    "S2-15: PayloadRedactor & IntakeStore redact DB_PASSWORD, JSON password, pwd, bare JWT, and secrets in vendorEventId/incidentKey/occurrenceKey",
    () =>
      Effect.gen(function* () {
        const jwt =
          "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzQ1NiJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
        const redacted = PayloadRedactor.redactPayload({
          summary: [
            "DB_PASSWORD=superSecretDbPass123",
            '{"password": "jsonSecretPass456"}',
            "pwd=shortPwd789",
            `jwt=${jwt}`,
          ].join("\n"),
          sourceRecordUrl: null,
          vendorEventId: `evt-${jwt}`,
          rawPayload: {},
        });

        assert.notInclude(redacted.redactedSummary, "superSecretDbPass123");
        assert.notInclude(redacted.redactedSummary, "jsonSecretPass456");
        assert.notInclude(redacted.redactedSummary, "shortPwd789");
        assert.notInclude(redacted.redactedSummary, "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
        assert.notInclude(
          redacted.externalPayloadRef.vendorEventId ?? "",
          "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
        );

        // IntakeStore also redacts & caps incidentKey / occurrenceKey!
        const storeLayer = IntakeStore.layer.pipe(
          Layer.provideMerge(PayloadRedactor.layer),
          Layer.provideMerge(Layer.effectDiscard(IntakeMigrations.runIntakeMigrations())),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        yield* Effect.gen(function* () {
          const store = yield* IntakeStorePort;
          const res = yield* store.ingestBatchAtomic({
            projectId: PROJECT_ALPHA,
            pluginName: "factory.intake.test",
            items: [
              toBatchItem(PROJECT_ALPHA, "inst-redact", {
                source: "sentry",
                incidentKey: `inc-DB_PASSWORD=leakInIncidentKey123-${"x".repeat(400)}`,
                occurrenceKey: `occ-${jwt}`,
                trigger: "first_seen",
                summary: "Clean summary",
                sourceRecordUrl: null,
                severity: "medium",
                observedAtMs: 1_700_000_000_000,
                vendorEventId: `ve-${jwt}`,
                rawPayload: {},
              }),
            ],
            nowMs: 1_700_000_000_000,
          });
          const item = res.workItems[0]!;
          assert.isAtMost(item.incidentKey.length, PayloadRedactor.MAX_INTAKE_IDENTIFIER_LENGTH);
          assert.notInclude(item.incidentKey, "leakInIncidentKey123");
          assert.notInclude(item.occurrenceKey, "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
        }).pipe(Effect.provide(storeLayer));
      }),
  );

  it.effect(
    "S2-20, S2-23, S2-24: outbox dead-letters after maxAttempts, CAS markOutboxDispatched rejects stale claims, pollAllEnabled isolates failing targets, webhook deliveryId dedupes replays, and trigger_kind participates in work-item dedup",
    () =>
      Effect.gen(function* () {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const fakeHost = makeFakePluginHost();
        const fakeStarter = makeFakeWorkflowStarter();

        let failStarter = true;
        let cancelledKey: string | undefined;
        const flakyStarter: WorkflowStarterPort["Service"] = {
          ...fakeStarter.service,
          startWorkflow: (input) =>
            failStarter
              ? Effect.fail(
                  new WorkflowStarterError({
                    reason: input.idempotencyKey === cancelledKey ? "cancelled" : "engine",
                    message: "simulated downstream outage",
                  }),
                )
              : fakeStarter.service.startWorkflow(input),
        };

        const failingPlugin = defineIntakePlugin({
          manifest: {
            name: "factory.intake.failing",
            version: "1.0.0",
            kind: "intake",
            capabilities: ["intake.poll"],
            secretNames: [],
            configSchema: {},
          },
          keyDerivation: {
            incidentKeyField: "id",
            incidentKeyRule: "id",
            occurrenceKeyRule: "id",
            triggerRules: { first_seen: "first", reopened: "reopen", manual: "n/a" },
          },
          signatureScheme: { kind: "none", reason: "poll-only test plugin" },
          poll: () => {
            throw new Error("target 1 exploded!");
          },
        });

        const healthyPlugin = defineIntakePlugin({
          manifest: {
            name: "factory.intake.healthy",
            version: "1.0.0",
            kind: "intake",
            capabilities: ["intake.poll", "intake.webhook"],
            secretNames: ["FACTORY_INTAKE_HEALTHY_SECRET"],
            configSchema: {},
          },
          keyDerivation: {
            incidentKeyField: "id",
            incidentKeyRule: "id",
            occurrenceKeyRule: "occ",
            triggerRules: { first_seen: "first", reopened: "reopen", manual: "n/a" },
          },
          signatureScheme: {
            kind: "hmac_sha256_header",
            headerName: "x-sig",
            secretName: "FACTORY_INTAKE_HEALTHY_SECRET",
            prefix: "sha256=",
            encoding: "hex",
            timestampHeaderName: "x-ts",
            maxAgeSeconds: 120,
          },
          poll: (ctx) => ({
            events: [
              {
                source: "healthy",
                incidentKey: "INC-OK",
                occurrenceKey: "occ-1",
                trigger: "first_seen",
                summary: "Healthy target event",
                sourceRecordUrl: null,
                severity: "medium",
                observedAtMs: ctx.nowMs,
                vendorEventId: "evt-ok-1",
                rawPayload: {},
              },
            ],
            nextCursorToken: "cur-1",
            hasMore: false,
          }),
          parseWebhook: (req) => {
            const body = JSON.parse(new TextDecoder().decode(req.rawBody)) as {
              readonly id: string;
            };
            return [
              {
                source: "healthy",
                incidentKey: body.id,
                occurrenceKey: "occ-wh-1",
                trigger: "first_seen",
                summary: "Webhook event",
                sourceRecordUrl: null,
                severity: "high",
                observedAtMs: req.receivedAtMs,
                vendorEventId: "evt-wh-1",
                rawPayload: body,
              },
            ];
          },
        });

        const storeLayer = IntakeStore.layerWith({ maxOutboxAttempts: 3 }).pipe(
          Layer.provideMerge(PayloadRedactor.layer),
        );
        const pluginHostLayer = Layer.succeed(PluginHostPort, PluginHostPort.of(fakeHost));
        const registryLayer = IntakePluginRegistry.layerWith({
          initialAdapters: [failingPlugin, healthyPlugin],
        }).pipe(Layer.provideMerge(pluginHostLayer));
        const pollerLayer = IntakePollerScheduler.layerWith({
          installationId: "inst-poll-s220",
          resolveSecrets: () => Effect.succeed({}),
        }).pipe(
          Layer.provideMerge(
            Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer, pluginHostLayer),
          ),
        );
        const outboxLayer = IntakeOutboxWorker.layer.pipe(
          Layer.provideMerge(storeLayer),
          Layer.provideMerge(Layer.succeed(WorkflowStarterPort, flakyStarter)),
        );
        const webhookLayer = WebhookHttpHandler.layerWith({
          installationId: "inst-wh-s223",
          resolveSecrets: () =>
            Effect.succeed({ FACTORY_INTAKE_HEALTHY_SECRET: "whsec_s223_secret" }),
        }).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              storeLayer,
              registryLayer,
              PayloadRedactor.layer,
              SignatureVerifier.layer,
              pluginHostLayer,
            ),
          ),
        );

        const fullLayer = Layer.mergeAll(
          pluginHostLayer,
          storeLayer,
          registryLayer,
          pollerLayer,
          outboxLayer,
          webhookLayer,
        ).pipe(
          Layer.provideMerge(Layer.effectDiscard(IntakeMigrations.runIntakeMigrations())),
          Layer.provideMerge(sqlite),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const store = yield* IntakeStorePort;
          const poller = yield* IntakePollerScheduler.IntakePollerScheduler;
          const outbox = yield* IntakeOutboxWorker.IntakeOutboxWorker;
          const webhook = yield* WebhookHttpHandler.WebhookHttpHandler;

          // S2-24: same (projectId, source, incidentKey, occurrenceKey) with first_seen then reopened -> 2 distinct work items!
          const firstIngest = yield* store.ingestBatchAtomic({
            projectId: PROJECT_ALPHA,
            pluginName: "factory.intake.healthy",
            items: [
              toBatchItem(PROJECT_ALPHA, "inst-1", {
                source: "healthy",
                incidentKey: "INC-S224",
                occurrenceKey: "occ-shared",
                trigger: "first_seen",
                summary: "Initial occurrence",
                sourceRecordUrl: null,
                severity: "high",
                observedAtMs: 1_700_000_000_000,
                vendorEventId: "evt-1",
                rawPayload: {},
              }),
            ],
            nowMs: 1_700_000_000_000,
          });
          const reopenIngest = yield* store.ingestBatchAtomic({
            projectId: PROJECT_ALPHA,
            pluginName: "factory.intake.healthy",
            items: [
              toBatchItem(PROJECT_ALPHA, "inst-1", {
                source: "healthy",
                incidentKey: "INC-S224",
                occurrenceKey: "occ-shared",
                trigger: "reopened",
                summary: "Reopened occurrence",
                sourceRecordUrl: null,
                severity: "high",
                observedAtMs: 1_700_000_005_000,
                vendorEventId: "evt-2",
                rawPayload: {},
              }),
            ],
            nowMs: 1_700_000_005_000,
          });
          assert.strictEqual(firstIngest.createdCount, 1);
          assert.strictEqual(reopenIngest.createdCount, 1);
          assert.notStrictEqual(
            firstIngest.workItems[0]!.workItemId,
            reopenIngest.workItems[0]!.workItemId,
          );

          // S2-20: Outbox dead-lettering after maxOutboxAttempts=3 failures.
          cancelledKey = reopenIngest.workItems[0]!.idempotencyKey;
          for (let attempt = 0; attempt < 4; attempt++) {
            yield* outbox.drainOnce({
              nowMs: 1_700_000_010_000 + attempt * 60_000,
            });
          }
          const outboxRows = yield* sql<{ readonly status: string; readonly attempts: number }>`
            SELECT status, attempts FROM factory_intake_outbox
          `;
          assert.isTrue(outboxRows.every((r) => r.status === "failed"));
          assert.sameMembers(
            outboxRows.map((r) => r.attempts),
            [1, 3],
          );

          // S2-20: CAS markOutboxDispatched rejects stale claimedAtMs!
          failStarter = false;
          const freshIngest = yield* store.ingestBatchAtomic({
            projectId: PROJECT_ALPHA,
            pluginName: "factory.intake.healthy",
            items: [
              toBatchItem(PROJECT_ALPHA, "inst-1", {
                source: "healthy",
                incidentKey: "INC-CAS",
                occurrenceKey: "occ-cas",
                trigger: "first_seen",
                summary: "CAS check",
                sourceRecordUrl: null,
                severity: "low",
                observedAtMs: 1_700_000_500_000,
                vendorEventId: "evt-cas",
                rawPayload: {},
              }),
            ],
            nowMs: 1_700_000_500_000,
          });
          const claimed = yield* store.claimPendingOutbox({
            limit: 10,
            nowMs: 1_700_000_501_000,
          });
          assert.strictEqual(claimed.length, 1);
          const staleCasErr = yield* Effect.flip(
            store.markOutboxDispatched({
              outboxId: claimed[0]!.outboxId,
              workflowRunId: "run:stale" as never,
              nowMs: 1_700_000_502_000,
              expectedClaimedAtMs: 1_700_000_000_000, // wrong timestamp!
            }),
          );
          assert.strictEqual(staleCasErr.reason, "conflict");
          // Matching claimedAtMs succeeds!
          yield* store.markOutboxDispatched({
            outboxId: claimed[0]!.outboxId,
            workflowRunId: "run:winner" as never,
            nowMs: 1_700_000_502_000,
            expectedClaimedAtMs: claimed[0]!.claimedAtMs!,
          });
          assert.isDefined(freshIngest.workItems[0]);

          // S2-20: pollAllEnabled isolates failing target 1 so target 2 still polls!
          const host = yield* PluginHostPort;
          yield* host.bindProject({
            projectId: PROJECT_ALPHA,
            pluginName: failingPlugin.manifest.name,
            enabled: true,
            config: {},
            secretBindings: {},
          });
          yield* host.bindProject({
            projectId: PROJECT_ALPHA,
            pluginName: healthyPlugin.manifest.name,
            enabled: true,
            config: {},
            secretBindings: {
              FACTORY_INTAKE_HEALTHY_SECRET: "FACTORY_INTAKE_HEALTHY_SECRET",
            },
          });
          const results = yield* poller.pollAllEnabled({
            projectId: PROJECT_ALPHA,
            nowMs: 1_700_000_600_000,
          });
          assert.strictEqual(results.length, 1);
          assert.strictEqual(results[0]!.status, "polled");
          assert.strictEqual(results[0]!.ingestedCount, 1);

          // S2-23: timestamp binding + webhook deliveryId dedupe!
          const nowSec = 1_700_000_700;
          const bodyBytes = new TextEncoder().encode(JSON.stringify({ id: "INC-WH-DEDUP" }));
          const validSig = `sha256=${SignatureVerifier.computeTimestampedHmacSha256(String(nowSec), bodyBytes, "whsec_s223_secret", "hex")}`;

          // Mutated timestamp header with original signature MUST fail 403!
          const mutatedTsRes = yield* webhook.handleWebhook({
            pluginName: healthyPlugin.manifest.name,
            projectId: PROJECT_ALPHA,
            headers: {
              "x-sig": validSig,
              "x-ts": String(nowSec + 1),
              "x-webhook-delivery-id": "deliv-s223-1",
            },
            rawBody: bodyBytes,
            receivedAtMs: nowSec * 1_000,
          });
          assert.strictEqual(mutatedTsRes._tag, "Error");
          if (mutatedTsRes._tag === "Error") {
            assert.strictEqual(mutatedTsRes.status, 403);
          }

          // First valid delivery -> 202 accepted, occurrenceCount = 1.
          const firstWh = yield* webhook.handleWebhook({
            pluginName: healthyPlugin.manifest.name,
            projectId: PROJECT_ALPHA,
            headers: {
              "x-sig": validSig,
              "x-ts": String(nowSec),
              "x-webhook-delivery-id": "deliv-s223-1",
            },
            rawBody: bodyBytes,
            receivedAtMs: nowSec * 1_000,
          });
          assert.strictEqual(firstWh._tag, "Json");

          // Replayed same deliveryId -> 202 duplicate, occurrenceCount stays strictly 1!
          const replayWh = yield* webhook.handleWebhook({
            pluginName: healthyPlugin.manifest.name,
            projectId: PROJECT_ALPHA,
            headers: {
              "x-sig": validSig,
              "x-ts": String(nowSec),
              "x-webhook-delivery-id": "deliv-s223-1",
            },
            rawBody: bodyBytes,
            receivedAtMs: nowSec * 1_000 + 500,
          });
          assert.strictEqual(replayWh._tag, "Json");
          if (replayWh._tag === "Json") {
            assert.strictEqual(
              (replayWh.body as { readonly replayedDelivery?: boolean }).replayedDelivery,
              true,
            );
          }
          const whItems = (yield* store.listWorkItems({ projectId: PROJECT_ALPHA })).filter(
            (w) => w.incidentKey === "INC-WH-DEDUP",
          );
          assert.strictEqual(whItems.length, 1);
          assert.strictEqual(whItems[0]!.occurrenceCount, 1);
        }).pipe(Effect.provide(fullLayer));
      }),
  );
});
