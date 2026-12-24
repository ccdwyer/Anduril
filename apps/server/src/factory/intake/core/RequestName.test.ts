import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryWorkItem } from "@t3tools/contracts/factoryIntake";
import { layer as sqliteLayer } from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import { runFactoryFeatureMigrations } from "../../features/FeatureMigrations.ts";
import { runFactoryIdeationMigrations } from "../../ideation/IdeationMigrations.ts";
import { runIntakeMigrations } from "./IntakeMigrations.ts";
import { nameRequestChat, nameWorkItems, readRequestName, requestName } from "./RequestName.ts";

const projectId = ProjectId.make("shop");
const requestId = FactoryRequestId.make("chat");

const seed = Effect.gen(function* () {
  yield* runFactoryIdeationMigrations();
  yield* runFactoryEvidenceMigrations();
  yield* runFactoryFeatureMigrations();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO factory_ideation_sessions
    (session_id,project_id,request_id,stage,intent_revision,created_at_ms,updated_at_ms)
    VALUES ('s',${projectId},${requestId},'ready_for_build',1,1,1)`;
  for (const [revision, brief] of [
    [0, "An older wording"],
    [1, "Let people pay with a gift card\nDetails follow"],
  ] as const)
    yield* sql`INSERT INTO factory_ideation_questions
      (question_id,session_id,stage,text,audience,why_it_matters,created_at_ms,updated_at_ms)
      VALUES (${`visible-web-${revision}`},'s','discuss','Which words?','product',${brief},1,1)`;
  return sql;
});

describe("requestName", () => {
  it("keeps the first line and cuts it between words and whole characters", () => {
    const family = "👨‍👩‍👧";
    const cases: ReadonlyArray<readonly [string, string | null]> = [
      ["\n  Add a   blue button\r\nWith details", "Add a blue button"],
      ["Two\u2028lines", "Two"],
      [
        "Show the customer the total price including tax before they confirm the order",
        "Show the customer the total price including tax before they…",
      ],
      [
        "Tell customers on the home page that paying is really safe: Shows a lock",
        "Tell customers on the home page that paying is really safe…",
      ],
      [`A${family.repeat(80)}`, `A${family.repeat(59)}…`],
      ["e\u0301".repeat(61), `${"e\u0301".repeat(60)}…`],
      ["購".repeat(61), `${"購".repeat(60)}…`],
      // Arabic keeps its order; an override that would turn the rest of the list around goes.
      ["\u202Eأضف زر\u200Fًا أزرق", "أضف زرًا أزرق"],
      ["می\u200Cخواهم", "می\u200Cخواهم"],
      ["Pay\u200B with\u2060 a\u200Dcard", "Pay with acard"],
      [`x${"\u0301".repeat(700)}`, null],
      ["  \n ", null],
      ["--- ✨ ---\nAdd a button", null],
      ["\u3164\u2800", null],
    ];
    for (const [text, name] of cases) assert.strictEqual(requestName(text), name, text);
  });

  it("shows what redaction put there, also for a secret split by hidden characters or the cut", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    for (const text of [
      `Use ${token} for the login`,
      `Use ghp_\u200B${token.slice(4)} for the login`,
      "Send the receipt to person@example.com",
    ]) {
      const name = requestName(text)!;
      assert.notInclude(name, "a1B2");
      assert.notInclude(name, "person@");
      assert.include(name, "[REDACTED");
    }
    const cut = requestName(`Let the shop page call the payment service with the key ${token}`)!;
    assert.notInclude(cut, "ghp");
  });
});

describe("readRequestName", () => {
  it.effect("uses the feature's own current words for its chat and a ticket's own title", () =>
    Effect.gen(function* () {
      const sql = yield* seed;
      yield* sql`INSERT INTO factory_feature_children
        (child_key,feature_id,project_id,ticket_id,revision,ordinal,request_id,workflow_name,
          ticket_digest,depends_on_json,content_json,status,created_at_ms,updated_at_ms)
        VALUES ('k','f',${projectId},'A',1,0,'ticket','build',${"a".repeat(64)},'[]','{}','planned',1,1)`;
      for (const request of [requestId, "ticket"])
        yield* sql`INSERT INTO factory_evidence_criteria
          (criterion_id,request_id,intent_revision,platform,title,expectation_text,text_sha256,scope_step_ids_json,created_at_ms)
          VALUES (${`c-${request}`},${request},0,'web','Add the gift card field','Shows it',${"a".repeat(64)},'["build"]',1)`;
      assert.strictEqual(
        yield* readRequestName(sql, projectId, requestId),
        "Let people pay with a gift card",
      );
      assert.strictEqual(
        yield* readRequestName(sql, projectId, "ticket"),
        "Add the gift card field",
      );
      assert.isNull(yield* readRequestName(sql, projectId, "unknown"));
    }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" }))),
  );
});

describe("nameWorkItems", () => {
  const item = (source: string, redactedSummary: string, idempotencyKey = redactedSummary) =>
    ({ source, redactedSummary, idempotencyKey }) as unknown as FactoryWorkItem;
  const list = [
    item("manual", "[web] The field shows: Gift card number", "queued"),
    item("manual", "[ios, web] Fix: the header overlaps the menu: It stays above it"),
    item("github_issues", "Dark mode resets after a restart\n\nSteps to reproduce"),
    item("sentry", "TypeError: total is undefined (checkout.tsx in submit)"),
    item("manual", "---"),
  ];
  const stored = [
    "Fix: the header overlaps the menu: It stays above it",
    "Dark mode resets after a restart",
    "TypeError: total is undefined (checkout.tsx in submit)",
    undefined,
  ];

  it.effect("names a whole list with one read and keeps the list when that read fails", () =>
    Effect.gen(function* () {
      const database = yield* seed;
      yield* runIntakeMigrations();
      yield* database`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,
        idempotency_key,workflow_name,workflow_version,payload_json,status,created_at_ms,updated_at_ms)
        VALUES ('o','w',${projectId},'queued','build',1,'{"specId":"s","intentRevision":1}','pending',1,1)`;
      // A newer draft in the same chat, which nobody has approved.
      yield* database`UPDATE factory_ideation_sessions SET intent_revision=2`;
      yield* database`INSERT INTO factory_ideation_questions
        (question_id,session_id,stage,text,audience,why_it_matters,created_at_ms,updated_at_ms)
        VALUES ('visible-web-2','s','discuss','Which words?','product','A draft for later',1,1)`;
      let reads = 0;
      const sql = new Proxy(database, {
        apply: (target, self, args) => (reads++, Reflect.apply(target, self, args)),
      });
      const names = Effect.map(nameWorkItems(sql, list), (items) => items.map(({ name }) => name));
      assert.deepStrictEqual(yield* names, ["Let people pay with a gift card", ...stored]);
      assert.strictEqual(reads, 1);
      yield* sql`DROP TABLE factory_ideation_questions`;
      assert.deepStrictEqual(yield* names, ["The field shows: Gift card number", ...stored]);
    }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" }))),
  );
});

describe("nameRequestChat", () => {
  it.effect("keeps a name somebody chose and never fails the queued request", () =>
    Effect.gen(function* () {
      const sql = yield* seed;
      const sent: unknown[] = [];
      let titleRenamed: boolean | undefined;
      let refuse = false;
      const threads = {
        getThreadRecords: () => Effect.succeed({ thread: { titleRenamed } }),
        dispatch: (command: unknown) =>
          Effect.suspend(() => {
            if (refuse) return Effect.die("refused");
            sent.push(command);
            return Effect.void;
          }),
      } as unknown as ThreadManagementService["Service"];
      const name = nameRequestChat(sql, threads, projectId, requestId);

      titleRenamed = true;
      yield* name;
      assert.deepStrictEqual(sent, []);
      titleRenamed = undefined;
      refuse = true;
      yield* name;
      refuse = false;
      yield* name;
      yield* name;
      const command = {
        type: "thread.metadata.update",
        commandId: `factory-request-name:${requestId}`,
        threadId: requestId,
        title: "Let people pay with a gift card",
      };
      // One ID for the chat: its receipt turns the second into a replay that changes nothing.
      assert.deepStrictEqual(sent, [command, command]);
    }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" }))),
  );
});
