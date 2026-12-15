// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads frozen pilot workflow handoff JSON in test verification.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves repository-relative pilot workflow JSON path without hardcoding local directories.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { renderCompositionDrillMarkdown, runCompositionDrills } from "./composition-drills.ts";

describe("C2-9..C2-12 Workflow Composition Drills", () => {
  it("passes all 5 composition drills with 0 leaked slots/leases/holds and 0 duplicate outbound claims on replay", async () => {
    const report = await runCompositionDrills();

    expect(report.passed).toBe(true);
    expect(report.totalDrills).toBe(5);
    expect(report.passedDrills).toBe(5);
    expect(report.failedDrills).toBe(0);
    expect(report.totalLeakedSlots).toBe(0);
    expect(report.totalLeakedLeases).toBe(0);
    expect(report.totalLeakedHolds).toBe(0);
    expect(report.totalDuplicateRunsStarted).toBe(0);
    expect(report.totalDuplicateOutboundClaims).toBe(0);

    for (const drill of report.drills) {
      expect(drill.passed, `Drill ${drill.id} failed: ${drill.detail}`).toBe(true);
      expect(drill.leakedSlots).toBe(0);
      expect(drill.leakedLeases).toBe(0);
      expect(drill.leakedHolds).toBe(0);
      expect(drill.duplicateRunsStarted).toBe(0);
      expect(drill.duplicateOutboundClaims).toBe(0);
    }

    const markdown = renderCompositionDrillMarkdown(report);
    expect(markdown).toContain("§ 3.8 Gate Evidence Summary");
    expect(markdown).toContain("| Composition Drills Passed | `5/5` | `5/5` | PASS |");
    expect(markdown).toContain("| Leaked Interactive / Headless Slots | `0` | `0` | PASS |");
    expect(markdown).toContain("| Duplicate Outbound Claims on Replay | `0` | `0` | PASS |");
    expect(markdown).toContain("PENDING_EXTERNAL");
    expect(markdown).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
  });

  it("ships frozen docs/factory/c2/workflows/pilot-workflows.json with all 3 Milestone D handoff definitions", () => {
    const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
    const jsonPath = NodePath.resolve(
      here,
      "../../../../docs/factory/c2/workflows/pilot-workflows.json",
    );
    const raw = NodeFS.readFileSync(jsonPath, "utf8");
    const parsed = JSON.parse(raw) as {
      readonly schemaVersion: number;
      readonly handoffTarget: string;
      readonly workflows: ReadonlyArray<{
        readonly workflowName: string;
        readonly version: number;
        readonly calls: ReadonlyArray<unknown>;
        readonly detachedTasks: ReadonlyArray<unknown>;
        readonly replaySafeEffects: ReadonlyArray<string>;
      }>;
    };

    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.handoffTarget).toBe("Milestone D (R21)");
    expect(parsed.workflows.map((w) => w.workflowName)).toEqual([
      "feature-verified-preview",
      "incident-triage-verify",
      "timeout-cancel-recovery",
    ]);
    for (const wf of parsed.workflows) {
      expect(wf.version).toBe(1);
      expect(wf.calls.length).toBeGreaterThanOrEqual(1);
      expect(wf.replaySafeEffects.length).toBeGreaterThanOrEqual(1);
    }
  });
});
