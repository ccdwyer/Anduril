import { RegistryContext } from "@effect/atom-react";
import { useContext, useEffect } from "react";

import { resendUnsentSteering } from "./steeringDispatch";
import type { SteeringOutboxEntry } from "./steeringCommandView";
import { useSteeringOutboxStore } from "./steeringOutboxStore";
import { sendSteering } from "./steeringRpc";
import { pendingSendChange } from "./steeringSendStorage";

const RESEND_INTERVAL_MS = 5_000;

const isAwaitingReceipt = (entry: SteeringOutboxEntry) =>
  entry.record === null && (entry.transport === "unsent" || entry.transport === "sending");

/**
 * S4 (Fable, 2026-12-06): a Send with no receipt keeps going again every few seconds wherever the
 * PM is in the app, and after a reload, not only while its composer is on screen. Each retry
 * reuses the command id, so the server takes it at most once.
 */
export function SteeringOutboxCoordinator() {
  const registry = useContext(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a sibling tab can stop or withdraw a pending correction
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const update = pendingSendChange(event);
      if (update) useSteeringOutboxStore.getState().update(update.key, update.change, "storage");
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  // In flight counts too: a request that gets no answer must not restart the timer, or retries
  // would loop with no delay.
  const awaitingReceipt = useSteeringOutboxStore((store) =>
    Object.values(store.outboxes).some((outbox) => outbox.some(isAwaitingReceipt)),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a retry timer runs only while a Send awaits its receipt
  useEffect(() => {
    if (!awaitingReceipt) return;
    const resend = () => {
      if (!navigator.onLine) return;
      resendUnsentSteering((environmentId, send, signal) =>
        sendSteering(registry, environmentId, send, signal),
      );
    };
    window.addEventListener("online", resend);
    resend();
    const timer = setInterval(resend, RESEND_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", resend);
    };
  }, [awaitingReceipt, registry]);
  return null;
}
