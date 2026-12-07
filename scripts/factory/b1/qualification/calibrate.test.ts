import { assert, describe, it } from "@effect/vitest";

import { type CalibrationPorts, runCalibration, templateHash } from "./calibrate.ts";
import {
  CALIBRATION_CORPUS,
  CALIBRATION_CORPUS_SHA256,
  calibrationSignable,
  parseCalibrationRun,
} from "./calibration.ts";

const HASH = "a".repeat(64);
const canaryPassed = {
  runtimeVersion: "2.1.337",
  live: { runner: "absent", control: "present" },
  listing: { runner: [], control: ["user", "project"] },
  passed: true,
} as const;

/** Fake ports that answer each message as labelled, and record what was called. */
const fake = (change: Partial<CalibrationPorts> = {}) => {
  const calls: Array<string> = [];
  let clock = 0;
  const ports: CalibrationPorts = {
    version: async () => "2.1.337",
    canary: async () => {
      calls.push("canary");
      return canaryPassed;
    },
    precheck: async () => {
      calls.push("precheck");
      return null;
    },
    classify: async (message) => {
      calls.push(message.id);
      return {
        classification: message.label,
        confidence: 0.95,
        cause: "model",
        answeredModel: "claude-haiku-5-5",
        runtimeVersion: "2.1.337",
        constraints: [],
      };
    },
    now: () => (clock += 500),
    ...change,
  };
  return { ports, calls };
};

const calibrate = (ports: CalibrationPorts) =>
  runCalibration({
    model: "claude-haiku-5-5",
    promptTemplate: "steering-classifier@1",
    templateHash: HASH,
    driver: { commit: "0123456789", uncommitted: false },
    ports,
  });

describe("driver.ts calibrate (Fable 21:22 UTC sequence)", () => {
  it("runs the canary, the precheck, all 40 in order, then the precheck again", async () => {
    const { ports, calls } = fake();
    const { run, stopped } = await calibrate(ports);
    assert.isNull(stopped);
    assert.deepStrictEqual(calls, [
      "canary",
      "precheck",
      ...CALIBRATION_CORPUS.map((each) => each.id),
      "precheck",
    ]);
    assert.strictEqual(run.verdicts.length, 40);
    assert.isTrue(run.verdicts.every((each) => each.latencyMs === 500));
    assert.deepStrictEqual(run.modelsAnswered, ["claude-haiku-5-5"]);
    assert.deepStrictEqual(run.canary, { model: "claude-haiku-5-5", ...canaryPassed });
    assert.deepStrictEqual(run.precheck?.end, {
      result: "pass",
      checks: ["precheck_substitution", "precheck_managed_mcp"],
      runtimeVersion: "2.1.337",
      modelRequested: "claude-haiku-5-5",
      templateHash: HASH,
    });
    // What it writes is what `calibration-report` reads, and a clean run is signable.
    const read = parseCalibrationRun(JSON.parse(JSON.stringify(run)));
    assert.strictEqual(read.corpusHash, CALIBRATION_CORPUS_SHA256);
    assert.deepStrictEqual(calibrationSignable(read), { signable: true, reasons: [] });
  });

  it("classifies nothing when the canary fails", async () => {
    const { ports, calls } = fake({ canary: async () => ({ ...canaryPassed, passed: false }) });
    const { run, stopped } = await calibrate(ports);
    assert.strictEqual(stopped, "canary failed");
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(run.verdicts, []);
    assert.include(calibrationSignable(run).reasons, "the canary check failed");
  });

  it("classifies nothing when the precheck refuses at the start", async () => {
    const { ports, calls } = fake({ precheck: async () => "precheck_managed_mcp" });
    const { run, stopped } = await calibrate(ports);
    assert.strictEqual(stopped, "precheck refused at the start (precheck_managed_mcp)");
    assert.deepStrictEqual(calls, ["canary"]);
    assert.strictEqual(run.precheck?.start?.cause, "precheck_managed_mcp");
    assert.isUndefined(run.precheck?.end);
  });

  it("hashes Steering's committed prompt", () => {
    assert.match(templateHash(), /^[0-9a-f]{64}$/);
    assert.strictEqual(templateHash(), templateHash());
  });
});
