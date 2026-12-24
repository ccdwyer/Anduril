import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2Command,
  type OrchestrationV2CreationSource,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ScheduledTask,
  ScheduledTaskError,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

import {
  type ScheduledTaskService,
  scheduledTaskIdForCommand,
} from "../../scheduledTasks/ScheduledTaskService.ts";

/**
 * The sources a person's client may name (Fable 2026-12-06 17:41 UTC). An allowlist: a source
 * upstream adds later is refused until someone decides otherwise, and a test fails when one is added.
 */
export const CLIENT_CREATION_SOURCES: Readonly<Record<OrchestrationV2CreationSource, boolean>> = {
  web: true,
  mobile: true,
  mcp: false,
  provider: false,
  server: false,
};

const sourceRefusal = (source: string | undefined): string | undefined =>
  source !== undefined &&
  !(
    Object.hasOwn(CLIENT_CREATION_SOURCES, source) &&
    CLIENT_CREATION_SOURCES[source as OrchestrationV2CreationSource]
  )
    ? `A client command cannot name the source "${source}".`
    : undefined;

/** Why a client's command is refused, or undefined when its provenance is a person's. */
export const clientProvenanceRefusal = (command: OrchestrationV2Command): string | undefined => {
  const refused = sourceRefusal("creationSource" in command ? command.creationSource : undefined);
  if (refused !== undefined) return refused;
  const scheduled =
    ("scheduledTaskId" in command && command.scheduledTaskId !== undefined) ||
    (command.type === "thread.create" && command.initialMessage?.scheduledTaskId !== undefined);
  return scheduled ? "A client command cannot name a scheduled task." : undefined;
};

// A flag that cannot be read counts as on.
const factoryEnabled = Effect.gen(function* () {
  const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
  return enabled;
}).pipe(Effect.orElseSucceed(() => true));

/**
 * With `T3CODE_FACTORY=1`, on the client dispatch path, whether or not a request is active: a
 * client cannot label its command as coming from the server, an agent or a scheduled task.
 */
export const checkClientProvenance = Effect.fn("FactoryClientProvenance.check")(function* (
  command: OrchestrationV2Command,
) {
  if (!(yield* factoryEnabled)) return;
  const refusal = clientProvenanceRefusal(command);
  if (refusal === undefined) return;
  return yield* new OrchestrationV2DispatchCommandError({
    commandId: command.commandId,
    commandType: command.type,
    message: `${refusal} The factory refuses it.`,
  });
});

/** The same check on the client's thread launch, which names its source but no scheduled task. */
export const checkClientLaunchProvenance = Effect.fn("FactoryClientProvenance.checkLaunch")(
  function* (input: OrchestrationV2ThreadLaunchInput) {
    if (!(yield* factoryEnabled)) return;
    const refusal = sourceRefusal(input.creationSource);
    if (refusal === undefined) return;
    return yield* new OrchestrationV2ThreadLaunchError({
      commandId: input.commandId,
      projectId: input.projectId,
      message: `${refusal} The factory refuses it.`,
    });
  },
);

/** The stored labels of a task a client edits; undefined when it does not exist. */
type StoredTask = Pick<ScheduledTask, "createdBy" | "creationSource"> | undefined;

const AGENT_TASK_REFUSAL =
  "This task was created by an agent, not by a person in Anduril, so it cannot be edited while " +
  "the factory is on. You can delete it and create a new one.";

/**
 * A client's scheduled task names the source and actor its runs dispatch with, so it is held to
 * the same allowlist, and only a person may own one. A client cannot edit a task an agent made
 * (Fable 2026-12-07 20:54 UTC): its runs would send the person's text under the agent's labels.
 */
export const checkClientScheduledTaskProvenance = Effect.fn(
  "FactoryClientProvenance.checkScheduledTask",
)(function* (
  input: ScheduledTaskUpsertInput,
  storedTask: (id: ScheduledTaskId) => Effect.Effect<StoredTask, ScheduledTaskError>,
) {
  if (!(yield* factoryEnabled)) return;
  // The task the save edits, resolved as `ScheduledTaskService.upsert` resolves it (Sol S1).
  const id =
    input.id ??
    (input.commandId === undefined ? undefined : scheduledTaskIdForCommand(input.commandId));
  const stored = id === undefined ? undefined : yield* storedTask(id);
  if (
    stored !== undefined &&
    (stored.createdBy !== "user" || sourceRefusal(stored.creationSource) !== undefined)
  ) {
    return yield* new ScheduledTaskError({ taskId: id, message: AGENT_TASK_REFUSAL });
  }
  const refusal =
    sourceRefusal(input.creationSource) ??
    (input.createdBy === undefined || input.createdBy === "user"
      ? undefined
      : `A client command cannot name the actor "${input.createdBy}".`);
  if (refusal === undefined) return;
  return yield* new ScheduledTaskError({
    ...(input.id === undefined ? {} : { taskId: input.id }),
    message: `${refusal} The factory refuses it.`,
  });
});

type ScheduledTasks = ScheduledTaskService["Service"];

/**
 * The scheduled-task calls a client makes. Only saving is checked: a person can always pause or
 * delete a task, whoever made it (Fable 20:54 UTC condition 1).
 */
export const clientScheduledTasks = (service: ScheduledTasks): ScheduledTasks => ({
  ...service,
  upsert: (input) =>
    checkClientScheduledTaskProvenance(input, (id) =>
      service.list().pipe(Effect.map((result) => result.tasks.find((task) => task.id === id))),
    ).pipe(Effect.andThen(() => service.upsert(input))),
});
