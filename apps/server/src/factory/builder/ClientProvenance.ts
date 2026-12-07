import {
  type OrchestrationV2Command,
  type OrchestrationV2CreationSource,
  OrchestrationV2DispatchCommandError,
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

/** Why a client's command is refused, or undefined when its provenance is a person's. */
export const clientProvenanceRefusal = (command: OrchestrationV2Command): string | undefined => {
  const source = "creationSource" in command ? command.creationSource : undefined;
  if (
    source !== undefined &&
    !(Object.hasOwn(CLIENT_CREATION_SOURCES, source) && CLIENT_CREATION_SOURCES[source])
  ) {
    return `A client command cannot name the source "${source}".`;
  }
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
