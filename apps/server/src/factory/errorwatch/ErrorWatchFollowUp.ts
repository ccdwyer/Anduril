import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";

import { ErrorWatchBlame } from "./ErrorWatchBlame.ts";
import { ErrorWatchProposer } from "./ErrorWatchProposals.ts";

type Job =
  | { readonly _tag: "project"; readonly projectId: ProjectId }
  | { readonly _tag: "drained"; readonly done: Deferred.Deferred<void> };

/**
 * Runs blame, then proposals, for a project after a delivery recorded a new (error, release)
 * pair. It runs on its own fiber, outside the entrance's 5-second observer window, one pass at a
 * time; scheduling a project that is already waiting adds nothing. A pass lost to a restart or a
 * failed lookup leaves its links pending, so a periodic sweep schedules those projects again.
 */
export class ErrorWatchFollowUp extends Context.Service<
  ErrorWatchFollowUp,
  {
    readonly schedule: (projectId: ProjectId) => Effect.Effect<void>;
    /** Completes once every pass scheduled before it has finished. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/factory/errorwatch/ErrorWatchFollowUp") {}

export const ERROR_WATCH_RESWEEP = Duration.minutes(5);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const blame = yield* ErrorWatchBlame;
  const proposer = yield* ErrorWatchProposer;
  const jobs = yield* Queue.unbounded<Job>();
  const waiting = new Set<ProjectId>();

  const pass = Effect.fn("ErrorWatchFollowUp.pass")(function* (projectId: ProjectId) {
    yield* blame.blamePending(projectId);
    yield* proposer.proposeAssigned(projectId);
  });

  const runJob = (job: Job) =>
    job._tag === "drained"
      ? Deferred.succeed(job.done, undefined)
      : Effect.suspend(() => {
          // Cleared before the pass, so a delivery during it schedules one more.
          waiting.delete(job.projectId);
          return pass(job.projectId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Error watch could not finish a blame pass; it stays pending", {
                projectId: job.projectId,
                cause,
              }),
            ),
          );
        });

  yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.take(jobs), runJob)));

  const schedule = (projectId: ProjectId) =>
    Effect.suspend(() => {
      if (waiting.has(projectId)) return Effect.void;
      waiting.add(projectId);
      return Queue.offer(jobs, { _tag: "project", projectId }).pipe(Effect.asVoid);
    });

  const sweep = Effect.gen(function* () {
    const pending = yield* sql<{ project_id: ProjectId }>`
      SELECT DISTINCT project_id FROM factory_error_watch_links WHERE blame_status = 'pending'
    `;
    yield* Effect.forEach(pending, (row) => schedule(row.project_id), { discard: true });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Error watch could not look for links still waiting for blame", { cause }),
    ),
  );
  yield* Effect.forkScoped(
    Effect.forever(Effect.andThen(Effect.sleep(ERROR_WATCH_RESWEEP), sweep)),
  );

  const drain = Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    yield* Queue.offer(jobs, { _tag: "drained", done });
    yield* Deferred.await(done);
  });

  return ErrorWatchFollowUp.of({ schedule, drain });
});

export const layer: Layer.Layer<
  ErrorWatchFollowUp,
  never,
  ErrorWatchBlame | ErrorWatchProposer | SqlClient.SqlClient
> = Layer.effect(ErrorWatchFollowUp, make);
