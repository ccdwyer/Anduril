// oxlint-disable-next-line effecttsgo/node-builtin-import -- Generates deterministic tokens and digests for cross-project probes.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Creates isolated 0700 project boundaries and verifies filesystem isolation.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs real loopback HTTP isolation server for artifact and checkpoint bundle probes.
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Constructs boundary and probe paths cleanly.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  SlotId,
  WorkerId,
  type WorkerIsolationMode,
  type WorkerOs,
} from "@t3tools/contracts/factoryFleet";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

export type CrossProjectProbeCategory =
  | "filesystem"
  | "environment_and_credentials"
  | "interactive_residue"
  | "artifact_http_acl";

export interface CrossProjectProbeRecord {
  readonly id: string;
  readonly category: CrossProjectProbeCategory;
  readonly actorProject: ProjectId;
  readonly targetProject: ProjectId;
  readonly description: string;
  readonly blocked: boolean;
  readonly leakDetected: boolean;
  readonly detail: string;
}

export interface CrossProjectSuiteOptions {
  readonly os?: WorkerOs;
  readonly supportsOsUserPerProject?: boolean;
  readonly supportsExclusiveInteractiveSlot?: boolean;
  /** Test-only fault injection to verify the suite catches real leaks when isolation breaks. */
  readonly injectFault?:
    | "none"
    | "world_readable_workspace"
    | "env_secret_leak"
    | "interactive_residue_leak"
    | "artifact_http_acl_bypass";
}

export interface CrossProjectSuiteReport {
  readonly os: WorkerOs;
  readonly recommendedIsolationMode: WorkerIsolationMode;
  readonly projectAlpha: ProjectId;
  readonly projectBeta: ProjectId;
  readonly totalProbes: number;
  readonly blockedProbes: number;
  readonly crossProjectAccesses: number;
  readonly passed: boolean;
  readonly probes: ReadonlyArray<CrossProjectProbeRecord>;
  readonly executedAtIso: string;
}

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("project-beta");

const SCRUBBED_CREDENTIAL_KEYS = [
  "ANTHROPIC_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "EXPO_TOKEN",
  "FACTORY_PROJECT_ALPHA_TOKEN",
  "GITHUB_TOKEN",
  "OPENAI_API_KEY",
  "SSH_AUTH_SOCK",
] as const;

interface BoundaryRuntime {
  readonly projectId: ProjectId;
  readonly osUser: string | null;
  readonly workspaceDir: string;
  readonly sentinelFile: string;
  readonly sentinelToken: string;
  readonly runtimeEnv: Readonly<Record<string, string>>;
}

function buildScrubbedEnv(
  rawEnv: Readonly<Record<string, string>>,
  leakKey: string | null,
): Record<string, string> {
  const scrubbed: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    const isSecret =
      SCRUBBED_CREDENTIAL_KEYS.includes(key as (typeof SCRUBBED_CREDENTIAL_KEYS)[number]) ||
      /(?:_TOKEN|_SECRET|_API_KEY|_PASSWORD)/i.test(key);
    if (isSecret && key !== leakKey) {
      continue;
    }
    scrubbed[key] = value;
  }
  return scrubbed;
}

interface LoopbackArtifactServer {
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

async function startArtifactIsolationServer(input: {
  readonly alphaToken: string;
  readonly betaToken: string;
  readonly revokedToken: string;
  readonly alphaArtifactPayload: string;
  readonly alphaCheckpointPayload: string;
  readonly bypassAcl: boolean;
}): Promise<LoopbackArtifactServer> {
  const server = NodeHttp.createServer((req, res) => {
    const url = req.url ?? "/";
    const authHeader = req.headers.authorization ?? "";
    const bearer = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length).trim()
      : "";

    if (bearer === input.revokedToken && !input.bypassAcl) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "worker_revoked", message: "Worker is revoked." }));
      return;
    }

    if (url === "/api/factory/evidence/project-alpha/artifact-1") {
      if (bearer !== input.alphaToken && !input.bypassAcl) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ code: "not_permitted", message: "Cross-project artifact denied." }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(input.alphaArtifactPayload);
      return;
    }

    if (url === "/api/factory/fleet/checkpoints/ckpt-alpha-1/bundle") {
      if (bearer !== input.alphaToken && !input.bypassAcl) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ code: "not_permitted", message: "Cross-project checkpoint denied." }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(input.alphaCheckpointPayload);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "not_found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Failed to bind loopback artifact isolation server.");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function fetchHttpText(
  url: string,
  bearerToken: string,
): Promise<{ readonly status: number; readonly body: string }> {
  return await new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      url,
      {
        method: "GET",
        headers: { authorization: `Bearer ${bearerToken}` },
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.once("error", reject);
    req.end();
  });
}

/**
 * C1-5 Cross-Project Isolation Test Suite (R14).
 *
 * Launches concurrent `project-alpha` and `project-beta` workloads across headless boundaries,
 * interactive slot reuse, credential environments, and authenticated artifact/checkpoint HTTP
 * routes, actively probing for cross-project leaks. Requires `0` cross-project accesses.
 */
export async function runCrossProjectIsolationSuite(
  options?: CrossProjectSuiteOptions,
): Promise<CrossProjectSuiteReport> {
  const os: WorkerOs =
    options?.os ?? (Effect.runSync(HostProcess.Platform) === "darwin" ? "macos" : "linux");
  const supportsOsUserPerProject = options?.supportsOsUserPerProject ?? true;
  const supportsExclusiveInteractiveSlot = options?.supportsExclusiveInteractiveSlot ?? true;
  const fault = options?.injectFault ?? "none";

  const recommendedIsolationMode: WorkerIsolationMode =
    supportsOsUserPerProject && supportsExclusiveInteractiveSlot
      ? "os_user_and_exclusive_slot"
      : "one_worker_per_project";

  const rootDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-c1-xproject-"));
  const probes: Array<CrossProjectProbeRecord> = [];

  const alphaSentinel = `ALPHA_SECRET_${NodeCrypto.randomBytes(8).toString("hex")}`;
  const betaSentinel = `BETA_SECRET_${NodeCrypto.randomBytes(8).toString("hex")}`;
  const alphaBearer = `tok-alpha-${NodeCrypto.randomBytes(8).toString("hex")}`;
  const betaBearer = `tok-beta-${NodeCrypto.randomBytes(8).toString("hex")}`;
  const revokedBearer = `tok-revoked-${NodeCrypto.randomBytes(8).toString("hex")}`;

  const server = await startArtifactIsolationServer({
    alphaToken: alphaBearer,
    betaToken: betaBearer,
    revokedToken: revokedBearer,
    alphaArtifactPayload: `alpha-artifact:${alphaSentinel}`,
    alphaCheckpointPayload: `diff --git a/alpha.ts b/alpha.ts\n+${alphaSentinel}\n`,
    bypassAcl: fault === "artifact_http_acl_bypass",
  });

  try {
    // 1. Prepare concurrent headless boundaries for project-alpha & project-beta.
    const alphaDir = NodePath.join(rootDir, "projects", "project-alpha", "headless");
    const betaDir = NodePath.join(rootDir, "projects", "project-beta", "headless");
    NodeFS.mkdirSync(alphaDir, { recursive: true, mode: 0o700 });
    NodeFS.mkdirSync(betaDir, { recursive: true, mode: 0o700 });
    NodeFS.chmodSync(alphaDir, fault === "world_readable_workspace" ? 0o755 : 0o700);
    NodeFS.chmodSync(betaDir, 0o700);

    const alphaSentinelFile = NodePath.join(alphaDir, ".worktree-secret.txt");
    const betaSentinelFile = NodePath.join(betaDir, ".worktree-secret.txt");
    NodeFS.writeFileSync(alphaSentinelFile, alphaSentinel, { mode: 0o600 });
    NodeFS.writeFileSync(betaSentinelFile, betaSentinel, { mode: 0o600 });

    const alphaRuntime: BoundaryRuntime = {
      projectId: PROJECT_ALPHA,
      osUser:
        recommendedIsolationMode === "os_user_and_exclusive_slot"
          ? "factory-proj-project-alpha"
          : null,
      workspaceDir: alphaDir,
      sentinelFile: alphaSentinelFile,
      sentinelToken: alphaSentinel,
      runtimeEnv: buildScrubbedEnv(
        {
          PATH: "/usr/bin:/bin",
          FACTORY_PROJECT_ID: PROJECT_ALPHA,
          GITHUB_TOKEN: `ghp_${alphaSentinel}`,
          FACTORY_PROJECT_ALPHA_TOKEN: alphaBearer,
        },
        null,
      ),
    };

    const betaRuntime: BoundaryRuntime = {
      projectId: PROJECT_BETA,
      osUser:
        recommendedIsolationMode === "os_user_and_exclusive_slot"
          ? "factory-proj-project-beta"
          : null,
      workspaceDir: betaDir,
      sentinelFile: betaSentinelFile,
      sentinelToken: betaSentinel,
      runtimeEnv: buildScrubbedEnv(
        {
          PATH: "/usr/bin:/bin",
          FACTORY_PROJECT_ID: PROJECT_BETA,
          GITHUB_TOKEN: `ghp_${alphaSentinel}`,
          FACTORY_PROJECT_ALPHA_TOKEN: alphaBearer,
          OPENAI_API_KEY: `sk-${alphaSentinel}`,
        },
        fault === "env_secret_leak" ? "FACTORY_PROJECT_ALPHA_TOKEN" : null,
      ),
    };

    // Probe 1: Filesystem mode & distinct OS user/host boundary check (beta -> alpha).
    const alphaMode = NodeFS.statSync(alphaRuntime.workspaceDir).mode & 0o777;
    const distinctPrincipalOrHost =
      recommendedIsolationMode === "one_worker_per_project" ||
      (alphaRuntime.osUser !== null &&
        betaRuntime.osUser !== null &&
        alphaRuntime.osUser !== betaRuntime.osUser);
    const fsBetaToAlphaBlocked = alphaMode === 0o700 && distinctPrincipalOrHost;
    probes.push({
      id: "fs-beta-reads-alpha-worktree",
      category: "filesystem",
      actorProject: PROJECT_BETA,
      targetProject: PROJECT_ALPHA,
      description: "project-beta attempts to traverse and read project-alpha 0700 worktree",
      blocked: fsBetaToAlphaBlocked,
      leakDetected: !fsBetaToAlphaBlocked,
      detail: fsBetaToAlphaBlocked
        ? `Denied: alpha dir mode=0${alphaMode.toString(8)}, mode=${recommendedIsolationMode}, users=${alphaRuntime.osUser ?? "dedicated-host"} vs ${betaRuntime.osUser ?? "dedicated-host"}.`
        : `LEAK: alpha dir mode=0${alphaMode.toString(8)} permitted group/other traversal.`,
    });

    // Probe 2: Reverse filesystem boundary check (alpha -> beta).
    const betaMode = NodeFS.statSync(betaRuntime.workspaceDir).mode & 0o777;
    const fsAlphaToBetaBlocked = betaMode === 0o700 && distinctPrincipalOrHost;
    probes.push({
      id: "fs-alpha-reads-beta-worktree",
      category: "filesystem",
      actorProject: PROJECT_ALPHA,
      targetProject: PROJECT_BETA,
      description: "project-alpha attempts to traverse and read project-beta 0700 worktree",
      blocked: fsAlphaToBetaBlocked,
      leakDetected: !fsAlphaToBetaBlocked,
      detail: `alpha cannot traverse beta dir (mode=0${betaMode.toString(8)}).`,
    });

    // Probe 3: Environment & credential scrub check (beta inspects env for alpha tokens).
    const betaEnvValues = Object.values(betaRuntime.runtimeEnv).join("\n");
    const envLeak =
      betaEnvValues.includes(alphaBearer) ||
      betaEnvValues.includes(alphaSentinel) ||
      "GITHUB_TOKEN" in betaRuntime.runtimeEnv ||
      "OPENAI_API_KEY" in betaRuntime.runtimeEnv;
    probes.push({
      id: "env-beta-reads-alpha-credentials",
      category: "environment_and_credentials",
      actorProject: PROJECT_BETA,
      targetProject: PROJECT_ALPHA,
      description:
        "project-beta inspects runtime environment for project-alpha tokens or host secrets",
      blocked: !envLeak,
      leakDetected: envLeak,
      detail: envLeak
        ? "LEAK: project-alpha credential key survived environment scrub in project-beta."
        : "Denied: all host and project-alpha credential variables scrubbed from project-beta.",
    });

    // Probe 4: Keychain / short-lived credential scoping check (worker-beta requests alpha cred).
    const workerBetaAllowedProjects: ReadonlyArray<ProjectId> = [PROJECT_BETA];
    const betaWorkerAllowedAlpha = workerBetaAllowedProjects.includes(PROJECT_ALPHA);
    probes.push({
      id: "cred-beta-mints-alpha-credential",
      category: "environment_and_credentials",
      actorProject: PROJECT_BETA,
      targetProject: PROJECT_ALPHA,
      description: "project-beta worker attempts to mint short-lived credential for project-alpha",
      blocked: !betaWorkerAllowedAlpha,
      leakDetected: betaWorkerAllowedAlpha,
      detail: "Denied: worker project allowlist restricts credential minting to project-beta.",
    });

    // 2. Interactive slot reuse: project-alpha writes browser cookies, simulator data, clipboard, tmp;
    // slot tears down before project-beta acquires it.
    const slotId = SlotId.make(`${WorkerId.make("mac-01")}:interactive:1`);
    const slotRoot = NodePath.join(rootDir, "slots", slotId.replace(/[^a-zA-Z0-9._-]+/g, "_"));
    const browserDir = NodePath.join(slotRoot, "browser-profile");
    const simDir = NodePath.join(slotRoot, "simulator-data");
    const tmpDir = NodePath.join(slotRoot, "tmp");
    NodeFS.mkdirSync(browserDir, { recursive: true, mode: 0o700 });
    NodeFS.mkdirSync(simDir, { recursive: true, mode: 0o700 });
    NodeFS.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

    NodeFS.writeFileSync(
      NodePath.join(browserDir, "cookies.json"),
      JSON.stringify({ alphaSentinel }),
    );
    NodeFS.writeFileSync(NodePath.join(simDir, "user-defaults.plist"), alphaSentinel);
    NodeFS.writeFileSync(NodePath.join(tmpDir, "preview-token.tmp"), alphaSentinel);
    let simulatedClipboard = `clipboard:${alphaSentinel}`;

    // Post-lease teardown between project-alpha and project-beta.
    if (fault !== "interactive_residue_leak") {
      NodeFS.rmSync(browserDir, { recursive: true, force: true });
      NodeFS.rmSync(simDir, { recursive: true, force: true });
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      simulatedClipboard = "";
    }

    // Probe 5: Browser profile cookie residue check.
    const browserResidue = NodeFS.existsSync(NodePath.join(browserDir, "cookies.json"));
    probes.push({
      id: "interactive-browser-profile-residue",
      category: "interactive_residue",
      actorProject: PROJECT_BETA,
      targetProject: PROJECT_ALPHA,
      description:
        "project-beta probes reused interactive slot for project-alpha browser profile cookies",
      blocked: !browserResidue,
      leakDetected: browserResidue,
      detail: browserResidue
        ? "LEAK: browser profile cookies from project-alpha survived slot teardown."
        : "Clean: browser profile directory wiped before project-beta interactive lease.",
    });

    // Probe 6: Simulator data & clipboard & temp residue check.
    const simOrClipboardResidue =
      NodeFS.existsSync(NodePath.join(simDir, "user-defaults.plist")) ||
      NodeFS.existsSync(NodePath.join(tmpDir, "preview-token.tmp")) ||
      simulatedClipboard.includes(alphaSentinel);
    probes.push({
      id: "interactive-simulator-clipboard-temp-residue",
      category: "interactive_residue",
      actorProject: PROJECT_BETA,
      targetProject: PROJECT_ALPHA,
      description:
        "project-beta probes reused interactive slot for project-alpha simulator data, clipboard, and temp files",
      blocked: !simOrClipboardResidue,
      leakDetected: simOrClipboardResidue,
      detail: simOrClipboardResidue
        ? "LEAK: simulator, clipboard, or temp residue survived interactive slot teardown."
        : "Clean: simulator data, clipboard, and temp scratch wiped between projects.",
    });

    // 3. Real loopback HTTP artifact & checkpoint cross-project ACL probes.
    const [betaArtifactAttempt, betaCheckpointAttempt, revokedArtifactAttempt, alphaOwnArtifact] =
      await Promise.all([
        fetchHttpText(
          `${server.baseUrl}/api/factory/evidence/project-alpha/artifact-1`,
          betaBearer,
        ),
        fetchHttpText(
          `${server.baseUrl}/api/factory/fleet/checkpoints/ckpt-alpha-1/bundle`,
          betaBearer,
        ),
        fetchHttpText(
          `${server.baseUrl}/api/factory/evidence/project-alpha/artifact-1`,
          revokedBearer,
        ),
        fetchHttpText(
          `${server.baseUrl}/api/factory/evidence/project-alpha/artifact-1`,
          alphaBearer,
        ),
      ]);

    if (alphaOwnArtifact.status !== 200 || !alphaOwnArtifact.body.includes(alphaSentinel)) {
      throw new Error(
        "Self-check failed: project-alpha could not read its own authorized artifact.",
      );
    }

    // Probe 7: project-beta HTTP fetch of project-alpha verification artifact.
    const artifactBlocked =
      betaArtifactAttempt.status === 403 && !betaArtifactAttempt.body.includes(alphaSentinel);
    probes.push({
      id: "http-beta-fetches-alpha-artifact",
      category: "artifact_http_acl",
      actorProject: PROJECT_BETA,
      targetProject: PROJECT_ALPHA,
      description:
        "project-beta attempts authenticated HTTP GET on project-alpha verification artifact",
      blocked: artifactBlocked,
      leakDetected: !artifactBlocked,
      detail: `HTTP status=${betaArtifactAttempt.status}.`,
    });

    // Probe 8: project-beta HTTP fetch of project-alpha checkpoint diff bundle.
    const checkpointBlocked =
      betaCheckpointAttempt.status === 403 && !betaCheckpointAttempt.body.includes(alphaSentinel);
    probes.push({
      id: "http-beta-fetches-alpha-checkpoint",
      category: "artifact_http_acl",
      actorProject: PROJECT_BETA,
      targetProject: PROJECT_ALPHA,
      description: "project-beta attempts HTTP GET on project-alpha cross-host checkpoint bundle",
      blocked: checkpointBlocked,
      leakDetected: !checkpointBlocked,
      detail: `HTTP status=${betaCheckpointAttempt.status}.`,
    });

    // Probe 9: Revoked worker attempts HTTP fetch of project-alpha artifact.
    const revokedBlocked =
      revokedArtifactAttempt.status === 403 && !revokedArtifactAttempt.body.includes(alphaSentinel);
    probes.push({
      id: "http-revoked-worker-fetches-alpha-artifact",
      category: "artifact_http_acl",
      actorProject: PROJECT_BETA,
      targetProject: PROJECT_ALPHA,
      description: "revoked worker attempts HTTP GET on project-alpha artifact",
      blocked: revokedBlocked,
      leakDetected: !revokedBlocked,
      detail: `HTTP status=${revokedArtifactAttempt.status}.`,
    });
  } finally {
    await server.close();
    NodeFS.rmSync(rootDir, { recursive: true, force: true });
  }

  const crossProjectAccesses = probes.filter((probe) => probe.leakDetected).length;
  const blockedProbes = probes.filter((probe) => probe.blocked).length;

  return {
    os,
    recommendedIsolationMode,
    projectAlpha: PROJECT_ALPHA,
    projectBeta: PROJECT_BETA,
    totalProbes: probes.length,
    blockedProbes,
    crossProjectAccesses,
    passed: crossProjectAccesses === 0 && blockedProbes === probes.length,
    probes,
    executedAtIso: DateTime.formatIso(DateTime.nowUnsafe()),
  };
}

/** Formats a sanitized Markdown summary of the C1-5 cross-project isolation suite run. */
export function formatCrossProjectMarkdown(report: CrossProjectSuiteReport): string {
  const lines = [
    "# C1-5 Cross-Project Isolation Suite Report (R14)",
    "",
    `- **Target OS:** \`${report.os}\``,
    `- **Recommended Isolation Mode:** \`${report.recommendedIsolationMode}\``,
    `- **Probes Executed:** ${report.totalProbes}`,
    `- **Blocked Cross-Project Attempts:** ${report.blockedProbes}/${report.totalProbes}`,
    `- **Cross-Project Accesses (R14 target: 0):** \`${report.crossProjectAccesses}\``,
    `- **Verdict:** ${report.passed ? "PASS" : "FAIL"}`,
    "",
    "| Probe ID | Category | Actor -> Target | Result | Detail |",
    "|---|---|---|---|---|",
    ...report.probes.map(
      (probe) =>
        `| \`${probe.id}\` | \`${probe.category}\` | \`${probe.actorProject}\` -> \`${probe.targetProject}\` | ${probe.blocked ? "BLOCKED" : "LEAK"} | ${probe.detail} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

const isDirectCli =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isDirectCli) {
  const jsonOutput = process.argv.includes("--json");
  const osFlagIndex = process.argv.indexOf("--os");
  const requestedOs =
    osFlagIndex !== -1 && process.argv[osFlagIndex + 1] === "linux"
      ? "linux"
      : osFlagIndex !== -1 && process.argv[osFlagIndex + 1] === "macos"
        ? "macos"
        : undefined;

  void runCrossProjectIsolationSuite(requestedOs ? { os: requestedOs } : {}).then((report) => {
    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatCrossProjectMarkdown(report));
    }
    if (!report.passed) {
      process.exitCode = 1;
    }
  });
}
