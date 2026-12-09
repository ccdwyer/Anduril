import * as Effect from "effect/Effect";

/**
 * Optional Release · Live Viewing Wave 0 migration seam (strictly read-only no-op under
 * `PRAGMA query_only = ON`; Wave 1 builders add independent SQLite tables behind these entrypoints).
 */
export const hasPendingLiveViewingMigrations = Effect.fn(
  "LiveViewingMigrations.hasPendingLiveViewingMigrations",
)(() => Effect.succeed(false));

export const runLiveViewingMigrations = Effect.fn("LiveViewingMigrations.runLiveViewingMigrations")(
  () => Effect.void,
);
