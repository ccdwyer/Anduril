import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { BUGSNAG_PLUGIN_NAME } from "../plugins/intake/bugsnag/BugsnagPlugin.ts";
import {
  BUGSNAG_OOO_REOPEN_WEBHOOK,
  BUGSNAG_OOO_STALE_CLOSE_WEBHOOK,
} from "../plugins/intake/bugsnag/fixtures/bugsnagFixtures.ts";
import { SENTRY_OOO_STALE_RESOLVED_WEBHOOK } from "../plugins/intake/sentry/fixtures/sentryFixtures.ts";
import { SENTRY_PLUGIN_NAME } from "../plugins/intake/sentry/SentryPlugin.ts";
import { ErrorWatchRecorder, layer } from "./ErrorWatchRecorder.ts";

const PROJECT = ProjectId.make("project-error-watch");
const T = (iso: string) => Date.parse(iso);

const testLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return Layer.mergeAll(sqlite, layer.pipe(Layer.provide(sqlite)));
};

const sentryEvent = (eventId: string, at: string) => ({
  action: "triggered",
  data: { event: { event_id: eventId, issue_id: "9001001", datetime: at, release: "web@4f2c9a1" } },
});
const sentryResolved = {
  action: "resolved",
  data: { issue: { id: "9001001", status: "resolved", statusChangedAt: "2026-12-10T12:00:00Z" } },
};
const sentryEventFor = (issueId: string, eventId: string, at: string) => ({
  action: "triggered",
  data: { event: { event_id: eventId, issue_id: issueId, datetime: at, release: "web@4f2c9a1" } },
});

const deliver = (pluginName: string, payload: unknown, receivedAt: string) =>
  Effect.gen(function* () {
    const recorder = yield* ErrorWatchRecorder;
    return yield* recorder.observeDelivery({
      projectId: PROJECT,
      pluginName,
      rawBody: new TextEncoder().encode(JSON.stringify(payload)),
      receivedAtMs: T(receivedAt),
    });
  });

const incident = (incidentKey = "9001001") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      status: string;
      recurrence_count: number;
      resolved_at_ms: number | null;
    }>`
      SELECT status, recurrence_count, resolved_at_ms FROM factory_error_watch_incidents
      WHERE incident_key = ${incidentKey}`;
    return row;
  });

describe("ErrorWatchRecorder resolution and recurrence", () => {
  it.effect(
    "a vendor resolution closes the error once and a later event counts one recurrence",
    () =>
      Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* deliver(
          SENTRY_PLUGIN_NAME,
          sentryEvent("e1", "2026-12-10T09:00:00Z"),
          "2026-12-10T09:00:01Z",
        );
        assert.deepStrictEqual(yield* incident(), {
          status: "open",
          recurrence_count: 0,
          resolved_at_ms: null,
        });

        const resolved = yield* deliver(SENTRY_PLUGIN_NAME, sentryResolved, "2026-12-10T12:00:30Z");
        assert.strictEqual(resolved.resolved, 1);
        const replay = yield* deliver(SENTRY_PLUGIN_NAME, sentryResolved, "2026-12-10T12:05:00Z");
        assert.strictEqual(replay.resolved, 0);
        assert.deepStrictEqual(yield* incident(), {
          status: "resolved",
          recurrence_count: 0,
          resolved_at_ms: T("2026-12-10T12:00:00Z"),
        });

        const recurred = yield* deliver(
          SENTRY_PLUGIN_NAME,
          sentryEvent("e2", "2026-12-11T08:00:00Z"),
          "2026-12-11T08:00:01Z",
        );
        assert.strictEqual(recurred.recurrences, 1);
        yield* deliver(
          SENTRY_PLUGIN_NAME,
          sentryEvent("e2", "2026-12-11T08:00:00Z"),
          "2026-12-11T09:00:00Z",
        );
        yield* deliver(
          SENTRY_PLUGIN_NAME,
          sentryEvent("e3", "2026-12-11T08:30:00Z"),
          "2026-12-11T08:30:01Z",
        );
        // A replay of the old notice, arriving after the recurrence, must not close it again.
        const oldNotice = yield* deliver(
          SENTRY_PLUGIN_NAME,
          sentryResolved,
          "2026-12-11T10:00:00Z",
        );
        assert.strictEqual(oldNotice.resolved, 0);
        assert.deepStrictEqual(yield* incident(), {
          status: "open",
          recurrence_count: 1,
          resolved_at_ms: T("2026-12-10T12:00:00Z"),
        });
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect("an event from before the resolution, delivered late, does not reopen it", () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* deliver(
        SENTRY_PLUGIN_NAME,
        sentryEvent("e1", "2026-12-10T09:00:00Z"),
        "2026-12-10T09:00:01Z",
      );
      yield* deliver(SENTRY_PLUGIN_NAME, sentryResolved, "2026-12-10T12:00:00Z");
      const late = yield* deliver(
        SENTRY_PLUGIN_NAME,
        sentryEvent("e0", "2026-12-10T11:00:00Z"),
        "2026-12-10T13:00:00Z",
      );
      assert.deepStrictEqual([late.recorded, late.recurrences], [1, 0]);
      assert.strictEqual((yield* incident())?.status, "resolved");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("a stale resolution older than the newest event leaves the error open", () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* deliver(
        SENTRY_PLUGIN_NAME,
        sentryEvent("e1", "2026-12-10T13:00:00Z"),
        "2026-12-10T13:00:01Z",
      );
      const stale = yield* deliver(
        SENTRY_PLUGIN_NAME,
        {
          ...sentryResolved,
          data: {
            issue: { ...sentryResolved.data.issue, statusChangedAt: "2026-12-10T12:00:00Z" },
          },
        },
        "2026-12-10T14:00:00Z",
      );
      assert.strictEqual(stale.resolved, 0);
      assert.deepStrictEqual(yield* incident(), {
        status: "open",
        recurrence_count: 0,
        resolved_at_ms: null,
      });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("an undated event, stamped with its delivery time, never makes a resolve stale", () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* deliver(
        SENTRY_PLUGIN_NAME,
        sentryEvent("e1", "2026-12-10T11:00:00Z"),
        "2026-12-10T11:00:01Z",
      );
      const undated = {
        action: "triggered",
        data: { event: { event_id: "e2", issue_id: "9001001", release: "web@4f2c9a1" } },
      };
      assert.strictEqual(
        (yield* deliver(SENTRY_PLUGIN_NAME, undated, "2026-12-10T12:05:00Z")).recorded,
        1,
      );
      const resolved = yield* deliver(
        SENTRY_PLUGIN_NAME,
        {
          ...sentryResolved,
          data: {
            issue: { ...sentryResolved.data.issue, statusChangedAt: "2026-12-10T12:03:00Z" },
          },
        },
        "2026-12-10T12:06:00Z",
      );
      assert.strictEqual(resolved.resolved, 1);
      assert.deepStrictEqual(yield* incident(), {
        status: "resolved",
        recurrence_count: 0,
        resolved_at_ms: T("2026-12-10T12:03:00Z"),
      });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("Sentry: a late resolve with only lastSeen cannot close an error seen after it", () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* deliver(
        SENTRY_PLUGIN_NAME,
        sentryEventFor("9002099", "e1", "2026-12-08T15:46:00Z"),
        "2026-12-08T15:46:01Z",
      );
      // lastSeen 15:10, no status time, delivered at 15:50.
      const stale = yield* deliver(
        SENTRY_PLUGIN_NAME,
        SENTRY_OOO_STALE_RESOLVED_WEBHOOK,
        "2026-12-08T15:50:00Z",
      );
      assert.strictEqual(stale.resolved, 0);
      const next = yield* deliver(
        SENTRY_PLUGIN_NAME,
        sentryEventFor("9002099", "e2", "2026-12-08T15:55:00Z"),
        "2026-12-08T15:55:01Z",
      );
      assert.strictEqual(next.recurrences, 0);
      assert.deepStrictEqual(yield* incident("9002099"), {
        status: "open",
        recurrence_count: 0,
        resolved_at_ms: null,
      });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("Bugsnag: a late fix with only lastSeen cannot close an error reopened after it", () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* deliver(BUGSNAG_PLUGIN_NAME, BUGSNAG_OOO_REOPEN_WEBHOOK, "2026-12-08T11:31:30Z");
      const stale = yield* deliver(
        BUGSNAG_PLUGIN_NAME,
        BUGSNAG_OOO_STALE_CLOSE_WEBHOOK,
        "2026-12-08T11:40:00Z",
      );
      assert.strictEqual(stale.resolved, 0);
      assert.strictEqual((yield* incident("err-ooo-99"))?.status, "open");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "a resolve that carries no vendor time at all is ignored, never dated by delivery",
    () =>
      Effect.gen(function* () {
        yield* runFactoryMigrations();
        const undated = { action: "resolved", data: { issue: { id: "9001001" } } };
        assert.strictEqual(
          (yield* deliver(SENTRY_PLUGIN_NAME, undated, "2026-12-10T12:00:00Z")).resolved,
          0,
        );
        yield* deliver(
          SENTRY_PLUGIN_NAME,
          sentryEvent("e1", "2026-12-10T09:00:00Z"),
          "2026-12-10T09:00:01Z",
        );
        const again = yield* deliver(
          SENTRY_PLUGIN_NAME,
          { ...undated, data: { issue: { id: "9001001", status: "resolved" } } },
          "2026-12-10T13:00:00Z",
        );
        assert.strictEqual(again.resolved, 0);
        assert.strictEqual((yield* incident())?.status, "open");
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect("a late reopen from before a genuine fix, or an undated event, is no recurrence", () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* deliver(
        BUGSNAG_PLUGIN_NAME,
        {
          trigger: { type: "firstException" },
          error: { errorId: "err-ooo-99", eventId: "b0", receivedAt: "2026-12-08T11:00:00Z" },
        },
        "2026-12-08T11:00:01Z",
      );
      const fixed = yield* deliver(
        BUGSNAG_PLUGIN_NAME,
        {
          trigger: { type: "fixed" },
          error: { id: "err-ooo-99", status: "fixed", updatedAt: "2026-12-08T11:35:00Z" },
        },
        "2026-12-08T11:35:01Z",
      );
      assert.strictEqual(fixed.resolved, 1);
      // The reopen notice (lastSeen 11:31) was sent before the fix but arrives after it.
      const lateReopen = yield* deliver(
        BUGSNAG_PLUGIN_NAME,
        BUGSNAG_OOO_REOPEN_WEBHOOK,
        "2026-12-08T11:40:00Z",
      );
      assert.deepStrictEqual([lateReopen.recorded, lateReopen.recurrences], [1, 0]);
      const undatedEvent = yield* deliver(
        BUGSNAG_PLUGIN_NAME,
        { trigger: { type: "exception" }, error: { errorId: "err-ooo-99", eventId: "b9" } },
        "2026-12-08T12:00:00Z",
      );
      assert.deepStrictEqual([undatedEvent.recorded, undatedEvent.recurrences], [1, 0]);
      assert.deepStrictEqual(yield* incident("err-ooo-99"), {
        status: "resolved",
        recurrence_count: 0,
        resolved_at_ms: T("2026-12-08T11:35:00Z"),
      });
      // A dated event after the genuine fix is the one thing that counts.
      const real = yield* deliver(
        BUGSNAG_PLUGIN_NAME,
        {
          trigger: { type: "exception" },
          error: { errorId: "err-ooo-99", eventId: "b10", receivedAt: "2026-12-08T12:10:00Z" },
        },
        "2026-12-08T12:10:01Z",
      );
      assert.strictEqual(real.recurrences, 1);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("an event whose vendor time equals its delivery time still counts as dated", () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* deliver(
        SENTRY_PLUGIN_NAME,
        sentryEvent("e0", "2026-12-10T09:00:00Z"),
        "2026-12-10T09:00:01Z",
      );
      yield* deliver(
        SENTRY_PLUGIN_NAME,
        sentryEvent("e1", "2026-12-10T13:00:00Z"),
        "2026-12-10T13:00:00Z",
      );
      const stale = yield* deliver(
        SENTRY_PLUGIN_NAME,
        sentryResolved, // 12:00, before e1
        "2026-12-10T14:00:00Z",
      );
      assert.strictEqual(stale.resolved, 0);
      assert.strictEqual((yield* incident())?.status, "open");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("the count and the state do not depend on the order deliveries arrive in", () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      const resolve = (issueId: string, at: string) => ({
        action: "resolved",
        data: { issue: { id: issueId, status: "resolved", statusChangedAt: at } },
      });
      const deliveries = (issueId: string) => ({
        first: sentryEventFor(issueId, `${issueId}-e0`, "2026-12-10T09:00:00Z"),
        fix: resolve(issueId, "2026-12-10T10:00:00Z"),
        recurrence: sentryEventFor(issueId, `${issueId}-e1`, "2026-12-10T10:30:00Z"),
        // The second resolve is dated by the recurrence it closed.
        refix: resolve(issueId, "2026-12-10T10:30:00Z"),
      });
      const orders = {
        "9003001": ["first", "fix", "recurrence", "refix"],
        "9003002": ["first", "fix", "refix", "recurrence"],
        "9003003": ["refix", "recurrence", "fix", "first"],
      } as const;
      for (const [issueId, order] of Object.entries(orders)) {
        const all = deliveries(issueId);
        for (const [index, name] of order.entries()) {
          yield* deliver(SENTRY_PLUGIN_NAME, all[name], `2026-12-10T11:0${index}:00Z`);
        }
        assert.deepStrictEqual(yield* incident(issueId), {
          status: "resolved",
          recurrence_count: 1,
          resolved_at_ms: T("2026-12-10T10:30:00Z"),
        });
      }
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("Bugsnag fixed and reopened count each cycle once", () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      const event = (eventId: string, at: string, trigger = "exception") => ({
        trigger: { type: trigger },
        error: { errorId: "err-1", eventId, receivedAt: at, app: { version: "2.8.0" } },
      });
      const fixed = (at: string) => ({
        trigger: { type: "errorStateManualChange" },
        error: { errorId: "err-1", status: "fixed", updatedAt: at },
      });
      yield* deliver(
        BUGSNAG_PLUGIN_NAME,
        event("b1", "2026-12-10T09:00:00Z", "firstException"),
        "2026-12-10T09:00:01Z",
      );
      yield* deliver(BUGSNAG_PLUGIN_NAME, fixed("2026-12-10T10:00:00Z"), "2026-12-10T10:00:01Z");
      yield* deliver(
        BUGSNAG_PLUGIN_NAME,
        event("b2", "2026-12-10T11:00:00Z", "reopened"),
        "2026-12-10T11:00:01Z",
      );
      yield* deliver(BUGSNAG_PLUGIN_NAME, fixed("2026-12-10T12:00:00Z"), "2026-12-10T12:00:01Z");
      yield* deliver(
        BUGSNAG_PLUGIN_NAME,
        event("b3", "2026-12-10T13:00:00Z", "reopened"),
        "2026-12-10T13:00:01Z",
      );
      assert.deepStrictEqual(yield* incident("err-1"), {
        status: "open",
        recurrence_count: 2,
        resolved_at_ms: T("2026-12-10T12:00:00Z"),
      });
    }).pipe(Effect.provide(testLayer())),
  );
});
