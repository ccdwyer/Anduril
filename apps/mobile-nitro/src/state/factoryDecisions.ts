// @effect-diagnostics globalTimers:off - The retry backoff runs outside an Effect runtime.
import {
  createFactoryDecisionOutbox,
  type QueuedFactoryDecision,
  type RpcAttempt,
  type SessionBinding,
} from "@t3tools/client-runtime/state/factory-decision-outbox";
import { createFactoryDecisionEnvironmentAtoms } from "@t3tools/client-runtime/state/factory-decisions";
import { createFactoryWorkEnvironmentAtoms } from "@t3tools/client-runtime/state/factory-work";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { environmentCatalog } from "./environmentCatalog.ts";
import { environmentPresentations } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, sessionHasScope } from "./server.ts";
import { workspaceConnections } from "./threadList.ts";

export const factoryDecisionEnvironment =
  createFactoryDecisionEnvironmentAtoms(connectionAtomRuntime);

/** Who this session is in Factory, and the work items it may read. */
export const factoryWork = createFactoryWorkEnvironmentAtoms(connectionAtomRuntime);

const OUTBOX_FILE = "factory-decision-outbox.json";

type CommandResult<A> =
  | { readonly _tag: "Success"; readonly value: A }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> };

const toAttempt = <A>(result: CommandResult<A>): RpcAttempt<A> =>
  result._tag === "Success"
    ? result
    : {
        _tag: "Failure",
        error: Cause.squash(result.cause),
        interrupted: Cause.hasInterrupts(result.cause),
      };

const environmentConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(workspaceConnections.environmentsAtom).some(
      (environment) =>
        environment.environmentId === environmentId && environment.connectionState === "connected",
    ),
  ),
);

/** Connected, and this session may operate the environment. */
export const environmentReadyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentConnectedAtom(environmentId)) &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      ),
  ),
);

/**
 * This device's session with the host, from the host's last answer: a queued decision belongs to
 * the session that made it, and a sign-out, revocation or new pairing ends or replaces it.
 */
const sessionBindingAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): SessionBinding => {
    // A revoked device cannot reconnect, so its last session answer would otherwise stand.
    if (get(environmentPresentations.presentationAtom(environmentId))?.connection.credentialRefused)
      return { _tag: "Ended" };
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (!AsyncResult.isSuccess(session)) return { _tag: "Unknown" };
    if (!sessionGrantsScope(session.value, AuthOrchestrationOperateScope)) return { _tag: "Ended" };
    return session.value.sessionId === undefined
      ? { _tag: "Unknown" }
      : { _tag: "Current", sessionId: session.value.sessionId };
  }),
);

export const factoryDecisionOutbox = createFactoryDecisionOutbox({
  load: () => t3Platform().readCacheFile(OUTBOX_FILE),
  save: (raw) => t3Platform().writeCacheFile(OUTBOX_FILE, raw),
  decide: (environmentId, input) =>
    runAtomCommand(
      appAtomRegistry,
      factoryDecisionEnvironment.decide,
      { environmentId, input },
      { reportFailure: false },
    ).then(toAttempt),
  getDecision: (environmentId, decisionId) =>
    runAtomCommand(
      appAtomRegistry,
      factoryDecisionEnvironment.readDecision,
      { environmentId, input: { decisionId } },
      { reportFailure: false },
    ).then((result) =>
      toAttempt(result._tag === "Success" ? { ...result, value: result.value.decision } : result),
    ),
  whoami: (environmentId) =>
    runAtomCommand(
      appAtomRegistry,
      factoryWork.readWhoami,
      { environmentId, input: {} },
      { reportFailure: false },
    ).then((result) =>
      toAttempt(
        result._tag === "Success"
          ? { ...result, value: { actorId: result.value.principal.actorId } }
          : result,
      ),
    ),
  isReady: (environmentId) => appAtomRegistry.get(environmentReadyAtom(environmentId)),
  session: (environmentId) => appAtomRegistry.get(sessionBindingAtom(environmentId)),
  notSentMessage: () =>
    mNow(msg("Not sent: this device can no longer approve work on this computer.")),
  mintCommandId: () => `decide:${randomUUID()}`,
  now: () => Date.now(),
  schedule: (run, delayMs) => {
    setTimeout(run, delayMs);
  },
});

/** The queued and refused decisions, for the cards that show them. */
export const factoryDecisionOutboxAtom = Atom.make<ReadonlyArray<QueuedFactoryDecision>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:factory-decision-outbox"),
);

/** Unsent decisions that could go, or must stop, now; a change here flushes. */
const sendableAtom = Atom.make((get) =>
  get(factoryDecisionOutboxAtom)
    .filter((entry) => {
      if (entry.outcome !== undefined) return false;
      const session = get(sessionBindingAtom(entry.environmentId));
      return (
        session._tag === "Ended" ||
        (session._tag === "Current" && session.sessionId !== entry.sessionId) ||
        get(environmentReadyAtom(entry.environmentId))
      );
    })
    .map((entry) => `${entry.environmentId}:${entry.decisionId}`)
    .join("\u0000"),
);

/** Every way an environment leaves the catalog drops what was queued for it. */
function forgetRemovedEnvironments() {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return;
  const removed = new Set(
    appAtomRegistry
      .get(factoryDecisionOutboxAtom)
      .map((entry) => entry.environmentId)
      .filter((environmentId) => !catalog.entries.has(environmentId)),
  );
  for (const environmentId of removed) void factoryDecisionOutbox.forgetEnvironment(environmentId);
}

let started: Promise<void> | undefined;

/** Restores decisions saved before the app last closed and sends them when their machine is back. */
export function startFactoryDecisionOutbox(): Promise<void> {
  started ??= (() => {
    factoryDecisionOutbox.subscribe((entries) =>
      appAtomRegistry.set(factoryDecisionOutboxAtom, entries),
    );
    return factoryDecisionOutbox.start().then(() => {
      appAtomRegistry.subscribe(sendableAtom, () => factoryDecisionOutbox.flush(), {
        immediate: true,
      });
      appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, forgetRemovedEnvironments, {
        immediate: true,
      });
    });
  })();
  return started;
}
