import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { raiseOperatorAlertLogged } from "../../notifications/OperatorAlerts.ts";
import { BuilderLessons, type StoredLesson } from "./LessonService.ts";

const DEFAULT_PASS_HOURS = 6;
const MIN_PASS_MINUTES = 15;
const FACTORY_PROPOSER = SteeringAuthorId.make("factory");

const readSetting = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * How often lessons are proposed and checked, from T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS.
 * 0 turns the pass off; anything shorter than 15 minutes runs every 15 minutes. A value that is not
 * a number keeps the default: the pass only proposes and alerts, so running it is the safe side.
 */
export const settings = Effect.gen(function* () {
  const raw = yield* readSetting("T3CODE_FACTORY_LESSON_REGRESSION_CHECK_HOURS");
  const hours = raw === undefined || raw.trim() === "" ? DEFAULT_PASS_HOURS : Number(raw);
  if (hours === 0) return Option.none();
  if (!Number.isFinite(hours) || hours < 0) {
    yield* Effect.logWarning("factory.lessons.regression-check-default", {
      action: `Set ${APP_ENV_PREFIX}FACTORY_LESSON_REGRESSION_CHECK_HOURS to a positive number of hours, or 0 to turn the check off.`,
    });
    return Option.some({ interval: Duration.hours(DEFAULT_PASS_HOURS) });
  }
  return Option.some({
    interval: Duration.max(Duration.hours(hours), Duration.minutes(MIN_PASS_MINUTES)),
  });
});

const tableExists = (sql: SqlClient.SqlClient, name: string) =>
  sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${name}`.pipe(
    Effect.map((rows) => rows.length > 0),
  );

/** Projects with a corrected failure that could become a lesson. */
const projectsWithObservations = Effect.fn("LessonRegressionCheck.projectsWithObservations")(
  function* (sql: SqlClient.SqlClient) {
    const recorded = (yield* tableExists(sql, "factory_lesson_observations"))
      ? yield* sql<{ readonly project_id: string }>`
          SELECT DISTINCT project_id FROM factory_lesson_observations
        `
      : [];
    const verified =
      (yield* tableExists(sql, "factory_evidence_verdicts")) &&
      (yield* tableExists(sql, "factory_candidate_manifests"))
        ? yield* sql<{ readonly project_id: string }>`
            SELECT DISTINCT m.project_id FROM factory_evidence_verdicts v
            JOIN factory_candidate_manifests m ON m.run_id = v.run_id
            WHERE v.verdict = 'fail' AND v.invalidated_at_ms IS NULL
          `
        : [];
    return [...new Set([...recorded, ...verified].map((row) => row.project_id))].toSorted();
  },
);

const logFailure = (event: string, projectId: ProjectId) =>
  Effect.catchCause((cause) =>
    Effect.logWarning(event, { projectId, cause }).pipe(Effect.as(undefined)),
  );

/**
 * One pass: propose every lesson that is ready, then flag approved lessons whose failure keeps
 * coming back and alert the owner. One project's failure skips only that project.
 */
export const checkOnce = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lessons = yield* BuilderLessons;
  if (!(yield* tableExists(sql, "factory_lessons"))) return [];
  for (const projectId of (yield* projectsWithObservations(sql)).map((id) => ProjectId.make(id))) {
    const result = yield* lessons
      .proposeReady({ projectId, createdBy: FACTORY_PROPOSER })
      .pipe(logFailure("factory.lessons.propose-failed", projectId));
    for (const lesson of result?.proposed ?? []) {
      yield* Effect.logInfo("factory.lessons.proposed", { projectId, lessonId: lesson.lessonId });
    }
  }
  const projects = yield* sql<{ readonly project_id: string }>`
    SELECT DISTINCT project_id FROM factory_lessons WHERE status = 'approved' ORDER BY project_id
  `;
  const flagged: Array<StoredLesson> = [];
  for (const { project_id } of projects) {
    const projectId = ProjectId.make(project_id);
    const found = yield* lessons
      .flagRegressions(projectId)
      .pipe(logFailure("factory.lessons.regression-check-failed", projectId));
    for (const lesson of found ?? []) {
      yield* raiseOperatorAlertLogged({
        projectId,
        kind: "lesson_flagged",
        subject: lesson.lessonId,
        reason: `${lesson.flaggedReason ?? "Flagged."} It still reaches builders until you withdraw it.`,
        requestId: null,
        runId: null,
      });
      flagged.push(lesson);
    }
  }
  return flagged;
});

/** Runs the pass at startup and then on the configured interval, while Factory is on. */
export const run = Effect.gen(function* () {
  const factoryOn = yield* Config.Boolean("T3CODE_FACTORY").pipe(
    Config.withDefault(false),
    Effect.orElseSucceed(() => false),
  );
  if (!factoryOn) return;
  const enabled = yield* settings;
  if (Option.isNone(enabled)) return;
  yield* checkOnce.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("factory.lessons.regression-check-failed", {
        action: "Check the Factory database. The next pass tries again.",
        cause,
      }),
    ),
    Effect.repeat(Schedule.spaced(enabled.value.interval)),
  );
});

export const layer = Layer.effectDiscard(Effect.forkScoped(run));
