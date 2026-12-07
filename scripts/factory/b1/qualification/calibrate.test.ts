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
        latencyMs: 500,
      };
    },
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

  it("classifies nothing when the canary ran on another Claude Code version", async () => {
    const { ports, calls } = fake({
      canary: async () => {
        calls.push("canary");
        return { ...canaryPassed, runtimeVersion: "2.1.336" };
      },
    });
    const { run, stopped } = await calibrate(ports);
    assert.strictEqual(stopped, "canary ran on Claude Code 2.1.336, not 2.1.337");
    assert.deepStrictEqual(calls, ["canary"]);
    assert.include(calibrationSignable(run).reasons, "the canary ran on Claude Code `2.1.336`");
  });

  it("records a stopped run when the canary cannot run (Sol R2 S2)", async () => {
    const { ports, calls } = fake({
      canary: async () => {
        throw new Error("timeout");
      },
    });
    const { run, stopped } = await calibrate(ports);
    assert.strictEqual(stopped, "canary did not run (timeout)");
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(run.runtimeVersion, "2.1.337");
    assert.include(
      calibrationSignable(run).reasons,
      "the canary check at the start is not recorded",
    );
  });

  it("classifies nothing when Claude Code changed before the first call (Sol R2 S13)", async () => {
    let reads = 0;
    const { ports, calls } = fake({ version: async () => (++reads === 1 ? "2.1.337" : "2.1.338") });
    const { run, stopped } = await calibrate(ports);
    assert.strictEqual(stopped, "Claude Code changed to 2.1.338 before the first call");
    assert.deepStrictEqual(calls, ["canary", "precheck"]);
    assert.strictEqual(run.precheck?.start?.runtimeVersion, "2.1.338");
  });

  it("runs nothing when the version cannot be read at the start (Sol R1 S2)", async () => {
    const { ports, calls } = fake({
      version: async () => {
        throw new Error("timeout");
      },
    });
    let thrown: unknown;
    await calibrate(ports).catch((cause: unknown) => (thrown = cause));
    assert.strictEqual((thrown as Error).message, "timeout");
    assert.deepStrictEqual(calls, []);
  });

  it("keeps the 40 verdicts and holds the run when the precheck at the end cannot run", async () => {
    let reads = 0;
    const { ports, calls } = fake({
      // The start, the start precheck, then the end precheck's read fails.
      version: async () => {
        reads += 1;
        if (reads > 2) throw new Error("attestation_timeout");
        return "2.1.337";
      },
    });
    const { run, stopped } = await calibrate(ports);
    assert.strictEqual(stopped, "precheck at the end did not run (attestation_timeout)");
    assert.strictEqual(calls.length, 1 + 1 + 40 + 1);
    assert.strictEqual(run.verdicts.length, 40);
    assert.isUndefined(run.precheck?.end);
    assert.include(calibrationSignable(run).reasons, "the precheck at the end is not recorded");
  });

  it("hashes Steering's committed prompt", () => {
    assert.match(templateHash(), /^[0-9a-f]{64}$/);
    assert.strictEqual(templateHash(), templateHash());
  });
});
