// @effect-diagnostics-next-line nodeBuiltinImport:off -- Spawns isolated child-process sandbox for D-8 egress-blocked dry runs.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deterministic UUID generation for dry-run identifiers.
import * as NodeCrypto from "node:crypto";

import {
  DryRunId,
  type DryRunFakeEffectReceipt,
  type DryRunReport,
  type DryRunStepTrace,
  FactoryAuthoringError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { DryRunSandboxPort, type ExecuteDryRunInput } from "../../d/ports/DryRunSandboxPort.ts";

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

/**
 * Self-contained ESM script executed inside the isolated child process.
 * Installs runtime egress guards over `fetch`, `http`, `https`, `net`, `tls`, `dgram`, and
 * `child_process` BEFORE simulating the declarative workflow and any egress probes.
 */
const SANDBOX_CHILD_SCRIPT = `
import { createRequire, syncBuiltinESMExports } from "node:module";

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
const { dryRunId, definition, sampleInput, simulatedEgressTargets } = payload;

const inputContext =
  sampleInput !== null && typeof sampleInput === "object" && !Array.isArray(sampleInput)
    ? sampleInput
    : {};
const sampleInputKeys = Object.keys(inputContext).sort();

const resolvePathValue = (obj, dotPath) => {
  const parts = dotPath.split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
};

const parseAtom = (raw, ctx) => {
  const t = raw.trim();
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null") return null;
  if (/^-?\\d+(?:\\.\\d+)?$/.test(t)) return Number(t);
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return resolvePathValue(ctx, t);
};

const evalConditionExpr = (expr, ctx) => {
  if (typeof expr !== "string" || expr.trim().length === 0) return false;
  const ops = ["===", "!==", "==", "!=", ">=", "<=", ">", "<"];
  return expr.split("||").some((orPart) =>
    orPart.split("&&").every((andPart) => {
      let clause = andPart.trim();
      let negate = false;
      while (clause.startsWith("!") && !clause.startsWith("!=")) {
        negate = !negate;
        clause = clause.slice(1).trim();
      }
      let result = false;
      let matchedOp = null;
      let opIdx = -1;
      for (const op of ops) {
        const idx = clause.indexOf(op);
        if (idx !== -1) {
          matchedOp = op;
          opIdx = idx;
          break;
        }
      }
      if (matchedOp !== null) {
        const left = parseAtom(clause.slice(0, opIdx), ctx);
        const right = parseAtom(clause.slice(opIdx + matchedOp.length), ctx);
        switch (matchedOp) {
          case "===": result = left === right; break;
          case "!==": result = left !== right; break;
          case "==": result = left == right; break;
          case "!=": result = left != right; break;
          case ">=": result = Number(left) >= Number(right); break;
          case "<=": result = Number(left) <= Number(right); break;
          case ">": result = Number(left) > Number(right); break;
          case "<": result = Number(left) < Number(right); break;
        }
      } else {
        result = Boolean(parseAtom(clause, ctx));
      }
      return negate ? !result : result;
    }),
  );
};

// Verify synthetic environment isolation
const envVerified =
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
const outgoing = new Map();
const outgoingEdges = new Map();
for (const edge of definition.edges) {
  const list = outgoing.get(edge.fromNodeId) ?? [];
  list.push(edge.toNodeId);
  outgoing.set(edge.fromNodeId, list);
  const edgeList = outgoingEdges.get(edge.fromNodeId) ?? [];
  edgeList.push(edge);
  outgoingEdges.set(edge.fromNodeId, edgeList);
}

const stepTraces = [];
const fakeEffectReceipts = [];
let receiptSeq = 0;

if (!nodesById.has(definition.entryNodeId)) {
  process.stdout.write(JSON.stringify({
    ok: false,
    error: \`Entry node \${definition.entryNodeId} missing in dry run.\`,
  }));
  process.exit(0);
}

const visited = new Set();
const queue = [definition.entryNodeId];

while (queue.length > 0) {
  const nodeId = queue.shift();
  if (visited.has(nodeId)) continue;
  visited.add(nodeId);
  const node = nodesById.get(nodeId);
  if (!node) continue;

  let nextTargets = outgoing.get(nodeId) ?? [];
  let branchDetail = "";
  if (node.kind === "branch") {
    const condMatched = evalConditionExpr(node.conditionExpr, inputContext);
    const edges = outgoingEdges.get(nodeId) ?? [];
    const matchedEdges = edges.filter((e) =>
      typeof e.conditionLabel === "string" && e.conditionLabel.trim().length > 0
        ? evalConditionExpr(e.conditionLabel, inputContext)
        : condMatched,
    );
    if (matchedEdges.length > 0) {
      nextTargets = matchedEdges.map((e) => e.toNodeId);
      branchDetail = \` (condition=\${String(condMatched)}, route=\${nextTargets.join(",")})\`;
    } else if (node.defaultEdgeTarget) {
      nextTargets = [node.defaultEdgeTarget];
      branchDetail = \` (condition=\${String(condMatched)}, defaultEdgeTarget=\${node.defaultEdgeTarget})\`;
    } else {
      nextTargets = [];
      branchDetail = \` (condition=\${String(condMatched)}, no matching route)\`;
    }
  }

  const inputSuffix =
    sampleInputKeys.length > 0 ? \` [sampleInputKeys=\${sampleInputKeys.join(",")}]\` : "";

  const trace = {
    seq: stepTraces.length + 1,
    nodeId: node.nodeId,
    nodeKind: node.kind,
    status: "completed",
    durationMs: 4,
    summary: \`Isolated sandbox dry-run of \${node.kind} node "\${node.label}" with synthetic fake bindings\${branchDetail}\${inputSuffix}.\`,
    ...(node.budget ? { budgetUsed: { turns: 1, durationMs: 4, costUsd: 0 } } : {}),
  };
  stepTraces.push(trace);

  if (node.kind === "trusted_action") {
    fakeEffectReceipts.push({
      receiptId: \`fake-rcpt-\${dryRunId}-\${++receiptSeq}\`,
      nodeId: node.nodeId,
      effectKind: "fake_trusted_action",
      target: \`\${node.trustedAction.actionId}@\${node.trustedAction.version}\`,
      blockedExternalEgress: false,
      summary: \`Intercepted trusted_action \${node.trustedAction.actionId} with fake credential \${process.env.FACTORY_FAKE_SIGNING_KEY}.\`,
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

  for (const next of nextTargets) {
    if (!visited.has(next)) {
      queue.push(next);
    }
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
  status: sandboxIsolationVerified ? "passed" : "failed",
  stepTraces,
  fakeEffectReceipts,
  sandboxIsolationVerified,
  blockedEgressAttempts,
  failureMessage: sandboxIsolationVerified ? null : "Sandbox egress isolation check failed.",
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
    const env = buildSyntheticSandboxEnv(input.dryRunId);
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["--input-type=module", "-e", SANDBOX_CHILD_SCRIPT],
      {
        env,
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
        reject(new Error(`Dry-run sandbox timed out after ${input.timeoutMs}ms.`));
      }
    }, input.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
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
        reject(new Error(`Dry-run sandbox child exited with code ${String(code)}: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as SandboxChildOutput);
      } catch (parseErr) {
        reject(
          new Error(
            `Dry-run sandbox produced invalid JSON (${String(parseErr)}): stdout=${stdout.slice(0, 300)} stderr=${stderr.slice(0, 300)}`,
          ),
        );
      }
    });

    // R2-S3-20: Guard stdin against unhandled EPIPE if the child exits early before reading stdin.
    child.stdin.on("error", () => {});
    child.stdin.end(
      JSON.stringify({
        dryRunId: input.dryRunId,
        definition: input.executeInput.definition,
        sampleInput: input.executeInput.sampleInput,
        simulatedEgressTargets: input.executeInput.options?.simulatedEgressTargets ?? [],
      }),
    );
  });

const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const storeError = (message: string, cause: unknown): FactoryAuthoringError =>
  new FactoryAuthoringError({
    reason: "store",
    message: `${message}: ${String(cause)}`,
  });

/**
 * Live `D-8` sandboxed dry-run executor implementing `DryRunSandboxPort`.
 * Executes workflow graphs inside an isolated child process with synthetic fake credentials,
 * fake plugin/dispatcher bindings, sinkhole proxy env, and strict runtime egress blocking.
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
      const reportJson = encodeJsonUnknown(report);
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

  return DryRunSandboxPort.of({ executeDryRun });
});

/** Live `DryRunSandboxPort` layer for Wave 2 `DRuntime.ts` wiring. */
export const layer = Layer.effect(DryRunSandboxPort, makeDryRunSandbox);
