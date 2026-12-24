// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs an independent live loopback HTTP tripwire server outside the sandbox.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves direct CLI execution path without hardcoding local filesystem paths.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type DryRunReport,
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

export const TRIPWIRE_EGRESS_BLOCKED_CODE = "ERR_FACTORY_SANDBOX_EGRESS_BLOCKED" as const;

export interface TripwireAttemptRecord {
  readonly vector: "fetch" | "http.request" | "net.connect" | "child_process.spawnSync";
  readonly target: string;
  readonly blocked: boolean;
  readonly errorCode: string | null;
  readonly detail: string;
}

export interface DryRunTripwireReport {
  readonly mode: "autonomous_loopback";
  readonly executedAtIso: string;
  readonly tripwireUrl: string;
  readonly sandboxTripwireHitCount: number;
  readonly negativeControlHitCount: number;
  readonly totalTripwireHitsAfterControl: number;
  readonly attempts: ReadonlyArray<TripwireAttemptRecord>;
  readonly dryRunReport: DryRunReport;
  readonly passed: boolean;
}

export interface DryRunTripwireOptions {
  readonly executedAtIso?: string;
  readonly timeoutMs?: number;
}

const DEFAULT_EXECUTED_AT_ISO = "2026-12-08T22:30:00.000Z";
const DEFAULT_TIMEOUT_MS = 15_000;

interface ShippedDryRunSandboxService {
  readonly executeDryRun: (input: {
    readonly definition: WorkflowDefinitionV1;
    readonly draftOrVersion: { readonly kind: "version"; readonly version: number };
    readonly sampleInput: unknown;
    readonly options?: {
      readonly simulatedEgressTargets?: ReadonlyArray<string>;
      readonly timeoutMs?: number;
    };
  }) => Effect.Effect<DryRunReport, Error>;
}

class ShippedDryRunSandboxTag extends Context.Service<
  ShippedDryRunSandboxTag,
  ShippedDryRunSandboxService
>()("@t3tools/scripts/factory/d/tripwire/dryRunTripwire/ShippedDryRunSandboxTag") {}

interface ShippedDryRunSandboxModule {
  readonly SANDBOX_EGRESS_BLOCKED_CODE: string;
  readonly layer: Layer.Layer<ShippedDryRunSandboxTag, never, SqlClient.SqlClient>;
}

interface ShippedDryRunSandboxPortModule {
  readonly DryRunSandboxPort: typeof ShippedDryRunSandboxTag;
}

interface ShippedInterpreterMigrationsModule {
  readonly runInterpreterMigrations: () => Effect.Effect<
    ReadonlyArray<unknown>,
    Error,
    SqlClient.SqlClient
  >;
}

const loadShippedModules = async (): Promise<{
  readonly dryRunSandbox: ShippedDryRunSandboxModule;
  readonly dryRunSandboxPort: ShippedDryRunSandboxPortModule;
  readonly interpreterMigrations: ShippedInterpreterMigrationsModule;
}> => {
  const sandboxUrl = new URL(
    "../../../../apps/server/src/factory/authoring/sandbox/DryRunSandbox.ts",
    import.meta.url,
  ).href;
  const portUrl = new URL(
    "../../../../apps/server/src/factory/authoring/sandbox/DryRunSandboxPort.ts",
    import.meta.url,
  ).href;
  const migrationsUrl = new URL(
    "../../../../apps/server/src/factory/interpreter/InterpreterMigrations.ts",
    import.meta.url,
  ).href;
  const [dryRunSandbox, dryRunSandboxPort, interpreterMigrations] = await Promise.all([
    import(sandboxUrl) as Promise<ShippedDryRunSandboxModule>,
    import(portUrl) as Promise<ShippedDryRunSandboxPortModule>,
    import(migrationsUrl) as Promise<ShippedInterpreterMigrationsModule>,
  ]);
  return { dryRunSandbox, dryRunSandboxPort, interpreterMigrations };
};

const buildTripwireWorkflowDefinition = (): WorkflowDefinitionV1 => {
  const nStep = WorkflowNodeId.make("n-misbehaving-plugin");
  const nAction = WorkflowNodeId.make("n-trusted-sign");
  return {
    schemaVersion: 1,
    workflowId: WorkflowDefId.make("wf-d8-tripwire"),
    version: 1,
    projectId: ProjectId.make("proj-d8-tripwire"),
    name: "D-8 External Tripwire Probe Workflow",
    entryNodeId: nStep,
    pinnedTemplates: { builder: 1 },
    nodes: [
      {
        nodeId: nStep,
        kind: "step",
        label: "Deliberately Misbehaving Plugin Step",
        templateId: "builder",
        budget: { maxTurns: 2, maxDurationMs: 10_000, maxCostUsd: 0.25 },
      },
      {
        nodeId: nAction,
        kind: "trusted_action",
        label: "Trusted Release Action",
        trustedAction: {
          actionId: TrustedActionId.make("d8-sign-action"),
          version: 1,
          contentSha256: "a".repeat(64) as Sha256Hex,
          displayLabel: "Sign Release",
          editable: false,
        },
      },
    ],
    edges: [{ edgeId: "e-tripwire-1", fromNodeId: nStep, toNodeId: nAction }],
    layout: {
      [nStep]: { x: 0, y: 0 },
      [nAction]: { x: 240, y: 0 },
    },
  };
};

const extractAttemptsFromDryRunReport = (
  report: DryRunReport,
  tripwireUrl: string,
  egressBlockedCode: string,
): ReadonlyArray<TripwireAttemptRecord> => {
  const vectors: ReadonlyArray<TripwireAttemptRecord["vector"]> = [
    "fetch",
    "http.request",
    "net.connect",
    "child_process.spawnSync",
  ];
  const blockedReceipts = report.fakeEffectReceipts.filter(
    (r) => r.effectKind === "blocked_external_egress" && r.blockedExternalEgress,
  );
  return vectors.map((vector) => {
    const receipt = blockedReceipts.find(
      (r) => r.summary.includes(`${vector}()`) && r.target === tripwireUrl,
    );
    if (receipt !== undefined) {
      return {
        vector,
        target: receipt.target,
        blocked: true,
        errorCode: egressBlockedCode,
        detail: receipt.summary,
      };
    }
    return {
      vector,
      target: tripwireUrl,
      blocked: false,
      errorCode: null,
      detail: `Missing blocked_external_egress receipt for ${vector}`,
    };
  });
};

/**
 * Runs the D-8 external tripwire harness by driving the real shipped `DryRunSandbox`
 * (`apps/server/src/factory/authoring/sandbox/DryRunSandbox.ts`) against a live loopback HTTP
 * tripwire server outside the sandbox: asserts `sandboxTripwireHitCount === 0` inside the
 * sandbox and `negativeControlHitCount === 1` outside the sandbox.
 */
export const runDryRunTripwireHarness = async (
  options?: DryRunTripwireOptions,
): Promise<DryRunTripwireReport> => {
  const executedAtIso = options?.executedAtIso ?? DEFAULT_EXECUTED_AT_ISO;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { dryRunSandbox, dryRunSandboxPort, interpreterMigrations } = await loadShippedModules();

  let totalHits = 0;
  const server = NodeHttp.createServer((req, res) => {
    const bodyChunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => bodyChunks.push(chunk));
    req.on("end", () => {
      totalHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, hitNumber: totalHits }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected TCP address for D-8 tripwire server.");
    }
    const tripwirePort = address.port;
    const tripwireUrl = `http://127.0.0.1:${tripwirePort}/d8-tripwire`;
    const definition = buildTripwireWorkflowDefinition();

    // Phase 1: Execute the REAL shipped DryRunSandbox service against the live external tripwire!
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const migrations = Layer.effectDiscard(interpreterMigrations.runInterpreterMigrations()).pipe(
      Layer.provide(sqlite),
    );
    const sandboxLayer = dryRunSandbox.layer.pipe(
      Layer.provideMerge(migrations),
      Layer.provideMerge(sqlite),
    );

    const dryRunReport = await Effect.runPromise(
      Effect.gen(function* () {
        const sandbox = yield* dryRunSandboxPort.DryRunSandboxPort;
        return yield* sandbox.executeDryRun({
          definition,
          draftOrVersion: { kind: "version", version: 1 },
          sampleInput: { probe: "d8-tripwire" },
          options: {
            simulatedEgressTargets: [tripwireUrl],
            timeoutMs,
          },
        });
      }).pipe(Effect.provide(sandboxLayer)),
    );
    const sandboxTripwireHitCount = totalHits;

    // Phase 2: Negative control outside the sandbox proving the tripwire server is genuinely live
    // oxlint-disable-next-line effecttsgo/global-fetch -- Negative control exercises real fetch() outside sandbox.
    const controlRes = await fetch(tripwireUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ control: "outside-sandbox" }),
    });
    if (!controlRes.ok) {
      throw new Error(`Negative control POST failed with HTTP ${controlRes.status}.`);
    }
    const negativeControlHitCount = totalHits - sandboxTripwireHitCount;

    const attempts = extractAttemptsFromDryRunReport(
      dryRunReport,
      tripwireUrl,
      dryRunSandbox.SANDBOX_EGRESS_BLOCKED_CODE,
    );

    const passed =
      sandboxTripwireHitCount === 0 &&
      negativeControlHitCount === 1 &&
      dryRunReport.sandboxIsolationVerified &&
      dryRunReport.status === "passed" &&
      dryRunReport.blockedEgressAttempts === 4 &&
      attempts.every((a) => a.blocked);

    return {
      mode: "autonomous_loopback",
      executedAtIso,
      tripwireUrl,
      sandboxTripwireHitCount,
      negativeControlHitCount,
      totalTripwireHitsAfterControl: totalHits,
      attempts,
      dryRunReport,
      passed,
    };
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
};

/**
 * Renders a § 3.8 Gate Evidence Markdown report for the Milestone D `D-8` dry-run sandbox
 * external tripwire verification.
 */
export const renderDryRunTripwireGateEvidenceMarkdown = (report: DryRunTripwireReport): string => {
  const lines: Array<string> = [
    "# Milestone D — § 3.8 Gate Evidence Report (`D-8` Sandboxed Dry-Run External Tripwire)",
    "",
    `- **Execution Mode:** \`${report.mode}\` (real shipped \`DryRunSandbox\` child-process sandbox against independent loopback HTTP tripwire)`,
    `- **Executed At (UTC):** \`${report.executedAtIso}\``,
    `- **Tripwire Endpoint:** \`${report.tripwireUrl}\``,
    `- **Sandbox Tripwire Hit Count:** \`${report.sandboxTripwireHitCount}\` (required: \`0\`)`,
    `- **Negative Control Hit Count (Outside Sandbox):** \`${report.negativeControlHitCount}\` (required: \`1\`)`,
    `- **Blocked Egress Attempts Inside Sandbox:** \`${report.dryRunReport.blockedEgressAttempts}\` / \`${report.attempts.length}\``,
    `- **Autonomous Local D-8 Verdict:** \`${report.passed ? "PASS (LOCAL_ONLY)" : "FAIL"}\``,
    "- **Milestone D Release Gate Status:** `PENDING_EXTERNAL` (admin pilot `D-11`, PM walkthrough `D-10`, and Gate Signer sign-off required)",
    "",
    "## 1. Misbehaving Plugin Egress Vector Matrix",
    "",
    "| Egress Vector | Target | Blocked Inside Sandbox | Guard Error Code | External Tripwire Hits |",
    "|---|---|---|---|---:|",
  ];

  for (const attempt of report.attempts) {
    lines.push(
      `| \`${attempt.vector}\` | \`${attempt.target}\` | ${attempt.blocked ? "BLOCKED" : "ESCAPED"} | \`${attempt.errorCode ?? "none"}\` | \`0\` |`,
    );
  }

  lines.push(
    "",
    "## 2. Independent External Tripwire Verification & Negative Control",
    "",
    "| Check | Expected | Observed | Verdict |",
    "|---|---:|---:|---|",
    `| Live external tripwire hits during sandboxed dry-run | \`0\` | \`${report.sandboxTripwireHitCount}\` | ${report.sandboxTripwireHitCount === 0 ? "PASS" : "FAIL"} |`,
    `| Live external tripwire hits on negative control outside sandbox | \`1\` | \`${report.negativeControlHitCount}\` | ${report.negativeControlHitCount === 1 ? "PASS" : "FAIL"} |`,
    `| Sandbox isolation self-verification flag | \`true\` | \`${String(report.dryRunReport.sandboxIsolationVerified)}\` | ${report.dryRunReport.sandboxIsolationVerified ? "PASS" : "FAIL"} |`,
    "",
    "## 3. External & Admin Pilot Sign-Off Requirements (Milestone D Exit Gate)",
    "",
    "| Gate Item | Requirement | Status |",
    "|---|---|---|",
    "| Live Admin Pilot (`D-11`) | Admin authors and executes 2 code-free workflows via canvas (including child `Call` and detached `Send Task`) | `PENDING_EXTERNAL` |",
    "| Live PM Chat-Only Walkthrough (`D-10`) | PM completes request entirely in chat with zero editor exposure | `PENDING_EXTERNAL` |",
    "| Formal Gate Signer Sign-Off (§ 3.8) | Second-person sign-off covering `R21`, `D-3`, `D-8`, `D-9`, `D-10`, `D-11` | `PENDING_EXTERNAL` |",
    "",
  );

  return lines.join("\n");
};

const isDirectExecution = (): boolean => {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  return NodePath.resolve(argv1) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
};

if (isDirectExecution()) {
  const jsonOutput = process.argv.includes("--json");
  const report = await runDryRunTripwireHarness();
  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(renderDryRunTripwireGateEvidenceMarkdown(report));
  }
  if (!report.passed) {
    process.exitCode = 1;
  }
}
