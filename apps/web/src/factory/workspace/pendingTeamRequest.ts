import {
  type EnvironmentId,
  FactoryTeamCommand,
  type FactoryTeamRequest,
  type ProjectId,
  type SteeringAuthorId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  readLocalStorageValue,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "../../hooks/useLocalStorage";

export type StartCommand = Extract<FactoryTeamCommand, { action: "start" }>;

// A start can still be on its way to being recorded after its reply is lost.
const IN_FLIGHT_MS = 2 * 60_000;

const Pending = Schema.Struct({ command: FactoryTeamCommand, sentAt: Schema.Number });
export interface PendingStart {
  readonly command: StartCommand;
  readonly sentAt: number;
}

/** People can share a browser, so each request belongs to whoever sent it. */
export interface PendingScope {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly actorId: SteeringAuthorId;
}

const keyFor = ({ environmentId, projectId, actorId }: PendingScope) =>
  `t3code:team-request-pending:${JSON.stringify([environmentId, projectId, actorId])}`;

export function readPendingStart(scope: PendingScope) {
  const saved = readLocalStorageValue(keyFor(scope), null, Schema.NullOr(Pending));
  if (saved?.command.action !== "start") return undefined;
  return { command: saved.command, sentAt: saved.sentAt } satisfies PendingStart;
}

/** Storage can be full or blocked. The open dialog still holds the request then. */
export function savePendingStart(scope: PendingScope, pending: PendingStart | undefined) {
  const key = keyFor(scope);
  try {
    if (pending) setLocalStorageItem(key, pending, Pending);
    else removeLocalStorageItem(key);
  } catch (error) {
    console.error("Could not save the unconfirmed team request.", error);
  }
}

/** Another tab may have saved its own request since, which this one must leave alone. */
export function settlePendingStart(
  scope: PendingScope,
  settled: PendingStart,
  next: PendingStart | undefined,
) {
  if (readPendingStart(scope)?.command.requestId === settled.command.requestId)
    savePendingStart(scope, next);
}

/** Whether a fresh history settles if the server has the request, either way. */
export const historySettles = (
  { command, sentAt }: PendingStart,
  requests: readonly FactoryTeamRequest[],
) =>
  requests.some(({ requestId }) => requestId === command.requestId) ||
  Date.now() - sentAt > IN_FLIGHT_MS;
