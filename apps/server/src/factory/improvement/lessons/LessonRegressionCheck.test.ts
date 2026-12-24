import { assert, it } from "@effect/vitest";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryImprovementError } from "@t3tools/contracts/factoryImprovement";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { runInterpreterMigrations } from "../../interpreter/InterpreterMigrations.ts";
import { runFactoryPluginMigrations } from "../../plugins/host/PluginMigrations.ts";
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
  flaggedReason:
    "The failure this lesson targets came back in 2 independent runs that were shown it.",
});

/** What the pass asked for, in order; `proj-broken` always fails. */
const fakeLessons = (checked: Array<string>) =>
  Effect.provideService(
    BuilderLessons,
    BuilderLessons.of({
      recordObservation: () => Effect.die("unused"),
      report: () => Effect.die("unused"),
      list: () => Effect.die("unused"),
      proposeReady: ({ projectId, createdBy }) => {
        checked.push(`propose ${projectId} by ${createdBy}`);
        return projectId === "proj-broken"
          ? Effect.fail(new FactoryImprovementError({ reason: "store", message: "locked" }))
          : Effect.succeed({ proposed: [], skipped: [] });
      },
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
  yield* runFactoryPluginMigrations();
  yield* runInterpreterMigrations();
  yield* runLessonMigrations();
  const sql = yield* SqlClient.SqlClient;
  for (const project of ["proj-broken", "proj-new"]) {
    yield* sql`INSERT INTO factory_lesson_observations (observation_id, project_id, source_kind,
      signature, text, request_id, failing_run_id, failing_head_sha, corrective_head_sha,
      passing_run_id, observed_at_ms)
      VALUES (${`obs-${project}`}, ${project}, 'review_correction', 'sig', 'text', 'req', 'run-1',
        'head-1', 'head-2', 'run-2', 1)`;
  }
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
  "the interval defaults to 6 hours, takes an override, turns off at 0, ignores junk and never runs more than every 15 minutes",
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
      assert.deepStrictEqual(
        yield* hours({ T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS: "0.01" }),
        Option.some(0.25),
      );
    }),
);

it.effect(
  "proposes and checks at startup and on each interval, past a failing project, and alerts the owner to each flag",
  () =>
    Effect.gen(function* () {
      yield* seedLessons;
      const checked: Array<string> = [];
      const fiber = yield* LessonRegressionCheck.run.pipe(
        fakeLessons(checked),
        withEnv({ T3CODE_FACTORY: "true", T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS: "2" }),
        Effect.forkChild,
      );
      const pass = [
        "propose proj-broken by factory",
        "propose proj-new by factory",
        "proj-broken",
        "proj-shop",
      ];
      yield* TestClock.adjust(Duration.millis(1));
      assert.deepStrictEqual(checked, pass);
      yield* TestClock.adjust(Duration.hours(1));
      assert.strictEqual(checked.length, pass.length);
      yield* TestClock.adjust(Duration.hours(1));
      assert.deepStrictEqual(checked, [...pass, ...pass]);
      yield* Fiber.interrupt(fiber);
      const sql = yield* SqlClient.SqlClient;
      const alerts = yield* sql<{ readonly kind: string; readonly subject: string }>`
        SELECT DISTINCT kind, subject FROM factory_operator_alerts`;
      assert.deepStrictEqual(alerts, [{ kind: "lesson_flagged", subject: "lesson:proj-shop" }]);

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
      { T3CODE_FACTORY: "false" },
      { T3CODE_FACTORY: "true", T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS: "0" },
    ])
      yield* LessonRegressionCheck.run.pipe(fakeLessons(checked), withEnv(env));
    assert.deepStrictEqual(checked, []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
