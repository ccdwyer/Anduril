import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import {
  FactoryTeamCommand,
  type FactoryTeamRequest,
} from "@t3tools/contracts/factoryTeamRequests";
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

function readStart(key: string) {
  const saved = readLocalStorageValue(key, null, Schema.NullOr(Pending));
  if (saved?.command.action !== "start") return undefined;
  return { command: saved.command, sentAt: saved.sentAt } satisfies PendingStart;
}

export function readPendingStart(scope: PendingScope) {
  const prefix = keyFor(scope);
  try {
    // Include the single slot used by earlier versions until its request settles.
    const keys = Object.keys(window.localStorage).filter(
      (key) => key === prefix || key.startsWith(prefix + ":"),
    );
    return keys
      .map(readStart)
      .filter((item) => item !== undefined)
      .sort(
        (a, b) => b.sentAt - a.sentAt || b.command.requestId.localeCompare(a.command.requestId),
      )[0];
  } catch {
    return undefined;
  }
}

export function savePendingStart(scope: PendingScope, pending: PendingStart) {
  try {
    setLocalStorageItem(keyFor(scope) + ":" + pending.command.requestId, pending, Pending);
  } catch (error) {
    console.error("Could not save the unconfirmed team request.", error);
  }
}

export function settlePendingStart(
  scope: PendingScope,
  settled: PendingStart,
  next: PendingStart | undefined,
) {
  const prefix = keyFor(scope);
  const id = settled.command.requestId;
  try {
    if (next) savePendingStart(scope, next);
    if (next?.command.requestId !== id) removeLocalStorageItem(prefix + ":" + id);
    if (readStart(prefix)?.command.requestId === id) removeLocalStorageItem(prefix);
  } catch (error) {
    console.error("Could not clear the unconfirmed team request.", error);
  }
}

/** Whether a fresh history settles if the server has the request, either way. */
export const historySettles = (
  { command, sentAt }: PendingStart,
  requests: readonly FactoryTeamRequest[],
) =>
  requests.some(({ requestId }) => requestId === command.requestId) ||
  Date.now() - sentAt > IN_FLIGHT_MS;
