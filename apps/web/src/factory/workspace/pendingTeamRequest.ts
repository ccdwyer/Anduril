import {
  type EnvironmentId,
  FactoryTeamCommand,
  type FactoryTeamRequest,
  type ProjectId,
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

const keyFor = (environmentId: EnvironmentId, projectId: ProjectId) =>
  `t3code:team-request-pending:${environmentId}:${projectId}`;

export function readPendingStart(environmentId: EnvironmentId, projectId: ProjectId) {
  const saved = readLocalStorageValue(
    keyFor(environmentId, projectId),
    null,
    Schema.NullOr(Pending),
  );
  if (saved?.command.action !== "start") return undefined;
  return { command: saved.command, sentAt: saved.sentAt } satisfies PendingStart;
}

/** Storage can be full or blocked. The open dialog still holds the request then. */
export function savePendingStart(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  pending: PendingStart | undefined,
) {
  const key = keyFor(environmentId, projectId);
  try {
    if (pending) setLocalStorageItem(key, pending, Pending);
    else removeLocalStorageItem(key);
  } catch (error) {
    console.error("Could not save the unconfirmed team request.", error);
  }
}

/** Whether a fresh history settles if the server has the request, either way. */
export const historySettles = (
  { command, sentAt }: PendingStart,
  requests: readonly FactoryTeamRequest[],
) =>
  requests.some(({ requestId }) => requestId === command.requestId) ||
  Date.now() - sentAt > IN_FLIGHT_MS;
