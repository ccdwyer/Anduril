import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  normalizeSourceDelivery,
  parseSourceBindingConfig,
  type SourceEvent,
} from "./SourceEvents.ts";
import { SourceIntakeStore, layer as storeLayer } from "./SourceIntakeStore.ts";
import { layer as closuresLayer } from "./SourceClosures.ts";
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
const MEMBER = { _tag: "Member", actorId: ALICE } as const;

const opened = event(githubIssueEvent());
const edit = (body: string, updatedAt: string) =>
  event(githubIssueEvent({ action: "edited", body, updatedAt }));
const returns = edit("Banner says 'Free returns'", "2026-12-12T09:10:00Z");
const gifts = edit("Banner says 'Free gifts'", "2026-12-12T09:05:00Z");

const setup = (requests: ReturnType<typeof makeSourceRequests>) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const store = storeLayer.pipe(Layer.provide(sqlite));
  return Layer.mergeAll(
    sqlite,
    store,
    syncLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          sqlite,
          store,
          requests.layer,
          closuresLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, makeRoles().layer))),
        ),
      ),
    ),
  );
};

const deliver = (...events: ReadonlyArray<SourceEvent>) =>
  Effect.gen(function* () {
    const store = yield* SourceIntakeStore;
    const sync = yield* SourceRequestSync;
    const results = [];
    for (const item of events) {
      yield* store.recordEvent({
        projectId: PROJECT,
        event: item,
        sender: MEMBER,
        receivedAtMs: 1,
      });
      results.push((yield* sync.syncThread(PROJECT, item.threadKey))._tag);
    }
    return results;
  });

describe("SourceRequestSync", () => {
  it.effect("an opened thread opens one request, however often it is synced", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      assert.deepStrictEqual(yield* deliver(opened, opened, opened), [
        "Opened",
        "Unchanged",
        "Unchanged",
      ]);
      const store = yield* SourceIntakeStore;
      const thread = yield* store.getThread(PROJECT, THREAD);
      const request = requests.request(thread!.sourceRequestId);
      assert.deepStrictEqual(
        [request?.revision, request?.owner, request?.versions.length],
        [0, ALICE, 1],
      );
      assert.strictEqual(requests.calls.open, 1);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect(
    "a changed scope is a new revision: the old version stays and its approval goes stale",
    () => {
      const requests = makeSourceRequests();
      return Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        yield* deliver(opened);
        const store = yield* SourceIntakeStore;
        const requestId = (yield* store.getThread(PROJECT, THREAD))!.sourceRequestId;
        const approvalAtOpen = requests.approve(requestId);
        assert.deepStrictEqual(yield* deliver(returns), ["Revised"]);
        const request = requests.request(requestId)!;
        assert.strictEqual(request.revision, 1);
        assert.deepStrictEqual(
          request.versions.map((v) => [v.revision, v.intent.body]),
          [
            [0, "Show 'Free shipping through Dec 24' above the cart total."],
            [1, "Banner says 'Free returns'"],
          ],
        );
        assert.isFalse(approvalAtOpen());
      }).pipe(Effect.provide(setup(requests)));
    },
  );

  it.effect("a label change or an edit that keeps the same text makes no revision", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const relabeled = event(
        githubIssueEvent({
          action: "labeled",
          labels: ["factory", "checkout"],
          updatedAt: "2026-12-12T09:20:00Z",
        }),
      );
      assert.deepStrictEqual(yield* deliver(opened, relabeled), ["Opened", "Unchanged"]);
      assert.strictEqual(requests.calls.revise, 0);
      // The pointer moved, so a later replay of the label event is not looked at again.
      assert.deepStrictEqual(yield* deliver(relabeled), ["Unchanged"]);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect("an older edit arriving after a newer one changes nothing", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      assert.deepStrictEqual(yield* deliver(opened, returns, gifts), [
        "Opened",
        "Revised",
        "Unchanged",
      ]);
      const store = yield* SourceIntakeStore;
      const request = requests.request((yield* store.getThread(PROJECT, THREAD))!.sourceRequestId)!;
      assert.strictEqual(request.revision, 1);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect("a lost reply from request intake never makes a second revision on retry", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      yield* deliver(opened);
      requests.loseNextReviseReply();
      const store = yield* SourceIntakeStore;
      yield* store.recordEvent({
        projectId: PROJECT,
        event: returns,
        sender: MEMBER,
        receivedAtMs: 1,
      });
      const sync = yield* SourceRequestSync;
      const lost = yield* Effect.flip(sync.syncThread(PROJECT, THREAD));
      assert.match(lost.message, /request/i);
      assert.deepStrictEqual(yield* deliver(returns), ["Revised"]);
      assert.deepStrictEqual(yield* deliver(returns), ["Unchanged"]);
      const request = requests.request((yield* store.getThread(PROJECT, THREAD))!.sourceRequestId)!;
      assert.deepStrictEqual([request.revision, request.versions.length], [1, 2]);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect("a revision made elsewhere first is kept: the source change lands on top of it", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      yield* deliver(opened);
      const store = yield* SourceIntakeStore;
      const requestId = (yield* store.getThread(PROJECT, THREAD))!.sourceRequestId;
      requests.reviseElsewhere(requestId);
      assert.deepStrictEqual(yield* deliver(returns), ["Revised"]);
      assert.strictEqual(requests.request(requestId)?.revision, 2);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect(
    "a closed source changes no revision, and a source closed before opening opens nothing",
    () => {
      const requests = makeSourceRequests();
      return Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const closed = event(
          githubIssueEvent({
            action: "closed",
            state: "closed",
            updatedAt: "2026-12-12T10:00:00Z",
          }),
        );
        assert.deepStrictEqual(yield* deliver(opened, closed), ["Opened", "SourceClosed"]);
        assert.strictEqual(requests.calls.revise, 0);

        const other = event(githubIssueEvent({ number: 43, issueId: 880043 }));
        const store = yield* SourceIntakeStore;
        const sync = yield* SourceRequestSync;
        yield* store.recordEvent({
          projectId: PROJECT,
          event: other,
          sender: MEMBER,
          receivedAtMs: 1,
        });
        const closedOther = event(
          githubIssueEvent({
            number: 43,
            issueId: 880043,
            action: "closed",
            state: "closed",
            updatedAt: "2026-12-12T10:00:00Z",
          }),
        );
        yield* store.recordEvent({
          projectId: PROJECT,
          event: closedOther,
          sender: MEMBER,
          receivedAtMs: 1,
        });
        assert.strictEqual((yield* sync.syncThread(PROJECT, other.threadKey))._tag, "SourceClosed");
        assert.strictEqual(requests.calls.open, 1);
      }).pipe(Effect.provide(setup(requests)));
    },
  );

  it.effect(
    "while request intake is down nothing is linked, and the next sync catches up once",
    () => {
      const requests = makeSourceRequests();
      return Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const store = yield* SourceIntakeStore;
        const sync = yield* SourceRequestSync;
        yield* store.recordEvent({
          projectId: PROJECT,
          event: opened,
          sender: MEMBER,
          receivedAtMs: 1,
        });
        requests.fail();
        yield* Effect.flip(sync.syncThread(PROJECT, THREAD));
        assert.deepStrictEqual(yield* sync.listUnsynced(), [
          { projectId: PROJECT, threadKey: THREAD },
        ]);
        requests.recover();
        assert.strictEqual((yield* sync.syncThread(PROJECT, THREAD))._tag, "Opened");
        assert.deepStrictEqual(yield* sync.listUnsynced(), []);
        yield* store.recordEvent({
          projectId: PROJECT,
          event: returns,
          sender: MEMBER,
          receivedAtMs: 1,
        });
        assert.deepStrictEqual(yield* sync.listUnsynced(), [
          { projectId: PROJECT, threadKey: THREAD },
        ]);
      }).pipe(Effect.provide(setup(requests)));
    },
  );
  it.effect(
    "the request belongs to the member who opened the thread, even if another edited first",
    () => {
      const requests = makeSourceRequests();
      return Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const store = yield* SourceIntakeStore;
        const sync = yield* SourceRequestSync;
        yield* store.recordEvent({
          projectId: PROJECT,
          event: opened,
          sender: MEMBER,
          receivedAtMs: 1,
        });
        yield* store.recordEvent({
          projectId: PROJECT,
          event: returns,
          sender: { _tag: "Member", actorId: OWNER },
          receivedAtMs: 2,
        });
        assert.strictEqual((yield* sync.syncThread(PROJECT, THREAD))._tag, "Opened");
        const request = requests.request(
          (yield* store.getThread(PROJECT, THREAD))!.sourceRequestId,
        )!;
        // The request starts from the opening snapshot; the other member's edit is its own revision.
        assert.strictEqual(request.owner, ALICE);
        assert.deepStrictEqual(
          request.versions.map((v) => [v.revision, v.actorId, v.intent.body]),
          [
            [0, ALICE, "Show 'Free shipping through Dec 24' above the cart total."],
            [1, OWNER, "Banner says 'Free returns'"],
          ],
        );
      }).pipe(Effect.provide(setup(requests)));
    },
  );
  it.effect("a closed thread leaves the sweep list instead of being revisited forever", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const closed = event(
        githubIssueEvent({ action: "closed", state: "closed", updatedAt: "2026-12-12T10:00:00Z" }),
      );
      yield* deliver(opened, closed);
      const sync = yield* SourceRequestSync;
      assert.deepStrictEqual(yield* sync.listUnsynced(), []);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect("concurrent syncs of one thread reach request intake one at a time", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const store = yield* SourceIntakeStore;
      const sync = yield* SourceRequestSync;
      for (const item of [opened, gifts, returns]) {
        yield* store.recordEvent({
          projectId: PROJECT,
          event: item,
          sender: MEMBER,
          receivedAtMs: 1,
        });
      }
      yield* Effect.all(
        [
          sync.syncThread(PROJECT, THREAD),
          sync.syncThread(PROJECT, THREAD),
          sync.syncThread(PROJECT, THREAD),
        ],
        { concurrency: "unbounded" },
      );
      const request = requests.request((yield* store.getThread(PROJECT, THREAD))!.sourceRequestId)!;
      assert.strictEqual(requests.calls.maxInFlight, 1);
      assert.deepStrictEqual(
        request.versions.map((v) => v.intent.body),
        ["Show 'Free shipping through Dec 24' above the cart total.", "Banner says 'Free returns'"],
      );
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect("a lost reply to the opening never hides a later edit", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const store = yield* SourceIntakeStore;
      const sync = yield* SourceRequestSync;
      yield* store.recordEvent({
        projectId: PROJECT,
        event: opened,
        sender: MEMBER,
        receivedAtMs: 1,
      });
      requests.loseNextOpenReply();
      yield* Effect.flip(sync.syncThread(PROJECT, THREAD));
      yield* store.recordEvent({
        projectId: PROJECT,
        event: returns,
        sender: MEMBER,
        receivedAtMs: 2,
      });
      assert.strictEqual((yield* sync.syncThread(PROJECT, THREAD))._tag, "Opened");
      const request = requests.request((yield* store.getThread(PROJECT, THREAD))!.sourceRequestId)!;
      assert.deepStrictEqual(
        request.versions.map((v) => v.intent.body),
        ["Show 'Free shipping through Dec 24' above the cart total.", "Banner says 'Free returns'"],
      );
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect("a refused revision is answered once, not retried on every delivery", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      yield* deliver(opened);
      requests.refuseRevisions();
      assert.deepStrictEqual(yield* deliver(returns), ["Refused"]);
      assert.deepStrictEqual(yield* deliver(returns), ["Unchanged"]);
      assert.strictEqual(requests.calls.revise, 1);
      const sync = yield* SourceRequestSync;
      assert.deepStrictEqual(yield* sync.listUnsynced(), []);
    }).pipe(Effect.provide(setup(requests)));
  });

  it.effect("when request intake stores nothing new, no revision is recorded", () => {
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      yield* deliver(opened);
      requests.noopNextRevise();
      assert.deepStrictEqual(yield* deliver(returns), ["Unchanged"]);
      assert.deepStrictEqual(yield* deliver(returns), ["Unchanged"]);
      const store = yield* SourceIntakeStore;
      assert.strictEqual(
        requests.request((yield* store.getThread(PROJECT, THREAD))!.sourceRequestId)?.revision,
        0,
      );
    }).pipe(Effect.provide(setup(requests)));
  });
});
