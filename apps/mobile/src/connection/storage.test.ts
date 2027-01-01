import { describe, expect, it } from "@effect/vitest";
import { TokenStore } from "@t3tools/client-runtime/authorization";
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
  putRemoteDpopTokenInCatalog,
  removeConnectionFromCatalog,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as Storage from "./storage";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  // The storage layer waits for the launch to settle through AppState.
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: () => undefined }),
  },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import * as SecureStore from "expo-secure-store";

import { CONNECTION_CATALOG_KEY, readSecureItem, startLaunchReads } from "../lib/launchReads";
import { BACKUP_KEY, LEGACY_CONNECTIONS_KEY, make } from "./catalog-store";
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

describe("launch reads", () => {
  const read = vi.mocked(SecureStore.getItemAsync);

  it("answer the first read of a key, and none after it", async () => {
    read.mockResolvedValue("at launch");
    startLaunchReads();
    read.mockResolvedValue("saved since");

    expect(await readSecureItem(CONNECTION_CATALOG_KEY)).toBe("at launch");
    expect(await readSecureItem(CONNECTION_CATALOG_KEY)).toBe("saved since");
  });

  it("do not count while the device is locked", async () => {
    for (const locked of [() => Promise.reject(new Error("locked")), () => Promise.resolve(null)]) {
      read.mockImplementation(locked);
      startLaunchReads();
      read.mockResolvedValue("unlocked");
      expect(await readSecureItem(CONNECTION_CATALOG_KEY)).toBe("unlocked");
    }
  });
});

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

  const machines = ["a", "b", "c"].map((name) => EnvironmentId.make(`environment-${name}`));
  const renewedToken = (environmentId: EnvironmentId) =>
    new TokenStore.RemoteDpopAccessToken({
      environmentId,
      accountId: "account-1",
      label: environmentId,
      endpoint: {
        httpBaseUrl: `https://${environmentId}.example.test`,
        wsBaseUrl: `wss://${environmentId}.example.test`,
        providerKind: "cloudflare_tunnel",
      },
      accessToken: `renewed-${environmentId}`,
      expiresAtEpochMs: 1,
      dpopThumbprint: "thumbprint",
    });

  /** A store with three T3 Connect machines, whose saves each wait for `beforeSave`. */
  const openStore = Effect.fn(function* (
    beforeSave: () => Effect.Effect<void, MobileSecureStorage.MobileSecureStorageError>,
  ) {
    const memory = makeStorage({});
    const saves: Array<string> = [];
    const listeners = new Set<(state: string) => void>();
    let current = "active";
    const appState = {
      current: () => current,
      onChange: (listener: (state: string) => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const scope = yield* Scope.make();
    const catalog = yield* make(appState).pipe(
      Effect.provideService(MobileSecureStorage.MobileSecureStorage, {
        ...memory.storage,
        setItem: (key, value) =>
          Effect.suspend(beforeSave).pipe(
            Effect.andThen(memory.storage.setItem(key, value)),
            Effect.tap(() => Effect.sync(() => saves.push(value))),
          ),
      }),
      Scope.provide(scope),
    );
    yield* catalog.update((document) => ({
      ...document,
      targets: machines.map(
        (environmentId) => new RelayConnectionTarget({ environmentId, label: environmentId }),
      ),
    }));
    saves.length = 0;
    return {
      catalog,
      saves,
      listeners,
      close: Scope.close(scope, Exit.void),
      moveApp: (state: string) => {
        current = state;
        for (const listener of listeners) listener(state);
      },
      renew: (environmentId: EnvironmentId) =>
        catalog.updateSoon((document) =>
          putRemoteDpopTokenInCatalog(document, renewedToken(environmentId)),
        ),
    };
  });

  it.effect("saves credentials renewed together once, without holding up their readers", () =>
    Effect.gen(function* () {
      const store = yield* openStore(() => Effect.void);
      for (const environmentId of machines) yield* store.renew(environmentId);
      expect((yield* store.catalog.read).remoteDpopTokens).toHaveLength(3);
      expect(store.saves).toHaveLength(0);
      yield* TestClock.adjust("1 second");
      expect(store.saves).toHaveLength(1);
      for (const environmentId of machines) {
        expect(store.saves[0]).toContain(`renewed-${environmentId}`);
      }

      // The system can end a closed app, and the clock stands still in one on Android.
      yield* store.renew(machines[0]!).pipe(Effect.andThen(Effect.yieldNow));
      store.moveApp("background");
      yield* TestClock.adjust(0);
      expect(store.saves).toHaveLength(2);
      yield* store.close;
      expect(store.saves).toHaveLength(2);
    }),
  );

  it.effect("batches what changes during a save into the next one", () =>
    Effect.gen(function* () {
      let slow = false;
      const store = yield* openStore(() => (slow ? Effect.sleep("200 millis") : Effect.void));
      slow = true;
      yield* store.renew(machines[0]!);
      yield* TestClock.adjust("1100 millis");
      yield* store.renew(machines[1]!);
      yield* TestClock.adjust("600 millis");
      yield* store.renew(machines[2]!);
      expect(store.saves).toHaveLength(1);
      yield* TestClock.adjust("10 seconds");
      expect(store.saves).toHaveLength(2);
      expect(store.saves[1]).toContain("renewed-environment-c");
      yield* store.close;
    }),
  );

  it.effect("saves what is left when the store closes", () =>
    Effect.gen(function* () {
      const store = yield* openStore(() => Effect.void);
      yield* store.renew(machines[0]!);
      yield* store.close;
      expect(store.saves).toHaveLength(1);
      expect(store.saves[0]).toContain("renewed-environment-a");
    }),
  );

  it.effect("a delayed save never brings back an account that signed out meanwhile", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      let slow = false;
      const store = yield* openStore(() =>
        slow
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      );
      yield* store.renew(machines[0]!);
      slow = true;
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(started);

      // The sign-out waits for the save under way, and then saves after it.
      const removal = yield* store.catalog
        .update((document) =>
          machines.reduce(
            (next, environmentId) => removeConnectionFromCatalog(next, environmentId),
            document,
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Effect.yieldNow;
      // An exchange that began before the sign-out ends after it.
      yield* store.renew(machines[1]!);
      expect(removal.pollUnsafe()).toEqual(Exit.void);
      yield* TestClock.adjust("1 minute");
      yield* store.close;
      expect(store.saves).toHaveLength(2);
      expect(store.saves.at(-1)).not.toContain("renewed-");
      expect((yield* store.catalog.read).remoteDpopTokens).toEqual([]);
    }),
  );

  it.effect("tries a failed save again when the app moves or a timer ends", () =>
    Effect.gen(function* () {
      let locked = false;
      const store = yield* openStore(() =>
        locked
          ? Effect.fail(
              new MobileSecureStorage.MobileSecureStorageError({
                operation: "write",
                key: CONNECTION_CATALOG_KEY,
                cause: "locked",
              }),
            )
          : Effect.void,
      );
      locked = true;
      yield* store.renew(machines[0]!);
      yield* TestClock.adjust("1 second");
      expect(store.saves).toHaveLength(0);
      expect((yield* store.catalog.read).remoteDpopTokens).toHaveLength(1);

      // Coming back unlocks the Keychain.
      locked = false;
      store.moveApp("active");
      yield* TestClock.adjust(0);
      expect(store.saves).toHaveLength(1);
      expect(store.saves[0]).toContain("renewed-environment-a");
      expect(store.listeners.size).toBe(0);

      // Without a move of the app, or another change, a timer saves it.
      locked = true;
      yield* store.renew(machines[1]!);
      yield* TestClock.adjust("20 seconds");
      expect(store.saves).toHaveLength(1);
      locked = false;
      yield* TestClock.adjust("1 minute");
      expect(store.saves).toHaveLength(2);
      expect(store.saves[1]).toContain("renewed-environment-b");

      // A saved catalog is not saved again.
      store.moveApp("background");
      yield* TestClock.adjust("10 minutes");
      yield* store.close;
      expect(store.saves).toHaveLength(2);
    }),
  );
});
