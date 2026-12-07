import {
  type OrchestrationV2Command,
  type OrchestrationV2CreationSource,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationV2ThreadLaunchInput,
  ScheduledTaskError,
  type ScheduledTaskId,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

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

/**
 * A client's scheduled task names the source and actor its runs dispatch with, so it is held to
 * the same allowlist, and only a person may own one. Editing a task may repeat the source it
 * already has, as the mobile app does, since that names nothing new.
 */
export const checkClientScheduledTaskProvenance = Effect.fn(
  "FactoryClientProvenance.checkScheduledTask",
)(function* (
  input: ScheduledTaskUpsertInput,
  storedSource: (
    id: ScheduledTaskId,
  ) => Effect.Effect<OrchestrationV2CreationSource | undefined, ScheduledTaskError>,
) {
  if (!(yield* factoryEnabled)) return;
  // Only on an edit that must find its task, so a task deleted after this read is not recreated.
  const echoed =
    input.id !== undefined &&
    input.requireExisting === true &&
    input.creationSource !== undefined &&
    sourceRefusal(input.creationSource) !== undefined &&
    (yield* storedSource(input.id)) === input.creationSource;
  const refusal =
    (echoed ? undefined : sourceRefusal(input.creationSource)) ??
    (input.createdBy === undefined || input.createdBy === "user"
      ? undefined
      : `A client command cannot name the actor "${input.createdBy}".`);
  if (refusal === undefined) return;
  return yield* new ScheduledTaskError({
    ...(input.id === undefined ? {} : { taskId: input.id }),
    message: `${refusal} The factory refuses it.`,
  });
});
