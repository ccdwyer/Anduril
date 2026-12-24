import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeFakePluginHost } from "../verification/fakes/FakeVerificationPorts.ts";
import { PluginHostError, PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import { IntakeStorePort } from "../intake/core/IntakeStorePort.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { runIntakeMigrations } from "../intake/core/IntakeMigrations.ts";
import * as IntakePluginRegistry from "../intake/core/IntakePluginRegistry.ts";
import * as IntakeStore from "../intake/core/IntakeStore.ts";
import * as PayloadRedactor from "../intake/redaction/PayloadRedactor.ts";
import * as SignatureVerifier from "../intake/webhooks/SignatureVerifier.ts";
import { VerifiedDeliveryObservers } from "../intake/webhooks/VerifiedDeliveryObservers.ts";
import { WebhookHttpHandler, layerWith } from "../intake/webhooks/WebhookHttpHandler.ts";
import {
  SENTRY_FIXTURE_CLIENT_SECRET,
  signSentryWebhookFixture,
} from "../plugins/intake/sentry/fixtures/sentryFixtures.ts";
import { SENTRY_PLUGIN_NAME, SentryIntakePlugin } from "../plugins/intake/sentry/SentryPlugin.ts";
import { ERROR_WATCH_CONFIG_KEY, makeErrorWatchObserver } from "./ErrorWatchObserver.ts";
import { layer as recorderLayer } from "./ErrorWatchRecorder.ts";

const PROJECT = ProjectId.make("project-error-watch");
const NOW = 1_765_357_200_000;

const delivery = signSentryWebhookFixture(
  {
    action: "triggered",
    data: {
      event: {
        event_id: "evt-entrance-1",
        issue_id: "9001001",
        title: "TypeError: Cannot read properties of undefined (reading 'total')",
        level: "error",
        datetime: "2026-12-10T09:00:00.000Z",
        release: "web@4f2c9a1",
      },
    },
  },
  SENTRY_FIXTURE_CLIENT_SECRET,
);

/** Delays the recorder's link write while `slow.on` is set, after its event row is already written. */
const slow = { on: false };
const slowLinkWrites = Layer.effect(
  SqlClient.SqlClient,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return new Proxy(sql, {
      apply: (target, self, args: [TemplateStringsArray, ...unknown[]]) => {
        const statement = Reflect.apply(target, self, args) as Effect.Effect<unknown>;
        return slow.on && args[0].join("?").includes("INSERT INTO factory_error_watch_links")
          ? Effect.andThen(Effect.sleep("1 minute"), statement)
          : statement;
      },
    });
  }),
);

const testLayer = (options: { readonly observerLookupFails?: boolean } = {}) => {
  slow.on = false;
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const fakeHost = makeFakePluginHost({ now: () => NOW });
  const host = Layer.succeed(PluginHostPort, PluginHostPort.of(fakeHost));
  // The handler's own binding read still works; any later lookup by an observer fails.
  const observerHost = options.observerLookupFails
    ? Layer.succeed(
        PluginHostPort,
        PluginHostPort.of({
          ...fakeHost,
          getBinding: () =>
            Effect.fail(new PluginHostError({ reason: "store", message: "database is locked" })),
        }),
      )
    : host;
  const store = IntakeStore.layerWith({ now: () => NOW }).pipe(Layer.provide(sqlite));
  const registry = IntakePluginRegistry.layerWith({ initialAdapters: [SentryIntakePlugin] }).pipe(
    Layer.provide(host),
  );
  const recorder = recorderLayer.pipe(Layer.provide(slowLinkWrites), Layer.provide(sqlite));
  const observers = Layer.effect(
    VerifiedDeliveryObservers,
    Effect.map(makeErrorWatchObserver, (observer) =>
      VerifiedDeliveryObservers.of({ observers: [observer] }),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(recorder, observerHost)));
  const handler = layerWith({
    installationId: "inst-error-watch",
    resolveSecrets: () => Effect.succeed({ SENTRY_CLIENT_SECRET: SENTRY_FIXTURE_CLIENT_SECRET }),
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        store,
        registry,
        host,
        PayloadRedactor.layer,
        SignatureVerifier.layer,
        observers,
      ),
    ),
  );
  return Layer.mergeAll(sqlite, host, store, handler);
};

const setup = (config: Record<string, boolean>) =>
  Effect.gen(function* () {
    yield* runIntakeMigrations();
    yield* runFactoryMigrations();
    const host = yield* PluginHostPort;
    yield* host.bindProject({
      projectId: PROJECT,
      pluginName: SENTRY_PLUGIN_NAME,
      enabled: true,
      config,
    });
  });

const post = Effect.gen(function* () {
  const handler = yield* WebhookHttpHandler;
  return yield* handler.handleWebhook({
    pluginName: SENTRY_PLUGIN_NAME,
    projectId: PROJECT,
    headers: { "sentry-hook-signature": delivery.signatureHeader },
    rawBody: delivery.rawBody,
    receivedAtMs: NOW,
  });
});

const state = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* IntakeStorePort;
  const [events] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM factory_error_watch_events`;
  const [links] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM factory_error_watch_links`;
  return {
    workItems: (yield* store.listWorkItems({ projectId: PROJECT })).length,
    errorEvents: events?.n ?? -1,
    links: links?.n ?? -1,
  };
});

describe("Error watch at the live webhook entrance", () => {
  it.effect("records once for a project that turned error watch on", () =>
    Effect.gen(function* () {
      yield* setup({ [ERROR_WATCH_CONFIG_KEY]: true });
      assert.strictEqual((yield* post).status, 202);
      assert.strictEqual((yield* post).status, 202);
      assert.deepStrictEqual(yield* state, { workItems: 1, errorEvents: 1, links: 1 });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("records nothing for a project that never turned it on", () =>
    Effect.gen(function* () {
      yield* setup({});
      assert.strictEqual((yield* post).status, 202);
      assert.deepStrictEqual(yield* state, { workItems: 1, errorEvents: 0, links: 0 });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "a project that never turned it on is not refused when a binding lookup would fail",
    () =>
      Effect.gen(function* () {
        yield* setup({});
        assert.strictEqual((yield* post).status, 202);
        assert.deepStrictEqual(yield* state, { workItems: 1, errorEvents: 0, links: 0 });
      }).pipe(Effect.provide(testLayer({ observerLookupFails: true }))),
  );

  it.effect("the opt-in travels with the delivery, so a failing lookup cannot lose an event", () =>
    Effect.gen(function* () {
      yield* setup({ [ERROR_WATCH_CONFIG_KEY]: true });
      assert.strictEqual((yield* post).status, 202);
      assert.deepStrictEqual(yield* state, { workItems: 1, errorEvents: 1, links: 1 });
    }).pipe(Effect.provide(testLayer({ observerLookupFails: true }))),
  );

  it.effect("a slow store write is cut off cleanly and the redelivery records once", () =>
    Effect.gen(function* () {
      yield* setup({ [ERROR_WATCH_CONFIG_KEY]: true });
      slow.on = true;
      const pending = yield* post.pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const refused = yield* Fiber.join(pending);
      assert.deepStrictEqual(
        refused._tag === "Error" ? [refused.status, refused.code] : [refused.status, "json"],
        [503, "observer_unavailable"],
      );
      // The event row written before the slow link write was rolled back with it.
      assert.deepStrictEqual(yield* state, { workItems: 0, errorEvents: 0, links: 0 });

      slow.on = false;
      assert.strictEqual((yield* post).status, 202);
      assert.strictEqual((yield* post).status, 202);
      assert.deepStrictEqual(yield* state, { workItems: 1, errorEvents: 1, links: 1 });
    }).pipe(Effect.provide(testLayer())),
  );
});
