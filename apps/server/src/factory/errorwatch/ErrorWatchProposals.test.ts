import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { ErrorWatchDrafts, type ErrorWatchDraftRequest } from "./ErrorWatchDrafts.ts";
import { ErrorWatchProposals, layer } from "./ErrorWatchProposals.ts";
import { ErrorWatchError } from "./ErrorWatchRecorder.ts";
import { makeTestRoles } from "./ErrorWatchTestRoles.ts";

const PROJECT = ProjectId.make("project-error-watch");
const OTHER = ProjectId.make("project-other");
const MERGE_SHA = "4f2c9a1d3b5e7f90a1b2c3d4e5f60718293a4b5c";

interface Hold {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

const makeHold = Effect.gen(function* () {
  return { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
});

const pause = (hold: Hold) =>
  Effect.andThen(Deferred.succeed(hold.entered, undefined), Deferred.await(hold.release));

/** Stands in for the board: records every draft request it is asked to open. */
const makeBoardDouble = (refuse = false, hold?: Hold) => {
  const drafts: ErrorWatchDraftRequest[] = [];
  const service = {
    createDraft: (request: ErrorWatchDraftRequest) =>
      Effect.gen(function* () {
        if (hold !== undefined && drafts.length === 0) yield* pause(hold);
        if (refuse) {
          return yield* new ErrorWatchError({ message: "The board is frozen." });
        }
        drafts.push(request);
        return { draftRequestId: `draft-${drafts.length}` };
      }),
  };
  return { drafts, layer: Layer.succeed(ErrorWatchDrafts, service) };
};

/** Pauses the service right after its first armed proposal read, before any transaction starts. */
const afterFirstRead = (gate: { armed: Hold | undefined }) =>
  Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return new Proxy(sql, {
        apply: (target, self, args: [TemplateStringsArray, ...unknown[]]) => {
          const statement = Reflect.apply(target, self, args) as Effect.Effect<unknown>;
          const hold = gate.armed;
          if (hold === undefined || !args[0].join("?").includes("AND blame_status = 'assigned'")) {
            return statement;
          }
          gate.armed = undefined;
          return Effect.tap(statement, () => pause(hold));
        },
      });
    }),
  );

const setup = (
  board = makeBoardDouble(),
  readGate: { armed: Hold | undefined } = { armed: undefined },
) => {
  const roles = makeTestRoles();
  const sessions = {
    alice: roles.sign("pm-alice", "pm-alice", { [PROJECT]: ["owner"] }),
    // Paired device: its subject is not its actor id.
    carol: roles.sign("device-7f3", "pm-carol", { [PROJECT]: ["owner"] }),
    // Borrows the owner's actor id as its subject but maps to no principal.
    forged: roles.unsigned("pm-alice"),
    otherOwner: roles.sign("pm-dave", "pm-dave", { [OTHER]: ["owner"] }),
    developer: roles.sign("dev-erin", "dev-erin", { [PROJECT]: ["developer"] }),
  };
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const deps = Layer.mergeAll(
    afterFirstRead(readGate).pipe(Layer.provide(sqlite)),
    board.layer,
    roles.layer,
  );
  return { board, sessions, layer: Layer.mergeAll(sqlite, layer.pipe(Layer.provide(deps))) };
};

const seedLink = (input: {
  readonly incident: string;
  readonly status: "assigned" | "unassigned" | "pending";
  readonly level?: "high" | "medium";
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const assigned = input.status === "assigned";
    yield* sql`
      INSERT INTO factory_error_watch_links (
        project_id, source, incident_key, release, first_event_key, event_count,
        first_seen_at_ms, last_seen_at_ms, blame_status, blame_reason, correlation_id,
        merge_commit_sha, confidence_json, owner_actor_id, created_at_ms, updated_at_ms
      ) VALUES (
        ${PROJECT}, 'sentry', ${input.incident}, 'web@4f2c9a1', ${`event:${input.incident}`}, 3,
        1, 2, ${input.status}, ${input.status === "unassigned" ? "2 Factory changes" : null},
        ${assigned ? "corr-a" : null}, ${assigned ? MERGE_SHA : null},
        ${assigned ? JSON.stringify({ level: input.level ?? "high", inputs: [] }) : null},
        ${assigned ? "pm-alice" : null}, 1, 1
      )
    `;
  });

const key = (incident: string) => ({
  projectId: PROJECT,
  source: "sentry",
  incidentKey: incident,
  release: "web@4f2c9a1",
});

const stored = (incident: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      proposal_kind: string | null;
      proposal_status: string | null;
      revert_id: string | null;
    }>`SELECT proposal_kind, proposal_status, revert_id FROM factory_error_watch_links
       WHERE incident_key = ${incident}`;
    return row;
  });

const decide = (
  incident: string,
  choice: "fix" | "revert" | "decline" | "reopen",
  session: ProjectRoleSession,
) =>
  Effect.gen(function* () {
    const proposals = yield* ErrorWatchProposals;
    return yield* proposals.decide({ ...key(incident), choice, reason: "checked" }, session);
  });

describe("ErrorWatchProposals owner and fix/revert proposal", () => {
  it.effect("proposes once to the owner of each assigned error and starts nothing", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* seedLink({ incident: "1", status: "assigned", level: "high" });
      yield* seedLink({ incident: "2", status: "assigned", level: "medium" });
      yield* seedLink({ incident: "3", status: "unassigned" });
      yield* seedLink({ incident: "4", status: "pending" });
      const proposals = yield* ErrorWatchProposals;

      const made = yield* proposals.proposeAssigned(PROJECT);
      assert.deepStrictEqual(
        made.map((item) => [item.incidentKey, item.ownerActorId, item.recommended]),
        [
          ["1", "pm-alice", "revert"],
          ["2", "pm-alice", "fix"],
        ],
      );
      assert.deepStrictEqual(yield* proposals.proposeAssigned(PROJECT), []);
      assert.deepStrictEqual(yield* stored("3"), {
        proposal_kind: null,
        proposal_status: null,
        revert_id: null,
      });
      assert.strictEqual(t.board.drafts.length, 0);
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("an accepted revert opens one draft request and starts no rollback itself", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* seedLink({ incident: "1", status: "assigned" });
      yield* (yield* ErrorWatchProposals).proposeAssigned(PROJECT);

      const decided = yield* decide("1", "revert", t.sessions.alice);
      assert.deepStrictEqual(t.board.drafts, [
        {
          projectId: PROJECT,
          idempotencyKey: "error-watch:sentry:1:web@4f2c9a1",
          kind: "revert",
          title: "Revert corr-a: sentry error 1 in release web@4f2c9a1",
          body: "Error watch: sentry error 1 in release web@4f2c9a1. Owner's note: checked",
          requestedBy: "pm-alice",
          change: { correlationId: "corr-a", mergeCommitSha: MERGE_SHA },
          incident: { source: "sentry", incidentKey: "1", release: "web@4f2c9a1" },
        },
      ]);
      assert.deepStrictEqual(
        [decided.status, decided.acceptedKind, decided.draftRequestId, decided.decidedBy],
        ["accepted", "revert", "draft-1", "pm-alice"],
      );
      // Delivery's rollback runs only once the board approves the draft.
      assert.deepStrictEqual(yield* stored("1"), {
        proposal_kind: "revert",
        proposal_status: "accepted",
        revert_id: null,
      });

      const again = yield* Effect.flip(decide("1", "fix", t.sessions.alice));
      assert.strictEqual(again.message, "This proposal was already decided.");
      assert.strictEqual(t.board.drafts.length, 1);
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("a draft the board refuses leaves the proposal open", () => {
    const t = setup(makeBoardDouble(true));
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* seedLink({ incident: "1", status: "assigned" });
      yield* (yield* ErrorWatchProposals).proposeAssigned(PROJECT);
      const refused = yield* Effect.flip(decide("1", "revert", t.sessions.alice));
      assert.strictEqual(refused.message, "The draft request was not opened: The board is frozen.");
      assert.deepStrictEqual(yield* stored("1"), {
        proposal_kind: "revert",
        proposal_status: "proposed",
        revert_id: null,
      });
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("a session that only borrows the owner's subject is refused", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* seedLink({ incident: "1", status: "assigned" });
      yield* (yield* ErrorWatchProposals).proposeAssigned(PROJECT);

      for (const session of [t.sessions.forged, t.sessions.otherOwner, t.sessions.developer]) {
        const refused = yield* Effect.flip(decide("1", "decline", session));
        assert.deepStrictEqual(
          [refused.reason, refused.message],
          ["not_permitted", "Only an owner of this project can see or decide its error watch."],
        );
      }
      assert.strictEqual((yield* stored("1"))?.proposal_status, "proposed");
      assert.strictEqual(t.board.drafts.length, 0);
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("a paired owner whose actor differs from the subject decides as that actor", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* seedLink({ incident: "1", status: "assigned" });
      yield* seedLink({ incident: "2", status: "assigned", level: "medium" });
      yield* (yield* ErrorWatchProposals).proposeAssigned(PROJECT);

      const declined = yield* decide("1", "decline", t.sessions.carol);
      assert.deepStrictEqual([declined.status, declined.decidedBy], ["declined", "pm-carol"]);
      const reopened = yield* decide("1", "reopen", t.sessions.alice);
      assert.deepStrictEqual([reopened.status, reopened.decidedBy], ["proposed", "pm-alice"]);

      const fixed = yield* decide("2", "fix", t.sessions.carol);
      assert.deepStrictEqual(
        [fixed.status, fixed.acceptedKind, t.board.drafts[0]?.requestedBy, t.board.drafts[0]?.kind],
        ["accepted", "fix", "pm-carol", "fix"],
      );
      const notDeclined = yield* Effect.flip(decide("2", "reopen", t.sessions.alice));
      assert.strictEqual(notDeclined.message, "Only a declined proposal can be reopened.");
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("accept and decline racing: when accept wins, one draft and decline is refused", () =>
    Effect.gen(function* () {
      const hold = yield* makeHold;
      const t = setup(makeBoardDouble(false, hold));
      yield* Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* seedLink({ incident: "1", status: "assigned" });
        yield* (yield* ErrorWatchProposals).proposeAssigned(PROJECT);

        // Accept has won the compare-and-set and is inside the board call, transaction open.
        const accept = yield* Effect.forkChild(decide("1", "revert", t.sessions.alice));
        yield* Deferred.await(hold.entered);
        const decline = yield* Effect.forkChild(
          Effect.result(decide("1", "decline", t.sessions.carol)),
        );
        yield* Deferred.succeed(hold.release, undefined);
        const accepted = yield* Fiber.join(accept);
        const declined = yield* Fiber.join(decline);

        assert.deepStrictEqual([accepted.status, accepted.acceptedKind], ["accepted", "revert"]);
        assert.deepStrictEqual(
          declined._tag === "Failure" ? declined.failure.message : "decline also succeeded",
          "This proposal was already decided.",
        );
        assert.strictEqual(t.board.drafts.length, 1);
        const replay = yield* Effect.flip(decide("1", "revert", t.sessions.alice));
        assert.strictEqual(replay.message, "This proposal was already decided.");
        assert.strictEqual(t.board.drafts.length, 1);
        assert.strictEqual((yield* stored("1"))?.proposal_status, "accepted");
      }).pipe(Effect.provide(t.layer));
    }),
  );

  it.effect("accept and decline racing: when decline wins, no draft exists", () =>
    Effect.gen(function* () {
      const hold = yield* makeHold;
      const gate: { armed: Hold | undefined } = { armed: undefined };
      const t = setup(makeBoardDouble(), gate);
      yield* Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* seedLink({ incident: "1", status: "assigned" });
        yield* (yield* ErrorWatchProposals).proposeAssigned(PROJECT);

        // Accept has read the open proposal but not yet taken it; decline commits in between.
        gate.armed = hold;
        const accept = yield* Effect.forkChild(
          Effect.result(decide("1", "revert", t.sessions.alice)),
        );
        yield* Deferred.await(hold.entered);
        const declined = yield* decide("1", "decline", t.sessions.carol);
        yield* Deferred.succeed(hold.release, undefined);
        const accepted = yield* Fiber.join(accept);

        assert.strictEqual(declined.status, "declined");
        assert.deepStrictEqual(
          accepted._tag === "Failure" ? accepted.failure.message : "accept also succeeded",
          "This proposal was already decided.",
        );
        assert.strictEqual(t.board.drafts.length, 0);
        assert.deepStrictEqual(yield* stored("1"), {
          proposal_kind: "revert",
          proposal_status: "declined",
          revert_id: null,
        });
      }).pipe(Effect.provide(t.layer));
    }),
  );

  it.effect("a note over one line is refused before anything is decided", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* seedLink({ incident: "1", status: "assigned" });
      const proposals = yield* ErrorWatchProposals;
      yield* proposals.proposeAssigned(PROJECT);
      const refused = yield* Effect.flip(
        proposals.decide(
          { ...key("1"), choice: "revert", reason: "Sign-in broke.\nRoll it back." },
          t.sessions.alice,
        ),
      );
      assert.deepStrictEqual(
        [refused.reason, refused.message],
        [
          "invalid_state",
          "Keep the note to one line of up to 500 characters, without HTML comments.",
        ],
      );
      assert.strictEqual((yield* stored("1"))?.proposal_status, "proposed");
      assert.strictEqual(t.board.drafts.length, 0);
    }).pipe(Effect.provide(t.layer));
  });

  it.effect("an unassigned error has no proposal to decide", () => {
    const t = setup();
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* seedLink({ incident: "3", status: "unassigned" });
      yield* (yield* ErrorWatchProposals).proposeAssigned(PROJECT);
      const refused = yield* Effect.flip(decide("3", "revert", t.sessions.alice));
      assert.deepStrictEqual(
        [refused.reason, refused.message],
        ["not_found", "There is no proposal for this error and release."],
      );
      assert.strictEqual(t.board.drafts.length, 0);
    }).pipe(Effect.provide(t.layer));
  });
});
