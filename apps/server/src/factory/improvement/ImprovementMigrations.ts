import * as Effect from "effect/Effect";

import {
  hasPendingEvaluationMigrations,
  runEvaluationMigrations,
} from "./evaluation/EvaluationMigrations.ts";
import {
  hasPendingFailureMiningMigrations,
  runFailureMiningMigrations,
} from "./mining/FailureMiningMigrations.ts";
import { hasPendingLessonMigrations, runLessonMigrations } from "./lessons/LessonMigrations.ts";
import { hasPendingMemoryMigrations, runMemoryMigrations } from "../memory/MemoryMigrations.ts";

/**
 * Runs the independent Milestone F SQLite migration ledgers
 * (`factory_memory_sql_migrations`, `factory_failure_mining_sql_migrations`,
 * `factory_evaluation_sql_migrations`, `factory_lesson_sql_migrations`).
 * `hasPendingFMigrations` stays strictly read-only so `PRAGMA query_only = ON` never locks.
 */
export const hasPendingFMigrations = Effect.fn("FMigrations.hasPendingFMigrations")(function* () {
  if (yield* hasPendingMemoryMigrations()) return true;
  if (yield* hasPendingFailureMiningMigrations()) return true;
  if (yield* hasPendingEvaluationMigrations()) return true;
  if (yield* hasPendingLessonMigrations()) return true;
  return false;
});

export const runFMigrations = Effect.fn("FMigrations.runFMigrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  applied.push(...(yield* runMemoryMigrations()));
  applied.push(...(yield* runFailureMiningMigrations()));
  applied.push(...(yield* runEvaluationMigrations()));
  applied.push(...(yield* runLessonMigrations()));
  return applied;
});
