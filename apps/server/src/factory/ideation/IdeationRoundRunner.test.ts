import { assert, describe, it } from "@effect/vitest";
import { AuthSessionId, CommandId, SteeringAuthorId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as FactoryStockSendGate from "../steering/FactoryStockSendGate.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { IdeationEngine } from "./IdeationEngine.ts";
import {
  json,
  DISCUSS_WITH_QUESTIONS,
  DISCUSS_BOUNDED,
  SHORT_DRAFT,
  DISCUSS_FULL,
  FEASIBILITY,
  PLAN,
  PLAN_CYCLE,
  SESSION_ID,
  BOB_ENG,
  MALLORY,
  MCP,
  harness,
  harnessOn,
  markedScreenshot,
  seed,
  outboxRows,
  setProjectCap,
  projectSpend,
  runRound,
  scopes,
} from "./IdeationRoundRunner.testSupport.ts";

const ALICE_ID = SteeringAuthorId.make("pm-alice");
const BOB_ID = SteeringAuthorId.make("eng-bob");

describe("IdeationRoundRunner", () => {
  it.effect(
    "runs a metered discuss round, routes questions by audience and replays without a new turn",
    () => {
      const { transport, layer } = harness();
      return Effect.gen(function* () {
        yield* seed;
        yield* setProjectCap({ maxCostUsd: 5 });
        transport.queue.push({ text: json(DISCUSS_WITH_QUESTIONS) });

        const first = yield* runRound({
          sessionId: SESSION_ID,
          roundKey: "round-1",
          brief: "Let ops export orders as CSV.",
        });
        assert.strictEqual(first.round.status, "recorded");
        assert.strictEqual(first.round.stage, "discuss");
        assert.strictEqual(first.round.nodeId, "discuss");
        assert.strictEqual(first.round.versionNumber, 1);
        assert.strictEqual(first.round.turnsUsed, 1);
        assert.isNull(first.round.repairDispatchId);
        assert.isNull(first.diff.baseline);
        assert.include(transport.prompts[0]!, "Let ops export orders as CSV.");
        const asked = new Map(first.session.questions.map((q) => [q.text, q]));
        const product = asked.get("Which columns go in the file?")!;
        const engineer = asked.get("Stream large exports?")!;
        assert.deepStrictEqual([product.audience, product.ownerDecides], ["product", true]);
        assert.deepStrictEqual([engineer.audience, engineer.ownerDecides], ["engineer", false]);
        assert.strictEqual(engineer.recommended, "Yes");
        assert.deepStrictEqual(first.session.versions[0]!.content, {
          understanding: DISCUSS_WITH_QUESTIONS.understanding,
          outOfScope: ["PDF export"],
        });

        const spent = yield* projectSpend;
        assert.strictEqual(spent.turns, 1);
        assert.strictEqual(spent.cost, first.round.costUsd);
        assert.isAbove(first.round.costUsd, 0);
        assert.deepStrictEqual(
          (yield* outboxRows).map((row) => row.status),
          ["completed"],
        );

        const replay = yield* runRound({
          sessionId: SESSION_ID,
          roundKey: "round-1",
          brief: "Let ops export orders as CSV.",
        });
        assert.deepStrictEqual(replay.round, first.round);
        assert.strictEqual(replay.session.versions.length, 1);
        assert.lengthOf(yield* outboxRows, 1);
        assert.deepStrictEqual(yield* projectSpend, spent);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "blocks a round while a question is open or a version awaits a decision, then diffs a revision",
    () => {
      const { transport, layer } = harness();
      return Effect.gen(function* () {
        yield* seed;
        const engine = yield* IdeationEngine;
        transport.queue.push({ text: json(DISCUSS_WITH_QUESTIONS) });
        const first = yield* runRound({
          sessionId: SESSION_ID,
          roundKey: "round-1",
          brief: "Let ops export orders as CSV.",
        });

        const blocked = yield* Effect.flip(
          runRound({ sessionId: SESSION_ID, roundKey: "round-2", revisionReason: "More detail" }),
        );
        assert.strictEqual(blocked.reason, "invalid_state");
        assert.include(blocked.message, "PM");
        assert.include(blocked.message, "engineer");
        assert.lengthOf(yield* outboxRows, 1);

        const ids = new Map(first.session.questions.map((q) => [q.text, q.questionId]));
        yield* engine.submitHumanAnswers({
          sessionId: SESSION_ID,
          answers: [
            {
              questionId: ids.get("Which columns go in the file?")!,
              answerText: "Id, total, date",
            },
          ],
          actorId: "pm-alice",
          actorRole: "owner",
        });
        yield* engine.submitHumanAnswers({
          sessionId: SESSION_ID,
          answers: [
            { questionId: ids.get("Stream large exports?")!, answerText: "Stream over 10k rows" },
          ],
          actorId: "eng-bob",
          actorRole: "engineer",
        });

        const awaiting = yield* Effect.flip(
          runRound({ sessionId: SESSION_ID, roundKey: "round-2" }),
        );
        assert.strictEqual(awaiting.reason, "invalid_state");
        assert.include(awaiting.message, "Version 1");
        assert.lengthOf(yield* outboxRows, 1);

        transport.queue.push({
          text: json({
            ...DISCUSS_WITH_QUESTIONS,
            understanding: "Add a streamed CSV export of id, total and date.",
            questions: [],
            shortPath: { eligible: true, reason: "Bounded after answers." },
          }),
        });
        const revised = yield* runRound({
          sessionId: SESSION_ID,
          roundKey: "round-2",
          revisionReason: "Fold in the answers",
        });
        assert.strictEqual(revised.round.versionNumber, 2);
        assert.include(transport.prompts[1]!, "Id, total, date");
        assert.include(transport.prompts[1]!, "Stream over 10k rows");
        assert.include(transport.prompts[1]!, "Fold in the answers");
        assert.deepStrictEqual(revised.diff.baseline, { versionNumber: 1, accepted: false });
        assert.deepStrictEqual(revised.diff.changes, [
          {
            path: "/understanding",
            kind: "changed",
            before: JSON.stringify(DISCUSS_WITH_QUESTIONS.understanding),
            after: JSON.stringify("Add a streamed CSV export of id, total and date."),
          },
        ]);
        assert.strictEqual(revised.session.shortPathOfferedVersion, 2);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("keeps planning open while the planning step's own chat refuses a message", () => {
    const { transport, layer } = harnessOn(Sqlite.layerMemory);
    const gateLayer = FactoryStockSendGate.layer.pipe(
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(FactoryCoordinator.layer),
      Layer.provide(SteeringIdentity.layer),
      Layer.provideMerge(layer),
      Layer.provideMerge(Sqlite.layerMemory),
      Layer.provideMerge(
        Layer.succeed(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            T3CODE_FACTORY: true,
            T3CODE_FACTORY_EXECUTION_ENABLED: "1",
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const engine = yield* IdeationEngine;
      const gate = yield* FactoryStockSendGate.FactoryStockSendGate;
      let sent = 0;
      const send = (threadId: string) => {
        const command = {
          type: "message.dispatch",
          commandId: CommandId.make(`command:${(sent += 1)}`),
          threadId,
        };
        const session = { sessionId: AuthSessionId.make("session"), subject: "subj-alice", scopes };
        return gate
          .guard(
            command,
            session,
          )(Effect.succeed("sent"))
          .pipe(
            Effect.catchTags({
              OrchestrationV2DispatchCommandError: (error) => Effect.succeed(error.message),
            }),
          );
      };
      const requestId = (yield* engine.getSession(SESSION_ID)).requestId;
      // The threads a server makes for the request's chat and for the planning step's turn.
      for (const threadId of [requestId, "planning"]) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (${threadId}, 'proj:alpha', ${threadId}, 'codex', 'full-access', 'default',
            '2026-12-20', '2026-12-20', '{"lineage":{"relationshipToParent":null}}')`;
        yield* sql`INSERT INTO factory_thread_roles (
            thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at
          ) VALUES (${threadId}, 'builder', ${requestId}, ${threadId},
            ${threadId === "planning" ? "server/root" : "web/root"}, 'test', 0)`;
      }
      const onlyThePlanningChatRefuses = Effect.gen(function* () {
        assert.strictEqual(yield* send("planning"), FactoryStockSendGate.FACTORY_STEP_ENDED);
        assert.strictEqual(yield* send(requestId), "sent");
      });

      transport.queue.push({ text: json(DISCUSS_WITH_QUESTIONS) });
      const asked = yield* runRound({
        sessionId: SESSION_ID,
        roundKey: "round-1",
        brief: "Let ops export orders as CSV.",
      });
      yield* onlyThePlanningChatRefuses;
      const answers = asked.session.questions.map(({ questionId }) => ({
        questionId,
        answerText: "Yes",
      }));
      yield* engine.submitHumanAnswers({
        sessionId: SESSION_ID,
        answers,
        actorId: "pm-alice",
        actorRole: "owner",
      });
      transport.queue.push({ text: json(DISCUSS_BOUNDED) });
      const changed = yield* runRound({
        sessionId: SESSION_ID,
        roundKey: "round-2",
        revisionReason: "Use the answers",
      });
      assert.strictEqual(changed.round.versionNumber, 2);
      yield* onlyThePlanningChatRefuses;
      yield* engine.selectShortPath({
        sessionId: SESSION_ID,
        offeredVersion: 2,
        actorId: ALICE_ID,
      });
      transport.queue.push({ text: json(SHORT_DRAFT) });
      const drafted = yield* runRound({ sessionId: SESSION_ID, roundKey: "round-3" });
      yield* engine.approveDrafts({
        sessionId: SESSION_ID,
        versionNumber: drafted.session.currentVersion,
        selectedDraftIds: ["draft-1"],
        actorId: ALICE_ID,
      });
      // Approved: the short path sends it to its spec review.
      assert.strictEqual((yield* engine.getSession(SESSION_ID)).stage, "spec_review");
      yield* onlyThePlanningChatRefuses;
    }).pipe(Effect.provide(gateLayer));
  });

  it.effect("repairs one malformed output and charges both turns exactly once", () => {
    const { transport, layer } = harness();
    return Effect.gen(function* () {
      yield* seed;
      yield* setProjectCap({ maxCostUsd: 5 });
      transport.queue.push({ text: "Sure! Here is my understanding." });
      transport.queue.push({ text: json(DISCUSS_BOUNDED) });
      const result = yield* runRound({
        sessionId: SESSION_ID,
        roundKey: "round-1",
        brief: "Rename Save.",
      });
      assert.strictEqual(result.round.status, "recorded");
      assert.isString(result.round.repairDispatchId);
      assert.strictEqual(result.round.turnsUsed, 2);
      assert.deepStrictEqual(
        (yield* outboxRows).map((row) => [row.attempt_id, row.status]),
        [
          ["round:round-1", "completed"],
          ["round:round-1:repair", "completed"],
        ],
      );
      assert.strictEqual((yield* projectSpend).turns, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "stores and shows a result that stays malformed after one repair, without a version",
    () => {
      const { transport, layer } = harness();
      return Effect.gen(function* () {
        yield* seed;
        yield* setProjectCap({ maxCostUsd: 5 });
        transport.queue.push({ text: "no json here" });
        transport.queue.push({ text: json({ understanding: "", questions: "none" }) });
        const malformed = yield* runRound({
          sessionId: SESSION_ID,
          roundKey: "round-1",
          brief: "Rename Save.",
        });
        assert.strictEqual(malformed.round.status, "malformed");
        assert.isNull(malformed.round.versionNumber);
        assert.isNotEmpty(malformed.round.errors);
        assert.isString(malformed.round.dispatchId);
        assert.isString(malformed.round.repairDispatchId);
        assert.strictEqual(malformed.round.turnsUsed, 2);
        assert.isAbove(malformed.round.costUsd, 0);
        assert.strictEqual(malformed.session.currentVersion, 0);
        assert.lengthOf(malformed.session.versions, 0);
        assert.strictEqual((yield* projectSpend).turns, 2);

        const again = yield* runRound({
          sessionId: SESSION_ID,
          roundKey: "round-1",
          brief: "Rename Save.",
        });
        assert.deepStrictEqual(again.round, malformed.round);
        assert.lengthOf(yield* outboxRows, 2);
        assert.strictEqual((yield* projectSpend).turns, 2);

        transport.queue.push({ text: json(DISCUSS_BOUNDED) });
        const retried = yield* runRound({ sessionId: SESSION_ID, roundKey: "round-2" });
        assert.strictEqual(retried.round.status, "recorded");
        assert.strictEqual(retried.round.versionNumber, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("takes the short path to one versioned draft, or escalates to planning", () => {
    const { transport, layer } = harness();
    return Effect.gen(function* () {
      yield* seed;
      const engine = yield* IdeationEngine;
      transport.queue.push({ text: json(DISCUSS_BOUNDED) });
      const discuss = yield* runRound({
        sessionId: SESSION_ID,
        roundKey: "d1",
        brief: "Rename Save.",
      });
      assert.strictEqual(discuss.session.shortPathOfferedVersion, 1);
      yield* engine.selectShortPath({
        sessionId: SESSION_ID,
        offeredVersion: 1,
        actorId: "pm-alice",
      });

      transport.queue.push({ text: json(SHORT_DRAFT) });
      const draft = yield* runRound({ sessionId: SESSION_ID, roundKey: "s1" });
      assert.strictEqual(draft.round.nodeId, "draft_single");
      assert.strictEqual(draft.round.status, "recorded");
      assert.strictEqual(draft.round.versionNumber, 1);
      assert.include(transport.prompts[1]!, DISCUSS_BOUNDED.understanding);
      assert.include(transport.prompts[1]!, "a person can see or run");
      const content = draft.session.versions.find((v) => v.stage === "draft")!.content as {
        drafts: ReadonlyArray<{ id: string; title: string; dependsOn: ReadonlyArray<string> }>;
      };
      assert.lengthOf(content.drafts, 1);
      assert.strictEqual(content.drafts[0]!.title, SHORT_DRAFT.draft.title);
      assert.deepStrictEqual(content.drafts[0]!.dependsOn, []);

      transport.queue.push({
        text: json({ kind: "needs_plan", reason: "Touches three services." }),
      });
      const escalated = yield* runRound({
        sessionId: SESSION_ID,
        roundKey: "s2",
        revisionReason: "Check the scope again",
      });
      assert.strictEqual(escalated.round.status, "escalated");
      assert.isNull(escalated.round.versionNumber);
      assert.strictEqual(escalated.session.stage, "plan");
      assert.strictEqual(escalated.session.shortPathReason, "Touches three services.");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "counts ideation turns against the project cap and refuses before reserving at the cap",
    () => {
      const { transport, layer } = harness();
      return Effect.gen(function* () {
        yield* seed;
        yield* setProjectCap({ maxCostUsd: 5, maxTurns: 1 });
        transport.queue.push({ text: json(DISCUSS_BOUNDED) });
        yield* runRound({ sessionId: SESSION_ID, roundKey: "round-1", brief: "Rename Save." });
        assert.strictEqual((yield* projectSpend).turns, 1);

        const refused = yield* Effect.flip(
          runRound({ sessionId: SESSION_ID, roundKey: "round-2", revisionReason: "Try again" }),
        );
        assert.strictEqual(refused.reason, "spend_refused");
        assert.strictEqual(refused.dispatchReason, "budget_cap_reached");
        assert.lengthOf(yield* outboxRows, 1);
        assert.strictEqual((yield* projectSpend).turns, 1);
        assert.lengthOf((yield* (yield* IdeationEngine).getSession(SESSION_ID)).versions, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("checks the caller's role on the server before any turn", () => {
    const { layer } = harness();
    return Effect.gen(function* () {
      yield* seed;
      const input = { sessionId: SESSION_ID, roundKey: "round-1", brief: "Rename Save." };
      for (const caller of [MALLORY, MCP, BOB_ENG]) {
        const refused = yield* Effect.flip(runRound(input, caller));
        assert.strictEqual(refused.reason, "not_permitted");
      }
      const missingBrief = yield* Effect.flip(
        runRound({ sessionId: SESSION_ID, roundKey: "round-1" }),
      );
      assert.strictEqual(missingBrief.reason, "invalid_input");
      assert.lengthOf(yield* outboxRows, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses a second round while one is still running for the request", () => {
    const { layer } = harness();
    return Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO factory_ideation_rounds (
          session_id, round_key, stage, node_id, status, brief, created_at_ms, updated_at_ms
        ) VALUES (${SESSION_ID}, 'interrupted', 'discuss', 'discuss', 'running', 'Rename Save.', 1, 1)
      `;
      const refused = yield* Effect.flip(
        runRound({ sessionId: SESSION_ID, roundKey: "round-2", brief: "Rename Save." }),
      );
      assert.strictEqual(refused.reason, "invalid_state");
      assert.include(refused.message, "still running");
      assert.include(refused.message, "interrupted");
      assert.lengthOf(yield* outboxRows, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "refuses a resend of a round whose turn is still in flight and records one version",
    () => {
      const { transport, layer } = harness();
      return Effect.gen(function* () {
        yield* seed;
        const inTurn = yield* Deferred.make<void>();
        transport.started.signal = Deferred.succeed(inTurn, undefined).pipe(Effect.asVoid);
        transport.queue.push({ text: json(DISCUSS_BOUNDED), holdMs: 300 });
        const input = { sessionId: SESSION_ID, roundKey: "round-1", brief: "Rename Save." };
        const first = yield* Effect.forkChild(runRound(input));
        yield* Deferred.await(inTurn);
        const resent = yield* Effect.flip(runRound(input));
        assert.strictEqual(resent.reason, "invalid_state");
        assert.include(resent.message, "still running");
        const done = yield* Fiber.join(first);
        assert.strictEqual(done.round.versionNumber, 1);
        const replay = yield* runRound(input);
        assert.deepStrictEqual(replay.round, done.round);
        assert.lengthOf(replay.session.versions, 1);
        assert.lengthOf(yield* outboxRows, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("retries a failed round with the prompt it was first sent with", () => {
    const { transport, layer } = harness();
    return Effect.gen(function* () {
      yield* seed;
      transport.queue.push({ outcome: "fail" }, { outcome: "fail" });
      const first = yield* Effect.flip(
        runRound({ sessionId: SESSION_ID, roundKey: "round-1", brief: "Rename Save." }),
      );
      assert.strictEqual(first.dispatchReason, "provider_failed");
      yield* TestClock.adjust(Duration.seconds(1));
      const other = yield* Effect.flip(
        runRound({ sessionId: SESSION_ID, roundKey: "round-2", brief: "Rename Cancel too." }),
      );
      assert.strictEqual(other.dispatchReason, "provider_failed");
      const resent = yield* Effect.flip(runRound({ sessionId: SESSION_ID, roundKey: "round-1" }));
      assert.strictEqual(resent.dispatchReason, "provider_failed");
      assert.lengthOf(yield* outboxRows, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("releases a round left running at an earlier stage", () => {
    const { transport, layer } = harness();
    return Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO factory_ideation_rounds (
          session_id, round_key, stage, node_id, status, brief, created_at_ms, updated_at_ms
        ) VALUES (${SESSION_ID}, 'stale', 'draft', 'draft_single', 'running', 'Rename Save.', 1, 1)
      `;
      const moved = yield* Effect.flip(runRound({ sessionId: SESSION_ID, roundKey: "stale" }));
      assert.strictEqual(moved.reason, "invalid_state");
      assert.include(moved.message, "moved on");
      transport.queue.push({ text: json(DISCUSS_BOUNDED) });
      const next = yield* runRound({
        sessionId: SESSION_ID,
        roundKey: "round-1",
        brief: "Rename Save.",
      });
      assert.strictEqual(next.round.status, "recorded");
      const [stale] = yield* sql<{ status: string }>`
        SELECT status FROM factory_ideation_rounds WHERE round_key = 'stale'
      `;
      assert.strictEqual(stale!.status, "failed");
    }).pipe(Effect.provide(layer));
  });

  it.effect("runs feasibility and plan rounds from the full recipe with typed outputs", () => {
    const { transport, layer } = harness();
    return Effect.gen(function* () {
      yield* seed;
      const engine = yield* IdeationEngine;
      yield* setProjectCap({ maxCostUsd: 5 });
      transport.queue.push({ text: json(DISCUSS_FULL) });
      const discussed = yield* runRound({
        sessionId: SESSION_ID,
        roundKey: "discuss-1",
        brief: "Let ops export orders as CSV.",
      });
      assert.isNull(discussed.session.shortPathOfferedVersion);
      yield* engine.acceptVersion({
        sessionId: SESSION_ID,
        stage: "discuss",
        versionNumber: 1,
        actorId: "pm-alice",
        nextStage: "feasibility",
      });

      transport.queue.push({ text: json(FEASIBILITY) });
      const feasible = yield* runRound({ sessionId: SESSION_ID, roundKey: "feasibility-1" });
      assert.deepStrictEqual(
        [feasible.round.stage, feasible.round.nodeId, feasible.round.status],
        ["feasibility", "feasibility", "recorded"],
      );
      assert.strictEqual(feasible.round.versionNumber, 1);
      assert.deepStrictEqual(
        feasible.session.versions.find((v) => v.stage === "feasibility")!.content,
        {
          affectedAreas: FEASIBILITY.affectedAreas,
          dependencies: FEASIBILITY.dependencies,
          risks: FEASIBILITY.risks,
        },
      );
      const replica = feasible.session.questions.find(
        (q) => q.text === "Is the read replica safe to use?",
      )!;
      assert.deepStrictEqual(
        [replica.stage, replica.audience, replica.ownerDecides, replica.status],
        ["feasibility", "engineer", false, "open"],
      );
      assert.include(transport.prompts[1]!, "Feasibility Inventory");
      assert.include(transport.prompts[1]!, "Let ops export orders as CSV.");
      assert.include(transport.prompts[1]!, DISCUSS_FULL.understanding);

      const blocked = yield* Effect.flip(
        runRound({ sessionId: SESSION_ID, roundKey: "feasibility-2", revisionReason: "Recheck" }),
      );
      assert.strictEqual(blocked.reason, "invalid_state");
      assert.include(blocked.message, "an engineer");
      assert.notInclude(blocked.message, "the PM");
      assert.lengthOf(yield* outboxRows, 2);

      yield* engine.submitHumanAnswers({
        sessionId: SESSION_ID,
        answers: [{ questionId: replica.questionId, answerText: "Yes, lag stays under a second" }],
        actorId: "eng-bob",
        actorRole: "engineer",
      });
      yield* engine.acceptVersion({
        sessionId: SESSION_ID,
        stage: "feasibility",
        versionNumber: 1,
        actorId: "pm-alice",
      });

      transport.queue.push({ text: json(PLAN) });
      const planned = yield* runRound({ sessionId: SESSION_ID, roundKey: "plan-1" });
      assert.deepStrictEqual(
        [planned.round.stage, planned.round.nodeId, planned.round.status],
        ["plan", "plan", "recorded"],
      );
      assert.deepStrictEqual(planned.session.versions.find((v) => v.stage === "plan")!.content, {
        slices: PLAN.slices,
        order: ["endpoint", "button"],
        outOfScope: PLAN.outOfScope,
      });
      assert.include(transport.prompts[2]!, "Implementation Plan");
      assert.include(transport.prompts[2]!, "a person can see or run");
      assert.include(transport.prompts[2]!, "apps/api/src/orders/export.ts");
      assert.include(transport.prompts[2]!, "Yes, lag stays under a second");
      assert.strictEqual((yield* projectSpend).turns, 3);
      assert.lengthOf(yield* outboxRows, 3);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "asks for one correction when plan slices have no dependency order, then shows it malformed",
    () => {
      const { transport, layer } = harness();
      return Effect.gen(function* () {
        yield* seed;
        const engine = yield* IdeationEngine;
        yield* setProjectCap({ maxCostUsd: 5 });
        transport.queue.push({ text: json(DISCUSS_FULL) });
        yield* runRound({ sessionId: SESSION_ID, roundKey: "discuss-1", brief: "Export CSV." });
        yield* engine.acceptVersion({
          sessionId: SESSION_ID,
          stage: "discuss",
          versionNumber: 1,
          actorId: "pm-alice",
          nextStage: "plan",
        });

        transport.queue.push({ text: json(PLAN_CYCLE) });
        transport.queue.push({ text: json(PLAN) });
        const repaired = yield* runRound({ sessionId: SESSION_ID, roundKey: "plan-1" });
        assert.strictEqual(repaired.round.status, "recorded");
        assert.isString(repaired.round.repairDispatchId);
        assert.strictEqual(repaired.round.turnsUsed, 2);
        assert.include(transport.prompts[2]!, "circular dependencies");

        transport.queue.push({ text: json(PLAN_CYCLE) });
        transport.queue.push({ text: json(PLAN_CYCLE) });
        const malformed = yield* runRound({
          sessionId: SESSION_ID,
          roundKey: "plan-2",
          revisionReason: "Split the endpoint",
        });
        assert.strictEqual(malformed.round.status, "malformed");
        assert.isNull(malformed.round.versionNumber);
        assert.isTrue(malformed.round.errors.some((e) => e.includes("circular dependencies")));
        assert.strictEqual(malformed.round.turnsUsed, 2);
        assert.lengthOf(
          malformed.session.versions.filter((v) => v.stage === "plan"),
          1,
        );
        assert.strictEqual((yield* projectSpend).turns, 5);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("plans after the short path escalates, with the reason in the prompt", () => {
    const { transport, layer } = harness();
    return Effect.gen(function* () {
      yield* seed;
      const engine = yield* IdeationEngine;
      transport.queue.push({ text: json(DISCUSS_BOUNDED) });
      yield* runRound({ sessionId: SESSION_ID, roundKey: "d1", brief: "Rename Save." });
      yield* engine.selectShortPath({
        sessionId: SESSION_ID,
        offeredVersion: 1,
        actorId: "pm-alice",
      });
      transport.queue.push({
        text: json({ kind: "needs_plan", reason: "Touches three services." }),
      });
      const escalated = yield* runRound({ sessionId: SESSION_ID, roundKey: "s1" });
      assert.strictEqual(escalated.round.status, "escalated");

      transport.queue.push({ text: json(PLAN) });
      const planned = yield* runRound({ sessionId: SESSION_ID, roundKey: "p1" });
      assert.strictEqual(planned.round.status, "recorded");
      assert.strictEqual(planned.round.stage, "plan");
      assert.include(transport.prompts[2]!, "Touches three services.");
      assert.include(transport.prompts[2]!, DISCUSS_BOUNDED.understanding);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "refuses a resent round whose reason or request changed instead of pairing its old prompt with a new label",
    () => {
      const { transport, layer } = harness();
      return Effect.gen(function* () {
        yield* seed;
        const engine = yield* IdeationEngine;
        yield* setProjectCap({ maxCostUsd: 5, maxTurns: 10 });
        // Two charged turns and no version, so the cap can be set to what is already spent.
        transport.queue.push({ text: "no json" }, { text: "still no json" });
        const r0 = yield* runRound({
          sessionId: SESSION_ID,
          roundKey: "r0",
          brief: "Let ops export orders as CSV.",
        });
        assert.strictEqual(r0.round.status, "malformed");
        yield* setProjectCap({ maxCostUsd: 5, maxTurns: 2 });
        const r1 = yield* Effect.flip(
          runRound({
            sessionId: SESSION_ID,
            roundKey: "r1",
            brief: "Let ops export orders as CSV.",
          }),
        );
        assert.strictEqual(r1.dispatchReason, "budget_cap_reached");

        yield* setProjectCap({ maxCostUsd: 5, maxTurns: 10 });
        transport.queue.push({ text: json(DISCUSS_WITH_QUESTIONS) });
        const r2 = yield* runRound({ sessionId: SESSION_ID, roundKey: "r2" });
        assert.strictEqual(r2.round.versionNumber, 1);
        const ids = new Map(r2.session.questions.map((q) => [q.text, q.questionId]));
        yield* engine.submitHumanAnswers({
          sessionId: SESSION_ID,
          answers: [
            {
              questionId: ids.get("Which columns go in the file?")!,
              answerText: "Id, total, date",
            },
          ],
          actorId: "pm-alice",
          actorRole: "owner",
        });
        yield* engine.submitHumanAnswers({
          sessionId: SESSION_ID,
          answers: [
            { questionId: ids.get("Stream large exports?")!, answerText: "Stream over 10k rows" },
          ],
          actorId: "eng-bob",
          actorRole: "engineer",
        });

        const relabelled = yield* Effect.flip(
          runRound({
            sessionId: SESSION_ID,
            roundKey: "r1",
            revisionReason: "Fold in the answers",
          }),
        );
        assert.strictEqual(relabelled.reason, "invalid_input");
        assert.include(relabelled.message, "new round");
        const rebriefed = yield* Effect.flip(
          runRound({ sessionId: SESSION_ID, roundKey: "r1", brief: "Export invoices instead." }),
        );
        assert.strictEqual(rebriefed.reason, "invalid_input");
        const replayed = yield* Effect.flip(runRound({ sessionId: SESSION_ID, roundKey: "r1" }));
        assert.strictEqual(replayed.reason, "invalid_state");
        assert.lengthOf(yield* outboxRows, 3);

        // A revision refused at the cap goes stale once another revision records a version.
        yield* setProjectCap({ maxCostUsd: 5, maxTurns: 3 });
        const rA = yield* Effect.flip(
          runRound({
            sessionId: SESSION_ID,
            roundKey: "rA",
            revisionReason: "Fold in the answers",
          }),
        );
        assert.strictEqual(rA.dispatchReason, "budget_cap_reached");
        yield* setProjectCap({ maxCostUsd: 5, maxTurns: 10 });
        const revised = { ...DISCUSS_WITH_QUESTIONS, questions: [] };
        transport.queue.push({ text: json({ ...revised, understanding: "Shorter: CSV export." }) });
        const rB = yield* runRound({
          sessionId: SESSION_ID,
          roundKey: "rB",
          revisionReason: "Shorter",
        });
        assert.strictEqual(rB.round.versionNumber, 2);
        const stale = yield* Effect.flip(
          runRound({
            sessionId: SESSION_ID,
            roundKey: "rA",
            revisionReason: "Fold in the answers",
          }),
        );
        assert.strictEqual(stale.reason, "invalid_state");
        assert.include(stale.message, "changed");
        assert.lengthOf(yield* outboxRows, 4);

        transport.queue.push({ text: json(revised) });
        const rC = yield* runRound({
          sessionId: SESSION_ID,
          roundKey: "rC",
          revisionReason: "Fold in the answers",
        });
        assert.strictEqual(rC.round.versionNumber, 3);
        const prompt = transport.prompts.at(-1)!;
        assert.include(prompt, "Fold in the answers");
        assert.include(prompt, "Stream over 10k rows");
        assert.include(prompt, "Shorter: CSV export.");
        const labels = rC.session.versions.map((v) => [v.versionNumber, v.revisionReason]);
        assert.deepStrictEqual(labels, [
          [1, null],
          [2, "Shorter"],
          [3, "Fold in the answers"],
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "keeps a superseded round's charged turn on that round and answers with an error, not a defect",
    () => {
      const { transport, layer } = harness();
      return Effect.gen(function* () {
        yield* seed;
        yield* setProjectCap({ maxCostUsd: 5 });
        const engine = yield* IdeationEngine;
        const sql = yield* SqlClient.SqlClient;
        transport.queue.push({ text: json(DISCUSS_BOUNDED) });
        yield* runRound({ sessionId: SESSION_ID, roundKey: "d1", brief: "Rename Save." });

        const inTurn = yield* Deferred.make<void>();
        transport.started.signal = Deferred.succeed(inTurn, undefined).pipe(Effect.asVoid);
        transport.queue.push({ text: json(DISCUSS_BOUNDED), holdMs: 300 });
        const d2 = yield* Effect.forkChild(
          runRound({ sessionId: SESSION_ID, roundKey: "d2", revisionReason: "Tighten it" }),
        );
        yield* Deferred.await(inTurn);
        transport.started.signal = null;
        yield* engine.selectShortPath({
          sessionId: SESSION_ID,
          offeredVersion: 1,
          actorId: "pm-alice",
        });

        const early = yield* Effect.flip(runRound({ sessionId: SESSION_ID, roundKey: "s1" }));
        assert.strictEqual(early.reason, "invalid_state");
        assert.include(early.message, "d2");

        const superseded = yield* Effect.flip(Fiber.join(d2));
        assert.strictEqual(superseded.reason, "invalid_state");
        const [row] = yield* sql<{
          readonly status: string;
          readonly turns_used: number;
          readonly cost_usd: number;
          readonly dispatch_id: string | null;
        }>`SELECT status, turns_used, cost_usd, dispatch_id FROM factory_ideation_rounds WHERE round_key = 'd2'`;
        assert.strictEqual(row!.status, "failed");
        assert.strictEqual(row!.turns_used, 1);
        assert.isAbove(row!.cost_usd, 0);
        assert.isString(row!.dispatch_id);
        const resent = yield* Effect.flip(
          runRound({ sessionId: SESSION_ID, roundKey: "d2", revisionReason: "Tighten it" }),
        );
        assert.strictEqual(resent.reason, "invalid_state");

        transport.queue.push({ text: json(SHORT_DRAFT) });
        const s1 = yield* runRound({ sessionId: SESSION_ID, roundKey: "s1" });
        assert.strictEqual(s1.round.status, "recorded");
        assert.strictEqual((yield* projectSpend).turns, 3);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("refuses round keys that could name another round's repair turn", () => {
    const { layer } = harness();
    return Effect.gen(function* () {
      yield* seed;
      for (const roundKey of ["a:repair", "a:b", "round 1"]) {
        const refused = yield* Effect.flip(
          runRound({ sessionId: SESSION_ID, roundKey, brief: "Rename Save." }),
        );
        assert.strictEqual(refused.reason, "invalid_input");
      }
      assert.lengthOf(yield* outboxRows, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("shows the owner only the marks on screenshots they may open", () => {
    const { transport, layer } = harness();
    return Effect.gen(function* () {
      yield* seed;
      yield* setProjectCap({ maxCostUsd: 5 });
      transport.queue.push({ text: json(DISCUSS_BOUNDED) });
      const input = { sessionId: SESSION_ID, roundKey: "round-1", brief: "Rename Save." };
      yield* runRound(input);
      yield* markedScreenshot("art:shared", [ALICE_ID, BOB_ID]);
      yield* markedScreenshot("art:bob-only", [BOB_ID]);

      const resent = yield* runRound(input);
      assert.deepStrictEqual(
        resent.session.annotations.map(({ artifactId }) => artifactId),
        ["art:shared"],
      );
      assert.notInclude(JSON.stringify(resent), "art:bob-only");
    }).pipe(Effect.provide(layer));
  });
});
