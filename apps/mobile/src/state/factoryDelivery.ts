import { createFactoryDeliveryEnvironmentAtoms } from "@t3tools/client-runtime/state/factory-delivery";
import {
  createFactoryDeliveryReceipts,
  type DeliveryStatusEntry,
} from "@t3tools/client-runtime/state/factory-delivery-receipt";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { parseFactoryDeliveryTrackingLink } from "@t3tools/contracts/factoryMobileDelivery";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import * as Application from "expo-application";
import * as Updates from "expo-updates";
import { AppState, Linking, Platform } from "react-native";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { expoRunningBuild } from "../features/factory/expoRunningBuild";
import { writeFileAtomically } from "../lib/atomic-file";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { environmentSession, sessionHasScope } from "./session";
import { workspaceConnections } from "./workspace";

export const factoryDelivery = createFactoryDeliveryEnvironmentAtoms(connectionAtomRuntime);

const PENDING_FILE = "factory-delivery-receipts.json";

async function pendingFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, PENDING_FILE);
}

/** Connected, and this session may operate the environment. */
const environmentReadyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(workspaceConnections.environmentsAtom).some(
        (environment) =>
          environment.environmentId === environmentId &&
          environment.connectionState === "connected",
      ) &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      ),
  ),
);

export const factoryDeliveryReceipts = createFactoryDeliveryReceipts({
  load: async () => {
    const file = await pendingFile();
    return file.exists ? file.text() : undefined;
  },
  save: async (raw) => writeFileAtomically(await pendingFile(), raw),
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
  readBuild: () =>
    expoRunningBuild({
      os: Platform.OS,
      nativeBuildVersion: Application.nativeBuildVersion,
      runtimeVersion: Updates.runtimeVersion,
      updatesEnabled: Updates.isEnabled,
      isEmbeddedLaunch: Updates.isEmbeddedLaunch,
      updateId: Updates.updateId,
      // Inlined when the bundle is built; only `eas update` sets it, so an embedded bundle has none.
      factoryRevision: process.env.EXPO_PUBLIC_FACTORY_REVISION,
      applicationId: Application.applicationId,
    }),
  isReady: (environmentId) => appAtomRegistry.get(environmentReadyAtom(environmentId)),
  mintReceiptId: uuidv4,
  now: () => Date.now(),
  schedule: (run, delayMs) => {
    setTimeout(run, delayMs);
  },
});

/** The computers' answers to this launch's receipts. */
export const factoryDeliveryStatusesAtom = Atom.make<ReadonlyArray<DeliveryStatusEntry>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:factory-delivery-statuses"),
);

/**
 * The computers this device can call now. It never reads the remembered deliveries, so opening
 * a delivery link changes nothing here and sends nothing.
 */
const readyEnvironmentsAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()]
    .filter((environmentId) => get(environmentReadyAtom(environmentId)))
    .join("\u0000"),
);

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

/** Reports remembered deliveries on launch, on each return to the foreground, and on reconnect. */
export function installFactoryDeliveryReceipts(): () => void {
  const disposers: Array<() => void> = [];
  let disposed = false;
  // Navigation ignores these links (shouldHandleAppLink); here they are only remembered.
  const remember = (url: string | null | undefined) => {
    const link = url == null ? null : parseFactoryDeliveryTrackingLink(url);
    if (link !== null) void trackFactoryDelivery(link.environmentId, link.deliveryId);
  };
  const links = Linking.addEventListener("url", ({ url }) => remember(url));
  disposers.push(() => links.remove());
  void Linking.getInitialURL().then(remember, () => undefined);
  disposers.push(
    factoryDeliveryReceipts.subscribe(() =>
      appAtomRegistry.set(factoryDeliveryStatusesAtom, factoryDeliveryReceipts.statuses()),
    ),
  );
  void factoryDeliveryReceipts.start().then(() => {
    if (disposed) return;
    factoryDeliveryReceipts.report();
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") factoryDeliveryReceipts.report();
    });
    disposers.push(
      () => appState.remove(),
      appAtomRegistry.subscribe(readyEnvironmentsAtom, () => factoryDeliveryReceipts.report()),
      appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, forgetRemovedEnvironments, {
        immediate: true,
      }),
    );
  });
  return () => {
    disposed = true;
    for (const dispose of disposers.splice(0)) dispose();
  };
}
