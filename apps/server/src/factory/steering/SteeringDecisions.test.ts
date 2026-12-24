import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import {
  SteeringAuthorId,
  SteeringDecisionId,
  type SteeringDecide,
  type SteeringDecisionCard,
} from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SteeringDecisions from "./SteeringDecisions.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const requestId = FactoryRequestId.make("request:1");
const build = FactoryStepId.make("step:build");
const docs = FactoryStepId.make("step:docs");
const alice = SteeringAuthorId.make("pm:alice");
const decisionA = SteeringDecisionId.make("decision:a");

const card = (overrides: Partial<SteeringDecisionCard> = {}): SteeringDecisionCard => ({
  decisionId: decisionA,
  requestId,
  projectId: "project:1",
  stepId: build,
  sourceThreadId: ThreadId.make("thread:child-build"),
  title: "Publish build 42?",
  owner: alice,
  permittedActions: ["approve", "reject"],
  scopeStepIds: [build],
  binding: { intentRevision: FactoryIntentRevision.make(0), headRevision: "abc123", build: "42" },
  supersedes: null,
  ...overrides,
});

const decideA = (overrides: Partial<SteeringDecide> = {}): SteeringDecide => ({
  commandId: CommandId.make("command:approve"),
  decisionId: decisionA,
  actor: alice,
  action: "approve",
  seenBinding: card().binding,
  rationale: "Matches the brief.",
  alternativesConsidered: ["Wait for the docs step"],
  ...overrides,
});

const testLayer = SteeringDecisions.layer.pipe(
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(
    FakeSteeringCoordinator.layer({
      step: { _tag: "Active", currentAttemptId: "attempt:1" as never },
    }),
  ),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const reasonOf = (error: { readonly _tag: string }) =>
  error._tag === "SteeringDecisionRefused"
    ? (error as SteeringDecisions.SteeringDecisionRefused).reason
    : error._tag;

const setRevision = (revision: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO fake_requests (request_id, revision) VALUES (${requestId}, ${revision})
      ON CONFLICT (request_id) DO UPDATE SET revision = excluded.revision
    `;
  });

// A material change recorded by steering: revision n affects the given steps.
const materialChange = (revision: number, affected: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const commandId = `command:material:${revision}`;
    yield* sql`
      INSERT INTO factory_steering_commands (
        command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
        expected_intent_revision, received_at, delivery_state
      ) VALUES (
        ${commandId}, '{}', ${requestId}, 'pm:bob', 'scope_change', ${affected[0]}, 'attempt:1',
        ${revision - 1}, '1970-01-01T00:00:00.000Z', 'received'
      )
    `;
    yield* sql`
      INSERT INTO factory_steering_revisions (
        request_id, intent_revision, command_id, affected_step_ids_json, constraints_json,
        created_at
      ) VALUES (
        ${requestId}, ${revision}, ${commandId}, ${JSON.stringify(affected)}, '[]',
        '1970-01-01T00:00:00.000Z'
      )
    `;
    yield* setRevision(revision);
  });

const validNow = (decisions: SteeringDecisions.SteeringDecisions["Service"]) =>
  decisions.approvalValid({ decisionId: decisionA, headRevision: "abc123", build: "42" });

it.effect("an approval from the owner stores the decision record and stays valid", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card());
    assert.isFalse((yield* decisions.decide(decideA())).duplicate);
    assert.isTrue((yield* decisions.decide(decideA())).duplicate);

    const record = Option.getOrThrow(yield* decisions.get(decisionA));
    assert.strictEqual(record.action, "approve");
    assert.strictEqual(record.card.projectId, "project:1");
    assert.strictEqual(record.card.sourceThreadId, "thread:child-build");
    assert.strictEqual(record.decide?.rationale, "Matches the brief.");
    assert.deepStrictEqual(record.decide?.alternativesConsidered, ["Wait for the docs step"]);
    assert.isTrue(yield* validNow(decisions));
    assert.isFalse(
      yield* decisions.approvalValid({
        decisionId: decisionA,
        headRevision: "def456",
        build: "42",
      }),
    );
    const types = (yield* FakeSteeringCoordinator.events).map((event) => event.type);
    assert.deepStrictEqual(types, ["decision.opened", "decision.closed"]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a blank rationale leaves the card open and the command available for retry", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card());
    for (const action of ["approve", "reject"] as const) {
      const error = yield* Effect.flip(decisions.decide(decideA({ action, rationale: " \n " })));
      assert.strictEqual(reasonOf(error), "rationale_required");
    }
    assert.strictEqual(Option.getOrThrow(yield* decisions.get(decisionA)).state, "open");
    assert.deepStrictEqual(
      (yield* FakeSteeringCoordinator.events).map((event) => event.type),
      ["decision.opened"],
    );
    assert.isFalse((yield* decisions.decide(decideA())).duplicate);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("only the card's owner may decide, and only with a permitted action", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card({ permittedActions: ["reject"] }));
    const stranger = yield* Effect.flip(
      decisions.decide(decideA({ actor: SteeringAuthorId.make("pm:mallory"), action: "reject" })),
    );
    assert.strictEqual(reasonOf(stranger), "not_permitted");
    const approve = yield* Effect.flip(decisions.decide(decideA()));
    assert.strictEqual(reasonOf(approve), "action_not_permitted");
    assert.strictEqual(Option.getOrThrow(yield* decisions.get(decisionA)).state, "open");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a material change to the card's scope makes it stale", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card());
    yield* materialChange(1, [build]);
    assert.strictEqual(reasonOf(yield* Effect.flip(decisions.decide(decideA()))), "stale_binding");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("an approval survives a material change to another branch only", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card());
    yield* decisions.decide(decideA());
    yield* materialChange(1, [docs]);
    assert.isTrue(yield* validNow(decisions));
    yield* materialChange(2, [build]);
    assert.isFalse(yield* validNow(decisions));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a revision steering cannot account for invalidates the approval", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card());
    yield* decisions.decide(decideA());
    yield* setRevision(1);
    assert.isFalse(yield* validNow(decisions));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a decision bound to an outdated binding is refused", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card());
    const seen = { ...card().binding, build: "41" };
    assert.strictEqual(
      reasonOf(yield* Effect.flip(decisions.decide(decideA({ seenBinding: seen })))),
      "stale_binding",
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a superseding card closes the open one and points the record at its replacement", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    const decisionB = SteeringDecisionId.make("decision:b");
    yield* decisions.open(card());
    yield* decisions.open(card({ decisionId: decisionB, supersedes: decisionA }));
    const older = Option.getOrThrow(yield* decisions.get(decisionA));
    assert.deepStrictEqual(
      [older.state, older.action, older.supersededBy],
      ["closed", "superseded", decisionB],
    );
    assert.strictEqual(reasonOf(yield* Effect.flip(decisions.decide(decideA()))), "not_open");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a replacement on another step closes the old card under the old card's step", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card());
    yield* decisions.open(
      card({
        decisionId: SteeringDecisionId.make("decision:b"),
        stepId: docs,
        supersedes: decisionA,
      }),
    );
    assert.deepStrictEqual(yield* FakeSteeringCoordinator.eventSteps, [
      ["decision.opened", "step:build"],
      ["decision.closed", "step:build"],
      ["decision.opened", "step:docs"],
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a superseded approval is no longer valid", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card());
    yield* decisions.decide(decideA());
    yield* decisions.open(
      card({ decisionId: SteeringDecisionId.make("decision:b"), supersedes: decisionA }),
    );
    const older = Option.getOrThrow(yield* decisions.get(decisionA));
    assert.strictEqual(older.action, "approve");
    assert.isFalse(yield* validNow(decisions));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reusing a command id or a decision id for different content is refused", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card());
    assert.strictEqual(
      reasonOf(yield* Effect.flip(decisions.open(card({ title: "Something else" })))),
      "card_conflict",
    );
    yield* decisions.decide(decideA());
    assert.strictEqual(
      reasonOf(yield* Effect.flip(decisions.decide(decideA({ rationale: "Changed" })))),
      "command_id_reused",
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "B2-11: listForRequest and getDecisionView expose reason-bearing views and superseding chain",
  () =>
    Effect.gen(function* () {
      const decisions = yield* SteeringDecisions.SteeringDecisions;
      const otherRequest = FactoryRequestId.make("request:2");
      const decisionB = SteeringDecisionId.make("decision:b");
      const decisionOther = SteeringDecisionId.make("decision:other");

      yield* decisions.open(card());
      yield* decisions.decide(decideA());
      yield* decisions.open(
        card({
          decisionId: decisionB,
          supersedes: decisionA,
          title: "Publish build 43?",
          requiredRole: "gate_approver",
        }),
      );
      yield* decisions.open(card({ decisionId: decisionOther, requestId: otherRequest }));

      const list = yield* decisions.listForRequest(requestId);
      assert.strictEqual(list.length, 2);
      const [first, second] = list;
      assert.isDefined(first);
      assert.isDefined(second);

      assert.strictEqual(first.decisionId, decisionA);
      assert.strictEqual(first.project, "project:1");
      assert.strictEqual(first.owner, alice);
      assert.notProperty(first, "requiredRole");
      assert.strictEqual(second.requiredRole, "gate_approver");
      assert.strictEqual(first.rationale, "Matches the brief.");
      assert.deepStrictEqual(first.alternativesConsidered, ["Wait for the docs step"]);
      assert.deepStrictEqual(first.scopeStepIds, [build]);
      assert.strictEqual(first.sourceThreadId, "thread:child-build");
      assert.strictEqual(first.intentRevision, 0);
      assert.strictEqual(first.headRevision, "abc123");
      assert.strictEqual(first.build, "42");
      assert.isNull(first.supersedes);
      assert.strictEqual(first.supersededBy, decisionB);
      assert.strictEqual(first.state, "closed");
      assert.strictEqual(first.action, "approve");
      assert.isNotNull(first.decidedAt);
      assert.isFalse(first.approvalValid);

      assert.strictEqual(second.decisionId, decisionB);
      assert.strictEqual(second.supersedes, decisionA);
      assert.isNull(second.supersededBy);
      assert.strictEqual(second.state, "open");
      assert.isNull(second.action);
      assert.isNull(second.rationale);
      assert.deepStrictEqual(second.alternativesConsidered, []);
      assert.isNull(second.decidedAt);
      assert.isFalse(second.approvalValid);

      const viewA = Option.getOrThrow(yield* decisions.getDecisionView(decisionA));
      assert.deepStrictEqual(viewA, first);
      assert.isTrue(
        Option.isNone(
          yield* decisions.getDecisionView(SteeringDecisionId.make("decision:missing")),
        ),
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect("refuses a replacement from a different request without closing either chain", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* decisions.open(card());
    const decisionId = SteeringDecisionId.make("decision:foreign");
    const failure = yield* Effect.flip(
      decisions.open(
        card({
          decisionId,
          requestId: FactoryRequestId.make("request:foreign"),
          supersedes: decisionA,
        }),
      ),
    );
    assert.strictEqual(reasonOf(failure), "card_conflict");
    assert.strictEqual(Option.getOrThrow(yield* decisions.get(decisionA)).state, "open");
    assert.isTrue(Option.isNone(yield* decisions.get(decisionId)));
  }).pipe(Effect.provide(testLayer)),
);
