import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import { runFactoryIdeationMigrations } from "./IdeationMigrations.ts";
import type { BaseFileEntry } from "./YoloSafePaths.ts";
import {
  FACTORY_YEET_ACTOR,
  FACTORY_YOLO_ACTOR,
  OTHER_FALLBACK,
  OWNER_WAIT_MS,
  PR_BUILT_IN_YEET,
  PR_BUILT_IN_YOLO,
  PR_YOLO_SENSITIVE_LINE,
  UPDATE_WAIT_MS,
  YoloYeetModeService,
  formatPrModeProvenance,
  layer as YoloYeetLayer,
  normQuestionId,
  parseAnswerSegments,
} from "./YoloYeetModeService.ts";

const testLayer = Layer.provideMerge(
  YoloYeetLayer,
  ProjectRoleStore.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const SHA_1 = "1".repeat(64);

const seedSession = (
  sql: SqlClient.SqlClient,
  opts?: { readonly sessionId?: string; readonly stage?: string; readonly owner?: string },
) =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const roles = yield* ProjectRolePort;
    const projectId = ProjectId.make("proj:1");
    for (const name of ["pm-owner", "eng-1", "eng-bob"]) {
      yield* sql`INSERT INTO factory_project_principals (actor_id,subject,display_name,global_operator,updated_at_ms)
    VALUES (${name},${name},${name},0,1000)`;
      yield* roles.setRole({
        projectId,
        actorId: SteeringAuthorId.make(name),
        role: name === "pm-owner" ? "owner" : "developer",
      });
    }
    yield* roles.bindRequestProject(
      FactoryRequestId.make(`req:${opts?.sessionId ?? "sess:1"}`),
      projectId,
    );
    yield* sql`
    INSERT INTO factory_ideation_sessions (
      session_id, project_id, request_id, owner_actor_id, stage, current_version,
      created_at_ms, updated_at_ms
    ) VALUES (
      ${opts?.sessionId ?? "sess:1"},
      'proj:1',
      ${`req:${opts?.sessionId ?? "sess:1"}`},
      ${opts?.owner ?? "pm-owner"},
      ${opts?.stage ?? "spec_review"},
      1,
      1000,
      1000
    )
  `;
  });

describe("YoloYeetModeService", () => {
  it("normalizes question IDs and parses <id>: <answer> message segments", () => {
    assert.strictEqual(normQuestionId("I02"), "i2");
    assert.strictEqual(normQuestionId("02"), "2");
    assert.strictEqual(normQuestionId("B03"), "b3");

    const parsed = parseAnswerSegments("i1: Use modal\ni2) Keep inline\nmore detail", {
      build: false,
    });
    assert.deepStrictEqual(parsed, {
      i1: "Use modal",
      i2: "Keep inline\nmore detail",
    });
  });

  it.effect("defaults off, preserves sticky yolo_built/yeet_built after toggle off", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* YoloYeetModeService;
      yield* runFactoryIdeationMigrations();
      yield* seedSession(sql, { stage: "spec_review" });

      const initial = yield* svc.getModeState("sess:1");
      assert.isFalse(initial.yoloEnabled);
      assert.isFalse(initial.yeetEnabled);
      assert.isFalse(initial.yoloBuilt);
      assert.isFalse(initial.yeetBuilt);

      // Enable YOLO & YEET during build stage -> sticky built provenance recorded
      const yoloOn = yield* svc.setYolo("sess:1", true, "eng-1", 2000);
      assert.isTrue(yoloOn.yoloEnabled);
      assert.isTrue(yoloOn.yoloBuilt);

      const yeetOn = yield* svc.setYeet("sess:1", true, "pm-owner", 2100);
      assert.isTrue(yeetOn.yeetEnabled);
      assert.isTrue(yeetOn.yeetBuilt);

      // Turning both off NEVER erases built provenance
      const yoloOff = yield* svc.setYolo("sess:1", false, "eng-1", 2200);
      assert.isFalse(yoloOff.yoloEnabled);
      assert.isTrue(yoloOff.yoloBuilt);

      const yeetOff = yield* svc.setYeet("sess:1", false, "pm-owner", 2300);
      assert.isFalse(yeetOff.yeetEnabled);
      assert.isTrue(yeetOff.yeetBuilt);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "YOLO answers engineer (recommended or fallback, NEVER unrecommended Setup), routine product, owner wait (3600s), notes, and revised drafts (300s)",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const svc = yield* YoloYeetModeService;
        yield* runFactoryIdeationMigrations();
        yield* seedSession(sql, { stage: "revise" });

        // Insert revised draft version (unaccepted)
        yield* sql`
        INSERT INTO factory_ideation_versions (
          version_id, session_id, stage, version_number, content_json, content_sha256,
          created_at_ms
        ) VALUES ('ver:r1', 'sess:1', 'revise', 2, '{"draft":"v2"}', ${SHA_1}, 1000)
      `;

        yield* sql`UPDATE factory_ideation_sessions SET current_version = 2 WHERE session_id = 'sess:1'`;

        yield* sql`
        INSERT INTO factory_ideation_questions (
          question_id, session_id, stage, text, audience, owner_decides, is_setup,
          recommended, status, created_at_ms, updated_at_ms
        ) VALUES
          ('1', 'sess:1', 'spec_review', 'Which cache TTL?', 'engineer', 0, 0, '60 seconds', 'open', 1000, 1000),
          ('2', 'sess:1', 'spec_review', 'Which helper pattern?', 'engineer', 0, 0, NULL, 'open', 1001, 1001),
          ('3', 'sess:1', 'spec_review', 'Which setup fixture seeds 10 items?', 'engineer', 0, 1, NULL, 'open', 1002, 1002),
          ('4', 'sess:1', 'spec_review', 'Use standard button radius?', 'product', 0, 0, 'Yes, 8px', 'open', 1003, 1003),
          ('5', 'sess:1', 'spec_review', 'Allow deleting shared lists?', 'product', 1, 0, 'No, owner only', 'open', 1004, 1004),
          ('6', 'sess:1', 'spec_review', 'What copy for legal banner?', 'product', 1, 0, NULL, 'open', 1005, 1005),
          ('7', 'sess:1', 'spec_review', 'Enable the paid cache?', 'engineer', 1, 0, 'Yes', 'open', 1006, 1006)
      `;

        // Insert open engineer note
        yield* sql`
        INSERT INTO factory_ideation_engineer_notes (
          note_id, session_id, text, status, created_at_ms
        ) VALUES ('note:1', 'sess:1', 'Run migration in staging', 'open', 1000)
      `;

        yield* svc.setYolo("sess:1", true, "eng-1", 5000);

        // Tick 1 at t = 10_000
        const t1 = yield* svc.applyYoloYeetAutoAnswers("sess:1", 10_000);
        assert.deepStrictEqual(
          t1.answeredQuestions.map((a) => [a.questionId, a.answeredByMode, a.answerText]),
          [
            ["1", "yolo", "60 seconds"],
            ["2", "yolo", OTHER_FALLBACK],
            ["4", "routine", "Yes, 8px"],
          ],
        );
        // Engineer note auto-accepted immediately
        assert.deepStrictEqual(t1.acceptedNoteIds, ["note:1"]);
        // Owner wait & update wait timers started
        assert.strictEqual(t1.ownerWaitStartedAtMs, 10_000);
        assert.strictEqual(t1.updateWaitStartedAtMs, 10_000);
        assert.isNull(t1.autoAcceptedRevisedVersion);

        const stillOpen1 = yield* sql<{ readonly question_id: string }>`
        SELECT question_id FROM factory_ideation_questions
        WHERE session_id = 'sess:1' AND status = 'open' ORDER BY question_id
      `;
        assert.deepStrictEqual(
          stillOpen1.map((r) => r.question_id),
          ["3", "5", "6", "7"],
        );

        // Tick 2 at t = 10_000 + UPDATE_WAIT_MS (300s): revised draft auto-accepted, owner wait not yet due
        const t2 = yield* svc.applyYoloYeetAutoAnswers("sess:1", 10_000 + UPDATE_WAIT_MS);
        assert.strictEqual(t2.autoAcceptedRevisedVersion, 2);
        assert.strictEqual(t2.answeredQuestions.length, 0);

        // Tick 3 at t = 10_000 + OWNER_WAIT_MS (3600s): owner question '5' (with recommendation) answered via wait;
        // question '3' (Setup no rec) and '6' (owner no rec) STILL remain open!
        const t3 = yield* svc.applyYoloYeetAutoAnswers("sess:1", 10_000 + OWNER_WAIT_MS);
        assert.deepStrictEqual(
          t3.answeredQuestions.map((a) => [a.questionId, a.answeredByMode, a.answerText]),
          [["5", "wait", "No, owner only"]],
        );

        const stillOpen3 = yield* sql<{ readonly question_id: string }>`
        SELECT question_id FROM factory_ideation_questions
        WHERE session_id = 'sess:1' AND status = 'open' ORDER BY question_id
      `;
        assert.deepStrictEqual(
          stillOpen3.map((r) => r.question_id),
          ["3", "6", "7"],
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("YEET answers only recommended product questions and presses NO other cards", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* YoloYeetModeService;
      yield* runFactoryIdeationMigrations();
      yield* seedSession(sql, { stage: "revise" });

      yield* sql`
        INSERT INTO factory_ideation_versions (
          version_id, session_id, stage, version_number, content_json, content_sha256,
          created_at_ms
        ) VALUES ('ver:r1', 'sess:1', 'revise', 2, '{"draft":"v2"}', ${SHA_1}, 1000)
      `;
      yield* sql`
        INSERT INTO factory_ideation_engineer_notes (
          note_id, session_id, text, status, created_at_ms
        ) VALUES ('note:1', 'sess:1', 'Rotate API key', 'open', 1000)
      `;
      yield* sql`
        INSERT INTO factory_ideation_questions (
          question_id, session_id, stage, text, audience, owner_decides, is_setup,
          recommended, status, created_at_ms, updated_at_ms
        ) VALUES
          ('i1', 'sess:1', 'discuss', 'Default sort order?', 'product', 1, 0, 'Newest first', 'open', 1000, 1000),
          ('i2', 'sess:1', 'discuss', 'Which retry library?', 'engineer', 0, 0, 'p-retry', 'open', 1001, 1001)
      `;

      yield* svc.setYeet("sess:1", true, "pm-owner", 2000);
      const res = yield* svc.applyYoloYeetAutoAnswers("sess:1", 20_000 + UPDATE_WAIT_MS);

      // Only product question answered as factory-yeet / pm / yeet
      assert.deepStrictEqual(res.answeredQuestions, [
        {
          questionId: "i1",
          answerText: "Newest first",
          answeredBy: FACTORY_YEET_ACTOR,
          answeredRole: "pm",
          answeredByMode: "yeet",
        },
      ]);
      // No engineer notes accepted, no revised draft accepted!
      assert.deepStrictEqual(res.acceptedNoteIds, []);
      assert.isNull(res.autoAcceptedRevisedVersion);

      const engQ = yield* sql<{ readonly status: string }>`
        SELECT status FROM factory_ideation_questions WHERE session_id = 'sess:1' AND question_id = 'i2'
      `;
      assert.strictEqual(engQ[0]!.status, "open");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "CARRY answers open recommended product questions on Accept/Approve and enforces human-always-wins override ACL",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const svc = yield* YoloYeetModeService;
        yield* runFactoryIdeationMigrations();
        yield* seedSession(sql, { stage: "ready_for_build", owner: "pm-owner" });

        yield* sql`
        INSERT INTO factory_ideation_questions (
          question_id, session_id, stage, text, audience, owner_decides, is_setup,
          recommended, status, answered_by, answered_role, answered_by_mode, answer_text,
          answer_seq, created_at_ms, updated_at_ms
        ) VALUES
          ('i1', 'sess:1', 'discuss', 'Show toast?', 'product', 1, 0, 'Yes', 'open', NULL, NULL, NULL, NULL, 0, 1000, 1000),
          ('i2', 'sess:1', 'spec_review', 'Use Redis?', 'engineer', 0, 0, 'No', 'answered', ${FACTORY_YOLO_ACTOR}, 'engineer', 'yolo', 'No', 1, 1001, 1001),
          ('i3', 'sess:1', 'spec_review', 'Enable paid cache?', 'engineer', 1, 0, 'No', 'answered', ${FACTORY_YOLO_ACTOR}, 'engineer', 'yolo', 'No', 1, 1002, 1002)
      `;

        // Carry answers open recommended product question 'i1'
        const carried = yield* svc.applyCarryAnswers("sess:1", "pm-owner", 3000);
        assert.strictEqual(carried.length, 1);
        assert.strictEqual(carried[0]!.answeredByMode, "carry");

        // Engineer CANNOT override YEET/carry product answer 'i1'
        const engYeetOverrideExit = yield* Effect.exit(
          svc.overrideAnswer({
            sessionId: "sess:1",
            questionId: "i1",
            answerText: "No toast",
            actorId: "eng-bob",
            actorRole: "engineer",
            nowMs: 4000,
          }),
        );
        assert.isTrue(Exit.isFailure(engYeetOverrideExit));

        const reserved = yield* Effect.flip(
          svc.overrideAnswer({
            sessionId: "sess:1",
            questionId: "i3",
            answerText: "Yes",
            actorId: "eng-bob",
            actorRole: "engineer",
            nowMs: 4050,
          }),
        );
        assert.strictEqual(reserved.reason, "not_permitted");

        // Engineer CAN override YOLO technical answer 'i2' -> bumps seq and triggers revision!
        const engYoloOverride = yield* svc.overrideAnswer({
          sessionId: "sess:1",
          questionId: "i2",
          answerText: "Yes, use Redis",
          actorId: "eng-bob",
          actorRole: "engineer",
          nowMs: 4100,
        });
        assert.strictEqual(engYoloOverride.answerSeq, 2);
        assert.isTrue(engYoloOverride.revisionTriggered);
        assert.strictEqual(engYoloOverride.newStage, "revise");

        // Owner CAN override product/carry answer 'i1' via `<id>: <answer>` message syntax!
        const ownerOverrides = yield* svc.overrideAnswersFromMessage({
          sessionId: "sess:1",
          message: "i1: Use inline banner instead",
          actorId: "pm-owner",
          actorRole: "owner",
          nowMs: 4200,
        });
        assert.strictEqual(ownerOverrides.length, 1);
        assert.strictEqual(ownerOverrides[0]!.questionId, "i1");
        assert.strictEqual(ownerOverrides[0]!.answerSeq, 2);
        assert.strictEqual(ownerOverrides[0]!.answerText, "Use inline banner instead");
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("evaluates Partial YOLO clearance and formats exact PR mode provenance lines", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* YoloYeetModeService;
      yield* runFactoryIdeationMigrations();
      yield* seedSession(sql, { stage: "ready_for_build" });

      const cleanBase: ReadonlyArray<BaseFileEntry> = [
        { path: "package.json", mode: "100644", content: '{"name":"app"}' },
        { path: "tsconfig.json", mode: "100644", content: '{"extends": "expo/tsconfig.base"}' },
        { path: "src/App.tsx", mode: "100644", content: "export const App = () => null;" },
      ];

      const deniedOff = yield* svc.evaluatePartialYoloClearance({
        sessionId: "sess:1",
        headSha: "aaaa1111",
        diffHash: "diff-1",
        changedPaths: ["src/App.tsx"],
        linkPaths: [],
        safePaths: ["src/**"],
        baseFiles: cleanBase,
      });
      assert.isFalse(deniedOff.cleared);

      // Turn YOLO & YEET on -> safe diff cleared and recorded in yolo_sensitive_json
      yield* svc.setYolo("sess:1", true, "eng-1", 5000);
      yield* svc.setYeet("sess:1", true, "pm-owner", 5100);

      const cleared = yield* svc.evaluatePartialYoloClearance({
        sessionId: "sess:1",
        headSha: "aaaa1111",
        diffHash: "diff-1",
        changedPaths: ["src/App.tsx", "src/Theme.ts"],
        linkPaths: [],
        safePaths: ["src/**"],
        baseFiles: cleanBase,
      });
      assert.isTrue(cleared.cleared);
      assert.deepStrictEqual(cleared.recordedEntry?.paths, ["src/App.tsx", "src/Theme.ts"]);

      const conflicting = yield* svc.evaluatePartialYoloClearance({
        sessionId: "sess:1",
        headSha: "aaaa1111",
        diffHash: "diff-1",
        changedPaths: ["src/Other.ts"],
        linkPaths: [],
        safePaths: ["src/**"],
        baseFiles: cleanBase,
      });
      assert.isFalse(conflicting.cleared);
      assert.isNull(conflicting.recordedEntry);

      // Turn modes OFF -> provenance MUST still render in PR body!
      yield* svc.setYolo("sess:1", false, "eng-1", 5200);
      yield* svc.setYeet("sess:1", false, "pm-owner", 5300);

      const state = yield* svc.getModeState("sess:1");
      const prLines = formatPrModeProvenance(state, {
        currentDiffHash: "diff-1",
        currentHeadSha: "aaaa1111",
      });

      assert.deepStrictEqual(prLines, [
        "## YOLO mode and YEET mode",
        "",
        `- ${PR_BUILT_IN_YOLO}`,
        `- ${PR_BUILT_IN_YEET}`,
        `- ${PR_YOLO_SENSITIVE_LINE}`,
        "  - ` src/App.tsx `",
        "  - ` src/Theme.ts `",
        "",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("requires the session owner for YEET and prevents replacing human answers", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* YoloYeetModeService;
      yield* runFactoryIdeationMigrations();
      yield* seedSession(sql);
      assert.strictEqual(
        (yield* Effect.flip(svc.setYolo("sess:1", true, "another-pm"))).reason,
        "not_permitted",
      );
      assert.strictEqual(
        (yield* Effect.flip(svc.setYeet("sess:1", true, "eng-1"))).reason,
        "not_permitted",
      );
      yield* sql`INSERT INTO factory_ideation_questions
        (session_id,question_id,stage,text,audience,recommended,created_at_ms,updated_at_ms)
        VALUES ('sess:1','i1','discuss','Choice?','product','Yes',1000,1000)`;
      yield* svc.setYeet("sess:1", true, "pm-owner");
      yield* svc.applyYoloYeetAutoAnswers("sess:1", 2000);
      const input = {
        sessionId: "sess:1",
        questionId: "i1",
        actorId: "another-pm",
        actorRole: "owner" as const,
        answerText: "No",
      };
      assert.strictEqual((yield* Effect.flip(svc.overrideAnswer(input))).reason, "not_permitted");
      const owner = { ...input, actorId: "pm-owner" };
      yield* svc.overrideAnswer(owner);
      assert.strictEqual(
        (yield* Effect.flip(svc.overrideAnswer({ ...owner, answerText: "Yes" }))).reason,
        "not_overridable",
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("does not transfer waits to new decisions or across withdrawal", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* YoloYeetModeService;
      yield* runFactoryIdeationMigrations();
      yield* seedSession(sql, { stage: "revise" });
      const addRound = (n: number, at: number) =>
        Effect.gen(function* () {
          yield* sql`INSERT INTO factory_ideation_questions
          (session_id,question_id,stage,text,audience,recommended,created_at_ms,updated_at_ms)
          VALUES ('sess:1',${"i" + n},'revise','Choice?','product','Yes',${at},${at})`;
          yield* sql`INSERT INTO factory_ideation_versions
          (version_id,session_id,stage,version_number,content_json,content_sha256,created_at_ms)
          VALUES (${"v" + n},'sess:1','revise',${n},'{}',${SHA_1},${at})`;
        });
      yield* addRound(1, 1000);
      yield* svc.setYolo("sess:1", true, "eng-1", 1500);
      yield* svc.applyYoloYeetAutoAnswers("sess:1", 2000);
      const due = 2000 + OWNER_WAIT_MS;
      yield* addRound(2, due - 1);
      yield* sql`UPDATE factory_ideation_sessions SET current_version = 2 WHERE session_id = 'sess:1'`;
      const tick = yield* svc.applyYoloYeetAutoAnswers("sess:1", due);
      assert.deepStrictEqual(
        tick.answeredQuestions.map((q) => q.questionId),
        ["i1"],
      );
      assert.isNull(tick.autoAcceptedRevisedVersion);
      const off = yield* svc.setYolo("sess:1", false, "eng-1", due + 1);
      assert.isNull(off.ownerWaitStartedAtMs);
      assert.isNull(off.updateWaitStartedAtMs);
      yield* svc.setYolo("sess:1", true, "eng-1", due + OWNER_WAIT_MS);
      const resumed = yield* svc.applyYoloYeetAutoAnswers("sess:1", due + OWNER_WAIT_MS + 1);
      assert.deepStrictEqual(resumed.answeredQuestions, []);
      assert.isNull(resumed.autoAcceptedRevisedVersion);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("rolls back a failed automation pass and leaves protected decisions for humans", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const svc = yield* YoloYeetModeService;
      yield* runFactoryIdeationMigrations();
      yield* seedSession(sql);
      yield* sql`INSERT INTO factory_ideation_questions
        (session_id,question_id,stage,text,audience,recommended,created_at_ms,updated_at_ms)
        VALUES ('sess:1','i1','discuss','Choice?','product','Yes',1000,1000),
               ('sess:1','edit-123456','discuss','Edit?','product','Yes',1000,1000),
               ('sess:1','visible-web-1','discuss','Approve?','product','Yes',1000,1000),
               ('sess:1','i2','discuss','Second?','product','Yes',1000,1000)`;
      yield* svc.setYeet("sess:1", true, "pm-owner");
      yield* sql`CREATE TEMP TRIGGER interrupt_pass BEFORE UPDATE ON factory_ideation_questions
        WHEN OLD.question_id = 'i2' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`;
      assert.strictEqual(
        (yield* Effect.flip(svc.applyYoloYeetAutoAnswers("sess:1", 2000))).reason,
        "store",
      );
      const partial =
        yield* sql`SELECT question_id FROM factory_ideation_questions WHERE status != 'open'`;
      assert.strictEqual(partial.length, 0);
      yield* sql`DROP TRIGGER interrupt_pass`;
      yield* svc.setYeet("sess:1", false, "pm-owner");
      assert.deepStrictEqual(
        (yield* svc.applyYoloYeetAutoAnswers("sess:1", 3000)).answeredQuestions,
        [],
      );
      yield* svc.setYeet("sess:1", true, "pm-owner");
      assert.deepStrictEqual(
        (yield* svc.applyYoloYeetAutoAnswers("sess:1", 4000)).answeredQuestions.map(
          (q) => q.questionId,
        ),
        ["i1", "i2"],
      );
    }).pipe(Effect.provide(testLayer)),
  );
});
