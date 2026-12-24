import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryErrorWatchItem } from "@t3tools/contracts/factoryErrorWatch";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { IntakeStorePort } from "../intake/core/IntakeStorePort.ts";
import { ExecutionRpc } from "../execution/ExecutionRpc.ts";
import { runIntakeMigrations } from "../intake/core/IntakeMigrations.ts";
import * as IntakeStore from "../intake/core/IntakeStore.ts";
import { layer as boardLayer } from "./ErrorWatchDraftBoard.ts";
import { runFactoryErrorWatchMigrations } from "./ErrorWatchMigrations.ts";
import {
  ErrorWatchProposals,
  ErrorWatchProposer,
  layer as proposalsLayer,
  proposerLayer,
} from "./ErrorWatchProposals.ts";
import * as ErrorWatchRuntime from "./ErrorWatchRuntime.ts";
import { ErrorWatchRpc, layer as rpcLayer } from "./ErrorWatchRpc.ts";
import { makeTestRoles } from "./ErrorWatchTestRoles.ts";

const PROJECT = ProjectId.make("project-error-watch");
const OTHER = ProjectId.make("project-other");
const SHA_A = "4f2c9a1d3b5e7f90a1b2c3d4e5f60718293a4b5c";
const SHA_B = "9b8a7c6d5e4f30211234567890abcdef12345678";

const EVIDENCE = [
  { name: "release_commit", value: "web@4f2c9a1 is 4f2c9a1" },
  { name: "factory_changes_in_release", value: 1 },
  { name: "other_commits_in_release", value: 2 },
  { name: "stack_frames_in_changed_files", value: ["src/cart.ts"] },
];

/** `composed`: the layers exactly as the server binds them (ErrorWatchRuntime, and C2's proposer). */
const setup = (options: { readonly composed?: boolean } = {}) => {
  const roles = makeTestRoles();
  const sessions = {
    alice: roles.sign("pm-alice", "pm-alice", { [PROJECT]: ["owner"] }),
    forged: roles.unsigned("pm-alice"),
    rejected: roles.rejected("device-9a1", "not_permitted"),
    broken: roles.rejected("pm-alice", "store"),
    otherOwner: roles.sign("pm-dave", "pm-dave", { [OTHER]: ["owner"] }),
    developer: roles.sign("dev-erin", "dev-erin", { [PROJECT]: ["developer"] }),
  };
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const store = IntakeStore.layerWith({ now: () => 1_765_357_200_000 }).pipe(Layer.provide(sqlite));
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  // Delivery recording a rollback that merged and restored the tree.
  const delivery = Layer.effect(
    ExecutionRpc,
    Effect.map(
      ExecutionLedgerStore.ExecutionLedgerStore,
      (store) =>
        ({
          revertRun: (input: { sourceCorrelationId: string; reason: string }) =>
            store
              .recordRevertOperation({
                revertId: "rev-1",
                sourceCorrelationId: input.sourceCorrelationId,
                sourceMergeSha: "merge-sha",
                sourceMergeMethod: "merge",
                revertBranch: "factory/revert-rev-1",
                revertPrNumber: 201,
                revertPrUrl: "https://github.com/org/app/pull/201",
                exactTreeMatch: true,
                status: "verified_restored",
                actorId: "pm-alice",
                reason: input.reason,
              })
              .pipe(
                Effect.orDie,
                Effect.map((operation) => ({
                  revert: { operation, adoptedExisting: false, exactTreeMatch: true },
                })),
              ),
        }) as unknown as ExecutionRpc["Service"],
    ),
  ).pipe(Layer.provide(ledger));
  const board = boardLayer.pipe(
    Layer.provide(Layer.mergeAll(sqlite, roles.layer, delivery, ledger)),
  );
  const proposals = proposalsLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, board, roles.layer)));
  const rpc = rpcLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, roles.layer, proposals, board)));
  const composed = Layer.mergeAll(
    ErrorWatchRuntime.layer.pipe(
      Layer.provide(Layer.mergeAll(sqlite, roles.layer, delivery, ledger)),
    ),
    proposerLayer.pipe(Layer.provide(sqlite)),
  );
  return {
    sessions,
    layer: options.composed
      ? Layer.mergeAll(sqlite, store, ledger, composed)
      : Layer.mergeAll(
          sqlite,
          store,
          proposals,
          rpc,
          ledger,
          proposerLayer.pipe(Layer.provide(sqlite)),
        ),
  };
};

const migrate = Effect.gen(function* () {
  yield* runIntakeMigrations();
  yield* runFactoryMigrations();
  yield* runFactoryExecutionMigrations();
  yield* runFactoryErrorWatchMigrations();
});

const land = (input: { readonly id: string; readonly sha: string; readonly pr: number }) =>
  Effect.gen(function* () {
    const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    yield* ledger.createCorrelation({
      correlationId: input.id,
      projectId: PROJECT,
      requestId: `req-${input.id}`,
      pmActorId: "pm-alice",
    });
    yield* ledger.updateCorrelation(input.id, {
      prNumber: input.pr,
      prUrl: `https://git.example/org/app/pull/${input.pr}`,
      mergeCommitSha: input.sha,
      mergeMethod: "squash",
      repo: "org/app",
      repoPath: "/repo/app",
      baseBranch: "main",
      status: "merged",
    });
  });

const seedLink = (input: {
  readonly project?: ProjectId;
  readonly incident: string;
  readonly status: "assigned" | "unassigned" | "pending";
  readonly level?: "high" | "medium" | "low";
  readonly sha?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const assigned = input.status === "assigned";
    const confidence =
      input.status === "pending"
        ? null
        : JSON.stringify({
            level: assigned ? (input.level ?? "high") : "none",
            inputs: EVIDENCE,
          });
    yield* sql`
      INSERT INTO factory_error_watch_links (
        project_id, source, incident_key, release, first_event_key, event_count,
        first_seen_at_ms, last_seen_at_ms, blame_status, blame_reason, correlation_id,
        merge_commit_sha, confidence_json, owner_actor_id, created_at_ms, updated_at_ms
      ) VALUES (
        ${input.project ?? PROJECT}, 'sentry', ${input.incident}, 'web@4f2c9a1',
        ${`event:${input.incident}`}, 3, 10, 20, ${input.status},
        ${input.status === "unassigned" ? "2 Factory changes landed in release web@4f2c9a1: corr-a, corr-b. Blame needs exactly one." : null},
        ${assigned ? "corr-a" : null}, ${assigned ? (input.sha ?? SHA_A) : null},
        ${confidence}, ${assigned ? "pm-alice" : null}, 1, 1
      )
    `;
    yield* sql`
      INSERT INTO factory_error_watch_incidents (
        project_id, source, incident_key, status, updated_at_ms
      ) VALUES (${input.project ?? PROJECT}, 'sentry', ${input.incident}, 'open', 1)
    `;
  });

const list = (session: ReturnType<typeof setup>["sessions"]["alice"], projectId = PROJECT) =>
  Effect.gen(function* () {
    const rpc = yield* ErrorWatchRpc;
    return yield* rpc.list({ projectId }, session);
  });

const byIncident = (items: ReadonlyArray<FactoryErrorWatchItem>, incident: string) => {
  const item = items.find((candidate) => candidate.incidentKey === incident);
  assert.isDefined(item);
  return item!;
};

const saysCausedBy = (item: FactoryErrorWatchItem) => /caused by/i.test(JSON.stringify(item));

describe("ErrorWatchRpc owner view", () => {
  it.effect("an owner sees the project's errors with blame, proposal and recurrence", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      yield* land({ id: "corr-a", sha: SHA_A, pr: 11 });
      yield* seedLink({ incident: "1", status: "assigned" });
      yield* seedLink({ incident: "9", status: "assigned", project: OTHER });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_error_watch_incidents SET recurrence_count = 2,
        last_recurred_at_ms = 30 WHERE incident_key = '1'`;
      yield* (yield* ErrorWatchProposals).proposeAssigned(PROJECT);

      const { items } = yield* list(t.sessions.alice);
      assert.deepStrictEqual(
        items.map((item) => item.incidentKey),
        ["1"],
      );
      const item = byIncident(items, "1");
      assert.deepStrictEqual(item.incident, {
        status: "open",
        resolvedAtMs: null,
        recurrenceCount: 2,
        lastRecurredAtMs: 30,
      });
      assert.deepStrictEqual(
        [item.eventCount, item.proposal?.recommended, item.proposal?.status],
        [3, "revert", "proposed"],
      );
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("a forged session, another project's owner and a non-owner see nothing", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      yield* seedLink({ incident: "1", status: "assigned" });
      const sessions = [
        t.sessions.forged,
        t.sessions.rejected,
        t.sessions.otherOwner,
        t.sessions.developer,
      ];
      for (const session of sessions) {
        const refused = yield* Effect.flip(list(session));
        assert.deepStrictEqual(
          [refused._tag, refused.reason, refused.message],
          [
            "FactoryErrorWatchError",
            "not_permitted",
            "Only an owner of this project can see or decide its error watch.",
          ],
        );
      }
      const unknown = yield* Effect.flip(list(t.sessions.alice, ProjectId.make("project-x")));
      assert.strictEqual(unknown.reason, "not_permitted");
      // Only a fault in the role store itself reads as a store failure.
      assert.strictEqual((yield* Effect.flip(list(t.sessions.broken))).reason, "store");
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("medium and low blame read as a suggestion with their evidence, never as fact", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      yield* land({ id: "corr-a", sha: SHA_A, pr: 11 });
      yield* seedLink({ incident: "1", status: "assigned", level: "medium" });
      yield* seedLink({ incident: "2", status: "assigned", level: "low" });
      const { items } = yield* list(t.sessions.alice);
      for (const [incident, level] of [
        ["1", "medium"],
        ["2", "low"],
      ] as const) {
        const item = byIncident(items, incident);
        assert.strictEqual(saysCausedBy(item), false);
        assert.deepStrictEqual(item.blame, {
          _tag: "suggested",
          headline: "Suggested change: corr-a (PR #11). Not confirmed; check the evidence.",
          change: {
            correlationId: "corr-a",
            mergeCommitSha: SHA_A,
            label: "corr-a (PR #11)",
            ownerActorId: "pm-alice",
          },
          level,
          evidence: [
            { name: "confidence", value: level },
            { name: "release_commit", value: "web@4f2c9a1 is 4f2c9a1" },
            { name: "factory_changes_in_release", value: "1" },
            { name: "other_commits_in_release", value: "2" },
            { name: "stack_frames_in_changed_files", value: '["src/cart.ts"]' },
          ],
        });
      }
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("only high blame with a matching release-to-change link reads 'caused by'", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      yield* land({ id: "corr-a", sha: SHA_A, pr: 11 });
      yield* seedLink({ incident: "1", status: "assigned", level: "high" });
      // Blamed at a merge commit Delivery no longer records for corr-a.
      yield* seedLink({ incident: "2", status: "assigned", level: "high", sha: SHA_B });
      yield* seedLink({ incident: "3", status: "unassigned" });
      yield* seedLink({ incident: "4", status: "pending" });
      const { items } = yield* list(t.sessions.alice);

      const confirmed = byIncident(items, "1");
      assert.strictEqual(confirmed.blame._tag, "caused_by");
      assert.strictEqual(confirmed.blame.headline, "Caused by corr-a (PR #11).");
      assert.isTrue("evidence" in confirmed.blame && confirmed.blame.evidence.length === 5);

      const unmatched = byIncident(items, "2");
      assert.strictEqual(saysCausedBy(unmatched), false);
      assert.strictEqual(unmatched.blame._tag, "suggested");
      assert.deepStrictEqual(
        "evidence" in unmatched.blame ? unmatched.blame.evidence.at(-1) : undefined,
        {
          name: "landed_record",
          value: "Delivery has no merged change corr-a at 9b8a7c6 on record.",
        },
      );

      const unassigned = byIncident(items, "3");
      assert.strictEqual(saysCausedBy(unassigned), false);
      assert.deepStrictEqual(
        unassigned.blame._tag === "unassigned"
          ? [unassigned.blame.headline, unassigned.blame.reason, unassigned.blame.evidence.length]
          : [],
        [
          "No change is blamed.",
          "2 Factory changes landed in release web@4f2c9a1: corr-a, corr-b. Blame needs exactly one.",
          4,
        ],
      );
      const pending = byIncident(items, "4");
      assert.strictEqual(saysCausedBy(pending), false);
      assert.deepStrictEqual(pending.blame, {
        _tag: "pending",
        headline: "Not matched to a change yet.",
      });
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("an owner's decision opens a draft; refusals keep their reason", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* migrate;
      yield* land({ id: "corr-a", sha: SHA_A, pr: 11 });
      yield* seedLink({ incident: "1", status: "assigned" });
      yield* (yield* ErrorWatchProposals).proposeAssigned(PROJECT);
      const rpc = yield* ErrorWatchRpc;
      const input = {
        projectId: PROJECT,
        source: "sentry",
        incidentKey: "1",
        release: "web@4f2c9a1",
        reason: "",
      };

      const forged = yield* Effect.flip(
        rpc.decide({ ...input, choice: "revert" }, t.sessions.forged),
      );
      assert.strictEqual(forged.reason, "not_permitted");

      const item = yield* rpc.decide({ ...input, choice: "revert" }, t.sessions.alice);
      assert.deepStrictEqual(
        [
          item.proposal?.status,
          item.proposal?.acceptedKind,
          item.proposal?.draftRequestId?.startsWith("ewd-"),
        ],
        ["accepted", "revert", true],
      );
      const again = yield* Effect.flip(rpc.decide({ ...input, choice: "fix" }, t.sessions.alice));
      assert.deepStrictEqual(
        [again.reason, again.message],
        ["invalid_state", "This proposal was already decided."],
      );
      const missing = yield* Effect.flip(
        rpc.decide({ ...input, incidentKey: "404", choice: "fix" }, t.sessions.alice),
      );
      assert.strictEqual(missing.reason, "not_found");
    }).pipe(Effect.provide(t.layer));
  });

  it.effect(
    "an accepted fix stays a draft no one can approve; a revert approves via the RPC",
    () => {
      const t = setup();
      return Effect.gen(function* () {
        yield* migrate;
        yield* land({ id: "corr-a", sha: SHA_A, pr: 11 });
        yield* seedLink({ incident: "2", status: "assigned", level: "medium" });
        yield* seedLink({ incident: "3", status: "assigned" });
        yield* (yield* ErrorWatchProposals).proposeAssigned(PROJECT);
        const rpc = yield* ErrorWatchRpc;
        const workItems = Effect.gen(function* () {
          return (yield* (yield* IntakeStorePort).listWorkItems({ projectId: PROJECT })).length;
        });

        const item = yield* rpc.decide(
          {
            projectId: PROJECT,
            source: "sentry",
            incidentKey: "2",
            release: "web@4f2c9a1",
            choice: "fix",
            reason: "",
          },
          t.sessions.alice,
        );
        const { drafts } = yield* rpc.listDrafts({ projectId: PROJECT }, t.sessions.alice);
        assert.deepStrictEqual(
          drafts.map((draft) => [draft.draftId, draft.kind, draft.state]),
          [[item.proposal?.draftRequestId, "fix", "draft"]],
        );
        assert.strictEqual(yield* workItems, 0);

        const fixDraft = drafts[0]!.draftId;
        const fixRefused = yield* Effect.flip(
          rpc.approveDraft({ projectId: PROJECT, draftId: fixDraft, reason: "" }, t.sessions.alice),
        );
        assert.deepStrictEqual(
          [fixRefused.reason, fixRefused.message],
          [
            "invalid_state",
            "A fix needs a specification approved in chat. Approving a fix from error watch is not built yet.",
          ],
        );
        assert.strictEqual(yield* workItems, 0);

        const revertItem = yield* rpc.decide(
          {
            projectId: PROJECT,
            source: "sentry",
            incidentKey: "3",
            release: "web@4f2c9a1",
            choice: "revert",
            reason: "",
          },
          t.sessions.alice,
        );
        const draftId = revertItem.proposal!.draftRequestId!;
        const refused = yield* Effect.flip(
          rpc.approveDraft({ projectId: PROJECT, draftId, reason: "" }, t.sessions.developer),
        );
        assert.deepStrictEqual(
          [refused._tag, refused.reason],
          ["FactoryErrorWatchError", "not_permitted"],
        );
        const approved = yield* rpc.approveDraft(
          { projectId: PROJECT, draftId, reason: "" },
          t.sessions.alice,
        );
        assert.deepStrictEqual(
          [approved.state, approved.revert?.revertId, approved.revert?.phase],
          ["in_delivery", "rev-1", "restored"],
        );
        const again = yield* Effect.flip(
          rpc.approveDraft({ projectId: PROJECT, draftId, reason: "" }, t.sessions.alice),
        );
        assert.deepStrictEqual(
          [again.reason, again.message],
          ["invalid_state", "This rollback already finished."],
        );
        const missing = yield* Effect.flip(
          rpc.reopenDraft({ projectId: PROJECT, draftId: "ewd-missing" }, t.sessions.alice),
        );
        assert.strictEqual(missing.reason, "not_found");
      }).pipe(Effect.provide(t.layer));
    },
  );

  it.effect("as the server composes it, a proposal reaches Delivery only through an owner", () => {
    const t = setup({ composed: true });
    return Effect.gen(function* () {
      yield* migrate;
      yield* land({ id: "corr-a", sha: SHA_A, pr: 11 });
      yield* seedLink({ incident: "1", status: "assigned" });
      // C2's follow-up sweep proposes through this port; nothing it does reaches Delivery.
      const [proposed] = yield* (yield* ErrorWatchProposer).proposeAssigned(PROJECT);
      assert.strictEqual(proposed?.recommended, "revert");
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      assert.isTrue(Option.isNone(yield* ledger.findRevertBySourceCorrelation("corr-a")));

      const rpc = yield* ErrorWatchRpc;
      const key = {
        projectId: PROJECT,
        source: "sentry",
        incidentKey: "1",
        release: "web@4f2c9a1",
      };
      const decided = yield* rpc.decide({ ...key, choice: "revert", reason: "" }, t.sessions.alice);
      const draftId = decided.proposal!.draftRequestId!;
      const [waiting] = (yield* rpc.listDrafts({ projectId: PROJECT }, t.sessions.alice)).drafts;
      assert.deepStrictEqual([waiting?.draftId, waiting?.state], [draftId, "draft"]);
      assert.isTrue(Option.isNone(yield* ledger.findRevertBySourceCorrelation("corr-a")));

      const approved = yield* rpc.approveDraft(
        { projectId: PROJECT, draftId, reason: "" },
        t.sessions.alice,
      );
      assert.deepStrictEqual([approved.state, approved.revert?.phase], ["in_delivery", "restored"]);
      assert.isTrue(Option.isSome(yield* ledger.findRevertBySourceCorrelation("corr-a")));
    }).pipe(Effect.provide(t.layer));
  });
});
