import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import {
  SourceClosures,
  layer as closuresLayer,
  readClosedSourceRequestIds,
  readClosedSourceWaits,
} from "./SourceClosures.ts";
import {
  normalizeSourceDelivery,
  parseSourceBindingConfig,
  type SourceEvent,
} from "./SourceEvents.ts";
import { SourceIntakeStore, layer as storeLayer } from "./SourceIntakeStore.ts";
import { SourceRequestSync, layer as syncLayer } from "./SourceRequestSync.ts";
import { runFactorySourceMigrations } from "./SourcesMigrations.ts";
import { makeSourceRequests } from "./fixtures/fakeSourceRequests.ts";
import { bytes, githubIssueEvent } from "./fixtures/sourceFixtures.ts";
import { ALICE, OWNER, PROJECT, makeRoles } from "./fixtures/sourceRoles.ts";

const own = parseSourceBindingConfig({
  githubRepositories: ["acme/storefront"],
  githubOpenLabel: "factory",
  githubBugLabel: "bug",
});
const event = (payload: unknown): SourceEvent => {
  const result = normalizeSourceDelivery("github_issues", bytes(payload), own);
  if (result._tag !== "Event") throw new Error(`fixture did not normalize: ${result._tag}`);
  return result.event;
};
const THREAD = "github:7001:42";
const at = (minute: number) => `2026-12-12T10:${String(minute).padStart(2, "0")}:00Z`;

const opened = event(githubIssueEvent());
const closed = (minute: number) =>
  event(githubIssueEvent({ action: "closed", state: "closed", updatedAt: at(minute) }));
const reopened = (minute: number) =>
  event(githubIssueEvent({ action: "reopened", state: "open", updatedAt: at(minute) }));
const editedWhileClosed = (minute: number) =>
  event(
    githubIssueEvent({ action: "edited", state: "closed", body: "Done.", updatedAt: at(minute) }),
  );

const setup = (requests: ReturnType<typeof makeSourceRequests>) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const store = storeLayer.pipe(Layer.provide(sqlite));
  const closures = closuresLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, makeRoles().layer)));
  return Layer.mergeAll(
    sqlite,
    store,
    closures,
    syncLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, store, closures, requests.layer))),
  );
};

const record = (item: SourceEvent) =>
  Effect.gen(function* () {
    const store = yield* SourceIntakeStore;
    yield* store.recordEvent({
      projectId: PROJECT,
      event: item,
      sender: { _tag: "Member", actorId: ALICE },
      receivedAtMs: 1,
    });
  });

const deliver = (...events: ReadonlyArray<SourceEvent>) =>
  Effect.gen(function* () {
    const sync = yield* SourceRequestSync;
    const results = [];
    for (const item of events) {
      yield* record(item);
      results.push((yield* sync.syncThread(PROJECT, item.threadKey))._tag);
    }
    return results;
  });

const requestId = Effect.gen(function* () {
  const store = yield* SourceIntakeStore;
  return (yield* store.getThread(PROJECT, THREAD))!.sourceRequestId;
});

const asking = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* readClosedSourceWaits(sql, [yield* requestId])).map((wait) => wait.requestId);
});

describe("SourceClosures", () => {
  it.effect("a closed source asks the owner once and leaves the request as it was", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      assert.deepStrictEqual(yield* deliver(opened, closed(1), editedWhileClosed(2)), [
        "Opened",
        "SourceClosed",
        "SourceClosed",
      ]);
      const id = yield* requestId;
      const sql = yield* SqlClient.SqlClient;
      const waits = yield* readClosedSourceWaits(sql, [id]);
      assert.deepStrictEqual(
        waits.map((wait) => [wait.requestId, typeof wait.sinceMs]),
        [[id, "number"]],
      );
      assert.deepStrictEqual(yield* readClosedSourceRequestIds(sql), [id]);
      assert.strictEqual(requests.calls.revise, 0);
      assert.strictEqual(requests.request(id)?.revision, 0);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect("reopening the source withdraws the question; closing it again asks again", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      yield* deliver(opened, closed(1), reopened(2));
      assert.deepStrictEqual(yield* asking, []);
      yield* deliver(closed(3));
      assert.deepStrictEqual(yield* asking, [yield* requestId]);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect(
    "only a member who may steer and approve can answer, and keep going is answered once",
    () => {
      const requests = makeSourceRequests();
      return Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        yield* deliver(opened, closed(1));
        const id = yield* requestId;
        const closures = yield* SourceClosures;
        const refused = yield* Effect.flip(
          closures.continueRequest({ projectId: PROJECT, requestId: id, actorId: ALICE }),
        );
        assert.strictEqual(refused.reason, "not_permitted");
        assert.deepStrictEqual(yield* asking, [id]);

        const answer = { projectId: PROJECT, requestId: id, actorId: OWNER };
        assert.strictEqual((yield* closures.continueRequest(answer))._tag, "Continued");
        assert.deepStrictEqual(yield* asking, []);
        assert.strictEqual((yield* closures.continueRequest(answer))._tag, "NotAsking");

        // Further events on the same closing do not ask again; a new closing after a reopen does.
        yield* deliver(editedWhileClosed(2));
        assert.deepStrictEqual(yield* asking, []);
        yield* deliver(reopened(3), closed(4));
        assert.deepStrictEqual(yield* asking, [id]);
      }).pipe(Effect.provide(setup(requests)));
    },
  );

  it.effect("a close the sync never saw stays on the sweep list until it is asked", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      yield* deliver(opened);
      yield* record(closed(1));
      const sync = yield* SourceRequestSync;
      assert.deepStrictEqual(yield* sync.listUnsynced(), [
        { projectId: PROJECT, threadKey: THREAD },
      ]);
      assert.strictEqual((yield* sync.syncThread(PROJECT, THREAD))._tag, "SourceClosed");
      assert.deepStrictEqual(yield* sync.listUnsynced(), []);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect("a request opened behind a lost reply still asks when its source then closes", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const sync = yield* SourceRequestSync;
      yield* record(opened);
      requests.loseNextOpenReply();
      yield* Effect.flip(sync.syncThread(PROJECT, THREAD));
      yield* record(closed(1));
      // No link yet, but the sweep still finds it, so a restart cannot lose the question.
      assert.deepStrictEqual(yield* sync.listUnsynced(), [
        { projectId: PROJECT, threadKey: THREAD },
      ]);
      assert.strictEqual((yield* sync.syncThread(PROJECT, THREAD))._tag, "SourceClosed");
      assert.deepStrictEqual(yield* asking, [yield* requestId]);
      assert.strictEqual(requests.request(yield* requestId)?.revision, 0);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect(
    "each change to the question ticks the inbox: asked, answered, asked again, withdrawn",
    () => {
      const requests = makeSourceRequests();
      return Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const closures = yield* SourceClosures;
        const ticks = yield* closures.subscribeChanges;
        yield* deliver(opened, closed(1), editedWhileClosed(2));
        const id = yield* requestId;
        yield* closures.continueRequest({ projectId: PROJECT, requestId: id, actorId: OWNER });
        yield* deliver(reopened(3), closed(4), reopened(5));
        // Collect every buffered tick until the test clock passes the deadline: exactly four,
        // so an edit on the same closing and reopening an answered one tick nothing.
        const collecting = yield* ticks.pipe(
          Stream.interruptWhen(Effect.sleep("5 seconds")),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual([...(yield* Fiber.join(collecting))], [id, id, id, id]);
      }).pipe(Effect.scoped, Effect.provide(setup(requests)));
    },
  );

  it.effect("the inbox reads nothing before the sources ledger exists", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(yield* readClosedSourceWaits(sql, ["any"]), []);
      assert.deepStrictEqual(yield* readClosedSourceRequestIds(sql), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
