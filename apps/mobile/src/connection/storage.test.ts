import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CredentialStore,
  BearerConnectionCredential,
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  type ConnectionCatalogDocument,
  Persistence,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as Storage from "./storage";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import { BACKUP_KEY, CONNECTION_CATALOG_KEY, LEGACY_CONNECTIONS_KEY, make } from "./catalog-store";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";

function makeStorage(initial: Readonly<Record<string, string>>) {
  const values = new Map(Object.entries(initial));
  const deleted: Array<string> = [];
  const faults = { read: false, backup: false, save: false };
  const storage = MobileSecureStorage.MobileSecureStorage.of({
    getItem: (key) =>
      Effect.suspend(() =>
        faults.read
          ? Effect.fail(
              new MobileSecureStorage.MobileSecureStorageError({
                operation: "read",
                key,
                cause: "locked",
              }),
            )
          : Effect.succeed(values.get(key) ?? null),
      ),
    setItem: (key, value) =>
      (faults.backup && key === BACKUP_KEY) || faults.save
        ? Effect.fail(
            new MobileSecureStorage.MobileSecureStorageError({
              operation: "write",
              key,
              cause: "full",
            }),
          )
        : Effect.sync(() => {
            values.set(key, value);
          }),
    removeItem: (key) =>
      Effect.sync(() => {
        deleted.push(key);
        values.delete(key);
      }),
  });
  return { deleted, storage, values, faults };
}

describe("mobile connection catalog storage", () => {
  it.effect("migrates a readable legacy catalog before removing its old key", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [LEGACY_CONNECTIONS_KEY]: JSON.stringify({
          connections: [
            {
              environmentId: "legacy-environment",
              environmentLabel: "Legacy",
              pairingUrl: "https://legacy.example.test/pair",
              displayUrl: "https://legacy.example.test",
              httpBaseUrl: "https://legacy.example.test",
              wsBaseUrl: "wss://legacy.example.test",
              bearerToken: "legacy-token",
              authenticationMethod: "bearer",
            },
          ],
        }),
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toHaveLength(1);
      expect(memory.deleted).toEqual([LEGACY_CONNECTIONS_KEY]);

      yield* catalog.update((document) => document);
      expect(memory.values.has(CONNECTION_CATALOG_KEY)).toBe(true);
      expect(memory.values.has(LEGACY_CONNECTIONS_KEY)).toBe(false);
    }),
  );

  it.effect("reports a save failure when a readable catalog cannot be written", () =>
    Effect.gen(function* () {
      const memory = makeStorage({});
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );
      memory.faults.save = true;
      const error = yield* Effect.flip(catalog.update((document) => document));
      expect(error.detail).toContain("Could not save your connections");
      expect(memory.values.size).toBe(0);
    }),
  );

  const keys = [CONNECTION_CATALOG_KEY, LEGACY_CONNECTIONS_KEY];
  it.effect.each(keys)(
    "protects malformed %s until a confirmed reset has saved a secure copy",
    (key) =>
      Effect.gen(function* () {
        const raw = '{"connections":"private-fixture"}';
        const memory = makeStorage({ [key]: raw });
        const catalog = yield* make().pipe(
          Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
        );
        const error = yield* Effect.flip(catalog.read);
        expect(error).toMatchObject({ catalogFailure: "damaged" });
        expect(String(error)).not.toContain("private-fixture");
        yield* Effect.flip(catalog.update((document) => document));
        expect(Object.fromEntries(memory.values)).toEqual({ [key]: raw });
        memory.faults.backup = true;
        yield* Effect.flip(catalog.startOver);
        expect(Object.fromEntries(memory.values)).toEqual({ [key]: raw });
        memory.faults.backup = false;
        yield* catalog.startOver;
        expect(memory.values.get(BACKUP_KEY)).toBe(raw);
        expect((yield* catalog.read).targets).toEqual([]);
        expect(memory.values.size).toBe(2);
      }),
  );
  it.effect.each(keys)("refuses a newer %s even on reset", (key) =>
    Effect.gen(function* () {
      const raw = '{"schemaVersion":2,"connections":[]}';
      const memory = makeStorage({ [key]: raw });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );
      expect(yield* Effect.flip(catalog.read)).toMatchObject({ catalogFailure: "newer" });
      yield* Effect.flip(catalog.startOver);
      expect(Object.fromEntries(memory.values)).toEqual({ [key]: raw });
    }),
  );

  it.effect(
    "blocks pairing, credential writes and route refresh when storage locks after startup",
    () => {
      const raw = JSON.stringify({
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        pinnedEnvironmentIds: ["existing"],
      });
      const memory = makeStorage({ [CONNECTION_CATALOG_KEY]: raw });
      const writes = vi.spyOn(memory.storage, "setItem");
      return Effect.gen(function* () {
        const registrations = yield* Persistence.ConnectionRegistrationStore;
        const credentials = yield* CredentialStore.ConnectionCredentialStore;
        const environmentId = EnvironmentId.make("second");
        const target = new RelayConnectionTarget({ environmentId, label: "Second" });
        memory.faults.read = true;
        yield* Effect.flip(
          registrations.register(new RelayConnectionRegistration({ target }), [target]),
        );
        yield* Effect.flip(
          credentials.put("second", new BearerConnectionCredential({ token: "fixture" })),
        );
        yield* Effect.flip(registrations.setLastConnectedRoute(environmentId, "updated"));
        expect(writes).not.toHaveBeenCalled();
        expect(memory.values.get(CONNECTION_CATALOG_KEY)).toEqual(raw);
        expect(memory.deleted).toEqual([]);
      }).pipe(
        Effect.provide(Storage.layer),
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );
    },
  );

  it.effect(
    "rechecks the damaged value after confirmation and never falls back to a stale legacy list",
    () =>
      Effect.gen(function* () {
        const memory = makeStorage({
          [CONNECTION_CATALOG_KEY]: "broken",
          [LEGACY_CONNECTIONS_KEY]: '{"connections":[]}',
        });
        const catalog = yield* make().pipe(
          Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
        );
        expect(yield* Effect.flip(catalog.read)).toMatchObject({ catalogFailure: "damaged" });
        const raw = JSON.stringify({
          ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
          pinnedEnvironmentIds: ["restored"],
        });
        memory.values.set(CONNECTION_CATALOG_KEY, raw);
        yield* catalog.startOver;
        expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBe(raw);
        expect(memory.values.has(BACKUP_KEY)).toBe(false);
        expect(memory.deleted).toEqual([]);
      }),
  );

  it.effect("never transforms a locked catalog, including after a successful read", () =>
    Effect.gen(function* () {
      const memory = makeStorage({ [LEGACY_CONNECTIONS_KEY]: '{"connections":[]}' });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );
      const transform = vi.fn((document: ConnectionCatalogDocument) => document);
      memory.faults.read = true;
      yield* Effect.flip(catalog.read);
      yield* Effect.flip(catalog.update(transform));
      expect(memory.deleted).toEqual([]);
      memory.faults.read = false;
      const saved = yield* catalog.read;
      memory.faults.read = true;
      yield* Effect.flip(catalog.update(transform));
      expect(transform).not.toHaveBeenCalled();
      expect(yield* catalog.read).toBe(saved);
    }),
  );
});
