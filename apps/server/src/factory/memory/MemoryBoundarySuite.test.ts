import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  formatMemoryBoundaryReportMarkdown,
  runMemoryBoundarySuite,
  runMemoryBoundarySuiteEffect,
} from "./MemoryBoundarySuite.ts";

describe("MemoryBoundarySuite (F-3 server runner)", () => {
  it.effect(
    "executes all access-boundary probes against real SQLite + OrgRolePolicyEngine with zero leaks",
    () =>
      Effect.gen(function* () {
        const report = yield* runMemoryBoundarySuiteEffect({
          executedAtIso: "2026-12-09T00:00:00.000Z",
        });

        assert.isTrue(report.passed);
        assert.strictEqual(report.crossProjectLeaks, 0);
        assert.strictEqual(report.unauthorizedRoleLeaks, 0);
        assert.strictEqual(report.supersededLeaks, 0);
        assert.strictEqual(report.postPurgeLeaks, 0);
        assert.strictEqual(report.passedProbes, report.totalProbes);
        assert.isAtLeast(report.totalProbes, 300);

        const markdown = formatMemoryBoundaryReportMarkdown(report);
        assert.include(markdown, "Status: **PASS**");
        assert.strictEqual(typeof runMemoryBoundarySuite, "function");
      }),
  );
});
