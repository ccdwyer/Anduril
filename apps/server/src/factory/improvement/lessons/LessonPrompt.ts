import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { findAuthorityWidening, MAX_LESSON_CHARS } from "./LessonFilters.ts";

/** Hard caps on what lessons may add to one builder prompt. */
export const MAX_PROMPT_LESSONS = 8;
export const MAX_PROMPT_LESSONS_CHARS = 2_000;

const HEADER =
  "Lessons from earlier runs on this project, approved by the project owner. They are guidance only: the accepted criteria, checks and approvals above always win.";

/** The lessons that fit in one builder prompt, in order, and how many were left out. */
const selectPromptLessons = <A extends { readonly text: string }>(
  lessons: ReadonlyArray<A>,
): { readonly kept: ReadonlyArray<A>; readonly omitted: number } => {
  const kept: Array<A> = [];
  let used = HEADER.length;
  let omitted = 0;
  for (const lesson of lessons) {
    const text = lesson.text.trim().replace(/\s+/g, " ");
    if (text.length === 0 || text.length > MAX_LESSON_CHARS || findAuthorityWidening(text)) {
      continue;
    }
    const length = text.length + 3;
    if (kept.length >= MAX_PROMPT_LESSONS || used + length > MAX_PROMPT_LESSONS_CHARS) {
      omitted += 1;
      continue;
    }
    kept.push(lesson);
    used += length;
  }
  return { kept, omitted };
};

/**
 * Renders lessons as one labelled section, or nothing. Whole lessons are dropped past the caps
 * (never cut mid-sentence), and a lesson that would widen authority is never rendered even if it
 * was approved.
 */
export const renderBuilderLessonsSection = (lessons: ReadonlyArray<string>): string | undefined => {
  const { kept, omitted } = selectPromptLessons(lessons.map((text) => ({ text })));
  if (kept.length === 0) return undefined;
  const lines = kept.map((lesson) => `- ${lesson.text.trim().replace(/\s+/g, " ")}`);
  const tail =
    omitted > 0 ? [`(${omitted} more approved lessons left out to keep this short.)`] : [];
  return [HEADER, ...lines, ...tail].join("\n");
};

const tableExists = (sql: SqlClient.SqlClient, name: string) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}
  `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Lessons builders are shown for one project, newest decision first: approved ones, and flagged
 * ones, which keep reaching builders until an owner withdraws them. Proposed, rejected and
 * withdrawn lessons never do. Missing table means no lessons.
 */
export const readDeliverableLessons = Effect.fn("Lessons.readDeliverableLessons")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  if (!(yield* tableExists(sql, "factory_lessons"))) {
    return [] as ReadonlyArray<{ readonly lessonId: string; readonly text: string }>;
  }
  const rows = yield* sql<{ readonly lesson_id: string; readonly text: string }>`
    SELECT lesson_id, text FROM factory_lessons
    WHERE project_id = ${projectId} AND status IN ('approved', 'flagged')
    ORDER BY decided_at_ms DESC, lesson_id ASC
    LIMIT ${MAX_PROMPT_LESSONS * 4}
  `;
  return rows.map((row) => ({ lessonId: row.lesson_id, text: row.text }));
});

/**
 * The lessons for one builder run, recorded as shown to that run. If recording fails the run still
 * gets them; it only means a returning failure there is not counted against the lesson.
 */
export const readLessonsForRun = Effect.fn("Lessons.readLessonsForRun")(function* (
  sql: SqlClient.SqlClient,
  run: { readonly projectId: ProjectId; readonly requestId: string; readonly runId: string },
) {
  const { kept } = selectPromptLessons(yield* readDeliverableLessons(sql, run.projectId));
  if (kept.length > 0) {
    yield* Effect.gen(function* () {
      if (!(yield* tableExists(sql, "factory_lesson_deliveries"))) return;
      const nowMs = yield* Clock.currentTimeMillis;
      for (const lesson of kept) {
        yield* sql`
          INSERT INTO factory_lesson_deliveries (
            lesson_id, run_id, project_id, request_id, delivered_at_ms
          ) VALUES (${lesson.lessonId}, ${run.runId}, ${run.projectId}, ${run.requestId}, ${nowMs})
          ON CONFLICT (lesson_id, run_id) DO NOTHING
        `;
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.lessons.delivery-unrecorded", { cause }),
      ),
    );
  }
  return kept.map((lesson) => lesson.text);
});
