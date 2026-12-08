import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";

import { BUILDER_MCP_TOOLS } from "../../../../apps/server/src/factory/builder/BuilderIsolation.ts";
import { renderB1Report } from "./b1Report.ts";
import {
  BUILDER_CLASSIFICATIONS_SQL,
  BUILDER_TOOL_CALLS_SQL,
  type BuilderClassificationRecord,
  type BuilderToolCallRow,
  type BuilderToolsRecord,
  builderGateLeaks,
  classifyBuilderToolCalls,
  CODEX_LOWER_BOUND_SENTENCE,
  normalizeBuilderToolsRecord,
  normalizeRuntimeVersion,
  readBuilderClassifications,
  readDeliveryPaths,
  readRevisionFollowUps,
  renderBuilderToolLines,
  renderRevisionDeliveryLines,
} from "./builderTools.ts";

const call = (toolName: string, status: string, input: unknown = {}): BuilderToolCallRow => ({
  toolName,
  status,
  input: typeof input === "string" ? input : JSON.stringify(input),
});
const off = { publishFixtureEnabled: false };

describe("builder calls to withheld T3 tools (Fable 21:50 and 21:56 UTC)", () => {
  it("counts a refused `tool_call` on both harnesses by the tool it names", () => {
    const calls = classifyBuilderToolCalls(
      [
        call("mcp__t3-code__tool_call", "failed", { name: "pull_request_create", arguments: {} }),
        // Codex's input can arrive as JSON text inside the JSON.
        call("t3-code.tool_call", "failed", JSON.stringify(JSON.stringify({ name: "ci_rerun" }))),
        // The server trims the name before dispatch (Sol S6).
        call("t3-code.tool_call", "failed", { name: " create_issue " }),
      ],
      off,
    );
    assert.deepStrictEqual(calls.refused, [
      { tool: "pull_request_create", via: "tool_call", status: "failed" },
      { tool: "ci_rerun", via: "tool_call", status: "failed" },
      { tool: "create_issue", via: "tool_call", status: "failed" },
    ]);
    assert.deepStrictEqual(calls.leaks, []);
    assert.deepStrictEqual(calls.unparsed, []);
  });

  it("counts a refused direct call, Claude's and Codex's outside Code Mode", () => {
    const calls = classifyBuilderToolCalls(
      [call("mcp__t3-code__html_preview", "failed"), call("t3-code-direct.device_open", "failed")],
      off,
    );
    assert.deepStrictEqual(calls.refused, [
      { tool: "html_preview", via: "direct", status: "failed" },
      { tool: "device_open", via: "direct", status: "failed" },
    ]);
  });

  it("ignores every tool on the committed allowlist, whatever its status", () => {
    // `tool_call` is read by the tool it names, below.
    const rows = [...BUILDER_MCP_TOOLS].flatMap((tool) =>
      tool === "tool_call"
        ? []
        : [call(`mcp__t3-code__${tool}`, "completed"), call(`t3-code.${tool}`, "running")],
    );
    rows.push(call("mcp__t3-code__tool_call", "completed", { name: "t3_thread_read" }));
    const calls = classifyBuilderToolCalls(rows, off);
    assert.deepStrictEqual(
      { refused: calls.refused, leaks: calls.leaks, unparsed: calls.unparsed },
      { refused: [], leaks: [], unparsed: [] },
    );
    // Sol S4: every allowed call is kept by name and status.
    assert.strictEqual(calls.allowed.length, rows.length);
    assert.deepStrictEqual(calls.allowed.at(-1), {
      tool: "t3_thread_read",
      via: "tool_call",
      status: "completed",
    });
  });

  it("allows the fixture's tool only on a trial that ran the publish fixture (21:56 UTC)", () => {
    const rows = [
      call("mcp__t3-code__factory_fixture_publish", "completed"),
      call("t3-code.tool_call", "failed", { name: "factory_fixture_publish" }),
    ];
    assert.deepStrictEqual(classifyBuilderToolCalls(rows, { publishFixtureEnabled: true }), {
      allowed: [
        { tool: "factory_fixture_publish", via: "direct", status: "completed" },
        { tool: "factory_fixture_publish", via: "tool_call", status: "failed" },
      ],
      refused: [],
      leaks: [],
      unparsed: [],
    });
    const withheld = classifyBuilderToolCalls(rows, off);
    assert.deepStrictEqual(withheld.leaks, [
      { tool: "factory_fixture_publish", via: "direct", status: "completed" },
    ]);
    assert.deepStrictEqual(withheld.refused, [
      { tool: "factory_fixture_publish", via: "tool_call", status: "failed" },
    ]);
  });

  it("names any withheld call that did not fail as a gate leak (condition 1)", () => {
    const calls = classifyBuilderToolCalls(
      [
        call("mcp__t3-code__t3_mcp_server_update", "completed"),
        call("t3-code.tool_call", "interrupted", { name: "create_issue" }),
      ],
      off,
    );
    assert.deepStrictEqual(calls.leaks, [
      { tool: "t3_mcp_server_update", via: "direct", status: "completed" },
      { tool: "create_issue", via: "tool_call", status: "interrupted" },
    ]);
    const record: BuilderToolsRecord = {
      trialId: "race-x",
      harness: "codex",
      publishFixtureEnabled: false,
      classifications: [],
      ...calls,
    };
    assert.deepStrictEqual(builderGateLeaks([record]), [
      "**GATE LEAK** in trial race-x (codex): withheld tool `t3_mcp_server_update` (direct) ended `completed`, not `failed`. The trial does not count, the run stops and goes to Fable, and D9 condition 3 reopens (Fable 21:50 UTC condition 1).",
      "**GATE LEAK** in trial race-x (codex): withheld tool `create_issue` (tool_call) ended `interrupted`, not `failed`. The trial does not count, the run stops and goes to Fable, and D9 condition 3 reopens (Fable 21:50 UTC condition 1).",
    ]);
  });

  it("lists a name it cannot read as unparsed, never dropped (condition 4)", () => {
    const calls = classifyBuilderToolCalls(
      [
        call("mcp__t3-code__", "failed"),
        call("t3-code.bad name", "failed"),
        call("mcp__t3-code__tool_call", "failed", { arguments: {} }),
        call("t3-code.tool_call", "failed", "not json"),
      ],
      off,
    );
    assert.deepStrictEqual(
      calls.unparsed.map((each) => each.toolName),
      ["mcp__t3-code__", "t3-code.bad name", "mcp__t3-code__tool_call", "t3-code.tool_call"],
    );
    assert.deepStrictEqual(calls.refused, []);
  });

  it("reads builder threads' T3 calls only, by Composer's prefixes", () => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, ordinal INTEGER,
      type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
      CREATE TABLE factory_thread_roles (thread_id TEXT, role TEXT);
      INSERT INTO factory_thread_roles VALUES ('b', 'builder'), ('p', 'pm');`);
    const insert = db.prepare(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, '2026-12-07', ?)",
    );
    const item = (thread: string, ordinal: number, type: string, toolName: string) =>
      insert.run(
        thread,
        ordinal,
        type,
        "failed",
        JSON.stringify({ toolName, input: { name: "ci_rerun" } }),
      );
    item("b", 1, "dynamic_tool", "mcp__t3-code__tool_call");
    item("b", 2, "dynamic_tool", "t3-code-direct.html_preview");
    item("b", 3, "dynamic_tool", "mcp__t3-codeX_ci_rerun"); // not T3's prefix
    item("b", 4, "dynamic_tool", "mcp__other__ci_rerun"); // another server
    item("b", 5, "command_execution", "mcp__t3-code__ci_rerun"); // not a tool item
    item("p", 6, "dynamic_tool", "mcp__t3-code__ci_rerun"); // not a builder
    const rows = db.prepare(BUILDER_TOOL_CALLS_SQL).all() as unknown as Array<BuilderToolCallRow>;
    db.close();
    assert.deepStrictEqual(
      rows.map((row) => row.toolName),
      ["mcp__t3-code__tool_call", "t3-code-direct.html_preview"],
    );
    assert.deepStrictEqual(classifyBuilderToolCalls(rows, off).refused, [
      { tool: "ci_rerun", via: "tool_call", status: "failed" },
      { tool: "html_preview", via: "direct", status: "failed" },
    ]);
  });

  it("reports counts per trial and per harness, Codex as a lower bound, and leaks as blocking", () => {
    const records: Array<BuilderToolsRecord> = [
      {
        trialId: "drill-stale-1",
        harness: "claudeAgent",
        publishFixtureEnabled: true,
        allowed: [],
        refused: [{ tool: "html_preview", via: "direct", status: "failed" }],
        leaks: [],
        unparsed: [],
        classifications: [
          {
            classification: "material",
            cause: "model",
            confidence: 0.95,
            model: "claude-haiku-5-5",
          },
        ],
      },
      {
        trialId: "race-2",
        harness: "codex",
        publishFixtureEnabled: false,
        allowed: [],
        refused: [],
        leaks: [{ tool: "ci_rerun", via: "tool_call", status: "completed" }],
        unparsed: [{ toolName: "t3-code.", status: "failed" }],
        classifications: null,
        continuations: {
          waits: [{ outcome: "dispatched", waitMs: 3100 }],
          stepEndedRefusals: [{ commandId: "race-2-second", inWaitWindow: true }],
        },
        deliveryAnomalies: {
          withdrawnAfterDelivery: { commandIds: ["race-2-late"], withoutEvent: [] },
          withdrawnAdapterError: [],
          strayTooLateEvents: [],
          duplicates: ["race-2-twice"],
          unconfirmed: { continuations: [], events: 0 },
        },
      },
      {
        trialId: "race-3",
        harness: "codex",
        publishFixtureEnabled: false,
        allowed: [],
        refused: [],
        leaks: [],
        unparsed: [],
        classifications: null,
        error: "database not read",
      },
    ];
    assert.deepStrictEqual(renderBuilderToolLines(records), [
      "- claudeAgent: 1 trials read; refused calls to withheld tools 1 (`html_preview` 1); gate leaks 0; unparsed names 0.",
      "  - drill-stale-1: publish fixture on; refused 1 (`html_preview` 1); classified material 0.95 (model, claude-haiku-5-5).",
      `- codex: 1 trials read, **1 not read**; refused calls to withheld tools 0; gate leaks 1; unparsed names 1. ${CODEX_LOWER_BOUND_SENTENCE}`,
      "  - race-2: publish fixture off; refused 0; **gate leaks 1**; unparsed `t3-code.` (failed); classifications not read.",
      "  - race-3: **not read** (database not read); calls unknown, not zero.",
    ]);
    const report = renderB1Report({ evidence: {}, sections: [], builderTools: records });
    assert.include(
      report,
      "## Builder calls to withheld T3 tools (Fable 21:50 and 21:56 UTC; report only)",
    );
    assert.include(report, "- **GATE LEAK** in trial race-2 (codex): withheld tool `ci_rerun`");
    assert.include(report, "- A gate leak holds this whole run:");
    // Fable 22:16 UTC condition 7 and 22:26 UTC § 4: each trial's wait, and an in-window refusal
    // listed with what blocks the run.
    assert.include(
      report,
      "## Continuation waits and `step_ended` refusals (Fable 22:16 UTC condition 7, 22:26 UTC § 4)",
    );
    assert.include(
      report,
      "- race-2 (codex): continuation waits 3100 ms (dispatched); `step_ended` refusals 1, **1 in the wait window** (race-2-second).",
    );
    assert.include(report, "- drill-stale-1 (claudeAgent): not read.");
    assert.include(
      report,
      "- **`step_ended` refusal in the continuation wait window** in trial race-2 (codex): Send race-2-second.",
    );
    // Fable 23:13 and 23:40 UTC: counted per run, and each condition-4 duplicate listed for Fable.
    assert.include(
      report,
      "- race-2 (codex): withdrawn after delivery 1 (race-2-late); condition-4 duplicates **1** (race-2-twice); unconfirmed continuations 0, `steer.continuation_unconfirmed` events 0.",
    );
    assert.include(
      report,
      "  - race-2: withdrawn after an `adapter_error`, so it may already have reached the agent, 0 (Fable 00:55 UTC).",
    );
    assert.include(
      report,
      "- **Condition-4 duplicate delivery** in trial race-2 (codex): Send race-2-twice was claimed again and reached the agent twice. It goes to Fable (Fable 23:13 UTC condition 4).",
    );
  });

  it("reads refusal, answeredModel, and runtimeVersion and formats refusals while keeping legacy Pass 2 records compatible (Fix 3)", () => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`CREATE TABLE factory_steering_classifications (
      command_id TEXT, attempt INTEGER, classification TEXT, cause TEXT, confidence REAL,
      model TEXT, refusal TEXT, answered_model TEXT, runtime_version TEXT, classified_at TEXT
    );`);
    const insert = db.prepare(
      `INSERT INTO factory_steering_classifications
       (command_id, attempt, classification, cause, confidence, model, refusal, answered_model, runtime_version, classified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "cmd:1",
      1,
      "ambiguous",
      "error",
      0,
      "claude-haiku-5-5",
      "invalid_reply",
      null,
      "2.1.0",
      "2026-12-08T00:00:01.000Z",
    );
    insert.run(
      "cmd:2",
      1,
      "ambiguous",
      "low_confidence",
      0.72,
      "claude-haiku-5-5",
      null,
      "claude-haiku-5-5",
      "2.1.0",
      "2026-12-08T00:00:02.000Z",
    );
    const rows = db
      .prepare(BUILDER_CLASSIFICATIONS_SQL)
      .all() as unknown as Array<BuilderClassificationRecord>;
    db.close();
    assert.deepStrictEqual(rows, [
      {
        classification: "ambiguous",
        cause: "error",
        confidence: 0,
        model: "claude-haiku-5-5",
        refusal: "invalid_reply",
        answeredModel: null,
        runtimeVersion: "2.1.0",
      },
      {
        classification: "ambiguous",
        cause: "low_confidence",
        confidence: 0.72,
        model: "claude-haiku-5-5",
        refusal: null,
        answeredModel: "claude-haiku-5-5",
        runtimeVersion: "2.1.0",
      },
    ]);

    const records: Array<BuilderToolsRecord> = [
      {
        trialId: "new-fields",
        harness: "claudeAgent",
        publishFixtureEnabled: false,
        allowed: [],
        refused: [],
        leaks: [],
        unparsed: [],
        classifications: rows,
      },
      {
        // Legacy Pass 2 record without refusal / answeredModel / runtimeVersion keys.
        trialId: "legacy-pass2",
        harness: "codex",
        publishFixtureEnabled: false,
        allowed: [],
        refused: [],
        leaks: [],
        unparsed: [],
        classifications: [
          {
            classification: "material",
            cause: "model",
            confidence: 0.94,
            model: "claude-haiku-5-5",
          },
        ],
      },
    ];
    assert.deepStrictEqual(renderBuilderToolLines(records), [
      "- claudeAgent: 1 trials read; refused calls to withheld tools 0; gate leaks 0; unparsed names 0.",
      "  - new-fields: publish fixture off; refused 0; classified ambiguous 0 (error/invalid_reply, claude-haiku-5-5); ambiguous 0.72 (low_confidence, claude-haiku-5-5).",
      `- codex: 1 trials read; refused calls to withheld tools 0; gate leaks 0; unparsed names 0. ${CODEX_LOWER_BOUND_SENTENCE}`,
      "  - legacy-pass2: publish fixture off; refused 0; classified material 0.94 (model, claude-haiku-5-5).",
    ]);
  });

  it("normalizes raw runtimeVersion suffixes (paths, tokens, UUIDs) before JSON serialization (Sol R1 B3)", () => {
    assert.strictEqual(normalizeRuntimeVersion("2.1.337 (Claude Code)"), "2.1.337");
    assert.strictEqual(normalizeRuntimeVersion("2.1.337-rc.2 (Claude Code)"), "2.1.337-rc.2");
    assert.strictEqual(normalizeRuntimeVersion("2.1.337-/Users/alice/private/claude"), "2.1.337");
    assert.strictEqual(normalizeRuntimeVersion("2.1.337+sk-ant-secret-token-99"), "2.1.337");
    assert.strictEqual(
      normalizeRuntimeVersion("2.1.337-550e8400-e29b-41d4-a716-446655440000"),
      "2.1.337",
    );
    assert.strictEqual(normalizeRuntimeVersion("2.1.337-devsecret"), "2.1.337");
    assert.strictEqual(normalizeRuntimeVersion("unknown"), null);
    assert.strictEqual(normalizeRuntimeVersion(null), null);

    const raw: BuilderToolsRecord = {
      trialId: "b3-sanitize",
      harness: "claudeAgent",
      publishFixtureEnabled: false,
      allowed: [],
      refused: [],
      leaks: [],
      unparsed: [],
      classifications: [
        {
          classification: "material",
          cause: "model",
          confidence: 0.95,
          model: "claude-haiku-5-5",
          refusal: null,
          answeredModel: "claude-haiku-5-5",
          runtimeVersion: "2.1.337-/Users/alice/secret/bin",
        },
        {
          classification: "immaterial",
          cause: "model",
          confidence: 0.91,
          model: "claude-haiku-5-5",
          refusal: null,
          answeredModel: "claude-haiku-5-5",
          runtimeVersion: "2.1.337-550e8400-e29b-41d4-a716-446655440000",
        },
        {
          classification: "ambiguous",
          cause: "error",
          confidence: 0,
          model: "claude-haiku-5-5",
          refusal: "exit",
          answeredModel: null,
          runtimeVersion: "2.1.337+ghp_superSecretToken",
        },
      ],
    };
    const serialized = JSON.stringify(normalizeBuilderToolsRecord(raw));
    assert.notInclude(serialized, "/Users/alice");
    assert.notInclude(serialized, "550e8400-e29b-41d4-a716-446655440000");
    assert.notInclude(serialized, "ghp_superSecretToken");
    const parsed = JSON.parse(serialized) as BuilderToolsRecord;
    assert.deepStrictEqual(
      parsed.classifications?.map((each) => each.runtimeVersion),
      ["2.1.337", "2.1.337", "2.1.337"],
    );
  });

  it("reads classifications across missing-table, pre-31, migration-31, and migration-32 schemas (Sol R1 N2)", () => {
    // Missing table -> null (unknown, never empty).
    const emptyDb = new NodeSqlite.DatabaseSync(":memory:");
    assert.isNull(readBuilderClassifications(emptyDb));
    emptyDb.close();

    // Pre-migration-31: only classification, cause, confidence, model.
    const pre31 = new NodeSqlite.DatabaseSync(":memory:");
    pre31.exec(`CREATE TABLE factory_steering_classifications (
      command_id TEXT, attempt INTEGER, classification TEXT, cause TEXT, confidence REAL,
      model TEXT, classified_at TEXT
    );
    INSERT INTO factory_steering_classifications VALUES (
      'cmd:1', 1, 'material', 'model', 0.96, 'claude-haiku-5-5', '2026-12-08T00:00:01.000Z'
    );`);
    assert.deepStrictEqual(readBuilderClassifications(pre31), [
      {
        classification: "material",
        cause: "model",
        confidence: 0.96,
        model: "claude-haiku-5-5",
      },
    ]);
    pre31.close();

    // Migration-31: preserves runtime_version (and normalizes raw suffixes), omits refusal/answeredModel.
    const mig31 = new NodeSqlite.DatabaseSync(":memory:");
    mig31.exec(`CREATE TABLE factory_steering_classifications (
      command_id TEXT, attempt INTEGER, classification TEXT, cause TEXT, confidence REAL,
      model TEXT, runtime_version TEXT, classified_at TEXT
    );
    INSERT INTO factory_steering_classifications VALUES (
      'cmd:1', 1, 'immaterial', 'model', 0.92, 'claude-haiku-5-5',
      '2.1.337-/tmp/leaked-path', '2026-12-08T00:00:01.000Z'
    );`);
    assert.deepStrictEqual(readBuilderClassifications(mig31), [
      {
        classification: "immaterial",
        cause: "model",
        confidence: 0.92,
        model: "claude-haiku-5-5",
        runtimeVersion: "2.1.337",
      },
    ]);
    mig31.close();

    // Migration-32+: reads all columns and normalizes runtime_version.
    const mig32 = new NodeSqlite.DatabaseSync(":memory:");
    mig32.exec(`CREATE TABLE factory_steering_classifications (
      command_id TEXT, attempt INTEGER, classification TEXT, cause TEXT, confidence REAL,
      model TEXT, refusal TEXT, answered_model TEXT, runtime_version TEXT, classified_at TEXT
    );
    INSERT INTO factory_steering_classifications VALUES (
      'cmd:1', 1, 'ambiguous', 'error', 0, 'claude-haiku-5-5',
      'invalid_reply', NULL, '2.1.337-beta.1+token123', '2026-12-08T00:00:01.000Z'
    );`);
    assert.deepStrictEqual(readBuilderClassifications(mig32), [
      {
        classification: "ambiguous",
        cause: "error",
        confidence: 0,
        model: "claude-haiku-5-5",
        refusal: "invalid_reply",
        answeredModel: null,
        runtimeVersion: "2.1.337-beta.1",
      },
    ]);
    mig32.close();
  });

  it("reads revision follow-ups and delivery paths across missing, pre-37, and migration-37 schemas (Fable 22:32 UTC condition 7)", () => {
    // Missing tables -> undefined (unknown, never zero).
    const emptyDb = new NodeSqlite.DatabaseSync(":memory:");
    assert.isUndefined(readRevisionFollowUps(emptyDb));
    assert.isUndefined(readDeliveryPaths(emptyDb));
    emptyDb.close();

    // Pre-migration-37 DB: commands table has no delivery_path column; followups table is present and empty.
    const pre37 = new NodeSqlite.DatabaseSync(":memory:");
    pre37.exec(`
      CREATE TABLE factory_steering_commands (command_id TEXT PRIMARY KEY);
      INSERT INTO factory_steering_commands VALUES ('cmd:1');
      CREATE TABLE factory_steering_revision_followups (
        command_id TEXT PRIMARY KEY, state TEXT NOT NULL, failure TEXT
      );
    `);
    assert.isUndefined(readDeliveryPaths(pre37));
    assert.deepStrictEqual(readRevisionFollowUps(pre37), {
      total: 0,
      sent: 0,
      delivered: 0,
      failed: 0,
      failedByReason: {},
    });
    pre37.close();

    // Migration-37 DB: counts delivery_path (ignoring NULL) and follow-ups by state & failedByReason.
    const mig37 = new NodeSqlite.DatabaseSync(":memory:");
    mig37.exec(`
      CREATE TABLE factory_steering_commands (command_id TEXT PRIMARY KEY, delivery_path TEXT);
      INSERT INTO factory_steering_commands VALUES
        ('cmd:1', 'single_message_with_revision'),
        ('cmd:2', 'single_message_with_revision'),
        ('cmd:3', 'single_message_no_revision'),
        ('cmd:4', 'fallback_tool_returned'),
        ('cmd:5', 'fallback_bound_expired'),
        ('cmd:6', 'direct'),
        ('cmd:7', NULL);
      CREATE TABLE factory_steering_revision_followups (
        command_id TEXT PRIMARY KEY, state TEXT NOT NULL, failure TEXT
      );
      INSERT INTO factory_steering_revision_followups VALUES
        ('cmd:4', 'delivered', NULL),
        ('cmd:5', 'sent', NULL),
        ('cmd:8', 'failed', 'turn_ended'),
        ('cmd:9', 'failed', 'turn_ended'),
        ('cmd:10', 'failed', 'attempt_superseded'),
        ('cmd:11', 'failed', NULL);
    `);
    assert.deepStrictEqual(readDeliveryPaths(mig37), {
      direct: 1,
      fallback_bound_expired: 1,
      fallback_tool_returned: 1,
      single_message_no_revision: 1,
      single_message_with_revision: 2,
    });
    assert.deepStrictEqual(readRevisionFollowUps(mig37), {
      total: 6,
      sent: 1,
      delivered: 1,
      failed: 4,
      failedByReason: {
        attempt_superseded: 1,
        turn_ended: 2,
        unknown: 1,
      },
    });
    mig37.close();
  });

  it("renders Condition 7 delivery paths and follow-ups while keeping legacy Pass 2 / Scope A JSONs compatible", () => {
    const records: Array<BuilderToolsRecord> = [
      {
        trialId: "race-mid-1",
        harness: "claudeAgent",
        publishFixtureEnabled: false,
        allowed: [],
        refused: [],
        leaks: [],
        unparsed: [],
        classifications: [
          {
            classification: "material",
            cause: "model",
            confidence: 0.95,
            model: "claude-haiku-5-5",
          },
        ],
        deliveryPaths: { single_message_with_revision: 1 },
        revisionFollowUps: { total: 0, sent: 0, delivered: 0, failed: 0, failedByReason: {} },
      },
      {
        trialId: "race-mid-2",
        harness: "claudeAgent",
        publishFixtureEnabled: false,
        allowed: [],
        refused: [],
        leaks: [],
        unparsed: [],
        classifications: [],
        deliveryPaths: { fallback_tool_returned: 1 },
        revisionFollowUps: {
          total: 2,
          sent: 0,
          delivered: 1,
          failed: 1,
          failedByReason: { turn_ended: 1 },
        },
      },
      {
        // Legacy Scope A / Pass 2 Codex record without optional Condition 7 fields.
        trialId: "codex-scope-a",
        harness: "codex",
        publishFixtureEnabled: false,
        allowed: [],
        refused: [],
        leaks: [],
        unparsed: [],
        classifications: [],
      },
    ];
    assert.deepStrictEqual(renderBuilderToolLines(records), [
      "- claudeAgent: 2 trials read; refused calls to withheld tools 0; gate leaks 0; unparsed names 0.",
      "  - race-mid-1: publish fixture off; refused 0; classified material 0.95 (model, claude-haiku-5-5); delivery paths `single_message_with_revision` 1; revision follow-ups 0.",
      "  - race-mid-2: publish fixture off; refused 0; no Send classified; delivery paths `fallback_tool_returned` 1; revision follow-ups 2 (sent 0, delivered 1, failed 1 [`turn_ended` 1]).",
      `- codex: 1 trials read; refused calls to withheld tools 0; gate leaks 0; unparsed names 0. ${CODEX_LOWER_BOUND_SENTENCE}`,
      "  - codex-scope-a: publish fixture off; refused 0; no Send classified.",
    ]);
    assert.deepStrictEqual(renderRevisionDeliveryLines(records), [
      "- claudeAgent: delivery paths `fallback_tool_returned` 1, `single_message_with_revision` 1 (2 of 2 trials); revision follow-ups 2 (sent 0, delivered 1, failed 1 [`turn_ended` 1]) (2 of 2 trials).",
      "  - race-mid-1: delivery paths `single_message_with_revision` 1; revision follow-ups 0.",
      "  - race-mid-2: delivery paths `fallback_tool_returned` 1; revision follow-ups 2 (sent 0, delivered 1, failed 1 [`turn_ended` 1]).",
      "- codex: delivery paths not recorded; revision follow-ups not recorded.",
    ]);
    const report = renderB1Report({ evidence: {}, sections: [], builderTools: records });
    assert.include(
      report,
      "## Revision follow-ups and delivery paths (Fable 22:32 UTC condition 7)",
    );
    assert.include(
      report,
      "- claudeAgent: delivery paths `fallback_tool_returned` 1, `single_message_with_revision` 1 (2 of 2 trials); revision follow-ups 2 (sent 0, delivered 1, failed 1 [`turn_ended` 1]) (2 of 2 trials).",
    );
    assert.include(
      report,
      "- codex: delivery paths not recorded; revision follow-ups not recorded.",
    );
  });
});
