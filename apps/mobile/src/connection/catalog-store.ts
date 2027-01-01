import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
} from "@t3tools/client-runtime/platform";
import { ConnectionTransientError, Wakeups } from "@t3tools/client-runtime/connection";
import type { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import { msg } from "gt-react-native";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { translatableDetail } from "@t3tools/client-runtime/errors";
import { CONNECTION_CATALOG_KEY } from "../lib/launchReads";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";
import { migrateLegacyConnectionCatalog } from "./migration";

export const LEGACY_CONNECTIONS_KEY = "t3code.connections";
// Each save writes the whole catalog, and a launch can renew every machine's credential at once.
const SAVE_DELAY = "1 second";
const SAVE_RETRY_DELAY = "30 seconds";

export const BACKUP_KEY = "t3code.connection-catalog.backup";

// Runtime retries can briefly overlap a previous instance. Serialize migration, reset and writes.
const lock = Semaphore.makeUnsafe(1);

export const saveFailedMessage = msg(
  "Could not save your connections. Check your device storage and try again.",
);
const failureKind = Schema.Literals(["unreadable", "damaged", "newer", "save"]);
export const isCatalogError = Schema.is(Schema.Struct({ catalogFailure: failureKind }));

function catalogError(catalogFailure: typeof failureKind.Type) {
  return Object.assign(
    new ConnectionTransientError({
      reason: "remote-unavailable",
      ...translatableDetail(
        catalogFailure === "save" ? saveFailedMessage : msg("Could not read saved connections."),
      ),
    }),
    { catalogFailure },
  );
}

const decodeCurrent = Schema.decodeUnknownEffect(ConnectionCatalogDocument);
const encode = Schema.encodeEffect(Schema.fromJsonString(ConnectionCatalogDocument));
const parse = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const decode = Effect.fn("mobile.connectionStorage.decode")(function* (
  raw: string,
  legacy: boolean,
) {
  const damaged = () => catalogError("damaged");
  const value = yield* parse(raw).pipe(Effect.mapError(damaged));
  if (typeof value === "object" && value !== null) {
    const version =
      "schemaVersion" in value
        ? value.schemaVersion
        : "version" in value
          ? value.version
          : undefined;
    if (typeof version === "number" && version > 1) return yield* catalogError("newer");
  }
  if (legacy) return yield* migrateLegacyConnectionCatalog(value).pipe(Effect.mapError(damaged));
  return yield* decodeCurrent(value).pipe(Effect.mapError(damaged));
});

interface CatalogStore {
  readonly read: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  readonly startOver: Effect.Effect<void, ConnectionTransientError>;
  /** Ends once the change is saved. */
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
  ) => Effect.Effect<void, ConnectionTransientError>;
  /**
   * Ends once readers see the change, and saves it soon after together with others. Only for what
   * the app can get again, such as a renewed credential: a crash before the save loses it.
   */
  readonly updateSoon: CatalogStore["update"];
}

export const make = Effect.fn("mobile.connectionStorage.makeCatalogStore")(function* (
  appState?: BackgroundActivity.AppStateSource,
) {
  const storage = yield* MobileSecureStorage.MobileSecureStorage;
  const saveFailed = () => catalogError("save");
  const unreadable = () => catalogError("unreadable");
  const state = yield* Ref.make<Option.Option<ConnectionCatalogDocumentType>>(Option.none());
  // Taken after `lock`, never before it. Every save writes the newest catalog, so one that was
  // delayed cannot bring back a credential that was removed meanwhile.
  const saveLock = yield* Semaphore.make(1);
  let unsaved = false;
  const saveRequests = yield* Queue.sliding<void>(1);

  const source = Effect.gen(function* () {
    const current = yield* storage.getItem(CONNECTION_CATALOG_KEY);
    if (current !== null) return { raw: current, legacy: false };
    return { raw: yield* storage.getItem(LEGACY_CONNECTIONS_KEY), legacy: true };
  }).pipe(Effect.mapError(unreadable));

  const save = (catalog: ConnectionCatalogDocumentType) =>
    saveLock.withPermits(1)(
      Effect.gen(function* () {
        const encoded = yield* encode(catalog).pipe(Effect.mapError(saveFailed));
        yield* storage.setItem(CONNECTION_CATALOG_KEY, encoded).pipe(Effect.mapError(saveFailed));
        yield* Ref.set(state, Option.some(catalog));
        unsaved = false;
      }).pipe(Effect.uninterruptible, Effect.withSpan("mobile.connectionStorage.save")),
    );

  const load = Effect.gen(function* () {
    const { raw, legacy } = yield* source;
    if (raw === null) return EMPTY_CONNECTION_CATALOG_DOCUMENT;
    const catalog = yield* decode(raw, legacy);
    if (legacy) {
      yield* save(catalog);
      yield* storage.removeItem(LEGACY_CONNECTIONS_KEY).pipe(Effect.mapError(saveFailed));
    }
    return catalog;
  });
  const read = lock.withPermits(1)(
    Effect.gen(function* () {
      const cached = yield* Ref.get(state);
      if (Option.isSome(cached)) return cached.value;
      const catalog = yield* load;
      yield* Ref.set(state, Option.some(catalog));
      return catalog;
    }),
  );
  const update: CatalogStore["update"] = (transform) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        // A cached read cannot establish that the device is still unlocked or the data still valid.
        const loaded = yield* load;
        // A change waiting for its save is newer than storage, and this save carries it.
        const cached = Ref.getUnsafe(state);
        const current = unsaved && Option.isSome(cached) ? cached.value : loaded;
        yield* save(transform(current));
      }),
    );

  const updateSoon: CatalogStore["updateSoon"] = (transform) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          // Only the write waits: a locked or damaged catalog still refuses the change now.
          const loaded = yield* load;
          const cached = Ref.getUnsafe(state);
          const current = unsaved && Option.isSome(cached) ? cached.value : loaded;
          const next = transform(current);
          if (next === current) return;
          yield* Ref.set(state, Option.some(next));
          unsaved = true;
          Queue.offerUnsafe(saveRequests, undefined);
        }),
      )
      .pipe(Effect.withSpan("mobile.connectionStorage.updateCatalogSoon"));

  const startOver = lock.withPermits(1)(
    Effect.gen(function* () {
      // Recheck after confirmation. A newer or newly readable catalog must never be reset.
      const { raw, legacy } = yield* source;
      if (raw === null) return;
      const result = yield* Effect.result(decode(raw, legacy));
      if (Result.isSuccess(result)) return;
      if (result.failure.catalogFailure !== "damaged") return yield* result.failure;
      yield* storage.setItem(BACKUP_KEY, raw).pipe(Effect.mapError(saveFailed));
      yield* save(EMPTY_CONNECTION_CATALOG_DOCUMENT);
      if (legacy)
        yield* storage.removeItem(LEGACY_CONNECTIONS_KEY).pipe(Effect.mapError(saveFailed));
    }),
  );

  // Whether the save worked. Readers go on meanwhile, as it holds only `saveLock`.
  const flush = saveLock
    .withPermits(1)(
      Effect.suspend(() => {
        // In one step, as this does not hold `lock`: a change in between would count as saved.
        const catalog = Ref.getUnsafe(state);
        if (!unsaved || Option.isNone(catalog)) return Effect.void;
        // A change during the save asks for the next one.
        unsaved = false;
        return encode(catalog.value).pipe(
          Effect.mapError(saveFailed),
          Effect.flatMap((encoded) =>
            storage.setItem(CONNECTION_CATALOG_KEY, encoded).pipe(Effect.mapError(saveFailed)),
          ),
          Effect.tapError(() => Effect.sync(() => (unsaved = true))),
        );
      }),
    )
    .pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not save the connection catalog.", error).pipe(Effect.as(false)),
      ),
      Effect.uninterruptible,
      Effect.withSpan("mobile.connectionStorage.flushCatalog"),
    );
  const appMoves = Effect.callback<void>((resume) => {
    const stop = appState?.onChange(() => {
      stop?.();
      resume(Effect.void);
    });
    return Effect.sync(() => stop?.());
  });
  // A Keychain that was locked opens when the user comes back.
  const retryFlush = Effect.raceFirst(appMoves, Queue.take(saveRequests)).pipe(
    Effect.timeoutOption(SAVE_RETRY_DELAY),
    Effect.andThen(flush),
  );
  yield* Effect.addFinalizer(() => flush);
  yield* Queue.take(saveRequests).pipe(
    // A closed app may never come back, and Android stops its timers.
    Effect.andThen(Wakeups.awaitAppClosed(appState).pipe(Effect.timeoutOption(SAVE_DELAY))),
    Effect.andThen(flush),
    Effect.flatMap((saved) =>
      saved ? Effect.void : Effect.repeat(retryFlush, { until: (retried) => retried }),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  return { read, update, updateSoon, startOver } satisfies CatalogStore;
});
