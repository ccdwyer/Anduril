import { describe, expect, it } from "vite-plus/test";

import { parseFileSeconds, weightsJson } from "./shard-weights.ts";

describe("shard weights", () => {
  it("reads each file's time from the progress reporter's lines in a job log", () => {
    const log = [
      "2026-12-16T12:46:40.1Z [progress] start src/b.test.ts",
      "2026-12-16T12:50:15.2Z [progress] end src/b.test.ts (passed) after 215s",
      "2026-12-16T12:50:15.3Z [progress] end replays/A.replay.test.ts (failed) after 12s",
      "2026-12-16T12:50:15.4Z [progress] end src/fast.test.ts (passed) after 0s",
      "2026-12-16T12:50:16.0Z [progress] still running after 60s: src/c.test.ts > slow",
    ].join("\n");

    const seconds = parseFileSeconds(log);

    expect([...seconds]).toEqual([
      ["src/b.test.ts", 215],
      ["replays/A.replay.test.ts", 12],
      ["src/fast.test.ts", 0],
    ]);
    expect(JSON.parse(weightsJson(seconds))).toEqual({
      "replays/A.replay.test.ts": 12,
      "src/b.test.ts": 215,
    });
  });
});
