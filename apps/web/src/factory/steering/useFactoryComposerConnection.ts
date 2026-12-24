import { RegistryContext } from "@effect/atom-react";
import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { SteeringComposerState } from "@t3tools/contracts/factorySteeringRpc";
import { useContext, useEffect, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery, type EnvironmentQueryView } from "../../state/query";
import { formatDateTimeTimestamp, formatShortTimestamp } from "../../timestampFormat";
import { factoryActivityEnvironment } from "../activity/state";
import type { FactoryComposerConnection } from "./FactoryComposerSlot";
import {
  composerSnapshot,
  releaseStopOutcome,
  resolutionOutcome,
  stopOutcome,
} from "./steeringConnection";
import { factorySteeringEnvironment, QUIET, sendSteering } from "./steeringRpc";

/** Sol W6: how long the stock composer waits for the first composer state before it may send. */
const CHECK_DEADLINE_MS = 10_000;
/** Sol S2: the server retries an unfinished freeze lift about this often. */
const LIFT_POLL_MS = 10_000;

const accessDenied = (failure: unknown) =>
  typeof failure === "object" &&
  failure !== null &&
  "_tag" in failure &&
  (failure._tag === "EnvironmentAuthorizationError" ||
    (failure._tag === "FactorySteeringStateError" &&
      "message" in failure &&
      typeof failure.message === "string" &&
      failure.message.startsWith("not_permitted")));

// Successive failures share the query's last successful snapshot, even after a refusal.
const revoked = new WeakSet<SteeringComposerState>();
function useReadableSnapshot({
  data,
  failure,
  isSuccess,
}: EnvironmentQueryView<SteeringComposerState>) {
  const denied = accessDenied(failure);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the query cache's revocation marker across chat unmounts until the server grants access again
  useEffect(() => {
    if (!data) return;
    if (denied) revoked.add(data);
    else if (isSuccess) revoked.delete(data);
  }, [data, denied, isSuccess]);
  return denied || (data && !isSuccess && revoked.has(data)) ? null : data;
}

/**
 * The request's composer state and steering RPCs; null keeps the stock composer. `"checking"`:
 * no answer yet, so whether a factory run is active is unknown and the stock composer must not
 * send (it could skip the receipt and hold). A failed query, or no first answer within the
 * deadline, keeps the stock composer usable; a late answer still switches to the factory composer.
 */
export function useFactoryComposerConnection(
  input: { readonly environmentId: EnvironmentId; readonly requestId: FactoryRequestId } | null,
): FactoryComposerConnection | "checking" | null {
  const registry = useContext(RegistryContext);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const viewed = useEnvironmentQuery(
    input === null
      ? null
      : factorySteeringEnvironment.composerState({
          environmentId: input.environmentId,
          input: { requestId: input.requestId },
        }),
  );
  // A metered builder has its own upstream chat. Follow the authorized PM request
  // for subsequent activity refreshes, sends and Stop.
  const viewedData = useReadableSnapshot(viewed);
  const owner = viewedData?.requestId;
  const parent = useEnvironmentQuery(
    input && owner
      ? factorySteeringEnvironment.composerState({
          environmentId: input.environmentId,
          input: { requestId: owner },
        })
      : null,
  );
  const parentData = useReadableSnapshot(parent);
  const { failure, error, refresh } = owner ? parent : viewed;
  const data = owner ? parentData : viewedData;
  // The activity stream measures the server's clock against this one, as the panel shows it.
  const { data: activity } = useEnvironmentQuery<FactoryActivityClientState, unknown>(
    input === null
      ? null
      : factoryActivityEnvironment.activity({
          environmentId: input.environmentId,
          input: { requestId: owner ?? input.requestId },
        }),
  );
  const serverOffsetMs = activity?.serverOffsetMs ?? 0;
  const checkKey = input === null ? null : `${input.environmentId}:${input.requestId}`;
  const checking = checkKey !== null && data === null && failure === null && error === null;
  // The deadline belongs to the request, not to one fetch: activity frames refetch the state and
  // must not restart it.
  const [gaveUpOn, setGaveUpOn] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a deadline timer for the first answer, per request
  useEffect(() => {
    if (!checking) return;
    const timer = setTimeout(() => setGaveUpOn(checkKey), CHECK_DEADLINE_MS);
    return () => clearTimeout(timer);
  }, [checking, checkKey]);
  // Sol S2: finishing a lift appends no factory event, so no activity frame refetches the state.
  // Poll while one is owed, so the notice clears once the server's retry completes it; the same
  // for a continuation upstream has not confirmed (Fable 23:13 UTC).
  const liftOwed =
    data !== null && (data.liftIncomplete !== null || data.unconfirmedContinuations !== null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server while its lift is unfinished
  useEffect(() => {
    if (!liftOwed) return;
    const timer = setInterval(refresh, LIFT_POLL_MS);
    return () => clearInterval(timer);
  }, [liftOwed, refresh]);
  if (input === null) return null;
  if (data === null) return checking && gaveUpOn !== checkKey ? "checking" : null;
  const { environmentId } = input;
  const run = <A, E, W>(
    command: Parameters<typeof runAtomCommand<W, A, E>>[1],
    value: W,
    signal?: AbortSignal,
  ) =>
    runAtomCommand(registry, command, value, {
      ...QUIET,
      ...(signal === undefined ? {} : { signal }),
    }).finally(refresh);
  return {
    ...(owner ? { requestId: owner } : {}),
    snapshot: composerSnapshot(data),
    author: data.author,
    transport: {
      send: (send, signal) => sendSteering(registry, environmentId, send, signal).finally(refresh),
      confirm: (call) =>
        run(factorySteeringEnvironment.confirm, { environmentId, input: call }).then(
          resolutionOutcome,
        ),
      withdraw: (commandId) =>
        run(factorySteeringEnvironment.withdraw, { environmentId, input: { commandId } }).then(
          resolutionOutcome,
        ),
      clarify: (commandId, classification) =>
        run(factorySteeringEnvironment.clarify, {
          environmentId,
          input: { commandId, classification },
        }).then(resolutionOutcome),
      stop: (call, signal) =>
        run(factorySteeringEnvironment.stop, { environmentId, input: call }, signal).then(
          stopOutcome,
        ),
      // B1-13: the escalation shows from the refetched state, so the result itself is not read.
      escalate: (commandId) =>
        run(factorySteeringEnvironment.escalate, { environmentId, input: { commandId } }).then(
          resolutionOutcome,
        ),
      releaseStop: (stopCommandId) =>
        run(factorySteeringEnvironment.releaseStop, {
          environmentId,
          input: { stopCommandId },
        }).then(releaseStopOutcome),
    },
    formatServerTime: (serverMs) =>
      formatShortTimestamp(new Date(serverMs - serverOffsetMs).toISOString(), timestampFormat),
    // Sol U4: the server's own time, uncorrected, so an entry matches the server's record and
    // does not move when the measured offset does.
    formatServerDateTime: (serverMs) =>
      formatDateTimeTimestamp(new Date(serverMs).toISOString(), timestampFormat, true),
  };
}
