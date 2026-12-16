import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import { ProjectId } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { BuilderLessons, type StoredLesson } from "./LessonService.ts";

export const DEFAULT_REGRESSION_CHECK_HOURS = 6;

const readSetting = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * How often approved lessons are checked for a returning failure, from
 * T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS. 0 turns the check off. A value that is not a number
 * keeps the default: the check only ever stops lessons, so running it is the safe side.
 */
export const settings = Effect.gen(function* () {
  const raw = yield* readSetting("T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS");
  const hours =
    raw === undefined || raw.trim() === "" ? DEFAULT_REGRESSION_CHECK_HOURS : Number(raw);
  if (hours === 0) return Option.none();
  if (!Number.isFinite(hours) || hours < 0) {
    yield* Effect.logWarning("factory.lessons.regression-check-default", {
      action: `Set ${APP_ENV_PREFIX}FACTORY_LESSON_REGRESSION_CHECK_HOURS to a positive number of hours, or 0 to turn the check off.`,
    });
    return Option.some({ interval: Duration.hours(DEFAULT_REGRESSION_CHECK_HOURS) });
  }
  return Option.some({ interval: Duration.hours(hours) });
});

/** One pass over every project with an approved lesson. One project's failure skips only it. */
export const checkOnce = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lessons = yield* BuilderLessons;
  const [table] = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_lessons'
  `;
  if (table === undefined) return [];
  const projects = yield* sql<{ readonly project_id: string }>`
    SELECT DISTINCT project_id FROM factory_lessons WHERE status = 'approved' ORDER BY project_id
  `;
  const flagged: Array<StoredLesson> = [];
  for (const { project_id } of projects) {
    const projectId = ProjectId.make(project_id);
    const found = yield* lessons
      .flagRegressions(projectId)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("factory.lessons.regression-check-failed", { projectId, cause }).pipe(
            Effect.as([]),
          ),
        ),
      );
    for (const lesson of found) {
      yield* Effect.logInfo("factory.lessons.flagged", {
        projectId,
        lessonId: lesson.lessonId,
        reason: lesson.flaggedReason,
      });
      flagged.push(lesson);
    }
  }
  return flagged;
});

/** Runs the check at startup and then on the configured interval, while Factory is on. */
export const run = Effect.gen(function* () {
  if ((yield* readSetting("T3CODE_FACTORY")) !== "1") return;
  const enabled = yield* settings;
  if (Option.isNone(enabled)) return;
  yield* checkOnce.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("factory.lessons.regression-check-failed", {
        action:
          "Check the Factory database. Approved lessons keep reaching builders until a pass succeeds.",
        cause,
      }),
    ),
    Effect.repeat(Schedule.spaced(enabled.value.interval)),
  );
});

export const layer = Layer.effectDiscard(Effect.forkScoped(run));
