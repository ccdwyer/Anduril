import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { BUGSNAG_PLUGIN_NAME } from "../plugins/intake/bugsnag/BugsnagPlugin.ts";
import { SENTRY_PLUGIN_NAME } from "../plugins/intake/sentry/SentryPlugin.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { ErrorWatchRecorder, layer } from "./ErrorWatchRecorder.ts";

const PROJECT = ProjectId.make("project-error-watch");

const testLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return Layer.mergeAll(sqlite, layer.pipe(Layer.provide(sqlite)));
};

// The registered migration ledger, so the test schema is the one the server builds.
const migrate = runFactoryMigrations();

// Recorded shape of a Sentry "event alert" webhook (sanitized, local fixture only).
const sentryEventDelivery = (eventId: string, release: string | null = "web@4f2c9a1") => ({
  action: "triggered",
  data: {
    event: {
      event_id: eventId,
      issue_id: "9001001",
      title: "TypeError: Cannot read properties of undefined (reading 'total')",
      level: "error",
      datetime: "2026-12-10T09:00:00.000Z",
      environment: "production",
      ...(release === null ? {} : { release }),
      exception: {
        values: [
          {
            type: "TypeError",
            value: "Cannot read properties of undefined (reading 'total') token=abc",
            stacktrace: {
              frames: [
                { filename: "node_modules/react-dom/index.js", in_app: false },
                { filename: "src/app/main.tsx", in_app: true },
                { filename: "src/checkout/submitOrder.ts", in_app: true },
              ],
            },
          },
        ],
      },
    },
  },
});

// Recorded shape of a Bugsnag error webhook (sanitized, local fixture only).
const bugsnagDelivery = {
  trigger: { type: "firstException", message: "New error in production" },
  project: { id: "proj-bugsnag-demo", name: "acme-web-demo" },
  error: {
    id: "err-overlap-01",
    eventId: "evt-bugsnag-1",
    errorClass: "TypeError",
    message: "Cannot read properties of undefined (reading 'subtotal')",
    receivedAt: "2026-12-10T10:00:00.000Z",
    app: { version: "2.8.0", releaseStage: "production" },
    exceptions: [
      {
        stacktrace: [
          { file: "src/cart/subtotal.ts", inProject: true },
          { file: "node_modules/lodash/sum.js", inProject: false },
        ],
      },
    ],
  },
};

const bytes = (payload: unknown) => new TextEncoder().encode(JSON.stringify(payload));

const deliver = (pluginName: string, payload: unknown, receivedAtMs = 1_765_357_200_000) =>
  Effect.gen(function* () {
    const recorder = yield* ErrorWatchRecorder;
    return yield* recorder.observeDelivery({
      projectId: PROJECT,
      pluginName,
      rawBody: bytes(payload),
      receivedAtMs,
    });
  });

const counts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [events] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM factory_error_watch_events`;
  const links = yield* sql<{
    incident_key: string;
    release: string;
    event_count: number;
    blame_status: string;
  }>`SELECT incident_key, release, event_count, blame_status FROM factory_error_watch_links`;
  return { events: events?.n ?? -1, links };
});

describe("ErrorWatchRecorder intake", () => {
  it.effect("records a Sentry event once and links its release once", () =>
    Effect.gen(function* () {
      yield* migrate;
      const first = yield* deliver(SENTRY_PLUGIN_NAME, sentryEventDelivery("evt-1"));
      assert.deepStrictEqual(first, {
        recorded: 1,
        duplicates: 0,
        newLinks: 1,
        resolved: 0,
        recurrences: 0,
      });

      const replay = yield* deliver(SENTRY_PLUGIN_NAME, sentryEventDelivery("evt-1"));
      assert.deepStrictEqual(replay, {
        recorded: 0,
        duplicates: 1,
        newLinks: 0,
        resolved: 0,
        recurrences: 0,
      });

      const state = yield* counts;
      assert.strictEqual(state.events, 1);
      assert.deepStrictEqual(state.links, [
        {
          incident_key: "9001001",
          release: "web@4f2c9a1",
          event_count: 1,
          blame_status: "pending",
        },
      ]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("keeps only release, environment and in-app frame paths, never the message", () =>
    Effect.gen(function* () {
      yield* migrate;
      yield* deliver(SENTRY_PLUGIN_NAME, sentryEventDelivery("evt-1"));
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{
        event_key: string;
        release: string | null;
        environment: string | null;
        frames_json: string;
      }>`SELECT event_key, release, environment, frames_json FROM factory_error_watch_events`;
      assert.deepStrictEqual(rows, [
        {
          event_key: "event:evt-1",
          release: "web@4f2c9a1",
          environment: "production",
          frames_json: JSON.stringify(["src/checkout/submitOrder.ts", "src/app/main.tsx"]),
        },
      ]);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("a throttled burst replayed later loses no event and records none twice", () =>
    Effect.gen(function* () {
      yield* migrate;
      const sql = yield* SqlClient.SqlClient;
      const burst = Array.from({ length: 20 }, (_, i) => sentryEventDelivery(`evt-${i}`));

      for (const payload of burst.slice(0, 8)) yield* deliver(SENTRY_PLUGIN_NAME, payload);
      // The store refuses writes mid-burst, after the event row and before the link row.
      yield* sql`CREATE TEMP TRIGGER throttle BEFORE UPDATE ON factory_error_watch_links
        BEGIN SELECT RAISE(ABORT, 'throttled'); END`;
      const refused = [];
      for (const payload of burst.slice(8)) {
        refused.push(yield* Effect.flip(deliver(SENTRY_PLUGIN_NAME, payload)));
      }
      assert.strictEqual(refused.length, 12);
      assert.strictEqual((yield* counts).events, 8);

      yield* sql`DROP TRIGGER throttle`;
      // The vendor redelivers the whole burst, including the 8 already recorded.
      let recorded = 0;
      let duplicates = 0;
      for (const payload of burst) {
        const result = yield* deliver(SENTRY_PLUGIN_NAME, payload);
        recorded += result.recorded;
        duplicates += result.duplicates;
      }
      assert.deepStrictEqual({ recorded, duplicates }, { recorded: 12, duplicates: 8 });
      const state = yield* counts;
      assert.strictEqual(state.events, 20);
      assert.deepStrictEqual(
        state.links.map((link) => [link.release, link.event_count]),
        [["web@4f2c9a1", 20]],
      );
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("records a Bugsnag event against its app version", () =>
    Effect.gen(function* () {
      yield* migrate;
      const result = yield* deliver(BUGSNAG_PLUGIN_NAME, bugsnagDelivery);
      assert.deepStrictEqual(result, {
        recorded: 1,
        duplicates: 0,
        newLinks: 1,
        resolved: 0,
        recurrences: 0,
      });
      assert.deepStrictEqual(
        (yield* counts).links.map((link) => [link.incident_key, link.release]),
        [["err-overlap-01", "2.8.0"]],
      );
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("records an event without a release but links nothing", () =>
    Effect.gen(function* () {
      yield* migrate;
      const result = yield* deliver(SENTRY_PLUGIN_NAME, sentryEventDelivery("evt-1", null));
      assert.deepStrictEqual(result, {
        recorded: 1,
        duplicates: 0,
        newLinks: 0,
        resolved: 0,
        recurrences: 0,
      });
      const state = yield* counts;
      assert.strictEqual(state.events, 1);
      assert.deepStrictEqual(state.links, []);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("ignores deliveries from other plugins and unreadable bodies", () =>
    Effect.gen(function* () {
      yield* migrate;
      const other = yield* deliver("factory.intake.linear", sentryEventDelivery("evt-1"));
      assert.deepStrictEqual(other, {
        recorded: 0,
        duplicates: 0,
        newLinks: 0,
        resolved: 0,
        recurrences: 0,
      });
      const recorder = yield* ErrorWatchRecorder;
      const garbage = yield* recorder.observeDelivery({
        projectId: PROJECT,
        pluginName: SENTRY_PLUGIN_NAME,
        rawBody: new TextEncoder().encode("not json"),
        receivedAtMs: 1,
      });
      assert.deepStrictEqual(garbage, {
        recorded: 0,
        duplicates: 0,
        newLinks: 0,
        resolved: 0,
        recurrences: 0,
      });
      assert.strictEqual((yield* counts).events, 0);
    }).pipe(Effect.provide(testLayer())),
  );
});
