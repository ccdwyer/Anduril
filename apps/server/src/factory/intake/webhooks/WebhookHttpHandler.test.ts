import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import { defineIntakePlugin } from "@t3tools/factory-intake-sdk";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerHttp from "../../../http.ts";
import { makeFakePluginHost } from "../../b2/fakes/FakeB2Ports.ts";
import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import { IntakeStorePort } from "../../c2/ports/IntakeStorePort.ts";
import { runIntakeMigrations } from "../core/IntakeMigrations.ts";
import * as IntakePluginRegistry from "../core/IntakePluginRegistry.ts";
import * as IntakePollerScheduler from "../core/IntakePollerScheduler.ts";
import * as IntakeStore from "../core/IntakeStore.ts";
import * as PayloadRedactor from "../redaction/PayloadRedactor.ts";
import * as SignatureVerifier from "./SignatureVerifier.ts";
import { WebhookHttpHandler, gatewayLayer, layer, layerWith } from "./WebhookHttpHandler.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const WEBHOOK_SECRET = "whsec_live_c2_convergence";

describe("C2-6 WebhookHttpHandler & Poll/Webhook Convergence", () => {
  it.effect(
    "rejects unsigned/stale/bad signatures with 401/403 before JSON parsing or DB writes, redacts payloads, and converges webhook + poll onto strictly 1 FactoryWorkItem",
    () => {
      const nowMs = 1_700_000_000_000;
      let parseCalls = 0;

      const plugin = defineIntakePlugin({
        manifest: {
          name: "factory.intake.converge",
          version: "1.0.0",
          kind: "intake",
          capabilities: ["intake.poll", "intake.webhook"],
          secretNames: ["CONVERGE_WEBHOOK_SECRET"],
          configSchema: {},
        },
        keyDerivation: {
          incidentKeyField: "errorId",
          incidentKeyRule: "Vendor errorId",
          occurrenceKeyRule: "initial:<firstSeen>",
          triggerRules: {
            first_seen: "First seen",
            reopened: "Reopened",
            manual: "N/A",
          },
        },
        signatureScheme: {
          kind: "hmac_sha256_header",
          headerName: "x-converge-signature",
          secretName: "CONVERGE_WEBHOOK_SECRET",
          prefix: "sha256=",
          encoding: "hex",
          timestampHeaderName: "x-converge-timestamp",
          maxAgeSeconds: 120,
        },
        poll: (ctx) => ({
          events: [
            {
              source: "converge",
              incidentKey: "ERR-500",
              occurrenceKey: "initial:2026-12-08T00:00:00Z",
              trigger: "first_seen",
              summary: "Checkout crash for bob@example.com from 198.51.100.7",
              sourceRecordUrl: "https://vendor.example/errors/ERR-500?token=poll_secret",
              severity: "critical",
              observedAtMs: ctx.nowMs,
              vendorEventId: "evt-poll-500",
              rawPayload: { errorId: "ERR-500", cookie: "sid=secret_poll" },
            },
          ],
          nextCursorToken: "cur-converge-1",
          hasMore: false,
        }),
        parseWebhook: (req) => {
          parseCalls += 1;
          const parsed = JSON.parse(new TextDecoder().decode(req.rawBody)) as {
            readonly errorId: string;
            readonly occurrenceKey: string;
            readonly summary: string;
          };
          return [
            {
              source: "converge",
              incidentKey: parsed.errorId,
              occurrenceKey: parsed.occurrenceKey,
              trigger: "first_seen",
              summary: parsed.summary,
              sourceRecordUrl: `https://vendor.example/errors/${parsed.errorId}?api_key=wh_leak`,
              severity: "critical",
              observedAtMs: req.receivedAtMs,
              vendorEventId: "evt-wh-500",
              rawPayload: {
                ...parsed,
                headers: { Authorization: "Bearer secret_wh_token_1234567890" },
              },
            },
          ];
        },
      });

      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const pluginHost = makeFakePluginHost({ now: () => nowMs });
      const pluginHostLayer = Layer.succeed(PluginHostPort, PluginHostPort.of(pluginHost));
      const storeLayer = IntakeStore.layerWith({ now: () => nowMs }).pipe(Layer.provide(sqlite));
      const registryLayer = IntakePluginRegistry.layerWith({ initialAdapters: [plugin] }).pipe(
        Layer.provide(pluginHostLayer),
      );
      const resolveSecrets = () => Effect.succeed({ CONVERGE_WEBHOOK_SECRET: WEBHOOK_SECRET });
      const pollerLayer = IntakePollerScheduler.layerWith({
        installationId: "inst-conv",
        now: () => nowMs,
        resolveSecrets,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer, pluginHostLayer),
        ),
      );
      const webhookHandlerLayer = layerWith({
        installationId: "inst-conv",
        resolveSecrets,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            registryLayer,
            storeLayer,
            PayloadRedactor.layer,
            SignatureVerifier.layer,
            pluginHostLayer,
          ),
        ),
      );
      const webhookGatewayLayer = gatewayLayer.pipe(Layer.provide(webhookHandlerLayer));
      const testLayer = Layer.mergeAll(
        sqlite,
        pluginHostLayer,
        storeLayer,
        registryLayer,
        PayloadRedactor.layer,
        SignatureVerifier.layer,
        pollerLayer,
        webhookHandlerLayer,
        webhookGatewayLayer,
      );

      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const sql = yield* SqlClient.SqlClient;
        const host = yield* PluginHostPort;
        const store = yield* IntakeStorePort;
        const poller = yield* IntakePollerScheduler.IntakePollerScheduler;
        const webhookHandler = yield* WebhookHttpHandler;

        yield* host.bindProject({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.converge",
          enabled: true,
          config: {},
          secretBindings: { CONVERGE_WEBHOOK_SECRET: "ALPHA_CONVERGE_WEBHOOK_SECRET" },
        });

        yield* TestClock.setTime(nowMs);
        const testClock = yield* Clock.clockWith(Effect.succeed);
        const webHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryC2WebhookRoutes.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(Clock.Clock, testClock),
                gatewayLayer.pipe(Layer.provide(Layer.succeed(WebhookHttpHandler, webhookHandler))),
              ),
            ),
          ),
          { disableLogger: true },
        );

        try {
          const url = `http://localhost/api/factory/intake/webhooks/factory.intake.converge/${PROJECT_ALPHA}`;

          // 1. Missing signature header -> 401 BEFORE JSON parsing or DB writes!
          const missingRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(url, {
                method: "POST",
                body: "<<<not-json>>>",
              }),
            ),
          );
          assert.strictEqual(missingRes.status, 401);
          assert.strictEqual(parseCalls, 0);

          // 2. Stale timestamp -> 403 BEFORE JSON parsing or DB writes!
          const staleBody = new TextEncoder().encode("<<<not-json-either>>>");
          const staleSig = `sha256=${SignatureVerifier.computeHmacSha256(staleBody, WEBHOOK_SECRET, "hex")}`;
          const staleRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(url, {
                method: "POST",
                headers: {
                  "x-converge-signature": staleSig,
                  "x-converge-timestamp": String(Math.floor(nowMs / 1_000) - 600),
                },
                body: staleBody,
              }),
            ),
          );
          assert.strictEqual(staleRes.status, 403);
          assert.strictEqual(parseCalls, 0);

          // 3. Bad signature -> 403 BEFORE JSON parsing or DB writes!
          const badSigRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(url, {
                method: "POST",
                headers: {
                  "x-converge-signature": "sha256=deadbeef",
                  "x-converge-timestamp": String(Math.floor(nowMs / 1_000)),
                },
                body: "<<<still-not-json>>>",
              }),
            ),
          );
          assert.strictEqual(badSigRes.status, 403);
          assert.strictEqual(parseCalls, 0);

          // Verify ZERO DB rows written across all tables after all 3 rejected requests.
          const itemCountBefore = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM factory_work_items
          `;
          const receiptCountBefore = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM factory_intake_webhook_receipts
          `;
          assert.strictEqual(itemCountBefore[0]!.count, 0);
          assert.strictEqual(receiptCountBefore[0]!.count, 0);

          // 4. Valid signed webhook -> 202, redacts PII/secrets, creates 1 work item + 1 outbox + 1 receipt.
          const validPayloadBytes = new TextEncoder().encode(
            JSON.stringify({
              errorId: "ERR-500",
              occurrenceKey: "initial:2026-12-08T00:00:00Z",
              summary:
                "Checkout crash for alice@example.com with ghp_1234567890abcdefghij1234567890abcd",
            }),
          );
          const validTimestamp = String(Math.floor(nowMs / 1_000));
          const validSig = `sha256=${SignatureVerifier.computeTimestampedHmacSha256(validTimestamp, validPayloadBytes, WEBHOOK_SECRET, "hex")}`;
          const acceptedRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(url, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-converge-signature": validSig,
                  "x-converge-timestamp": validTimestamp,
                  "x-webhook-delivery-id": "deliv-500",
                },
                body: validPayloadBytes,
              }),
            ),
          );
          assert.strictEqual(acceptedRes.status, 202);
          assert.strictEqual(parseCalls, 1);

          // 5. Subsequent poll for the same incident converges on STRICTLY 1 FactoryWorkItem & 1 outbox row!
          const pollResult = yield* poller.pollOnce({
            projectId: PROJECT_ALPHA,
            pluginName: "factory.intake.converge",
            nowMs: nowMs + 5_000,
          });
          assert.strictEqual(pollResult.status, "polled");
          assert.strictEqual(pollResult.ingestedCount, 0);
          assert.strictEqual(pollResult.deduplicatedCount, 1);

          const items = yield* store.listWorkItems({ projectId: PROJECT_ALPHA });
          assert.strictEqual(items.length, 1);
          assert.strictEqual(items[0]!.occurrenceCount, 2);
          assert.isFalse(items[0]!.redactedSummary.includes("alice@example.com"));
          assert.isFalse(
            items[0]!.redactedSummary.includes("ghp_1234567890abcdefghij1234567890abcd"),
          );
          assert.isFalse(items[0]!.sourceRecordUrl!.includes("wh_leak"));

          const outboxCount = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM factory_intake_outbox
          `;
          const receiptCount = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM factory_intake_webhook_receipts
          `;
          assert.strictEqual(outboxCount[0]!.count, 1);
          assert.strictEqual(receiptCount[0]!.count, 1);
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect("returns 404 for unknown plugins using default layer", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const storeLayer = IntakeStore.layer.pipe(Layer.provide(sqlite));
    const registryLayer = IntakePluginRegistry.layer;
    const handlerLayer = layer.pipe(
      Layer.provide(
        Layer.mergeAll(registryLayer, storeLayer, PayloadRedactor.layer, SignatureVerifier.layer),
      ),
    );
    const testLayer = Layer.mergeAll(
      sqlite,
      storeLayer,
      registryLayer,
      PayloadRedactor.layer,
      SignatureVerifier.layer,
      handlerLayer,
    );

    return Effect.gen(function* () {
      yield* runIntakeMigrations();
      const handler = yield* WebhookHttpHandler;
      const result = yield* handler.handleWebhook({
        pluginName: "factory.intake.missing",
        projectId: PROJECT_ALPHA,
        headers: {},
        rawBody: new Uint8Array(),
        receivedAtMs: 1_700_000_000_000,
      });
      assert.strictEqual(result._tag, "Error");
      if (result._tag === "Error") {
        assert.strictEqual(result.status, 404);
        assert.strictEqual(result.code, "plugin_not_found");
      }
    }).pipe(Effect.provide(testLayer));
  });
});
