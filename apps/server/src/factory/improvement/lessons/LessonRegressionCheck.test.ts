import { assert, it } from "@effect/vitest";
import { FactoryImprovementError, type ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as LessonRegressionCheck from "./LessonRegressionCheck.ts";
import { runLessonMigrations } from "./LessonMigrations.ts";
import { BuilderLessons, type StoredLesson } from "./LessonService.ts";

const withEnv = (env: Record<string, string>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

const flaggedLesson = (projectId: ProjectId): StoredLesson => ({
  lessonId: `lesson:${projectId}`,
  projectId,
  signature: "verifier a11y icon button label",
  text: "Give every icon-only button an accessible label before handing back.",
  status: "flagged",
  proposalId: "proposal-1",
  createdBy: "factory",
  createdAtMs: 1,
  decidedBy: "owner-ada",
  decidedAtMs: 2,
  decisionNote: "Seen twice.",
  flaggedReason: "The failure this lesson targets came back in 2 independent runs after approval.",
});

/** Projects `flagRegressions` was asked about, in order; `proj-broken` always fails. */
const fakeLessons = (checked: Array<string>) =>
  Effect.provideService(
    BuilderLessons,
    BuilderLessons.of({
      recordObservation: () => Effect.die("unused"),
      report: () => Effect.die("unused"),
      list: () => Effect.die("unused"),
      proposeReady: () => Effect.die("unused"),
      decide: () => Effect.die("unused"),
      withdraw: () => Effect.die("unused"),
      flagRegressions: (projectId) => {
        checked.push(projectId);
        return projectId === "proj-broken"
          ? Effect.fail(new FactoryImprovementError({ reason: "store", message: "locked" }))
          : Effect.succeed([flaggedLesson(projectId)]);
      },
    }),
  );

const seedLessons = Effect.gen(function* () {
  yield* runLessonMigrations();
  const sql = yield* SqlClient.SqlClient;
  for (const [id, project, status] of [
    ["a", "proj-broken", "approved"],
    ["b", "proj-shop", "approved"],
    ["c", "proj-shop", "approved"],
    ["d", "proj-quiet", "withdrawn"],
  ] as const) {
    yield* sql`INSERT INTO factory_lessons (lesson_id, project_id, signature, text, status,
      proposal_id, evidence_json, created_by, created_at_ms)
      VALUES (${id}, ${project}, 'sig', 'text', ${status}, ${`p-${id}`}, '[]', 'factory', 1)`;
  }
});

it.effect(
  "the interval defaults to 6 hours, takes an override, turns off at 0 and ignores junk",
  () =>
    Effect.gen(function* () {
      const hours = (env: Record<string, string>) =>
        LessonRegressionCheck.settings.pipe(
          Effect.map(Option.map((value) => Duration.toHours(value.interval))),
          withEnv(env),
        );
      assert.deepStrictEqual(yield* hours({}), Option.some(6));
      assert.deepStrictEqual(
        yield* hours({ T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS: "2" }),
        Option.some(2),
      );
      assert.deepStrictEqual(
        yield* hours({ T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS: "0" }),
        Option.none(),
      );
      assert.deepStrictEqual(
        yield* hours({ T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS: "soon" }),
        Option.some(6),
      );
    }),
);

it.effect(
  "checks every project with an approved lesson at startup and on each interval, past a failing one",
  () =>
    Effect.gen(function* () {
      yield* seedLessons;
      const checked: Array<string> = [];
      const fiber = yield* LessonRegressionCheck.run.pipe(
        fakeLessons(checked),
        withEnv({ T3CODE_FACTORY: "1", T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS: "2" }),
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.millis(1));
      assert.deepStrictEqual(checked, ["proj-broken", "proj-shop"]);
      yield* TestClock.adjust(Duration.hours(1));
      assert.strictEqual(checked.length, 2);
      yield* TestClock.adjust(Duration.hours(1));
      assert.deepStrictEqual(checked, ["proj-broken", "proj-shop", "proj-broken", "proj-shop"]);
      yield* Fiber.interrupt(fiber);

      const once = yield* LessonRegressionCheck.checkOnce.pipe(fakeLessons([]));
      assert.deepStrictEqual(
        once.map((lesson) => lesson.lessonId),
        ["lesson:proj-shop"],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("does not run while Factory is off or the check is turned off", () =>
  Effect.gen(function* () {
    yield* seedLessons;
    const checked: Array<string> = [];
    for (const env of [
      {},
      { T3CODE_FACTORY: "1", T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS: "0" },
    ])
      yield* LessonRegressionCheck.run.pipe(fakeLessons(checked), withEnv(env));
    assert.deepStrictEqual(checked, []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
