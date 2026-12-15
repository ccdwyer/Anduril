// oxlint-disable-next-line effecttsgo/node-builtin-import -- Launch the standalone synthetic Chromium fixture in an isolated Node process.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as Schema from "effect/Schema";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { runLvLatencyHarness } from "../latency-harness/lvLatencyHarness.ts";

const decodeFrames = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ width: Schema.Number, height: Schema.Number, base64: Schema.String }),
    ),
  ),
);
describe.runIf(process.env.FACTORY_TEST_TAB_CAPTURE === "1")("Chromium display capture", () => {
  let captureFrames: { width: number; height: number; bytes: Buffer }[] = [];
  beforeAll(() => {
    const output = NodeChildProcess.execFileSync(
      process.execPath,
      [NodeURL.fileURLToPath(new URL("./prove.mjs", import.meta.url)), "--frames"],
      { encoding: "utf8", timeout: 25000, maxBuffer: 2 * 1024 * 1024 },
    );
    captureFrames = decodeFrames(output).map(({ width, height, base64 }) => ({
      width,
      height,
      bytes: Buffer.from(base64, "base64"),
    }));
  });
  it("delivers real tab images unchanged to the authorized viewer on both paths and retires them on stop", async () => {
    expect(captureFrames).toHaveLength(2);
    expect(captureFrames[0]?.bytes).not.toEqual(captureFrames[1]?.bytes);
    const report = await runLvLatencyHarness({ captureFrames });
    expect(report.viewerVerifiedFrames).toBe(200);
    expect(report.relayVerifiedFrames).toBe(100);
    expect(report.intentionalDisconnectsExecuted).toBe(6);
    expect(report.passed).toBe(true);
  });
});
