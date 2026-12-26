import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { readUnsentInput, saveUnsentInput, unsentKey } from "../factory/ideation/unsentInput";
import { makeThreadProjectionFixture } from "../test-fixtures";
import { layerEnvironmentOwnedDataCleanup } from "./platform";
import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("a background save replaces a copy from before the server's backup was restored", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-restored-backup");
      const projection = makeThreadProjectionFixture();
      yield* cache.saveThread(environmentId, {
        snapshotSequence: 500,
        eventLogId: "log-before-restore",
        projection,
      });
      const restored = { snapshotSequence: 100, eventLogId: "log-restored", projection };
      yield* cache.saveThreadIfNewer(environmentId, restored, () => true);
      const saved = yield* cache.loadThread(environmentId, projection.thread.id);
      expect(Option.map(saved, (snapshot) => snapshot.snapshotSequence)).toEqual(Option.some(100));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("browser data of a server that is signed out", () => {
  it.effect("removes unsent Factory text of that server only", () =>
    Effect.gen(function* () {
      const keys = ["local", "other"].map((id) => unsentKey(id, "chat", "alice"));
      for (const key of keys)
        saveUnsentInput(key, {
          projectId: "alpha",
          input: { text: "Not sent yet", fromApproval: false },
          editingVersion: undefined,
          wording: undefined,
          platform: undefined,
          answers: undefined,
          base: null,
          previous: null,
        });
      window.dispatchEvent(new Event("pagehide"));
      const stored = () => Object.keys(localStorage).filter((key) => key.includes('"alice"'));
      expect(stored()).toHaveLength(2);
      const cleanup = yield* Persistence.EnvironmentOwnedDataCleanup;
      yield* cleanup.clear(EnvironmentId.make("local"));
      expect(stored()).toHaveLength(1);
      expect(keys.map((key) => readUnsentInput(key)?.input.text)).toEqual([
        undefined,
        "Not sent yet",
      ]);
    }).pipe(Effect.provide(layerEnvironmentOwnedDataCleanup)),
  );
});
