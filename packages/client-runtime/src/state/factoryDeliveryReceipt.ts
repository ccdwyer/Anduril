import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryMobileDeliveryError,
  type FactoryMobileDeliveryRecordReceiptInput,
  type FactoryMobileDeliveryStatus,
  type FactoryMobilePlatform,
} from "@t3tools/contracts/factoryMobileDelivery";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { RpcAttempt } from "./factoryDecisionOutbox.ts";
import { shouldRetryThreadOutboxDelivery, threadOutboxRetryDelayMs } from "./threadOutbox.ts";

/** What this app is running now, as the platform reports it. */
export interface RunningBuild {
  readonly platform: FactoryMobilePlatform;
  readonly nativeBuildVersion: string;
  readonly runtimeVersion: string | null;
  /** The bundle inside the installed binary is running, not a downloaded update. */
  readonly isEmbeddedLaunch: boolean;
  /** The revision built into the running update bundle, if it carries one. */
  readonly updateRevision: string | null | undefined;
  readonly updateId: string | null;
  /** Bundle id (iOS) or application id (Android), read natively; null when it cannot be read. */
  readonly appIdentifier: string | null;
}

const REVISION = /^[0-9a-f]{40}$/;
const MAX_APP_IDENTIFIER_LENGTH = 256;

/**
 * The receipt's description of the running build. An embedded launch runs no update, so it
 * reports neither the update's revision nor its id, whatever the bundle was built with.
 */
export function receiptBuildFields(
  build: RunningBuild,
): Pick<
  FactoryMobileDeliveryRecordReceiptInput,
  | "platform"
  | "runningRevision"
  | "nativeBuildVersion"
  | "runtimeVersion"
  | "updateId"
  | "appIdentifier"
> {
  const fromUpdate = !build.isEmbeddedLaunch;
  const appIdentifier = build.appIdentifier?.trim();
  return {
    platform: build.platform,
    runningRevision:
      fromUpdate && build.updateRevision != null && REVISION.test(build.updateRevision)
        ? build.updateRevision
        : null,
    nativeBuildVersion: build.nativeBuildVersion,
    runtimeVersion: build.runtimeVersion,
    updateId: fromUpdate ? build.updateId : null,
    appIdentifier:
      appIdentifier && appIdentifier.length <= MAX_APP_IDENTIFIER_LENGTH ? appIdentifier : null,
  };
}

const PendingDelivery = Schema.Struct({
  environmentId: EnvironmentId,
  deliveryId: Schema.String,
});
export type PendingDelivery = typeof PendingDelivery.Type;

const SavedFile = Schema.fromJsonString(Schema.Struct({ pending: Schema.Array(Schema.Unknown) }));
const decodeFile = Schema.decodeUnknownOption(SavedFile);
const encodeFile = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ pending: Schema.Array(PendingDelivery) })),
);
const decodePending = Schema.decodeUnknownOption(PendingDelivery);
const isDeliveryError = Schema.is(FactoryMobileDeliveryError);

export interface DeliveryStatusEntry extends PendingDelivery {
  readonly status: FactoryMobileDeliveryStatus;
}

export interface FactoryDeliveryReceiptsDeps {
  readonly load: () => Promise<string | undefined>;
  readonly save: (raw: string) => Promise<void>;
  readonly record: (
    environmentId: EnvironmentId,
    input: FactoryMobileDeliveryRecordReceiptInput,
  ) => Promise<RpcAttempt<FactoryMobileDeliveryStatus>>;
  readonly readBuild: () => RunningBuild;
  /** Connected, and this session may call the environment. */
  readonly isReady: (environmentId: EnvironmentId) => boolean;
  readonly mintReceiptId: () => string;
  readonly now: () => number;
  readonly schedule: (run: () => void, delayMs: number) => void;
}

const keyOf = (entry: PendingDelivery) => `${entry.environmentId}\u0000${entry.deliveryId}`;

/**
 * Tells each computer that delivered a build to this device what the device runs. A delivery is
 * remembered when its link opens and reported on the next launch or resume, once per launch,
 * with one receipt id per launch so a resend after a lost reply is the same receipt.
 */
export function createFactoryDeliveryReceipts(deps: FactoryDeliveryReceiptsDeps) {
  let pending: ReadonlyArray<PendingDelivery> = [];
  let statuses: ReadonlyArray<DeliveryStatusEntry> = [];
  const listeners = new Set<() => void>();
  /** This launch's receipt for each delivery, frozen at its first send. */
  const receipts = new Map<string, FactoryMobileDeliveryRecordReceiptInput>();
  const reported = new Set<string>();
  const inFlight = new Map<string, Promise<void>>();
  const backingOff = new Set<string>();
  const attempts = new Map<string, number>();
  let writes: Promise<void> = Promise.resolve();
  let started: Promise<void> | undefined;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  function commit(next: ReadonlyArray<PendingDelivery>): Promise<void> {
    pending = next;
    const raw = encodeFile({ pending: next });
    writes = writes.catch(() => undefined).then(() => deps.save(raw));
    notify();
    return writes;
  }

  function forget(key: string) {
    receipts.delete(key);
    attempts.delete(key);
    return commit(pending.filter((entry) => keyOf(entry) !== key)).catch(() => undefined);
  }

  function showStatus(entry: PendingDelivery, status: FactoryMobileDeliveryStatus) {
    const key = keyOf(entry);
    statuses = [...statuses.filter((existing) => keyOf(existing) !== key), { ...entry, status }];
    notify();
  }

  function retryLater(key: string) {
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    backingOff.add(key);
    deps.schedule(() => {
      backingOff.delete(key);
      report();
    }, threadOutboxRetryDelayMs(attempt));
  }

  function receiptFor(entry: PendingDelivery): FactoryMobileDeliveryRecordReceiptInput {
    const key = keyOf(entry);
    const frozen = receipts.get(key);
    if (frozen !== undefined) return frozen;
    const receipt = {
      deliveryId: entry.deliveryId,
      receiptId: deps.mintReceiptId(),
      ...receiptBuildFields(deps.readBuild()),
      reportedAtMs: deps.now(),
    };
    receipts.set(key, receipt);
    return receipt;
  }

  async function send(entry: PendingDelivery) {
    const key = keyOf(entry);
    const attempt = await deps.record(entry.environmentId, receiptFor(entry));
    if (attempt._tag === "Success") {
      reported.add(key);
      attempts.delete(key);
      showStatus(entry, attempt.value);
      if (attempt.value.state === "installed") await forget(key);
      return;
    }
    const { error } = attempt;
    if (
      attempt.interrupted ||
      (isDeliveryError(error) && error.reason === "unavailable") ||
      (!isDeliveryError(error) && shouldRetryThreadOutboxDelivery(error))
    ) {
      retryLater(key);
      return;
    }
    // Unknown, malformed or refused: nothing this device can resend will change the answer.
    reported.add(key);
    await forget(key);
  }

  /** On launch and on resume: reports every remembered delivery not yet reported this launch. */
  function report() {
    for (const entry of pending) {
      const key = keyOf(entry);
      if (reported.has(key) || inFlight.has(key) || backingOff.has(key)) continue;
      if (!deps.isReady(entry.environmentId)) continue;
      const sending = send(entry)
        .catch(() => retryLater(key))
        .finally(() => inFlight.delete(key));
      inFlight.set(key, sending);
    }
  }

  function start(): Promise<void> {
    started ??= deps
      .load()
      .catch(() => undefined)
      .then((raw) => {
        const saved = raw === undefined ? Option.none() : decodeFile(raw);
        const restored = Option.isSome(saved)
          ? saved.value.pending.flatMap((value) => Option.toArray(decodePending(value)))
          : [];
        // A link opened before the saved list loaded is kept alongside it.
        const known = new Set(restored.map(keyOf));
        pending = [...restored, ...pending.filter((entry) => !known.has(keyOf(entry)))];
        notify();
      });
    return started;
  }

  return {
    start,
    report,
    pending: () => pending,
    /** The computers' latest answers this launch, for the screens that show them. */
    statuses: () => statuses,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** A delivery link or QR code opened: remember it, and send nothing now. */
    async track(environmentId: EnvironmentId, deliveryId: string): Promise<void> {
      await start();
      const entry = { environmentId, deliveryId };
      if (pending.some((existing) => keyOf(existing) === keyOf(entry))) return;
      await commit([...pending, entry]);
    },

    /** Resolves once nothing is being sent. */
    async settled(): Promise<void> {
      while (inFlight.size > 0) await Promise.all(inFlight.values());
      await writes.catch(() => undefined);
    },

    /** A removed environment: its deliveries are no longer reported. */
    async forgetEnvironment(environmentId: EnvironmentId): Promise<void> {
      await start();
      if (!pending.some((entry) => entry.environmentId === environmentId)) return;
      statuses = statuses.filter((entry) => entry.environmentId !== environmentId);
      await commit(pending.filter((entry) => entry.environmentId !== environmentId));
    },
  };
}

export type FactoryDeliveryReceipts = ReturnType<typeof createFactoryDeliveryReceipts>;
