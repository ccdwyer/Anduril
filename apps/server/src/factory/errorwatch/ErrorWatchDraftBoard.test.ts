import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { IntakeStorePort } from "../intake/core/IntakeStorePort.ts";
import { makeWorkflowExecutionBridgeLayer } from "../workflows/WorkflowStarterPort.ts";
import {
  ExecutionRpc,
  ExecutionRpcError,
  type RevertRunRpcInput,
} from "../execution/ExecutionRpc.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { runIntakeMigrations } from "../intake/core/IntakeMigrations.ts";
import * as IntakeStore from "../intake/core/IntakeStore.ts";
import * as ManualPmPush from "../intake/manual/ManualPmPushPlugin.ts";
import * as PayloadRedactor from "../intake/redaction/PayloadRedactor.ts";
import { ErrorWatchDraftBoard, layer as boardLayer } from "./ErrorWatchDraftBoard.ts";
import { ErrorWatchDrafts, type ErrorWatchDraftRequest } from "./ErrorWatchDrafts.ts";
import { runFactoryErrorWatchMigrations } from "./ErrorWatchMigrations.ts";
import type { ErrorWatchError } from "./ErrorWatchRecorder.ts";
import { makeTestRoles } from "./ErrorWatchTestRoles.ts";

const PROJECT = ProjectId.make("project-error-watch");
const OTHER = ProjectId.make("project-other");
const MERGE_SHA = "4f2c9a1d3b5e7f90a1b2c3d4e5f60718293a4b5c";
const NOW = 1_765_357_200_000;

const request = (
  kind: "fix" | "revert",
  incident: string,
  projectId = PROJECT,
): ErrorWatchDraftRequest => ({
  projectId,
  idempotencyKey: `error-watch:sentry:${incident}:web@4f2c9a1`,
  kind,
  title: `${kind === "revert" ? "Revert" : "Fix"} corr-a: sentry error ${incident} in release web@4f2c9a1`,
  body: `Error watch: sentry error ${incident} in release web@4f2c9a1.`,
  requestedBy: "pm-alice",
  change: { correlationId: "corr-a", mergeCommitSha: MERGE_SHA },
  incident: { source: "sentry", incidentKey: incident, release: "web@4f2c9a1" },
});

interface RevertCall {
  readonly input: RevertRunRpcInput;
  readonly session: ProjectRoleSession;
}

/**
 * Delivery's checked undo, as error watch sees it: a rollback it records as merged and restored.
 * `hold` pauses the first call. Real outcomes are in ErrorWatchRevertOutcomes.test.ts.
 */
const makeDelivery = (options: {
  readonly refuse?: boolean;
  readonly hold?: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> };
}) => {
  const calls: RevertCall[] = [];
  const make = Effect.gen(function* () {
    const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    return {
      revertRun: (input: RevertRunRpcInput, session: ProjectRoleSession) =>
        Effect.gen(function* () {
          calls.push({ input, session });
          if (options.hold !== undefined && calls.length === 1) {
            yield* Deferred.succeed(options.hold.entered, undefined);
            yield* Deferred.await(options.hold.release);
          }
          if (options.refuse) {
            return yield* new ExecutionRpcError({
              reason: "not_permitted",
              message: "The recorded merge changed. Refresh and review it before reverting.",
            });
          }
          const operation = yield* Effect.orDie(
            ledger.recordRevertOperation({
              revertId: "rev-1",
              sourceCorrelationId: input.sourceCorrelationId,
              sourceMergeSha: input.expectedMergeCommitSha ?? MERGE_SHA,
              sourceMergeMethod: "merge",
              revertBranch: "factory/revert-rev-1",
              revertPrNumber: 201,
              revertPrUrl: "https://github.com/org/app/pull/201",
              exactTreeMatch: true,
              status: "verified_restored",
              actorId: "pm-alice",
              reason: input.reason,
            }),
          );
          return { revert: { operation, adoptedExisting: false, exactTreeMatch: true } };
        }),
    } as unknown as ExecutionRpc["Service"];
  });
  return { calls, layer: Layer.effect(ExecutionRpc, make) };
};

const setup = (
  options: {
    readonly refuseRevert?: boolean;
    readonly hold?: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> };
    /** Production always has the workflow bridge, which puts manual push in live mode. */
    readonly live?: boolean;
  } = {},
) => {
  const roles = makeTestRoles();
  const sessions = {
    alice: roles.sign("pm-alice", "pm-alice", { [PROJECT]: ["owner"] }),
    carol: roles.sign("device-7f3", "pm-carol", { [PROJECT]: ["owner"] }),
    forged: roles.unsigned("pm-alice"),
    otherOwner: roles.sign("pm-dave", "pm-dave", { [OTHER]: ["owner"] }),
    developer: roles.sign("dev-erin", "dev-erin", { [PROJECT]: ["developer"] }),
  };
  const delivery = makeDelivery({
    ...(options.refuseRevert ? { refuse: true } : {}),
    ...(options.hold ? { hold: options.hold } : {}),
  });
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const store = IntakeStore.layerWith({ now: () => NOW }).pipe(Layer.provide(sqlite));
  const manualPush = ManualPmPush.layer.pipe(
    Layer.provide(
      options.live
        ? Layer.mergeAll(store, sqlite, PayloadRedactor.layer, makeWorkflowExecutionBridgeLayer())
        : Layer.mergeAll(store, PayloadRedactor.layer),
    ),
  );
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  const board = boardLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        sqlite,
        roles.layer,
        manualPush,
        ledger,
        delivery.layer.pipe(Layer.provide(ledger)),
      ),
    ),
  );
  return {
    roles,
    sessions,
    delivery,
    layer: Layer.mergeAll(sqlite, store, board),
  };
};

const migrate = Effect.gen(function* () {
  yield* runIntakeMigrations();
  yield* runFactoryMigrations();
  yield* runFactoryExecutionMigrations();
  yield* runFactoryErrorWatchMigrations();
});

const open = (draft: ErrorWatchDraftRequest) =>
  Effect.gen(function* () {
    return (yield* (yield* ErrorWatchDrafts).createDraft(draft)).draftRequestId;
  });

const workItems = Effect.gen(function* () {
  return (yield* (yield* IntakeStorePort).listWorkItems({ projectId: PROJECT })).length;
});

// Unless a test says `live`, these run without the workflow bridge. The board never calls manual
// push, so that only matters to the live test, which proves a fix still starts nothing.
describe("ErrorWatchDraftBoard owner approval of error-watch drafts", () => {
  it.effect("nothing starts without an approve", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      const fix = yield* open(request("fix", "1"));
      const revert = yield* open(request("revert", "2"));
      // A replayed accept finds the same draft.
      assert.strictEqual(yield* open(request("fix", "1")), fix);

      const drafts = yield* (yield* ErrorWatchDraftBoard).list(PROJECT, t.sessions.alice);
      assert.deepStrictEqual(
        drafts.map((draft) => [draft.draftId, draft.kind, draft.state, draft.requestedBy]),
        [
          [fix, "fix", "draft", "pm-alice"],
          [revert, "revert", "draft", "pm-alice"],
        ],
      );
      assert.strictEqual(yield* workItems, 0);
      assert.strictEqual(t.delivery.calls.length, 0);
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("the same incident in two projects opens a separate draft in each", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      const mine = yield* open(request("revert", "1"));
      const theirs = yield* open(request("revert", "1", OTHER));
      assert.notStrictEqual(mine, theirs);

      const board = yield* ErrorWatchDraftBoard;
      const listed = (projectId: ProjectId, session: ProjectRoleSession) =>
        board.list(projectId, session).pipe(Effect.map((drafts) => drafts.map((d) => d.draftId)));
      assert.deepStrictEqual(yield* listed(PROJECT, t.sessions.alice), [mine]);
      assert.deepStrictEqual(yield* listed(OTHER, t.sessions.otherOwner), [theirs]);
    }).pipe(Effect.provide(t.layer));
  });

  it.effect(
    "with the live workflow bridge, as in production, only a revert can be approved",
    () => {
      const t = setup({ live: true });
      return Effect.gen(function* () {
        yield* migrate;
        const board = yield* ErrorWatchDraftBoard;
        const fix = yield* open(request("fix", "1"));
        const revert = yield* open(request("revert", "2"));
        const sentence =
          "A fix needs a specification approved in chat. Approving a fix from error watch is not built yet.";

        const listed = yield* board.list(PROJECT, t.sessions.alice);
        assert.deepStrictEqual(
          listed.map((draft) => [draft.kind, draft.approveBlocked]),
          [
            ["fix", sentence],
            ["revert", null],
          ],
        );
        const refused = yield* Effect.flip(
          board.approve({ projectId: PROJECT, draftId: fix, reason: "" }, t.sessions.alice),
        );
        assert.deepStrictEqual([refused.reason, refused.message], ["invalid_state", sentence]);
        const [kept] = yield* board.list(PROJECT, t.sessions.alice);
        assert.deepStrictEqual(
          [kept?.state, kept?.decidedBy, kept?.workItemId],
          ["draft", null, null],
        );
        assert.strictEqual(yield* workItems, 0);

        const approved = yield* board.approve(
          { projectId: PROJECT, draftId: revert, reason: "" },
          t.sessions.alice,
        );
        assert.deepStrictEqual(
          [approved.state, approved.revert?.revertId, approved.revert?.phase],
          ["in_delivery", "rev-1", "restored"],
        );
        assert.strictEqual(t.delivery.calls.length, 1);
      }).pipe(Effect.provide(t.layer));
    },
  );

  it.effect("a waiting draft stays listed behind 200 decided ones", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      const sql = yield* SqlClient.SqlClient;
      for (let index = 0; index < 200; index += 1) {
        yield* sql`
          INSERT INTO factory_error_watch_drafts (
            draft_id, project_id, idempotency_key, kind, title, body, requested_by, correlation_id,
            merge_commit_sha, source, incident_key, release, state, decided_by, decided_at_ms,
            created_at_ms, updated_at_ms
          ) VALUES (
            ${`old-${index}`}, ${PROJECT}, ${`old-${index}`}, 'fix', 'Old', 'Old', 'pm-alice',
            'corr-a', ${MERGE_SHA}, 'sentry', ${`old-${index}`}, 'web@4f2c9a1', 'discarded',
            'pm-alice', ${index}, ${index}, ${index}
          )
        `;
      }
      const waiting = yield* open(request("fix", "new"));
      const drafts = yield* (yield* ErrorWatchDraftBoard).list(PROJECT, t.sessions.alice);
      assert.strictEqual(drafts.length, 200);
      assert.deepStrictEqual(
        drafts.slice(0, 2).map((draft) => draft.draftId),
        [waiting, "old-199"],
      );
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("approving a revert twice runs one rollback", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      const board = yield* ErrorWatchDraftBoard;
      const revert = yield* open(request("revert", "2"));

      const approved = yield* board.approve(
        { projectId: PROJECT, draftId: revert, reason: "ship it" },
        t.sessions.carol,
      );
      assert.deepStrictEqual(
        [approved.state, approved.decidedBy, approved.revert?.revertId, approved.workItemId],
        ["in_delivery", "pm-carol", "rev-1", null],
      );

      const again = yield* Effect.flip(
        board.approve({ projectId: PROJECT, draftId: revert, reason: "" }, t.sessions.alice),
      );
      assert.deepStrictEqual(
        [again.reason, again.message],
        ["invalid_state", "This rollback already finished."],
      );
      assert.strictEqual(t.delivery.calls.length, 1);
      assert.strictEqual(yield* workItems, 0);
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("approving a revert goes to Delivery once with the approver's own session", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      const board = yield* ErrorWatchDraftBoard;
      const revert = yield* open(request("revert", "2"));
      const approved = yield* board.approve(
        { projectId: PROJECT, draftId: revert, reason: "" },
        t.sessions.carol,
      );
      assert.deepStrictEqual(
        [approved.state, approved.revert?.revertId, approved.revert?.phase],
        ["in_delivery", "rev-1", "restored"],
      );
      assert.strictEqual(t.delivery.calls.length, 1);
      assert.strictEqual(t.delivery.calls[0]?.session, t.sessions.carol);
      assert.deepStrictEqual(t.delivery.calls[0]?.input, {
        sourceCorrelationId: "corr-a",
        expectedMergeCommitSha: MERGE_SHA,
        reason: "Error watch: sentry error 2 in release web@4f2c9a1.",
      });
      assert.strictEqual(yield* workItems, 0);
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("a refused rollback leaves the draft waiting, with Delivery's reason", () => {
    const t = setup({ refuseRevert: true });
    return Effect.gen(function* () {
      yield* migrate;
      const board = yield* ErrorWatchDraftBoard;
      const revert = yield* open(request("revert", "2"));
      const refused = yield* Effect.flip(
        board.approve({ projectId: PROJECT, draftId: revert, reason: "" }, t.sessions.alice),
      );
      assert.strictEqual(
        refused.message,
        "The rollback was not started: The recorded merge changed. Refresh and review it before reverting.",
      );
      const [draft] = yield* board.list(PROJECT, t.sessions.alice);
      assert.deepStrictEqual(
        [draft?.state, draft?.decidedBy, draft?.revert],
        ["draft", null, null],
      );
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("a draft approved by a member who is no longer an owner is refused", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      const board = yield* ErrorWatchDraftBoard;
      const revert = yield* open({ ...request("revert", "2"), requestedBy: "pm-carol" });
      t.roles.setRoles(t.sessions.carol, { [PROJECT]: ["developer"] });

      const refused = yield* Effect.flip(
        board.approve({ projectId: PROJECT, draftId: revert, reason: "" }, t.sessions.carol),
      );
      assert.deepStrictEqual(
        [refused.reason, refused.message],
        ["not_permitted", "Only an owner of this project can see or decide its error watch."],
      );
      assert.strictEqual(t.delivery.calls.length, 0);
      assert.strictEqual((yield* board.list(PROJECT, t.sessions.alice))[0]?.state, "draft");
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("discard then reopen works, and each move only from its own state", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      const board = yield* ErrorWatchDraftBoard;
      const revert = yield* open(request("revert", "2"));
      const key = { projectId: PROJECT, draftId: revert };

      const discarded = yield* board.discard({ ...key, reason: "not ours" }, t.sessions.alice);
      assert.deepStrictEqual([discarded.state, discarded.decidedBy], ["discarded", "pm-alice"]);
      const blocked = yield* Effect.flip(board.approve({ ...key, reason: "" }, t.sessions.alice));
      assert.strictEqual(blocked.message, "Reopen the draft before approving it.");
      const twice = yield* Effect.flip(board.discard({ ...key, reason: "" }, t.sessions.alice));
      assert.strictEqual(twice.message, "Only a draft that is still waiting can be discarded.");

      const reopened = yield* board.reopen(key, t.sessions.carol);
      assert.deepStrictEqual([reopened.state, reopened.decidedBy], ["draft", null]);
      const notDiscarded = yield* Effect.flip(board.reopen(key, t.sessions.carol));
      assert.strictEqual(notDiscarded.message, "Only a discarded draft can be reopened.");

      yield* board.approve({ ...key, reason: "" }, t.sessions.carol);
      const late = yield* Effect.flip(board.discard({ ...key, reason: "" }, t.sessions.alice));
      assert.strictEqual(late.message, "Only a draft that is still waiting can be discarded.");
      assert.strictEqual(t.delivery.calls.length, 1);
    }).pipe(Effect.provide(t.layer));
  });

  it.effect(
    "a forged session, another project's owner and a non-owner see and move nothing",
    () => {
      const t = setup();
      return Effect.gen(function* () {
        yield* migrate;
        const board = yield* ErrorWatchDraftBoard;
        const fix = yield* open(request("fix", "1"));
        const elsewhere = yield* open(request("fix", "9", OTHER));
        const key = { projectId: PROJECT, draftId: fix };
        for (const session of [t.sessions.forged, t.sessions.otherOwner, t.sessions.developer]) {
          const attempts: ReadonlyArray<Effect.Effect<void, ErrorWatchError>> = [
            Effect.asVoid(board.list(PROJECT, session)),
            Effect.asVoid(board.approve({ ...key, reason: "" }, session)),
            Effect.asVoid(board.discard({ ...key, reason: "" }, session)),
            Effect.asVoid(board.reopen(key, session)),
          ];
          for (const attempt of attempts) {
            const refused = yield* Effect.flip(attempt);
            assert.strictEqual(refused.reason, "not_permitted");
          }
        }
        // An owner here cannot reach another project's draft by its id.
        const crossed = yield* Effect.flip(
          board.approve({ projectId: PROJECT, draftId: elsewhere, reason: "" }, t.sessions.alice),
        );
        assert.deepStrictEqual(
          [crossed.reason, crossed.message],
          ["not_found", "There is no such draft in this project."],
        );
        assert.deepStrictEqual(
          (yield* board.list(PROJECT, t.sessions.alice)).map((draft) => draft.draftId),
          [fix],
        );
        assert.strictEqual(yield* workItems, 0);
      }).pipe(Effect.provide(t.layer));
    },
  );

  it.effect("a second approval while the first is running is refused; one rollback", () =>
    Effect.gen(function* () {
      const hold = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
      const t = setup({ hold });
      yield* Effect.gen(function* () {
        yield* migrate;
        const board = yield* ErrorWatchDraftBoard;
        const revert = yield* open(request("revert", "2"));
        const key = { projectId: PROJECT, draftId: revert, reason: "" };
        const first = yield* Effect.forkChild(board.approve(key, t.sessions.alice));
        yield* Deferred.await(hold.entered);

        const second = yield* Effect.flip(board.approve(key, t.sessions.carol));
        assert.strictEqual(second.message, "This draft is being approved.");
        const discard = yield* Effect.flip(board.discard(key, t.sessions.carol));
        assert.strictEqual(discard.message, "Only a draft that is still waiting can be discarded.");

        yield* Deferred.succeed(hold.release, undefined);
        assert.strictEqual((yield* Fiber.join(first)).state, "in_delivery");
        assert.strictEqual(t.delivery.calls.length, 1);
      }).pipe(Effect.provide(t.layer));
    }),
  );

  it.effect("an approval cut off after its claim resumes on the next approve", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      const board = yield* ErrorWatchDraftBoard;
      const revert = yield* open(request("revert", "2"));
      // As left by a server that stopped between the claim and recording the rollback.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_error_watch_drafts SET state = 'starting',
        decided_by = 'pm-alice', decided_at_ms = 1 WHERE draft_id = ${revert}`;

      const resumed = yield* board.approve(
        { projectId: PROJECT, draftId: revert, reason: "" },
        t.sessions.carol,
      );
      assert.deepStrictEqual(
        [resumed.state, resumed.decidedBy, resumed.revert?.revertId],
        ["in_delivery", "pm-carol", "rev-1"],
      );
      assert.strictEqual(t.delivery.calls.length, 1);
    }).pipe(Effect.provide(t.layer));
  });
});
