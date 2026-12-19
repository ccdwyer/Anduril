import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
} from "@t3tools/client-runtime/platform";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import { msg } from "gt-react-native";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { translatableDetail } from "@t3tools/client-runtime/errors";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";
import { migrateLegacyConnectionCatalog } from "./migration";

export const CONNECTION_CATALOG_KEY = "t3code.connection-catalog.v1";
export const LEGACY_CONNECTIONS_KEY = "t3code.connections";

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
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
  ) => Effect.Effect<void, ConnectionTransientError>;
}

export const make = Effect.fn("mobile.connectionStorage.makeCatalogStore")(function* () {
  const storage = yield* MobileSecureStorage.MobileSecureStorage;
  const saveFailed = () => catalogError("save");
  const unreadable = () => catalogError("unreadable");
  const state = yield* Ref.make<Option.Option<ConnectionCatalogDocumentType>>(Option.none());

  const source = Effect.gen(function* () {
    const current = yield* storage.getItem(CONNECTION_CATALOG_KEY);
    if (current !== null) return { raw: current, legacy: false };
    return { raw: yield* storage.getItem(LEGACY_CONNECTIONS_KEY), legacy: true };
  }).pipe(Effect.mapError(unreadable));

  const save = Effect.fn("mobile.connectionStorage.save")(function* (
    catalog: ConnectionCatalogDocumentType,
  ) {
    const encoded = yield* encode(catalog).pipe(Effect.mapError(saveFailed));
    yield* storage.setItem(CONNECTION_CATALOG_KEY, encoded).pipe(Effect.mapError(saveFailed));
    yield* Ref.set(state, Option.some(catalog));
  });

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
        yield* save(transform(yield* load));
      }),
    );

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
  return { read, update, startOver } satisfies CatalogStore;
});
