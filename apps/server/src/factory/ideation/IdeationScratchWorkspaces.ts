// oxlint-disable effecttsgo/node-builtin-import -- The sweep checks whether a project's worktree root is still mounted.
import * as NodeFS from "node:fs";

import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveServerProjectWorkspaceBinding } from "../execution/ProjectWorkspaceBinding.ts";
import { WorktreeSessionCoordinator } from "../execution/WorktreeSessionCoordinator.ts";

export interface ScratchSweepResult {
  readonly removed: ReadonlyArray<string>;
  readonly kept: ReadonlyArray<{ readonly workspacePath: string; readonly reason: string }>;
}

/**
 * Owns the lifetime of ideation's scratch checkouts. Git removal and storage cleanup refuse a
 * marked checkout, so a leftover from a crash is only ever removed here.
 */
export class IdeationScratchWorkspaces extends Context.Service<
  IdeationScratchWorkspaces,
  {
    /** Keeps the session's checkout from being swept while `effect` runs. */
    readonly whileBusy: <A, E, R>(
      sessionId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * `all_idle` (at boot) removes every checkout with no turn running in this process;
     * `ended` removes those whose session is ready for build or gone.
     */
    readonly sweep: (mode: "all_idle" | "ended") => Effect.Effect<ScratchSweepResult>;
  }
>()("t3/factory/ideation/IdeationScratchWorkspaces") {}

export const SWEEP_INTERVAL = "10 minutes";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* WorktreeSessionCoordinator;
  const busy = new Map<string, number>();
  // Marking a session busy and removing its checkout never interleave.
  const lock = yield* Semaphore.make(1);

  const whileBusy: IdeationScratchWorkspaces["Service"]["whileBusy"] = (sessionId, effect) =>
    Effect.acquireUseRelease(
      lock.withPermits(1)(Effect.sync(() => busy.set(sessionId, (busy.get(sessionId) ?? 0) + 1))),
      () => effect,
      () =>
        Effect.sync(() => {
          const left = (busy.get(sessionId) ?? 1) - 1;
          if (left === 0) busy.delete(sessionId);
          else busy.set(sessionId, left);
        }),
    );

  const assertIdle = (sessionId: string) =>
    Effect.suspend(() =>
      busy.has(sessionId)
        ? Effect.fail({ message: "An ideation turn is still running in it." })
        : Effect.void,
    );

  const sweep = Effect.fn("IdeationScratchWorkspaces.sweep")(function* (
    mode: "all_idle" | "ended",
  ) {
    const sessions = yield* sql<{
      readonly sessionId: string;
      readonly projectId: string;
      readonly stage: string;
    }>`
      SELECT session_id AS sessionId, project_id AS projectId, stage
      FROM factory_ideation_sessions`.pipe(Effect.orElseSucceed(() => []));
    const stages = new Map(sessions.map((session) => [session.sessionId, session.stage]));
    const removed: Array<string> = [];
    const kept: Array<{ workspacePath: string; reason: string }> = [];
    for (const projectId of new Set(sessions.map((session) => session.projectId))) {
      const binding = yield* resolveServerProjectWorkspaceBinding(projectId, Option.some(sql)).pipe(
        Effect.orElseSucceed(() => null),
      );
      // An absent root is more likely an unmounted volume than a removed checkout.
      if (!binding?.repoPath || !binding.worktreeRoot || !NodeFS.existsSync(binding.worktreeRoot))
        continue;
      const target = { repoPath: binding.repoPath, worktreeRoot: binding.worktreeRoot };
      const listed = yield* coordinator
        .listScratchWorkspaces(target)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not list ideation checkouts", { projectId, error }).pipe(
              Effect.as([]),
            ),
          ),
        );
      for (const { workspacePath, sessionId } of listed) {
        if (sessionId === null) {
          kept.push({ workspacePath, reason: "Not made by Factory." });
          continue;
        }
        const stage = stages.get(sessionId);
        if (mode === "ended" && stage !== undefined && stage !== "ready_for_build") continue;
        const outcome = yield* lock
          .withPermits(1)(
            coordinator.cleanupScratchWorkspace({
              ...target,
              sessionId,
              assertIdle: assertIdle(sessionId),
            }),
          )
          .pipe(Effect.result);
        if (outcome._tag === "Success") removed.push(workspacePath);
        else kept.push({ workspacePath, reason: outcome.failure.message });
      }
    }
    if (removed.length > 0 || kept.length > 0)
      yield* Effect.logInfo("Swept ideation checkouts", { mode, removed, kept });
    return { removed, kept };
  });

  return IdeationScratchWorkspaces.of({ whileBusy, sweep });
});

export const layer = Layer.effect(IdeationScratchWorkspaces, make);

/**
 * Off unless T3CODE_FACTORY=1. Leftovers from before a restart go before any round can run,
 * then ended sessions are swept on a timer.
 */
export const layerWithSweeps = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    if (!enabled) return;
    const scratch = yield* IdeationScratchWorkspaces;
    yield* scratch.sweep("all_idle");
    yield* scratch
      .sweep("ended")
      .pipe(
        Effect.delay(SWEEP_INTERVAL),
        Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
        Effect.forkScoped,
      );
  }),
).pipe(Layer.provideMerge(layer));
