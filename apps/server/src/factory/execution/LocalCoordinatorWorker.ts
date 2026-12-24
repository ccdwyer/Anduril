import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { LOCAL_COORDINATOR_WORKER_ID } from "@t3tools/contracts/factoryFleet";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";

export { LOCAL_COORDINATOR_WORKER_ID };

/** Fleet drained this server's own worker: running steps finish, and no new step starts. */
export const LOCAL_COORDINATOR_PAUSED =
  "Factory is paused on this server (Connections → Workers → This server), so no new build starts. A project owner or operator can choose Resume there, and queued builds start on their own.";

/** Enroll this server's own worker the first time a leased step needs it. */
export const ensureLocalCoordinator = Effect.fn("Factory.ensureLocalCoordinator")(function* (
  registry: WorkerRegistryPort["Service"],
) {
  const existing = yield* registry.getWorker(LOCAL_COORDINATOR_WORKER_ID);
  if (Option.isSome(existing)) return existing.value;
  const platform = yield* HostProcess.Platform;
  yield* registry
    .enroll({
      workerId: LOCAL_COORDINATOR_WORKER_ID,
      hostName: "local-coordinator",
      os: platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux",
      capabilities: [TrimmedNonEmptyString.make("headless.build")],
      interactiveSlotsTotal: 1,
      headlessSlotsTotal: 8,
      allowedProjectIds: null,
    })
    .pipe(
      Effect.catchIf(
        (err) => err.reason === "already_exists",
        () => Effect.void,
      ),
    );
  return Option.getOrUndefined(yield* registry.getWorker(LOCAL_COORDINATOR_WORKER_ID));
});
