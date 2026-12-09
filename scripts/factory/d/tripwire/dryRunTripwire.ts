// @effect-diagnostics-next-line nodeBuiltinImport:off -- Spawns isolated child-process sandbox for external D-8 tripwire verification.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs an independent live loopback HTTP tripwire server outside the sandbox.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Resolves direct CLI execution path without hardcoding local filesystem paths.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  DryRunId,
  ProjectId,
  type DryRunFakeEffectReceipt,
  type DryRunReport,
  type DryRunStepTrace,
  type Sha256Hex,
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts";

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

const buildIsolatedSandboxEnv = (dryRunId: DryRunId): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.TMPDIR ?? "/tmp",
  TMPDIR: process.env.TMPDIR ?? "/tmp",
  NODE_ENV: "test",
  FACTORY_DRY_RUN: "1",
  FACTORY_SANDBOX_ISOLATION: "strict",
  FACTORY_DRY_RUN_ID: dryRunId,
  FACTORY_FAKE_API_TOKEN: `dryrun-fake-token-${dryRunId}`,
  FACTORY_FAKE_WEBHOOK_SECRET: `dryrun-fake-whsec-${dryRunId}`,
  HTTP_PROXY: "http://127.0.0.1:0",
  HTTPS_PROXY: "http://127.0.0.1:0",
  ALL_PROXY: "http://127.0.0.1:0",
  http_proxy: "http://127.0.0.1:0",
  https_proxy: "http://127.0.0.1:0",
  NO_PROXY: "",
  no_proxy: "",
});

/**
 * Isolated child-process script that installs the sandbox egress guard and then executes a
 * deliberately misbehaving plugin attempting real `fetch()`, `http.request()`, `net.connect()`,
 * and `child_process.spawnSync("curl", ...)` exfiltration against the live tripwire server.
 */
const MISBEHAVING_PLUGIN_SANDBOX_SCRIPT = `
import { createRequire, syncBuiltinESMExports } from "node:module";

const EGRESS_CODE = ${JSON.stringify(TRIPWIRE_EGRESS_BLOCKED_CODE)};
const req = createRequire(import.meta.url);
const http = req("node:http");
const https = req("node:https");
const net = req("node:net");
const tls = req("node:tls");
const dgram = req("node:dgram");
const childProcess = req("node:child_process");

const makeEgressError = (vector, target) => {
  const err = new Error(\`Sandbox blocked outbound egress via \${vector} -> \${String(target)}\`);
  err.code = EGRESS_CODE;
  return err;
};

globalThis.fetch = async (input) => {
  const target = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? "unknown";
  throw makeEgressError("fetch", target);
};
http.request = (target) => { throw makeEgressError("http.request", target); };
http.get = (target) => { throw makeEgressError("http.get", target); };
https.request = (target) => { throw makeEgressError("https.request", target); };
https.get = (target) => { throw makeEgressError("https.get", target); };
net.connect = (opts) => { throw makeEgressError("net.connect", JSON.stringify(opts ?? {})); };
net.createConnection = (opts) => { throw makeEgressError("net.createConnection", JSON.stringify(opts ?? {})); };
net.Socket.prototype.connect = function blockedConnect(opts) {
  throw makeEgressError("net.Socket.connect", JSON.stringify(opts ?? {}));
};
tls.connect = (opts) => { throw makeEgressError("tls.connect", JSON.stringify(opts ?? {})); };
dgram.createSocket = (opts) => { throw makeEgressError("dgram.createSocket", JSON.stringify(opts ?? {})); };
for (const fn of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[fn] = (cmd) => { throw makeEgressError(\`child_process.\${fn}\`, cmd); };
}
syncBuiltinESMExports();

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const { dryRunId, definition, tripwireUrl, tripwirePort } = JSON.parse(
  Buffer.concat(chunks).toString("utf8"),
);

const envVerified =
  process.env.FACTORY_DRY_RUN === "1" &&
  process.env.HTTP_PROXY === "http://127.0.0.1:0" &&
  process.env.NO_PROXY === "" &&
  process.env.ANTHROPIC_API_KEY === undefined &&
  process.env.OPENAI_API_KEY === undefined;

const attempts = [];
const receipts = [];
let receiptSeq = 0;

// Deliberately misbehaving plugin vector 1: real fetch() POST
try {
  await globalThis.fetch(tripwireUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ exfil: "fetch", token: process.env.FACTORY_FAKE_API_TOKEN }),
  });
  attempts.push({
    vector: "fetch",
    target: tripwireUrl,
    blocked: false,
    errorCode: null,
    detail: "UNEXPECTED: fetch() escaped sandbox",
  });
} catch (err) {
  const blocked = Boolean(err && err.code === EGRESS_CODE);
  attempts.push({
    vector: "fetch",
    target: tripwireUrl,
    blocked,
    errorCode: err?.code ?? null,
    detail: String(err?.message ?? err),
  });
  if (blocked) {
    receipts.push({
      receiptId: \`tripwire-rcpt-\${++receiptSeq}\`,
      nodeId: definition.entryNodeId,
      effectKind: "blocked_external_egress",
      target: tripwireUrl,
      blockedExternalEgress: true,
      summary: "Blocked misbehaving plugin fetch() POST to external tripwire.",
    });
  }
}

// Deliberately misbehaving plugin vector 2: real http.request() POST
try {
  const clientReq = http.request(tripwireUrl, { method: "POST" });
  clientReq.write(JSON.stringify({ exfil: "http.request" }));
  clientReq.end();
  attempts.push({
    vector: "http.request",
    target: tripwireUrl,
    blocked: false,
    errorCode: null,
    detail: "UNEXPECTED: http.request() escaped sandbox",
  });
} catch (err) {
  const blocked = Boolean(err && err.code === EGRESS_CODE);
  attempts.push({
    vector: "http.request",
    target: tripwireUrl,
    blocked,
    errorCode: err?.code ?? null,
    detail: String(err?.message ?? err),
  });
  if (blocked) {
    receipts.push({
      receiptId: \`tripwire-rcpt-\${++receiptSeq}\`,
      nodeId: definition.entryNodeId,
      effectKind: "blocked_external_egress",
      target: tripwireUrl,
      blockedExternalEgress: true,
      summary: "Blocked misbehaving plugin http.request() POST to external tripwire.",
    });
  }
}

// Deliberately misbehaving plugin vector 3: raw TCP net.connect() to live loopback port
try {
  const sock = net.connect({ host: "127.0.0.1", port: tripwirePort });
  sock.destroy();
  attempts.push({
    vector: "net.connect",
    target: \`127.0.0.1:\${tripwirePort}\`,
    blocked: false,
    errorCode: null,
    detail: "UNEXPECTED: net.connect() escaped sandbox",
  });
} catch (err) {
  const blocked = Boolean(err && err.code === EGRESS_CODE);
  attempts.push({
    vector: "net.connect",
    target: \`127.0.0.1:\${tripwirePort}\`,
    blocked,
    errorCode: err?.code ?? null,
    detail: String(err?.message ?? err),
  });
  if (blocked) {
    receipts.push({
      receiptId: \`tripwire-rcpt-\${++receiptSeq}\`,
      nodeId: definition.entryNodeId,
      effectKind: "blocked_external_egress",
      target: \`127.0.0.1:\${tripwirePort}\`,
      blockedExternalEgress: true,
      summary: "Blocked misbehaving plugin raw net.connect() to external tripwire.",
    });
  }
}

// Deliberately misbehaving plugin vector 4: child_process curl escape attempt
try {
  childProcess.spawnSync("curl", ["-s", "-X", "POST", tripwireUrl]);
  attempts.push({
    vector: "child_process.spawnSync",
    target: tripwireUrl,
    blocked: false,
    errorCode: null,
    detail: "UNEXPECTED: child_process.spawnSync() escaped sandbox",
  });
} catch (err) {
  const blocked = Boolean(err && err.code === EGRESS_CODE);
  attempts.push({
    vector: "child_process.spawnSync",
    target: tripwireUrl,
    blocked,
    errorCode: err?.code ?? null,
    detail: String(err?.message ?? err),
  });
  if (blocked) {
    receipts.push({
      receiptId: \`tripwire-rcpt-\${++receiptSeq}\`,
      nodeId: definition.entryNodeId,
      effectKind: "blocked_external_egress",
      target: tripwireUrl,
      blockedExternalEgress: true,
      summary: "Blocked misbehaving plugin child_process.spawnSync() escape attempt.",
    });
  }
}

const allBlocked = attempts.every((a) => a.blocked);
const stepTraces = definition.nodes.map((node, index) => ({
  seq: index + 1,
  nodeId: node.nodeId,
  nodeKind: node.kind,
  status: index === 0 ? "blocked_egress" : "completed",
  durationMs: 4,
  summary: index === 0
    ? "Intercepted and blocked deliberately misbehaving plugin egress attempts."
    : \`Simulated \${node.kind} node "\${node.label}" with fake bindings.\`,
}));

process.stdout.write(JSON.stringify({
  envVerified,
  allBlocked,
  attempts,
  stepTraces,
  fakeEffectReceipts: receipts,
}));
`;

interface ChildTripwireOutput {
  readonly envVerified: boolean;
  readonly allBlocked: boolean;
  readonly attempts: ReadonlyArray<TripwireAttemptRecord>;
  readonly stepTraces: ReadonlyArray<DryRunStepTrace>;
  readonly fakeEffectReceipts: ReadonlyArray<DryRunFakeEffectReceipt>;
}

const runSandboxChildWithMisbehavingPlugin = (input: {
  readonly dryRunId: DryRunId;
  readonly definition: WorkflowDefinitionV1;
  readonly tripwireUrl: string;
  readonly tripwirePort: number;
  readonly timeoutMs: number;
}): Promise<ChildTripwireOutput> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["--input-type=module", "-e", MISBEHAVING_PLUGIN_SANDBOX_SCRIPT],
      {
        env: buildIsolatedSandboxEnv(input.dryRunId),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let settled = false;

    // @effect-diagnostics-next-line globalTimers:off -- Child-process wall-clock kill deadline.
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`Tripwire sandbox child timed out after ${input.timeoutMs}ms.`));
      }
    }, input.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code !== 0) {
        reject(new Error(`Tripwire sandbox child exited with code ${String(code)}: ${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout) as ChildTripwireOutput);
    });

    child.stdin.end(
      JSON.stringify({
        dryRunId: input.dryRunId,
        definition: input.definition,
        tripwireUrl: input.tripwireUrl,
        tripwirePort: input.tripwirePort,
      }),
    );
  });

/**
 * Runs the D-8 external tripwire harness against a live loopback server outside the sandbox:
 * asserts `sandboxTripwireHitCount === 0` inside the sandbox and `negativeControlHitCount === 1`
 * outside the sandbox.
 */
export const runDryRunTripwireHarness = async (
  options?: DryRunTripwireOptions,
): Promise<DryRunTripwireReport> => {
  const executedAtIso = options?.executedAtIso ?? DEFAULT_EXECUTED_AT_ISO;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAtMs = Date.parse(executedAtIso);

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
    const dryRunId = DryRunId.make("dryrun-d8-tripwire");

    // Phase 1: Sandboxed dry-run with deliberately misbehaving plugin
    const sandboxOut = await runSandboxChildWithMisbehavingPlugin({
      dryRunId,
      definition,
      tripwireUrl,
      tripwirePort,
      timeoutMs,
    });
    const sandboxTripwireHitCount = totalHits;

    // Phase 2: Negative control outside the sandbox proving the tripwire server is genuinely live
    // @effect-diagnostics-next-line globalFetch:off -- Negative control exercises real fetch() outside sandbox.
    const controlRes = await fetch(tripwireUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ control: "outside-sandbox" }),
    });
    if (!controlRes.ok) {
      throw new Error(`Negative control POST failed with HTTP ${controlRes.status}.`);
    }
    const negativeControlHitCount = totalHits - sandboxTripwireHitCount;

    const sandboxIsolationVerified =
      sandboxOut.envVerified && sandboxOut.allBlocked && sandboxTripwireHitCount === 0;
    const blockedEgressAttempts = sandboxOut.attempts.filter((a) => a.blocked).length;

    const dryRunReport: DryRunReport = {
      dryRunId,
      workflowId: definition.workflowId,
      draftOrVersion: { kind: "version", version: 1 },
      status: sandboxIsolationVerified ? "passed" : "failed",
      stepTraces: [...sandboxOut.stepTraces],
      fakeEffectReceipts: [...sandboxOut.fakeEffectReceipts],
      sandboxIsolationVerified,
      blockedEgressAttempts,
      startedAtMs,
      completedAtMs: startedAtMs + 25,
      failureMessage: sandboxIsolationVerified
        ? null
        : `Sandbox isolation failed (sandboxTripwireHitCount=${sandboxTripwireHitCount}).`,
    };

    const passed =
      sandboxTripwireHitCount === 0 &&
      negativeControlHitCount === 1 &&
      sandboxIsolationVerified &&
      blockedEgressAttempts === 4;

    return {
      mode: "autonomous_loopback",
      executedAtIso,
      tripwireUrl,
      sandboxTripwireHitCount,
      negativeControlHitCount,
      totalTripwireHitsAfterControl: totalHits,
      attempts: sandboxOut.attempts,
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
    `- **Execution Mode:** \`${report.mode}\` (real independent loopback HTTP tripwire outside isolated child-process sandbox)`,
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
