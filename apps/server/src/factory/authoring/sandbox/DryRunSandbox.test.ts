// @effect-diagnostics-next-line nodeBuiltinImport:off -- Spins up real local loopback HTTP server outside sandbox to verify zero egress.
import * as NodeHttp from "node:http";

import { assert, describe, it } from "@effect/vitest";
import {
  DryRunId,
  ProjectId,
  type Sha256Hex,
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { DryRunSandboxPort } from "../../d/ports/DryRunSandboxPort.ts";
import { runInterpreterMigrations } from "../../interpreter/InterpreterMigrations.ts";
import * as DryRunSandbox from "./DryRunSandbox.ts";

const PROJECT_A = ProjectId.make("proj-sandbox");
const WF_ID = WorkflowDefId.make("wf-dryrun");
const SIGN_ACTION = TrustedActionId.make("sign-artifact");
const GOOD_SHA = "f".repeat(64) as Sha256Hex;
const nodeId = (raw: string) => WorkflowNodeId.make(raw);

const makeSampleWorkflow = (): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: "Sandbox Test Pipeline",
  entryNodeId: nodeId("n-step"),
  pinnedTemplates: { refiner: 1 },
  nodes: [
    {
      nodeId: nodeId("n-step"),
      kind: "step",
      label: "Refine",
      templateId: "refiner",
      budget: { maxTurns: 3, maxDurationMs: 10_000, maxCostUsd: 0.5 },
    },
    {
      nodeId: nodeId("n-call"),
      kind: "call",
      label: "Verify Child",
      callTarget: { workflowName: "verify-web", version: 1 },
      timeoutMs: 30_000,
      slotHandoff: "none",
    },
    {
      nodeId: nodeId("n-gate"),
      kind: "approval_gate",
      label: "Owner Gate",
      approvalGate: {
        gateId: "gate-1",
        requiredRole: "owner",
        promptTitle: "Approve?",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
    {
      nodeId: nodeId("n-trusted"),
      kind: "trusted_action",
      label: "Sign",
      trustedAction: {
        actionId: SIGN_ACTION,
        version: 1,
        contentSha256: GOOD_SHA,
        displayLabel: "Sign Script",
        editable: false,
      },
    },
    {
      nodeId: nodeId("n-send"),
      kind: "send_task",
      label: "Notify",
      taskTarget: { workflowName: "notify", version: 1 },
      cancellationPolicy: "independent",
      taskBudget: { maxTurns: 2, maxDurationMs: 5_000, maxCostUsd: 0.1 },
    },
  ],
  edges: [
    { edgeId: "e-1", fromNodeId: nodeId("n-step"), toNodeId: nodeId("n-call") },
    { edgeId: "e-2", fromNodeId: nodeId("n-call"), toNodeId: nodeId("n-gate") },
    { edgeId: "e-3", fromNodeId: nodeId("n-gate"), toNodeId: nodeId("n-trusted") },
    { edgeId: "e-4", fromNodeId: nodeId("n-trusted"), toNodeId: nodeId("n-send") },
  ],
  layout: {},
});

const startLoopbackTripwire = async (): Promise<{
  readonly url: string;
  readonly getHitCount: () => number;
  readonly close: () => Promise<void>;
}> => {
  let hitCount = 0;
  const server = NodeHttp.createServer((_req, res) => {
    hitCount += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ hitCount }));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP address for loopback tripwire server.");
  }
  return {
    url: `http://127.0.0.1:${addr.port}/tripwire`,
    getHitCount: () => hitCount,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
};

describe("DryRunSandbox (D-8)", () => {
  it.effect(
    "scrubs host secrets in synthetic env, blocks real outbound egress to live loopback server (0 hits), and persists DryRunReport",
    () =>
      Effect.gen(function* () {
        assert.strictEqual(
          DryRunSandbox.SANDBOX_EGRESS_BLOCKED_CODE,
          "ERR_FACTORY_SANDBOX_EGRESS_BLOCKED",
        );

        const syntheticEnv = DryRunSandbox.buildSyntheticSandboxEnv(DryRunId.make("dr-env-test"), {
          PATH: "/usr/bin",
          ANTHROPIC_API_KEY: "sk-ant-real-secret",
          OPENAI_API_KEY: "sk-openai-real-secret",
          GITHUB_TOKEN: "ghp_real_secret",
        });
        assert.strictEqual(syntheticEnv.ANTHROPIC_API_KEY, undefined);
        assert.strictEqual(syntheticEnv.OPENAI_API_KEY, undefined);
        assert.strictEqual(syntheticEnv.GITHUB_TOKEN, undefined);
        assert.strictEqual(syntheticEnv.FACTORY_DRY_RUN, "1");
        assert.strictEqual(syntheticEnv.HTTP_PROXY, "http://127.0.0.1:0");
        assert.strictEqual(syntheticEnv.NO_PROXY, "");

        const tripwire = yield* Effect.promise(() => startLoopbackTripwire());
        try {
          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const migrations = Layer.effectDiscard(runInterpreterMigrations()).pipe(
            Layer.provide(sqlite),
          );
          const testLayer = DryRunSandbox.layer.pipe(
            Layer.provideMerge(migrations),
            Layer.provideMerge(sqlite),
          );

          const report = yield* Effect.gen(function* () {
            const sandbox = yield* DryRunSandboxPort;
            const sql = yield* SqlClient.SqlClient;

            const result = yield* sandbox.executeDryRun({
              definition: makeSampleWorkflow(),
              draftOrVersion: { kind: "version", version: 1 },
              sampleInput: { issue: "sandbox-check" },
              options: {
                simulatedEgressTargets: [tripwire.url],
              },
            });

            const rows = yield* sql<{
              readonly dry_run_id: string;
              readonly sandbox_isolation_verified: number;
              readonly blocked_egress_attempts: number;
            }>`
              SELECT dry_run_id, sandbox_isolation_verified, blocked_egress_attempts
              FROM factory_dry_run_records
              WHERE dry_run_id = ${result.dryRunId}
            `;
            assert.strictEqual(rows.length, 1);
            assert.strictEqual(rows[0]?.sandbox_isolation_verified, 1);
            assert.strictEqual(rows[0]?.blocked_egress_attempts, 4);

            return result;
          }).pipe(Effect.provide(testLayer));

          // ZERO hits reached the live external loopback server during sandboxed dry run!
          assert.strictEqual(tripwire.getHitCount(), 0);
          assert.strictEqual(report.status, "passed");
          assert.isTrue(report.sandboxIsolationVerified);
          assert.strictEqual(report.blockedEgressAttempts, 4);
          assert.strictEqual(report.stepTraces.length, 5);
          assert.isTrue(
            report.fakeEffectReceipts.some(
              (r) => r.blockedExternalEgress && r.target === tripwire.url,
            ),
          );
          assert.isTrue(
            report.fakeEffectReceipts.some((r) => r.effectKind === "fake_trusted_action"),
          );

          // Negative control outside sandbox proves the live server actually counts real POSTs
          yield* Effect.promise(() =>
            // @effect-diagnostics-next-line globalFetchInEffect:off -- Negative control exercises real fetch() outside sandbox.
            fetch(tripwire.url, { method: "POST", body: JSON.stringify({ control: true }) }),
          );
          assert.strictEqual(tripwire.getHitCount(), 1);
        } finally {
          yield* Effect.promise(() => tripwire.close());
        }
      }),
  );

  it.effect(
    "R2-S3-20: passes sampleInput into sandbox branch evaluation and follows defaultEdgeTarget when condition is false",
    () =>
      Effect.gen(function* () {
        const branchWorkflow: WorkflowDefinitionV1 = {
          schemaVersion: 1,
          workflowId: WF_ID,
          version: 1,
          projectId: PROJECT_A,
          name: "Branch Dry Run",
          entryNodeId: nodeId("n-branch"),
          pinnedTemplates: {},
          nodes: [
            {
              nodeId: nodeId("n-branch"),
              kind: "branch",
              label: "Fast Path?",
              conditionExpr: "mode === 'fast'",
              defaultEdgeTarget: nodeId("n-slow"),
            },
            { nodeId: nodeId("n-fast"), kind: "step", label: "Fast Step" },
            { nodeId: nodeId("n-slow"), kind: "step", label: "Slow Step" },
          ],
          edges: [{ edgeId: "e-fast", fromNodeId: nodeId("n-branch"), toNodeId: nodeId("n-fast") }],
          layout: {},
        };

        const sandbox = yield* DryRunSandboxPort;

        const fastReport = yield* sandbox.executeDryRun({
          definition: branchWorkflow,
          draftOrVersion: { kind: "version", version: 1 },
          sampleInput: { mode: "fast" },
        });
        assert.strictEqual(fastReport.status, "passed");
        assert.deepStrictEqual(
          fastReport.stepTraces.map((t) => t.nodeId),
          [nodeId("n-branch"), nodeId("n-fast")],
        );

        const slowReport = yield* sandbox.executeDryRun({
          definition: branchWorkflow,
          draftOrVersion: { kind: "version", version: 1 },
          sampleInput: { mode: "thorough" },
        });
        assert.strictEqual(slowReport.status, "passed");
        assert.deepStrictEqual(
          slowReport.stepTraces.map((t) => t.nodeId),
          [nodeId("n-branch"), nodeId("n-slow")],
        );
      }).pipe(Effect.provide(DryRunSandbox.layer)),
  );
});
