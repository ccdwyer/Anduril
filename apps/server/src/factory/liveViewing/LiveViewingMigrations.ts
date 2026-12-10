import * as Effect from "effect/Effect";

import {
  hasPendingLiveViewingAuthMigrations,
  runLiveViewingAuthMigrations,
} from "./auth/LiveViewingAuthMigrations.ts";

/**
 * Runs the independent Optional Release · Live Viewing SQLite migration ledger
 * (`factory_live_viewing_sql_migrations`).
 * `hasPendingLiveViewingMigrations` stays strictly read-only so `PRAGMA query_only = ON`
 * never attempts a write or acquires a write lock.
 */
export const hasPendingLiveViewingMigrations = Effect.fn(
  "LiveViewingMigrations.hasPendingLiveViewingMigrations",
)(function* () {
  return yield* hasPendingLiveViewingAuthMigrations();
});

export const runLiveViewingMigrations = Effect.fn("LiveViewingMigrations.runLiveViewingMigrations")(
  function* () {
    return yield* runLiveViewingAuthMigrations();
  },
);
