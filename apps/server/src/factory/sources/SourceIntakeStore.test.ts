import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import {
  normalizeSourceDelivery,
  parseSourceBindingConfig,
  type SourceEvent,
} from "./SourceEvents.ts";
import { SourceIntakeStore, layer as storeLayer } from "./SourceIntakeStore.ts";
import { runFactorySourceMigrations } from "./SourcesMigrations.ts";
import {
  bytes,
  githubIssueCommentEvent,
  githubIssueEvent,
  slackEvent,
} from "./fixtures/sourceFixtures.ts";

const PROJECT = ProjectId.make("project-sources");
const own = parseSourceBindingConfig({
  githubBotLogins: ["anduril-factory[bot]"],
  slackBotUserIds: ["U0FACTORY"],
  githubRepositories: ["acme/storefront"],
  githubOpenLabel: "factory",
  githubBugLabel: "bug",
  slackTeamId: "T0ACME",
  slackChannels: ["C0STORE"],
});
const MEMBER = { _tag: "Member", actorId: SteeringAuthorId.make("member-alice") } as const;
const REFUSED = {
  _tag: "Refused",
  code: "not_linked",
  message:
    "GitHub account mallory is not linked to a member of this project, so nothing was started.",
} as const;

const testLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return Layer.mergeAll(sqlite, storeLayer.pipe(Layer.provide(sqlite)));
};

const event = (source: "github_issues" | "slack", payload: unknown): SourceEvent => {
  const result = normalizeSourceDelivery(source, bytes(payload), own);
  if (result._tag !== "Event") throw new Error(`fixture did not normalize: ${result._tag}`);
  return result.event;
};

const opened = event("github_issues", githubIssueEvent());
const editedLater = event(
  "github_issues",
  githubIssueEvent({
    action: "edited",
    body: "Banner says 'Free returns'",
    updatedAt: "2026-12-12T09:10:00Z",
  }),
);
const editedEarlier = event(
  "github_issues",
  githubIssueEvent({
    action: "edited",
    body: "Banner says 'Free gifts'",
    updatedAt: "2026-12-12T09:05:00Z",
  }),
);

const counts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly events: number; readonly threads: number }>`
    SELECT (SELECT COUNT(*) FROM factory_source_events) AS events,
           (SELECT COUNT(*) FROM factory_source_threads) AS threads`;
  return row!;
});

describe("SourceIntakeStore", () => {
  it.effect("a replayed delivery creates one request and returns the first answer again", () =>
    Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const store = yield* SourceIntakeStore;
      const first = yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: opened,
        receivedAtMs: 1,
      });
      const replay = yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: opened,
        receivedAtMs: 2,
      });
      assert.strictEqual(first.outcome, "opened_thread");
      assert.strictEqual(replay.outcome, "opened_thread");
      assert.isTrue(replay.replayed);
      assert.isFalse(first.replayed);
      assert.strictEqual(replay.sourceRequestId, first.sourceRequestId);
      assert.deepStrictEqual(yield* counts, { events: 1, threads: 1 });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "a lost reply then a retry of every event converges to one thread and the newest snapshot",
    () =>
      Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const store = yield* SourceIntakeStore;
        for (const item of [opened, editedLater, opened, editedLater]) {
          yield* store.recordEvent({
            sender: MEMBER,
            projectId: PROJECT,
            event: item,
            receivedAtMs: 10,
          });
        }
        const thread = yield* store.getThread(PROJECT, opened.threadKey);
        assert.strictEqual(thread?.currentEventKey, editedLater.eventKey);
        assert.deepStrictEqual(yield* counts, { events: 2, threads: 1 });
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "reordered deliveries converge to the same current snapshot whatever the arrival order",
    () =>
      Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const store = yield* SourceIntakeStore;
        const forward = PROJECT;
        const backward = ProjectId.make("project-sources-reversed");
        for (const item of [opened, editedEarlier, editedLater]) {
          yield* store.recordEvent({
            sender: MEMBER,
            projectId: forward,
            event: item,
            receivedAtMs: 1,
          });
        }
        const outcomes = [];
        for (const item of [editedLater, editedEarlier, opened]) {
          outcomes.push(
            (yield* store.recordEvent({
              sender: MEMBER,
              projectId: backward,
              event: item,
              receivedAtMs: 1,
            })).outcome,
          );
        }
        assert.deepStrictEqual(outcomes, ["opened_thread", "stale", "stale"]);
        const a = yield* store.getThread(forward, opened.threadKey);
        const b = yield* store.getThread(backward, opened.threadKey);
        assert.strictEqual(a?.currentEventKey, editedLater.eventKey);
        assert.strictEqual(b?.currentEventKey, editedLater.eventKey);
        assert.strictEqual(a?.snapshot.body, "Banner says 'Free returns'");
        assert.deepStrictEqual(b?.snapshot, a?.snapshot);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "two edits stamped in the same second pick the same current snapshot in either order",
    () =>
      Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const store = yield* SourceIntakeStore;
        const sameSecond = (body: string) =>
          event(
            "github_issues",
            githubIssueEvent({ action: "edited", body, updatedAt: "2026-12-12T09:20:00Z" }),
          );
        const [x, y] = [sameSecond("first wording"), sameSecond("second wording")];
        const one = ProjectId.make("order-one");
        const two = ProjectId.make("order-two");
        for (const item of [opened, x, y])
          yield* store.recordEvent({
            sender: MEMBER,
            projectId: one,
            event: item,
            receivedAtMs: 1,
          });
        for (const item of [opened, y, x])
          yield* store.recordEvent({
            sender: MEMBER,
            projectId: two,
            event: item,
            receivedAtMs: 1,
          });
        const a = yield* store.getThread(one, opened.threadKey);
        const b = yield* store.getThread(two, opened.threadKey);
        assert.strictEqual(a?.currentEventKey, b?.currentEventKey);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "keeps every received snapshot unchanged; a later edit never rewrites an earlier one",
    () =>
      Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const store = yield* SourceIntakeStore;
        yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: opened,
          receivedAtMs: 1,
        });
        yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: editedLater,
          receivedAtMs: 2,
        });
        const history = yield* store.listEvents(PROJECT, opened.threadKey);
        assert.deepStrictEqual(
          history.map((row) => [row.eventKey, row.snapshot.body]),
          [
            [opened.eventKey, "Show 'Free shipping through Dec 24' above the cart total."],
            [editedLater.eventKey, "Banner says 'Free returns'"],
          ],
        );
        assert.strictEqual(history[0]?.sender.externalId, "501");
      }).pipe(Effect.provide(testLayer())),
  );

  // Manager ruling 2026-12-12: replies before the opening are held, not dropped.
  it.effect(
    "a comment before the opening is held and a close on an unknown thread starts nothing",
    () =>
      Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const store = yield* SourceIntakeStore;
        const comment = yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: event("github_issues", githubIssueCommentEvent()),
          receivedAtMs: 1,
        });
        const closed = yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: event(
            "github_issues",
            githubIssueEvent({
              action: "closed",
              state: "closed",
              number: 77,
              updatedAt: "2026-12-12T11:00:00Z",
            }),
          ),
          receivedAtMs: 1,
        });
        assert.strictEqual(comment.outcome, "held");
        assert.strictEqual(closed.outcome, "no_thread");
        assert.isNull(comment.sourceRequestId);
        assert.deepStrictEqual(yield* counts, { events: 2, threads: 0 });
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "the same Slack event id in two workspaces is two events, and one mention opens one thread",
    () =>
      Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const store = yield* SourceIntakeStore;
        const mention = event("slack", slackEvent());
        const reply = event(
          "slack",
          slackEvent({
            eventId: "Ev0ACME0002",
            type: "message",
            text: "make it red",
            ts: "1765530100.000200",
            threadTs: "1765530000.000100",
          }),
        );
        const a = yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: mention,
          receivedAtMs: 1,
        });
        const b = yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: reply,
          receivedAtMs: 2,
        });
        const c = yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: mention,
          receivedAtMs: 3,
        });
        assert.strictEqual(a.outcome, "opened_thread");
        assert.strictEqual(b.outcome, "attached");
        assert.strictEqual(b.sourceRequestId, a.sourceRequestId);
        assert.isTrue(c.replayed);
        assert.deepStrictEqual(yield* counts, { events: 2, threads: 1 });
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect("two concurrent first deliveries for one thread open it once", () =>
    Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const store = yield* SourceIntakeStore;
      const results = yield* Effect.forEach(
        [opened, editedLater, opened],
        (item) =>
          store.recordEvent({ sender: MEMBER, projectId: PROJECT, event: item, receivedAtMs: 1 }),
        { concurrency: "unbounded" },
      );
      assert.strictEqual(new Set(results.map((r) => r.sourceRequestId)).size, 1);
      assert.strictEqual(
        results.filter((r) => r.outcome === "opened_thread" && !r.replayed).length,
        1,
      );
      assert.deepStrictEqual(yield* counts, { events: 2, threads: 1 });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("a held Slack reply attaches to the thread when its opening mention arrives", () =>
    Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const store = yield* SourceIntakeStore;
      const mention = event("slack", slackEvent());
      const reply = event(
        "slack",
        slackEvent({
          eventId: "Ev0ACME0002",
          type: "message",
          text: "make it red",
          ts: "1765530100.000200",
          threadTs: "1765530000.000100",
        }),
      );
      const early = yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: reply,
        receivedAtMs: 1,
      });
      assert.deepStrictEqual([early.outcome, early.sourceRequestId], ["held", null]);
      const open = yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: mention,
        receivedAtMs: 2,
      });
      assert.strictEqual(open.outcome, "opened_thread");
      const history = yield* store.listEvents(PROJECT, mention.threadKey);
      assert.deepStrictEqual(
        history.map((row) => [row.eventKey, row.outcome]),
        [
          [mention.eventKey, "opened_thread"],
          [reply.eventKey, "attached"],
        ],
      );
      // The reply is conversation; the thread's scope stays the opening mention.
      const thread = yield* store.getThread(PROJECT, mention.threadKey);
      assert.strictEqual(thread?.currentEventKey, mention.eventKey);
      assert.strictEqual(thread?.openedByActorId, MEMBER.actorId);
      const replay = yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: reply,
        receivedAtMs: 3,
      });
      assert.deepStrictEqual(
        [replay.outcome, replay.sourceRequestId],
        ["attached", open.sourceRequestId],
      );
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "a refused sender opens nothing, moves nothing, and a replay is refused the same way",
    () =>
      Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const store = yield* SourceIntakeStore;
        const refusedOpen = yield* store.recordEvent({
          sender: REFUSED,
          projectId: PROJECT,
          event: opened,
          receivedAtMs: 1,
        });
        assert.deepStrictEqual(
          [refusedOpen.outcome, refusedOpen.sourceRequestId],
          ["refused", null],
        );
        assert.deepStrictEqual(refusedOpen.refusal, REFUSED.message);
        assert.deepStrictEqual(yield* counts, { events: 1, threads: 0 });

        const memberOpen = yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: editedEarlier,
          receivedAtMs: 2,
        });
        assert.strictEqual(memberOpen.outcome, "opened_thread");
        const refusedEdit = yield* store.recordEvent({
          sender: REFUSED,
          projectId: PROJECT,
          event: editedLater,
          receivedAtMs: 3,
        });
        assert.strictEqual(refusedEdit.outcome, "refused");
        assert.strictEqual(refusedEdit.sourceRequestId, memberOpen.sourceRequestId);
        assert.strictEqual(
          (yield* store.getThread(PROJECT, opened.threadKey))?.currentEventKey,
          editedEarlier.eventKey,
        );

        // The sender is linked later: the replayed delivery keeps its first answer.
        const replay = yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: opened,
          receivedAtMs: 4,
        });
        assert.deepStrictEqual([replay.outcome, replay.replayed], ["refused", true]);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect("an unlabelled issue opens nothing until the label is added", () =>
    Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const store = yield* SourceIntakeStore;
      const bare = event("github_issues", githubIssueEvent({ labels: [] }));
      const labeled = event(
        "github_issues",
        githubIssueEvent({ action: "labeled", updatedAt: "2026-12-12T09:30:00Z" }),
      );
      const first = yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: bare,
        receivedAtMs: 1,
      });
      assert.strictEqual(first.outcome, "no_thread");
      const second = yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: labeled,
        receivedAtMs: 2,
      });
      assert.strictEqual(second.outcome, "opened_thread");
    }).pipe(Effect.provide(testLayer())),
  );
  it.effect("a comment never becomes the scope: a later comment leaves a closed issue closed", () =>
    Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const store = yield* SourceIntakeStore;
      const closed = event(
        "github_issues",
        githubIssueEvent({ action: "closed", state: "closed", updatedAt: "2026-12-12T10:00:00Z" }),
      );
      const lateComment = event(
        "github_issues",
        githubIssueCommentEvent({ updatedAt: "2026-12-12T11:00:00Z" }),
      );
      for (const item of [opened, closed]) {
        yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: item,
          receivedAtMs: 1,
        });
      }
      const comment = yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: lateComment,
        receivedAtMs: 2,
      });
      assert.strictEqual(comment.outcome, "attached");
      const thread = yield* store.getThread(PROJECT, opened.threadKey);
      assert.deepStrictEqual(
        [thread?.currentEventKey, thread?.snapshot.state, thread?.currentSenderActorId],
        [closed.eventKey, "closed", MEMBER.actorId],
      );
      assert.strictEqual(thread?.sourceUrl, "https://github.com/acme/storefront/issues/42");
    }).pipe(Effect.provide(testLayer())),
  );
  it.effect("a mention inside a tracked Slack thread is attached and leaves the scope alone", () =>
    Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const store = yield* SourceIntakeStore;
      const mention = event("slack", slackEvent());
      const reMention = event(
        "slack",
        slackEvent({
          eventId: "Ev0ACME0009",
          text: "<@U0FACTORY> thanks!",
          ts: "1765530200.000300",
          threadTs: "1765530000.000100",
        }),
      );
      yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: mention,
        receivedAtMs: 1,
      });
      const again = yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: reMention,
        receivedAtMs: 2,
      });
      assert.strictEqual(again.outcome, "attached");
      assert.strictEqual(
        (yield* store.getThread(PROJECT, mention.threadKey))?.currentEventKey,
        mention.eventKey,
      );
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("a close delivered before an older opening still decides the thread's scope", () =>
    Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const store = yield* SourceIntakeStore;
      const closed = event(
        "github_issues",
        githubIssueEvent({ action: "closed", state: "closed", updatedAt: "2026-12-12T10:00:00Z" }),
      );
      const early = yield* store.recordEvent({
        sender: MEMBER,
        projectId: PROJECT,
        event: closed,
        receivedAtMs: 1,
      });
      assert.strictEqual(early.outcome, "no_thread");
      const unlabeled = event(
        "github_issues",
        githubIssueEvent({ action: "unlabeled", labels: [], updatedAt: "2026-12-12T09:30:00Z" }),
      );
      for (const item of [unlabeled, opened]) {
        yield* store.recordEvent({
          sender: MEMBER,
          projectId: PROJECT,
          event: item,
          receivedAtMs: 2,
        });
      }
      const thread = yield* store.getThread(PROJECT, opened.threadKey);
      assert.deepStrictEqual(
        [thread?.currentEventKey, thread?.snapshot.state, thread?.opening.eventKey],
        [closed.eventKey, "closed", opened.eventKey],
      );
      const history = yield* store.listEvents(PROJECT, opened.threadKey);
      assert.deepStrictEqual(
        history.map((row) => [row.eventKey, row.outcome]),
        [
          [opened.eventKey, "opened_thread"],
          [unlabeled.eventKey, "stale"],
          [closed.eventKey, "applied"],
        ],
      );
    }).pipe(Effect.provide(testLayer())),
  );
});
