import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakePluginHost } from "../../verification/fakes/FakeVerificationPorts.ts";
import { PluginHostPort } from "../../plugins/host/PluginHostPort.ts";
import * as ProjectRoleStore from "../../roles/ProjectRoleStore.ts";
import { layerVerifiedDeliveryObservers } from "../IntakeRuntime.ts";
import { IntakeStorePort } from "../core/IntakeStorePort.ts";
import {
  ErrorWatchRecorder,
  layer as errorWatchLayer,
} from "../../errorwatch/ErrorWatchRecorder.ts";
import { runFactoryMigrations } from "../../FactoryMigrations.ts";
import {
  SENTRY_FIXTURE_CLIENT_SECRET,
  signSentryWebhookFixture,
} from "../../plugins/intake/sentry/fixtures/sentryFixtures.ts";
import {
  SENTRY_PLUGIN_NAME,
  SentryIntakePlugin,
} from "../../plugins/intake/sentry/SentryPlugin.ts";
import { runIntakeMigrations } from "../core/IntakeMigrations.ts";
import * as IntakePluginRegistry from "../core/IntakePluginRegistry.ts";
import * as IntakeStore from "../core/IntakeStore.ts";
import * as PayloadRedactor from "../redaction/PayloadRedactor.ts";
import * as SignatureVerifier from "./SignatureVerifier.ts";
import {
  VerifiedDeliveryObservers,
  type VerifiedDeliveryObserver,
} from "./VerifiedDeliveryObservers.ts";
import { WebhookHttpHandler, layerWith } from "./WebhookHttpHandler.ts";

const PROJECT = ProjectId.make("project-error-watch");
const NOW = 1_765_357_200_000;

const sentryEvent = {
  action: "triggered",
  data: {
    event: {
      event_id: "evt-handler-1",
      issue_id: "9001001",
      title: "TypeError: Cannot read properties of undefined (reading 'total')",
      level: "error",
      datetime: "2026-12-10T09:00:00.000Z",
      release: "web@4f2c9a1",
      web_url: "https://sentry.io/organizations/acme-demo/issues/9001001/events/evt-handler-1/",
    },
  },
};

const testLayer = (extra: ReadonlyArray<VerifiedDeliveryObserver> = []) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const store = IntakeStore.layerWith({ now: () => NOW }).pipe(Layer.provide(sqlite));
  const registry = IntakePluginRegistry.layerWith({ initialAdapters: [SentryIntakePlugin] });
  const errorWatch = errorWatchLayer.pipe(Layer.provide(sqlite));
  const observers = Layer.effect(
    VerifiedDeliveryObservers,
    Effect.gen(function* () {
      const recorder = yield* ErrorWatchRecorder;
      return VerifiedDeliveryObservers.of({
        observers: [
          { name: "error-watch", observe: (d) => Effect.asVoid(recorder.observeDelivery(d)) },
          ...extra,
        ],
      });
    }),
  ).pipe(Layer.provide(errorWatch));
  const handler = layerWith({
    installationId: "inst-error-watch",
    resolveSecrets: () => Effect.succeed({ SENTRY_CLIENT_SECRET: SENTRY_FIXTURE_CLIENT_SECRET }),
  }).pipe(
    Layer.provide(
      Layer.mergeAll(store, registry, PayloadRedactor.layer, SignatureVerifier.layer, observers),
    ),
  );
  return Layer.mergeAll(sqlite, store, handler);
};

const post = (rawBody: Uint8Array, signature: string) =>
  Effect.gen(function* () {
    const handler = yield* WebhookHttpHandler;
    return yield* handler.handleWebhook({
      pluginName: SENTRY_PLUGIN_NAME,
      projectId: PROJECT,
      headers: { "sentry-hook-signature": signature },
      rawBody,
      receivedAtMs: NOW,
    });
  });

const state = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* IntakeStorePort;
  const [events] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM factory_error_watch_events`;
  return {
    workItems: (yield* store.listWorkItems({ projectId: PROJECT })).length,
    errorEvents: events?.n ?? -1,
  };
});

describe("WebhookHttpHandler delivery observers", () => {
  it.effect("(1) a verified delivery is observed once, and a replay is not observed twice", () =>
    Effect.gen(function* () {
      yield* runIntakeMigrations();
      yield* runFactoryMigrations();
      const { rawBody, signatureHeader } = signSentryWebhookFixture(
        sentryEvent,
        SENTRY_FIXTURE_CLIENT_SECRET,
      );
      const first = yield* post(rawBody, signatureHeader);
      assert.strictEqual(first._tag === "Json" ? first.status : first.status, 202);
      yield* post(rawBody, signatureHeader);
      assert.deepStrictEqual(yield* state, { workItems: 1, errorEvents: 1 });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "(2) an observer fault answers 503 and stores nothing; the redelivery stores exactly one of each",
    () =>
      Effect.gen(function* () {
        yield* runIntakeMigrations();
        yield* runFactoryMigrations();
        const sql = yield* SqlClient.SqlClient;
        const { rawBody, signatureHeader } = signSentryWebhookFixture(
          sentryEvent,
          SENTRY_FIXTURE_CLIENT_SECRET,
        );
        yield* sql`CREATE TEMP TRIGGER fault BEFORE INSERT ON factory_error_watch_events
          BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
        const refused = yield* post(rawBody, signatureHeader);
        assert.deepStrictEqual(
          refused._tag === "Error" ? [refused.status, refused.code] : [refused.status, "json"],
          [503, "observer_unavailable"],
        );
        assert.deepStrictEqual(yield* state, { workItems: 0, errorEvents: 0 });

        yield* sql`DROP TRIGGER fault`;
        const redelivered = yield* post(rawBody, signatureHeader);
        assert.strictEqual(redelivered.status, 202);
        yield* post(rawBody, signatureHeader);
        assert.deepStrictEqual(yield* state, { workItems: 1, errorEvents: 1 });
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect("(3) a bad signature is refused before any observer runs", () =>
    Effect.gen(function* () {
      yield* runIntakeMigrations();
      yield* runFactoryMigrations();
      const { rawBody } = signSentryWebhookFixture(sentryEvent, SENTRY_FIXTURE_CLIENT_SECRET);
      const forged = signSentryWebhookFixture(sentryEvent, "not-the-secret").signatureHeader;
      const result = yield* post(rawBody, forged);
      assert.strictEqual(result.status, 403);
      assert.deepStrictEqual(yield* state, { workItems: 0, errorEvents: 0 });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("(4) a hung observer is cut off: the delivery is refused, not held open", () =>
    Effect.gen(function* () {
      yield* runIntakeMigrations();
      yield* runFactoryMigrations();
      const { rawBody, signatureHeader } = signSentryWebhookFixture(
        sentryEvent,
        SENTRY_FIXTURE_CLIENT_SECRET,
      );
      const pending = yield* post(rawBody, signatureHeader).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const refused = yield* Fiber.join(pending);
      assert.deepStrictEqual(
        refused._tag === "Error" ? [refused.status, refused.code] : [refused.status, "json"],
        [503, "observer_unavailable"],
      );
      assert.strictEqual((yield* state).workItems, 0);
    }).pipe(Effect.provide(testLayer([{ name: "hung", observe: () => Effect.never }]))),
  );

  it.effect("(5) an observer defect refuses the delivery instead of failing the request", () =>
    Effect.gen(function* () {
      yield* runIntakeMigrations();
      yield* runFactoryMigrations();
      const { rawBody, signatureHeader } = signSentryWebhookFixture(
        sentryEvent,
        SENTRY_FIXTURE_CLIENT_SECRET,
      );
      const refused = yield* post(rawBody, signatureHeader);
      assert.deepStrictEqual(
        refused._tag === "Error" ? [refused.status, refused.code] : [refused.status, "json"],
        [503, "observer_unavailable"],
      );
      assert.strictEqual((yield* state).workItems, 0);
    }).pipe(Effect.provide(testLayer([{ name: "broken", observe: () => Effect.die("boom") }]))),
  );

  it.effect("(6) production wiring stores a delivery as before when no project opted in", () =>
    Effect.gen(function* () {
      yield* runIntakeMigrations();
      yield* runFactoryMigrations();
      const host = yield* PluginHostPort;
      yield* host.bindProject({
        projectId: PROJECT,
        pluginName: SENTRY_PLUGIN_NAME,
        enabled: true,
        config: {},
      });
      const { rawBody, signatureHeader } = signSentryWebhookFixture(
        sentryEvent,
        SENTRY_FIXTURE_CLIENT_SECRET,
      );
      const stored = yield* post(rawBody, signatureHeader);
      const store = yield* IntakeStorePort;
      const [item] = yield* store.listWorkItems({ projectId: PROJECT });
      assert.deepStrictEqual(stored, {
        _tag: "Json",
        status: 202,
        body: {
          accepted: true,
          createdCount: 1,
          deduplicatedCount: 0,
          workItemIds: [item!.workItemId],
        },
      });
      assert.deepStrictEqual(yield* state, { workItems: 1, errorEvents: 0 });
    }).pipe(
      Effect.provide(
        Layer.unwrap(
          Effect.sync(() => {
            const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
            const host = Layer.succeed(
              PluginHostPort,
              PluginHostPort.of(makeFakePluginHost({ now: () => NOW })),
            );
            const store = IntakeStore.layerWith({ now: () => NOW }).pipe(Layer.provide(sqlite));
            const registry = IntakePluginRegistry.layerWith({
              initialAdapters: [SentryIntakePlugin],
            }).pipe(Layer.provide(host));
            const handler = layerWith({
              installationId: "inst-error-watch",
              resolveSecrets: () =>
                Effect.succeed({ SENTRY_CLIENT_SECRET: SENTRY_FIXTURE_CLIENT_SECRET }),
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  store,
                  registry,
                  host,
                  PayloadRedactor.layer,
                  SignatureVerifier.layer,
                  layerVerifiedDeliveryObservers.pipe(
                    Layer.provide(
                      Layer.mergeAll(
                        sqlite,
                        host,
                        ProjectRoleStore.layer.pipe(Layer.provide(sqlite)),
                      ),
                    ),
                  ),
                ),
              ),
            );
            return Layer.mergeAll(sqlite, host, store, handler);
          }),
        ),
      ),
    ),
  );
});
