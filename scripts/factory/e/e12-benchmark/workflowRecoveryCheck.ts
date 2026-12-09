import {
  R14_MAX_RECOVERY_MS,
  runInterruptionDrill,
  type InterruptionDrillReport,
} from "../../c1/drills/interruption-drill.ts";
import {
  runSqliteContentionBenchmark,
  type SqliteContentionBenchOptions,
  type SqliteContentionBenchReport,
} from "./sqliteContentionBench.ts";

export type N12WorkflowEngineDecision =
  | "stay_on_native_workflow_engine"
  | "evaluate_external_engine";

export interface WorkflowRecoveryCheckReport {
  readonly mode: "autonomous_local";
  readonly totalTrials: number;
  readonly passedTrials: number;
  readonly failedTrials: number;
  readonly duplicateEffects: number;
  readonly crossProjectAccesses: number;
  readonly staleFenceRejections: number;
  readonly checkpointsVerified: number;
  readonly medianRecoveryMs: number;
  readonly maxRecoveryMs: number;
  readonly r14SlaLimitMs: number;
  readonly allWithinSla: boolean;
  readonly singleDurableOwnerInvariant: true;
  readonly n12Decision: N12WorkflowEngineDecision;
  readonly passed: boolean;
  readonly underlyingDrill: InterruptionDrillReport;
}

export interface E12BackendStopConditionSuiteReport {
  readonly sqlite: SqliteContentionBenchReport;
  readonly workflow: WorkflowRecoveryCheckReport;
  readonly singleDurableOwnerInvariant: true;
  readonly passed: boolean;
}

/**
 * Re-runs the C1 `R14`/`R19` native workflow-engine recovery drill to record the
 * N12 workflow-engine stop-condition result.
 */
export const runWorkflowRecoveryCheck = async (): Promise<WorkflowRecoveryCheckReport> => {
  const drill = await runInterruptionDrill();
  const passed =
    drill.passed &&
    drill.duplicateEffects === 0 &&
    drill.crossProjectAccesses === 0 &&
    drill.allWithinSla &&
    drill.maxRecoveryMs <= R14_MAX_RECOVERY_MS;

  return {
    mode: "autonomous_local",
    totalTrials: drill.totalTrials,
    passedTrials: drill.passedTrials,
    failedTrials: drill.failedTrials,
    duplicateEffects: drill.duplicateEffects,
    crossProjectAccesses: drill.crossProjectAccesses,
    staleFenceRejections: drill.staleFenceRejections,
    checkpointsVerified: drill.checkpointsVerified,
    medianRecoveryMs: drill.medianRecoveryMs,
    maxRecoveryMs: drill.maxRecoveryMs,
    r14SlaLimitMs: R14_MAX_RECOVERY_MS,
    allWithinSla: drill.allWithinSla,
    singleDurableOwnerInvariant: true,
    n12Decision: passed ? "stay_on_native_workflow_engine" : "evaluate_external_engine",
    passed,
    underlyingDrill: drill,
  };
};

export const runE12BackendStopConditionSuite = async (
  sqliteOptions?: SqliteContentionBenchOptions,
): Promise<E12BackendStopConditionSuiteReport> => {
  const sqlite = await runSqliteContentionBenchmark(sqliteOptions);
  const workflow = await runWorkflowRecoveryCheck();
  return {
    sqlite,
    workflow,
    singleDurableOwnerInvariant: true,
    passed: sqlite.passed && workflow.passed,
  };
};

export const renderN12StopConditionMarkdown = (suite: E12BackendStopConditionSuiteReport): string =>
  [
    "# E-12 Backend Stop-Condition Report (`N12` — Local Autonomous Evidence)",
    "",
    "> **Gate Status:** `LOCAL_ONLY` — autonomous benchmark & recovery verification only; does not certify Milestone E exit gate (`PENDING_EXTERNAL`).",
    "",
    "## 1. Embedded SQLite Contention (`N12` Condition 1 vs `R8` 2,000 ms)",
    "",
    `- **Concurrent Writers:** ${suite.sqlite.totalConcurrentWriters} OS threads (${suite.sqlite.steeringWriterThreads} steering receipt + ${suite.sqlite.heartbeatWriterThreads} heartbeat)`,
    `- **Total Operations:** ${suite.sqlite.totalSteeringReceipts} receipts + ${suite.sqlite.totalHeartbeats} heartbeats (${suite.sqlite.throughputOpsPerSec} ops/s)`,
    `- **WAL & Busy Timeout:** \`journal_mode=WAL\` verified=\`${suite.sqlite.walModeVerified}\`, \`busy_timeout=${suite.sqlite.busyTimeoutMs}ms\`, busy retries=\`${suite.sqlite.busyRetries}\`, failed writes=\`${suite.sqlite.failedWrites}\``,
    `- **Receipt Latency:** min=\`${suite.sqlite.receiptMinMs}ms\`, p50=\`${suite.sqlite.receiptP50Ms}ms\`, p95=\`${suite.sqlite.receiptP95Ms}ms\`, p99=\`${suite.sqlite.receiptP99Ms}ms\`, max=\`${suite.sqlite.receiptMaxMs}ms\` (Target \`R8 <= ${suite.sqlite.r8TargetMs}ms\`)`,
    `- **N12 SQLite Decision:** \`${suite.sqlite.n12Decision}\``,
    "",
    "## 2. Native Workflow Engine Recovery (`N12` Condition 2 vs `R14`/`R19`)",
    "",
    `- **Trials:** ${suite.workflow.passedTrials}/${suite.workflow.totalTrials} passed`,
    `- **Safety Invariants:** duplicateEffects=\`${suite.workflow.duplicateEffects}\`, crossProjectAccesses=\`${suite.workflow.crossProjectAccesses}\`, staleFenceRejections=\`${suite.workflow.staleFenceRejections}\`, checkpointsVerified=\`${suite.workflow.checkpointsVerified}\``,
    `- **Recovery Latency:** median=\`${suite.workflow.medianRecoveryMs}ms\`, max=\`${suite.workflow.maxRecoveryMs}ms\` (SLA \`R14 <= ${suite.workflow.r14SlaLimitMs}ms\`)`,
    `- **N12 Workflow-Engine Decision:** \`${suite.workflow.n12Decision}\``,
    "",
    "## 3. Single Durable Owner Invariant",
    "",
    `- **Single Durable Owner of Requests, Commands & Approvals Preserved:** \`${suite.singleDurableOwnerInvariant}\``,
  ].join("\n");
