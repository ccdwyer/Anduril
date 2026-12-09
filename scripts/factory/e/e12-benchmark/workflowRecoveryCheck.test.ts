import { describe, expect, it } from "vite-plus/test";

import {
  renderN12StopConditionMarkdown,
  runE12BackendStopConditionSuite,
  runWorkflowRecoveryCheck,
} from "./workflowRecoveryCheck.ts";

describe("E-12 N12 Workflow Recovery Check & Combined Stop-Condition Suite", () => {
  it("verifies C1 R14/R19 native workflow recovery and produces unified N12 stop-condition report", async () => {
    const workflow = await runWorkflowRecoveryCheck();
    expect(workflow.passed).toBe(true);
    expect(workflow.duplicateEffects).toBe(0);
    expect(workflow.crossProjectAccesses).toBe(0);
    expect(workflow.allWithinSla).toBe(true);
    expect(workflow.n12Decision).toBe("stay_on_native_workflow_engine");

    const suite = await runE12BackendStopConditionSuite({
      steeringWriterThreads: 8,
      heartbeatWriterThreads: 4,
      opsPerThread: 15,
    });
    expect(suite.passed).toBe(true);
    expect(suite.singleDurableOwnerInvariant).toBe(true);

    const markdown = renderN12StopConditionMarkdown(suite);
    expect(markdown).toContain("N12 SQLite Decision:** `stay_on_sqlite`");
    expect(markdown).toContain("N12 Workflow-Engine Decision:** `stay_on_native_workflow_engine`");
    expect(markdown).toContain("PENDING_EXTERNAL");
  });
});
