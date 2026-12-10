import * as Effect from "effect/Effect";

import {
  hasPendingAuthoringMigrations,
  runAuthoringMigrations,
} from "../authoring/registry/AuthoringMigrations.ts";
import {
  hasPendingInterpreterMigrations,
  runInterpreterMigrations,
} from "../interpreter/InterpreterMigrations.ts";

/**
 * Runs both independent Milestone D SQLite ledgers (`factory_authoring_sql_migrations`,
 * `factory_interpreter_sql_migrations`). `hasPendingDMigrations` stays read-only under `query_only`.
 */
export const hasPendingDMigrations = Effect.fn("DMigrations.hasPendingDMigrations")(function* () {
  if (yield* hasPendingAuthoringMigrations()) return true;
  if (yield* hasPendingInterpreterMigrations()) return true;
  return false;
});

export const runDMigrations = Effect.fn("DMigrations.runDMigrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  applied.push(...(yield* runAuthoringMigrations()));
  applied.push(...(yield* runInterpreterMigrations()));
  return applied;
});
