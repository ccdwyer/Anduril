import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { SENTRY_PLUGIN_NAME } from "../plugins/intake/sentry/SentryPlugin.ts";
import { ErrorWatchBlame } from "./ErrorWatchBlame.ts";
import {
  ERROR_WATCH_RESWEEP,
  ErrorWatchFollowUp,
  layer as followUpLayer,
} from "./ErrorWatchFollowUp.ts";
import { ERROR_WATCH_CONFIG_KEY, makeErrorWatchObserver } from "./ErrorWatchObserver.ts";
import { ErrorWatchProposer } from "./ErrorWatchProposals.ts";
import { ErrorWatchError, layer as recorderLayer } from "./ErrorWatchRecorder.ts";

const PROJECT = ProjectId.make("project-error-watch");
const encoder = new TextEncoder();

const sentry = (eventId: string, release = "web@4f2c9a1") =>
  encoder.encode(
    JSON.stringify({
      action: "triggered",
      data: {
        event: {
          event_id: eventId,
          issue_id: "9001001",
          datetime: "2026-12-10T09:00:00.000Z",
          release,
        },
      },
    }),
  );

/** Blame and proposal doubles. The first blame pass waits on `gate` so a test can hold it open. */
const makeDoubles = (options: { readonly failFirst?: boolean } = {}) =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const calls: string[] = [];
    let passes = 0;
    const blame = ErrorWatchBlame.of({
      blamePending: (projectId) =>
        Effect.gen(function* () {
          passes += 1;
          calls.push(`blame:${projectId}`);
          if (passes === 1) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(gate);
          }
          if (passes === 1 && options.failFirst) {
            return yield* new ErrorWatchError({ message: "git is not available" });
          }
          return [];
        }),
    });
    const proposals = {
      proposeAssigned: (projectId: ProjectId) =>
        Effect.sync(() => {
          calls.push(`propose:${projectId}`);
          return [];
        }),
    } as unknown as ErrorWatchProposer["Service"];
    return { gate, started, calls, blame, proposals };
  });

const run = <A, E>(
  body: (
    doubles: Effect.Success<ReturnType<typeof makeDoubles>>,
  ) => Effect.Effect<
    A,
    E,
    ErrorWatchFollowUp | import("./ErrorWatchRecorder.ts").ErrorWatchRecorder
  >,
  options: { readonly failFirst?: boolean } = {},
) =>
  Effect.gen(function* () {
    const doubles = yield* makeDoubles(options);
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const followUp = followUpLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          sqlite,
          Layer.succeed(ErrorWatchBlame, doubles.blame),
          Layer.succeed(ErrorWatchProposer, doubles.proposals),
        ),
      ),
    );
    const recorder = recorderLayer.pipe(Layer.provide(sqlite));
    return yield* Effect.gen(function* () {
      yield* runFactoryMigrations();
      return yield* body(doubles);
    }).pipe(Effect.provide(Layer.mergeAll(sqlite, recorder, followUp)));
  });

const deliver = (eventId: string, release?: string) =>
  Effect.gen(function* () {
    const observer = yield* makeErrorWatchObserver;
    yield* observer.observe({
      projectId: PROJECT,
      pluginName: SENTRY_PLUGIN_NAME,
      rawBody: sentry(eventId, release),
      payloadSha256: "0".repeat(64),
      receivedAtMs: 1_765_357_200_000,
      events: [],
      config: { [ERROR_WATCH_CONFIG_KEY]: true },
    });
  });

describe("ErrorWatchFollowUp blame pass after a recorded delivery", () => {
  it.effect("blames and proposes after the observer has returned, never inside it", () =>
    run(({ gate, calls }) =>
      Effect.gen(function* () {
        // The blame pass is held open, yet the delivery is observed and returns.
        yield* deliver("evt-1");
        assert.deepStrictEqual(calls, []);
        yield* Deferred.succeed(gate, undefined);
        yield* (yield* ErrorWatchFollowUp).drain;
        assert.deepStrictEqual(calls, [`blame:${PROJECT}`, `propose:${PROJECT}`]);
      }),
    ),
  );

  it.effect("a replay that adds no new link schedules nothing", () =>
    run(({ gate, calls }) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, undefined);
        yield* deliver("evt-1");
        yield* (yield* ErrorWatchFollowUp).drain;
        yield* deliver("evt-1");
        yield* deliver("evt-2");
        yield* (yield* ErrorWatchFollowUp).drain;
        assert.deepStrictEqual(calls, [`blame:${PROJECT}`, `propose:${PROJECT}`]);
      }),
    ),
  );

  it.effect("a burst while a pass runs coalesces into one more pass", () =>
    run(({ gate, started, calls }) =>
      Effect.gen(function* () {
        const followUp = yield* ErrorWatchFollowUp;
        yield* deliver("evt-1", "web@4f2c9a1");
        yield* Deferred.await(started);
        yield* followUp.schedule(PROJECT);
        yield* followUp.schedule(PROJECT);
        yield* followUp.schedule(PROJECT);
        yield* Deferred.succeed(gate, undefined);
        yield* followUp.drain;
        assert.deepStrictEqual(calls, [
          `blame:${PROJECT}`,
          `propose:${PROJECT}`,
          `blame:${PROJECT}`,
          `propose:${PROJECT}`,
        ]);
      }),
    ),
  );

  it.effect("a failed pass proposes nothing and the next delivery still gets its pass", () =>
    run(
      ({ gate, calls }) =>
        Effect.gen(function* () {
          const followUp = yield* ErrorWatchFollowUp;
          yield* deliver("evt-1", "web@4f2c9a1");
          yield* Deferred.succeed(gate, undefined);
          yield* followUp.drain;
          yield* deliver("evt-2", "web@9b8a7c6");
          yield* followUp.drain;
          assert.deepStrictEqual(calls, [
            `blame:${PROJECT}`,
            `blame:${PROJECT}`,
            `propose:${PROJECT}`,
          ]);
        }),
      { failFirst: true },
    ),
  );

  it.effect(
    "a link a failed pass left pending is blamed again by the sweep, with no delivery",
    () =>
      run(
        ({ gate, calls }) =>
          Effect.gen(function* () {
            const followUp = yield* ErrorWatchFollowUp;
            yield* deliver("evt-1", "web@4f2c9a1");
            yield* Deferred.succeed(gate, undefined);
            yield* followUp.drain;
            assert.deepStrictEqual(calls, [`blame:${PROJECT}`]);

            yield* TestClock.adjust(ERROR_WATCH_RESWEEP);
            yield* followUp.drain;
            assert.deepStrictEqual(calls, [
              `blame:${PROJECT}`,
              `blame:${PROJECT}`,
              `propose:${PROJECT}`,
            ]);
          }),
        { failFirst: true },
      ),
  );
});
