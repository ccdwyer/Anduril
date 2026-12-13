// @effect-diagnostics globalTimers:off - The retry backoff runs outside an Effect runtime.
import { createFactoryDeliveryEnvironmentAtoms } from "@t3tools/client-runtime/state/factory-delivery";
import {
  createFactoryDeliveryReceipts,
  type DeliveryStatusEntry,
} from "@t3tools/client-runtime/state/factory-delivery-receipt";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { Platform } from "nitro-ui-core";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { nativeBuildNumber } from "../features/factory/deliveryStatus.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { environmentCatalog } from "./environmentCatalog.ts";
import { environmentReadyAtom } from "./factoryDecisions.ts";
import { appAtomRegistry } from "./registry.ts";

export const factoryDelivery = createFactoryDeliveryEnvironmentAtoms(connectionAtomRuntime);

const PENDING_FILE = "factory-delivery-receipts.json";

export const factoryDeliveryReceipts = createFactoryDeliveryReceipts({
  load: () => t3Platform().readCacheFile(PENDING_FILE),
  save: (raw) => t3Platform().writeCacheFile(PENDING_FILE, raw),
  record: (environmentId, input) =>
    runAtomCommand(
      appAtomRegistry,
      factoryDelivery.recordReceipt,
      { environmentId, input },
      { reportFailure: false },
    ).then((result) =>
      result._tag === "Success"
        ? result
        : {
            _tag: "Failure" as const,
            error: Cause.squash(result.cause),
            interrupted: Cause.hasInterrupts(result.cause),
          },
    ),
  // This app ships no over-the-air updates: it always runs the bundle inside its binary.
  readBuild: () => ({
    platform: Platform.OS === "android" ? "android" : "ios",
    nativeBuildVersion: nativeBuildNumber(t3Platform().appVersion()),
    runtimeVersion: null,
    isEmbeddedLaunch: true,
    updateRevision: null,
    updateId: null,
    // Bundle.main.bundleIdentifier or the package name; an empty one is reported as unknown.
    appIdentifier: t3Platform().getAppBuild().bundleId,
  }),
  isReady: (environmentId) => appAtomRegistry.get(environmentReadyAtom(environmentId)),
  mintReceiptId: () => randomUUID(),
  now: () => Date.now(),
  schedule: (run, delayMs) => {
    setTimeout(run, delayMs);
  },
});

/** The computers' answers to this launch's receipts. */
export const factoryDeliveryStatusesAtom = Atom.make<ReadonlyArray<DeliveryStatusEntry>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:factory-delivery-statuses"),
);

/**
 * The computers this device can call now. It never depends on the remembered deliveries, so
 * opening a delivery link changes nothing here and sends nothing.
 */
const readyEnvironmentsAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  return [...catalog.entries.keys()]
    .filter((environmentId) => get(environmentReadyAtom(environmentId)))
    .join("\u0000");
});

function forgetRemovedEnvironments() {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return;
  const removed = new Set(
    factoryDeliveryReceipts
      .pending()
      .map((entry) => entry.environmentId)
      .filter((environmentId) => !catalog.entries.has(environmentId)),
  );
  for (const environmentId of removed)
    void factoryDeliveryReceipts.forgetEnvironment(environmentId);
}

/** A delivery link or QR code opened: remembered for the next launch or resume, not sent now. */
export function trackFactoryDelivery(environmentId: EnvironmentId, deliveryId: string) {
  return factoryDeliveryReceipts.track(environmentId, deliveryId);
}

let started: Promise<void> | undefined;

/** Reports remembered deliveries on launch, on each return to the foreground, and on reconnect. */
export function startFactoryDeliveryReceipts(): Promise<void> {
  started ??= (() => {
    factoryDeliveryReceipts.subscribe(() =>
      appAtomRegistry.set(factoryDeliveryStatusesAtom, factoryDeliveryReceipts.statuses()),
    );
    return factoryDeliveryReceipts.start().then(() => {
      factoryDeliveryReceipts.report();
      onAppStateChange((state) => {
        if (state === "active") factoryDeliveryReceipts.report();
      });
      appAtomRegistry.subscribe(readyEnvironmentsAtom, () => factoryDeliveryReceipts.report());
      appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, forgetRemovedEnvironments, {
        immediate: true,
      });
    });
  })();
  return started;
}
