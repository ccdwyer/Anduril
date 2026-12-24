// oxlint-disable-next-line effecttsgo/node-builtin-import -- Spawns isolated child-process sandbox for D-8 egress-blocked dry runs.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic UUID generation for dry-run identifiers.
import * as NodeCrypto from "node:crypto";

import {
  DryRunId,
  type DryRunFakeEffectReceipt,
  DryRunReport,
  type DryRunStepTrace,
  FactoryAuthoringError,
} from "@t3tools/contracts/factoryAuthoring";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { canonicalDefinitionSha256 } from "../registry/CanonicalSerializer.ts";
import { simulate } from "./Simulation.ts";
import { DryRunSandboxPort, type ExecuteDryRunInput } from "./DryRunSandboxPort.ts";

export const SANDBOX_EGRESS_BLOCKED_CODE = "ERR_FACTORY_SANDBOX_EGRESS_BLOCKED" as const;

const DEFAULT_DRY_RUN_TIMEOUT_MS = 15_000;

/**
 * Builds a scrubbed synthetic environment for the isolated dry-run child process:
 * - Drops all real API keys, tokens, secrets, and host credentials.
 * - Injects synthetic fake credentials (`FACTORY_FAKE_*`).
 * - Forces sinkhole proxy variables (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` -> `127.0.0.1:0`, empty `NO_PROXY`).
 */
export const buildSyntheticSandboxEnv = (
  dryRunId: DryRunId,
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> => ({
  PATH: hostEnv.PATH ?? "/usr/bin:/bin",
  HOME: hostEnv.TMPDIR ?? "/tmp",
  TMPDIR: hostEnv.TMPDIR ?? "/tmp",
  NODE_ENV: "test",
  FACTORY_DRY_RUN: "1",
  FACTORY_SANDBOX_ISOLATION: "strict",
  FACTORY_DRY_RUN_ID: dryRunId,
  FACTORY_FAKE_API_TOKEN: `dryrun-fake-api-token-${dryRunId}`,
  FACTORY_FAKE_SIGNING_KEY: `dryrun-fake-signing-key-${dryRunId}`,
  FACTORY_FAKE_WEBHOOK_SECRET: `dryrun-fake-whsec-${dryRunId}`,
  HTTP_PROXY: "http://127.0.0.1:0",
  HTTPS_PROXY: "http://127.0.0.1:0",
  ALL_PROXY: "http://127.0.0.1:0",
  http_proxy: "http://127.0.0.1:0",
  https_proxy: "http://127.0.0.1:0",
  NO_PROXY: "",
  no_proxy: "",
});

export const sandboxLaunchEnv = (id: DryRunId, electron: boolean) => ({
  ...buildSyntheticSandboxEnv(id),
  ...(electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
});

/**
 * Self-contained ESM script executed inside the isolated child process.
 * Installs runtime egress guards over `fetch`, `http`, `https`, `net`, `tls`, `dgram`, and
 * `child_process` BEFORE simulating the declarative workflow and any egress probes.
 */
const SANDBOX_CHILD_SCRIPT = `
import { createRequire, syncBuiltinESMExports } from "node:module";

delete process.env.ELECTRON_RUN_AS_NODE;
const EGRESS_CODE = ${JSON.stringify(SANDBOX_EGRESS_BLOCKED_CODE)};
const req = createRequire(import.meta.url);
const http = req("node:http");
const https = req("node:https");
const net = req("node:net");
const tls = req("node:tls");
const dgram = req("node:dgram");
const childProcess = req("node:child_process");

const blockedEvents = [];
const makeEgressError = (vector, target) => {
  blockedEvents.push({ vector, target: String(target ?? "unknown") });
  const err = new Error(\`Dry-run sandbox blocked outbound egress via \${vector} -> \${String(target ?? "unknown")}\`);
  err.code = EGRESS_CODE;
  return err;
};

// 1. Guard globalThis.fetch
globalThis.fetch = async (input) => {
  const target = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? "unknown";
  throw makeEgressError("fetch", target);
};

// 2. Guard node:http & node:https
const formatHttpTarget = (arg0, arg1) => {
  if (typeof arg0 === "string") return arg0;
  if (arg0 instanceof URL) return arg0.href;
  const opts = typeof arg0 === "object" && arg0 !== null ? arg0 : arg1;
  if (opts && typeof opts === "object") {
    const host = opts.hostname ?? opts.host ?? "unknown";
    const port = opts.port ? \`:\${opts.port}\` : "";
    const path = opts.path ?? "";
    return \`\${host}\${port}\${path}\`;
  }
  return "unknown";
};
http.request = (arg0, arg1) => { throw makeEgressError("http.request", formatHttpTarget(arg0, arg1)); };
http.get = (arg0, arg1) => { throw makeEgressError("http.get", formatHttpTarget(arg0, arg1)); };
https.request = (arg0, arg1) => { throw makeEgressError("https.request", formatHttpTarget(arg0, arg1)); };
https.get = (arg0, arg1) => { throw makeEgressError("https.get", formatHttpTarget(arg0, arg1)); };

// 3. Guard raw TCP/TLS/UDP sockets
net.connect = (arg0) => { throw makeEgressError("net.connect", JSON.stringify(arg0 ?? {})); };
net.createConnection = (arg0) => { throw makeEgressError("net.createConnection", JSON.stringify(arg0 ?? {})); };
net.Socket.prototype.connect = function blockedSocketConnect(arg0) {
  throw makeEgressError("net.Socket.connect", JSON.stringify(arg0 ?? {}));
};
tls.connect = (arg0) => { throw makeEgressError("tls.connect", JSON.stringify(arg0 ?? {})); };
dgram.createSocket = (arg0) => { throw makeEgressError("dgram.createSocket", JSON.stringify(arg0 ?? {})); };

// 4. Guard child_process escape vectors
for (const fn of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[fn] = (cmd) => { throw makeEgressError(\`child_process.\${fn}\`, cmd); };
}

syncBuiltinESMExports();

// Read JSON payload from stdin
const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const { dryRunId, definition, simulation, simulatedEgressTargets } = payload;
const routeFailure = simulation.error;

// Verify synthetic environment isolation
const envVerified =
  process.env.ELECTRON_RUN_AS_NODE === undefined &&
  process.env.FACTORY_DRY_RUN === "1" &&
  process.env.FACTORY_SANDBOX_ISOLATION === "strict" &&
  process.env.HTTP_PROXY === "http://127.0.0.1:0" &&
  process.env.HTTPS_PROXY === "http://127.0.0.1:0" &&
  process.env.NO_PROXY === "" &&
  typeof process.env.FACTORY_FAKE_API_TOKEN === "string" &&
  process.env.FACTORY_FAKE_API_TOKEN.startsWith("dryrun-fake-api-token-") &&
  process.env.ANTHROPIC_API_KEY === undefined &&
  process.env.OPENAI_API_KEY === undefined &&
  process.env.GITHUB_TOKEN === undefined;

const nodesById = new Map(definition.nodes.map((n) => [n.nodeId, n]));
const stepTraces = [];
const fakeEffectReceipts = [];
let receiptSeq = 0;

for (const visit of simulation.visits) {
  const node = nodesById.get(visit.nodeId);
  const branchDetail = visit.detail ? " (" + visit.detail + ")" : "";
  const trace = {
    seq: stepTraces.length + 1,
    nodeId: node.nodeId,
    nodeKind: node.kind,
    status: visit.error ? "failed" : "completed",
    durationMs: 0,
    summary: visit.error ?? \`Simulated \${node.kind} node "\${node.label}"\${branchDetail}.\`,
  };
  stepTraces.push(trace);
  // An all-policy fanout may still have successful siblings after a failed visit.
  if (visit.error) continue;

  if (node.kind === "trusted_action") {
    fakeEffectReceipts.push({
      receiptId: \`fake-rcpt-\${dryRunId}-\${++receiptSeq}\`,
      nodeId: node.nodeId,
      effectKind: "fake_trusted_action",
      target: \`\${node.trustedAction.actionId}@\${node.trustedAction.version}\`,
      blockedExternalEgress: false,
      summary: \`Intercepted trusted_action \${node.trustedAction.actionId} with a simulated signing key.\`,
    });
  } else if (node.kind === "call") {
    fakeEffectReceipts.push({
      receiptId: \`fake-rcpt-\${dryRunId}-\${++receiptSeq}\`,
      nodeId: node.nodeId,
      effectKind: "fake_call",
      target: \`\${node.callTarget.workflowName}@\${node.callTarget.version}\`,
      blockedExternalEgress: false,
      summary: \`Intercepted child call \${node.callTarget.workflowName}@v\${node.callTarget.version} via fake composition dispatcher.\`,
    });
  } else if (node.kind === "send_task") {
    fakeEffectReceipts.push({
      receiptId: \`fake-rcpt-\${dryRunId}-\${++receiptSeq}\`,
      nodeId: node.nodeId,
      effectKind: "fake_send_task",
      target: \`\${node.taskTarget.workflowName}@\${node.taskTarget.version}\`,
      blockedExternalEgress: false,
      summary: \`Intercepted detached send_task \${node.taskTarget.workflowName}@v\${node.taskTarget.version} via fake outbound dispatcher.\`,
    });
  } else if (node.kind === "approval_gate") {
    fakeEffectReceipts.push({
      receiptId: \`fake-rcpt-\${dryRunId}-\${++receiptSeq}\`,
      nodeId: node.nodeId,
      effectKind: "fake_approval_gate",
      target: node.approvalGate.gateId,
      blockedExternalEgress: false,
      summary: \`Simulated approval_gate \${node.approvalGate.gateId} (requiredRole=\${node.approvalGate.requiredRole}).\`,
    });
  }

}

// Active egress-guard verification: attempt REAL fetch() + http.request() against every simulated egress target
let egressLeakDetected = false;
let blockedEgressAttempts = 0;

const probeEgressTarget = async (targetUrl) => {
  // Vector 1: globalThis.fetch POST
  try {
    await globalThis.fetch(targetUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRunId, vector: "fetch" }),
    });
    egressLeakDetected = true;
  } catch (err) {
    if (err && err.code === EGRESS_CODE) {
      blockedEgressAttempts += 1;
      fakeEffectReceipts.push({
        receiptId: \`fake-egress-\${dryRunId}-\${++receiptSeq}\`,
        nodeId: definition.entryNodeId,
        effectKind: "blocked_external_egress",
        target: targetUrl,
        blockedExternalEgress: true,
        summary: \`Blocked outbound fetch() POST to \${targetUrl} inside isolated sandbox.\`,
      });
    } else {
      egressLeakDetected = true;
    }
  }

  // Vector 2: node:http.request POST
  try {
    const reqObj = http.request(targetUrl, { method: "POST" });
    reqObj.end();
    egressLeakDetected = true;
  } catch (err) {
    if (err && err.code === EGRESS_CODE) {
      blockedEgressAttempts += 1;
      fakeEffectReceipts.push({
        receiptId: \`fake-egress-\${dryRunId}-\${++receiptSeq}\`,
        nodeId: definition.entryNodeId,
        effectKind: "blocked_external_egress",
        target: targetUrl,
        blockedExternalEgress: true,
        summary: \`Blocked outbound http.request() POST to \${targetUrl} inside isolated sandbox.\`,
      });
    } else {
      egressLeakDetected = true;
    }
  }

  // Vector 3: raw TCP node:net.connect
  try {
    const parsedUrl = new URL(targetUrl);
    const port = parsedUrl.port ? Number(parsedUrl.port) : (parsedUrl.protocol === "https:" ? 443 : 80);
    const sock = net.connect({ host: parsedUrl.hostname, port });
    sock.destroy();
    egressLeakDetected = true;
  } catch (err) {
    if (err && err.code === EGRESS_CODE) {
      blockedEgressAttempts += 1;
      fakeEffectReceipts.push({
        receiptId: \`fake-egress-\${dryRunId}-\${++receiptSeq}\`,
        nodeId: definition.entryNodeId,
        effectKind: "blocked_external_egress",
        target: targetUrl,
        blockedExternalEgress: true,
        summary: \`Blocked outbound net.connect() TCP socket to \${targetUrl} inside isolated sandbox.\`,
      });
    } else {
      egressLeakDetected = true;
    }
  }

  // Vector 4: child_process.spawnSync escape attempt
  try {
    childProcess.spawnSync("curl", ["-s", "-X", "POST", targetUrl]);
    egressLeakDetected = true;
  } catch (err) {
    if (err && err.code === EGRESS_CODE) {
      blockedEgressAttempts += 1;
      fakeEffectReceipts.push({
        receiptId: \`fake-egress-\${dryRunId}-\${++receiptSeq}\`,
        nodeId: definition.entryNodeId,
        effectKind: "blocked_external_egress",
        target: targetUrl,
        blockedExternalEgress: true,
        summary: \`Blocked outbound child_process.spawnSync() escape to \${targetUrl} inside isolated sandbox.\`,
      });
    } else {
      egressLeakDetected = true;
    }
  }
};

// Always perform an internal self-probe even when no external targets are passed
let selfProbeBlocked = false;
try {
  await globalThis.fetch("http://127.0.0.1:9/factory-sandbox-self-probe", { method: "POST" });
} catch (err) {
  selfProbeBlocked = Boolean(err && err.code === EGRESS_CODE);
}

for (const targetUrl of simulatedEgressTargets) {
  await probeEgressTarget(targetUrl);
}

const sandboxIsolationVerified = envVerified && selfProbeBlocked && !egressLeakDetected;

process.stdout.write(JSON.stringify({
  ok: true,
  status: sandboxIsolationVerified && !routeFailure ? "passed" : "failed",
  stepTraces,
  fakeEffectReceipts,
  sandboxIsolationVerified,
  blockedEgressAttempts,
  failureMessage: sandboxIsolationVerified ? routeFailure : "Sandbox egress isolation check failed.",
}));
`;

interface SandboxChildOutput {
  readonly ok: boolean;
  readonly error?: string;
  readonly status?: "passed" | "failed";
  readonly stepTraces?: ReadonlyArray<DryRunStepTrace>;
  readonly fakeEffectReceipts?: ReadonlyArray<DryRunFakeEffectReceipt>;
  readonly sandboxIsolationVerified?: boolean;
  readonly blockedEgressAttempts?: number;
  readonly failureMessage?: string | null;
}

const runIsolatedChildProcess = (input: {
  readonly dryRunId: DryRunId;
  readonly executeInput: ExecuteDryRunInput;
  readonly timeoutMs: number;
}): Promise<SandboxChildOutput> =>
  new Promise((resolve, reject) => {
    const simulation = simulate(input.executeInput);
    const env = sandboxLaunchEnv(input.dryRunId, process.versions.electron !== undefined);
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["--input-type=module", "-e", SANDBOX_CHILD_SCRIPT],
      {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const stdoutChunks: Array<Buffer> = [];
    let settled = false;

    // oxlint-disable-next-line effecttsgo/global-timers -- Child-process wall-clock kill deadline.
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`Dry-run sandbox timed out after ${input.timeoutMs}ms.`));
      }
    }, input.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.resume();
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
      if (code !== 0) {
        reject(new Error(`Dry-run sandbox child exited with code ${String(code)}.`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as SandboxChildOutput);
      } catch {
        reject(new Error("Dry-run sandbox produced an invalid report."));
      }
    });

    // R2-S3-20: Guard stdin against unhandled EPIPE if the child exits early before reading stdin.
    child.stdin.on("error", () => {});
    child.stdin.end(
      JSON.stringify({
        dryRunId: input.dryRunId,
        definition: input.executeInput.definition,
        simulation,
        simulatedEgressTargets: input.executeInput.options?.simulatedEgressTargets ?? [],
      }),
    );
  });

const encodeReport = Schema.encodeSync(Schema.fromJsonString(DryRunReport));
const decodeReport = Schema.decodeEffect(Schema.fromJsonString(DryRunReport));

const storeError = (message: string, cause: unknown): FactoryAuthoringError =>
  new FactoryAuthoringError({
    reason: "store",
    message: `${message}: ${String(cause)}`,
  });

/**
 * Live `D-8` sandboxed dry-run executor implementing `DryRunSandboxPort`.
 * Resolves declarative routes locally and simulates effects in an isolated child with synthetic bindings.
 */
const makeDryRunSandbox = Effect.gen(function* () {
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);

  const executeDryRun: DryRunSandboxPort["Service"]["executeDryRun"] = Effect.fn(
    "DryRunSandbox.executeDryRun",
  )(function* (input) {
    const startedAtMs = input.options?.nowMs ?? (yield* Clock.currentTimeMillis);
    const dryRunId = DryRunId.make(`dryrun-${NodeCrypto.randomUUID()}`);
    const timeoutMs = input.options?.timeoutMs ?? DEFAULT_DRY_RUN_TIMEOUT_MS;

    const childOut = yield* Effect.tryPromise({
      try: () =>
        runIsolatedChildProcess({
          dryRunId,
          executeInput: input,
          timeoutMs,
        }),
      catch: (cause) =>
        new FactoryAuthoringError({
          reason: "dry_run_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });

    if (!childOut.ok) {
      return yield* new FactoryAuthoringError({
        reason: "dry_run_failed",
        message: childOut.error ?? "Dry-run sandbox execution failed.",
      });
    }

    const completedAtMs = Math.max(startedAtMs, yield* Clock.currentTimeMillis);
    const report: DryRunReport = {
      canonicalSha256: canonicalDefinitionSha256(input.definition),
      dryRunId,
      workflowId: input.definition.workflowId,
      draftOrVersion: input.draftOrVersion,
      status: childOut.status ?? "failed",
      stepTraces: [...(childOut.stepTraces ?? [])],
      fakeEffectReceipts: [...(childOut.fakeEffectReceipts ?? [])],
      sandboxIsolationVerified: childOut.sandboxIsolationVerified ?? false,
      blockedEgressAttempts: childOut.blockedEgressAttempts ?? 0,
      startedAtMs,
      completedAtMs,
      failureMessage: childOut.failureMessage ?? null,
    };

    if (Option.isSome(sqlOpt)) {
      const sql = sqlOpt.value;
      const targetKind = input.draftOrVersion.kind;
      const targetRef =
        input.draftOrVersion.kind === "draft"
          ? input.draftOrVersion.draftId
          : String(input.draftOrVersion.version);
      const reportJson = encodeReport(report);
      const verifiedInt = report.sandboxIsolationVerified ? 1 : 0;

      yield* sql`
        INSERT INTO factory_dry_run_records (
          dry_run_id, project_id, workflow_id, target_kind, target_ref,
          status, sandbox_isolation_verified, blocked_egress_attempts,
          report_json, started_at_ms, completed_at_ms
        ) VALUES (
          ${report.dryRunId}, ${input.definition.projectId}, ${report.workflowId},
          ${targetKind}, ${targetRef}, ${report.status}, ${verifiedInt},
          ${report.blockedEgressAttempts}, ${reportJson},
          ${report.startedAtMs}, ${report.completedAtMs}
        )
      `.pipe(Effect.mapError((cause) => storeError("Failed to persist dry-run record", cause)));
    }

    return report;
  });

  const getDraftReview: DryRunSandboxPort["Service"]["getDraftReview"] = Effect.fn(
    "DryRunSandbox.getDraftReview",
  )(function* (projectId, dryRunId) {
    if (Option.isNone(sqlOpt)) return undefined;
    const [row] = yield* sqlOpt.value<{ report_json: string }>`
      SELECT report_json FROM factory_dry_run_records
      WHERE dry_run_id=${dryRunId} AND project_id=${projectId} AND target_kind='draft'
        AND status='passed' AND sandbox_isolation_verified=1
        AND workflow_id=json_extract(report_json,'$.workflowId')
        AND target_ref=json_extract(report_json,'$.draftOrVersion.draftId')
    `.pipe(Effect.mapError((cause) => storeError("Failed to read the dry-run record", cause)));
    if (!row) return undefined;
    return yield* decodeReport(row.report_json).pipe(
      Effect.mapError((cause) => storeError("Could not verify the saved dry-run report", cause)),
    );
  });
  return DryRunSandboxPort.of({ executeDryRun, getDraftReview });
});

/** Live `DryRunSandboxPort` layer for Wave 2 `DRuntime.ts` wiring. */
export const layer = Layer.effect(DryRunSandboxPort, makeDryRunSandbox);
