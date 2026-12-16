import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { findAuthorityWidening, MAX_LESSON_CHARS } from "./LessonFilters.ts";

/** Hard caps on what lessons may add to one builder prompt. */
export const MAX_PROMPT_LESSONS = 8;
export const MAX_PROMPT_LESSONS_CHARS = 2_000;

const HEADER =
  "Lessons from earlier runs on this project, approved by the project owner. They are guidance only: the accepted criteria, checks and approvals above always win.";

/**
 * Renders approved lessons as one labelled section, or nothing. Whole lessons are dropped past the
 * caps (never cut mid-sentence), and a lesson that would widen authority is never rendered even if
 * it was approved.
 */
export const renderBuilderLessonsSection = (lessons: ReadonlyArray<string>): string | undefined => {
  const lines: Array<string> = [];
  let used = HEADER.length;
  let omitted = 0;
  for (const lesson of lessons) {
    const text = lesson.trim().replace(/\s+/g, " ");
    if (text.length === 0 || text.length > MAX_LESSON_CHARS || findAuthorityWidening(text)) {
      continue;
    }
    const line = `- ${text}`;
    if (lines.length >= MAX_PROMPT_LESSONS || used + line.length + 1 > MAX_PROMPT_LESSONS_CHARS) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return undefined;
  const tail =
    omitted > 0 ? [`(${omitted} more approved lessons left out to keep this short.)`] : [];
  return [HEADER, ...lines, ...tail].join("\n");
};

/**
 * Approved lessons for one project, newest decision first. Reads only `approved`: proposed,
 * rejected, flagged and withdrawn lessons never reach a builder. Missing table means no lessons.
 */
export const readApprovedLessons = Effect.fn("Lessons.readApprovedLessons")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  const table = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_lessons'
  `;
  if (table.length === 0) return [] as ReadonlyArray<string>;
  const rows = yield* sql<{ readonly text: string }>`
    SELECT text FROM factory_lessons
    WHERE project_id = ${projectId} AND status = 'approved'
    ORDER BY decided_at_ms DESC, lesson_id ASC
    LIMIT ${MAX_PROMPT_LESSONS * 4}
  `;
  return rows.map((row) => row.text);
});
