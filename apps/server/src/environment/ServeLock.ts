import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { lock } from "proper-lockfile";

// The CLI and browser run in separate processes. Hold the lock from inspection through publication.
export const acquireServeLock = Effect.fn("ServeLock.acquire")(function* (baseDir: string) {
  const file = (yield* Path.Path).join(baseDir, "tailscale-serve");
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => lock(file, { realpath: false, stale: 60_000, onCompromised: () => {} }),
      catch: () => "busy" as const,
    }),
    (release) => Effect.promise(() => release().catch(() => undefined)),
  );
});
