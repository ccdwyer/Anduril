import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";

import { readAutoReroutes, REROUTE_OVERCOUNT_NOTE, rerouteLines } from "./reroutes.ts";

describe("automatic target_kept_changing re-routes (Fable 15:40 UTC)", () => {
  it("reads only commands the sweep re-routed, and null when the table is missing", () => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    assert.isNull(readAutoReroutes(db));
    db.exec(`CREATE TABLE factory_steering_commands (
      receipt_order INTEGER PRIMARY KEY, command_id TEXT, auto_reroutes INTEGER);
      INSERT INTO factory_steering_commands VALUES (1, 'c-1', 0), (2, 'c-2', 2);`);
    assert.deepStrictEqual(
      readAutoReroutes(db)?.map((each) => ({ ...each })),
      [{ commandId: "c-2", count: 2 }],
    );
    db.close();
  });

  it("counts per harness, names each trial that used one, and never reads a gap as zero", () => {
    const lines = rerouteLines([
      { trialId: "t-1", harness: "claudeAgent", autoReroutes: [] },
      { trialId: "t-2", harness: "claudeAgent", autoReroutes: [{ commandId: "c", count: 1 }] },
      { trialId: "t-3", harness: "codex", autoReroutes: null },
      { trialId: "t-4", harness: "codex" },
    ]);
    assert.deepStrictEqual(lines, [
      "- Automatic `target_kept_changing` re-routes, claudeAgent (Fable 15:40 UTC): 1 across 2 trials; used by t-2 (1).",
      "- Automatic `target_kept_changing` re-routes, codex (Fable 15:40 UTC): 0 across 0 trials; not recorded for 2 trials.",
      REROUTE_OVERCOUNT_NOTE,
    ]);
  });

  it("notes beside the counts that each can be one high per Send (Fable 19:13 UTC)", () => {
    assert.strictEqual(
      REROUTE_OVERCOUNT_NOTE,
      "- These counts can be one too high per Send: once upstream reports a continuation's run ended and before the factory takes in its registration, a sweep can spend one re-route, though the Send is still routed at that attempt's first turn (Fable 19:13 UTC).",
    );
    const lines = rerouteLines([{ trialId: "t-1", harness: "codex", autoReroutes: [] }]);
    assert.strictEqual(lines.at(-1), REROUTE_OVERCOUNT_NOTE);
    // No trials, no counts, so no note.
    assert.deepStrictEqual(rerouteLines([]), []);
  });
});
