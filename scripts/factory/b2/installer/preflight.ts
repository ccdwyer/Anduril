// oxlint-disable effecttsgo/node-builtin-import -- CLI preflight checker inspects host toolchain and filesystem.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export type PreflightSeverity = "pass" | "warn" | "fail";
export type PreflightRequirementTier = "required" | "device_preview";

export interface PreflightCheckResult {
  readonly id: string;
  readonly name: string;
  readonly category: "toolchain" | "ios_simulator" | "device_preview" | "harness" | "state";
  readonly tier: PreflightRequirementTier;
  readonly status: PreflightSeverity;
  readonly detail: string;
  readonly remediation: string | null;
}

export interface PreflightReport {
  readonly ok: boolean;
  readonly requireDevicePreview: boolean;
  readonly stateDir: string;
  readonly checks: ReadonlyArray<PreflightCheckResult>;
  readonly missingRequired: ReadonlyArray<string>;
  readonly missingDevicePreview: ReadonlyArray<string>;
}

export interface CommandRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Injectable host probe interface so unit tests can mock every prerequisite deterministically. */
export interface PreflightProbe {
  readonly platform: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly runCommand: (cmd: string, args: ReadonlyArray<string>) => CommandRunResult;
  readonly fileExists: (path: string) => boolean;
  readonly isWritableDir: (dirPath: string) => { readonly ok: boolean; readonly detail: string };
}

export interface PreflightOptions {
  readonly stateDir?: string;
  readonly requireDevicePreview?: boolean;
  readonly probe?: PreflightProbe;
}

const MIN_MACOS_MAJOR = 14;
const MIN_NODE_MAJOR = 25;

export function createHostPreflightProbe(): PreflightProbe {
  return {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone pre-install CLI script runs via Node before pnpm install.
    platform: NodeOS.platform(),
    env: process.env,
    homeDir: NodeOS.homedir(),
    runCommand: (cmd, args) => {
      const res = NodeChildProcess.spawnSync(cmd, [...args], {
        encoding: "utf8",
        timeout: 15_000,
      });
      if (res.error) {
        return {
          exitCode: 127,
          stdout: res.stdout ?? "",
          stderr: res.error.message,
        };
      }
      return {
        exitCode: res.status ?? 1,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
      };
    },
    fileExists: (targetPath) => NodeFS.existsSync(targetPath),
    isWritableDir: (dirPath) => {
      try {
        NodeFS.mkdirSync(dirPath, { recursive: true });
        const probeFile = NodePath.join(dirPath, `.preflight-write-test-${process.pid}`);
        NodeFS.writeFileSync(probeFile, "ok\n");
        NodeFS.unlinkSync(probeFile);
        return { ok: true, detail: `Writable directory: ${dirPath}` };
      } catch (error) {
        return {
          ok: false,
          detail: `Cannot write to ${dirPath}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  };
}

export function resolveDefaultStateDir(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): string {
  const explicit = env.FACTORY_STATE_DIR?.trim();
  if (explicit && explicit.length > 0) return explicit;
  const xdgState = env.XDG_STATE_HOME?.trim();
  if (xdgState && xdgState.length > 0) {
    return NodePath.join(xdgState, "software-factory");
  }
  return NodePath.join(homeDir, ".local", "state", "software-factory");
}

function parseLeadingSemverMajor(raw: string): number | null {
  const match = raw.match(/v?(\d+)(?:\.(\d+))?/);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function checkMacOs(probe: PreflightProbe): PreflightCheckResult {
  if (probe.platform !== "darwin") {
    return {
      id: "macos",
      name: "macOS host",
      category: "toolchain",
      tier: "required",
      status: "fail",
      detail: `Unsupported platform "${probe.platform}" (macOS ${MIN_MACOS_MAJOR}+ required for iOS Simulator and Xcode).`,
      remediation: `Run the B2 starter installer on macOS ${MIN_MACOS_MAJOR} or newer.`,
    };
  }
  const res = probe.runCommand("sw_vers", ["-productVersion"]);
  const version = res.stdout.trim();
  const major = parseLeadingSemverMajor(version);
  if (res.exitCode !== 0 || major === null || major < MIN_MACOS_MAJOR) {
    return {
      id: "macos",
      name: "macOS version",
      category: "toolchain",
      tier: "required",
      status: "fail",
      detail: version
        ? `Detected macOS ${version}; macOS ${MIN_MACOS_MAJOR}+ is required.`
        : `Unable to determine macOS version (${res.stderr.trim() || "sw_vers failed"}).`,
      remediation: `Upgrade macOS to version ${MIN_MACOS_MAJOR} or newer via System Settings -> Software Update.`,
    };
  }
  return {
    id: "macos",
    name: "macOS version",
    category: "toolchain",
    tier: "required",
    status: "pass",
    detail: `macOS ${version}`,
    remediation: null,
  };
}

function checkNode(probe: PreflightProbe): PreflightCheckResult {
  const res = probe.runCommand("node", ["-v"]);
  const version = res.stdout.trim();
  const major = parseLeadingSemverMajor(version);
  if (res.exitCode !== 0 || major === null || major < MIN_NODE_MAJOR) {
    return {
      id: "node",
      name: `Node.js (>=${MIN_NODE_MAJOR})`,
      category: "toolchain",
      tier: "required",
      status: "fail",
      detail: version
        ? `Detected Node.js ${version}; Node.js >=${MIN_NODE_MAJOR} is required.`
        : "Node.js binary not found on PATH.",
      remediation: `Install Node.js ${MIN_NODE_MAJOR}+ (e.g. \`brew install node\` or \`fnm install ${MIN_NODE_MAJOR}\`).`,
    };
  }
  return {
    id: "node",
    name: `Node.js (>=${MIN_NODE_MAJOR})`,
    category: "toolchain",
    tier: "required",
    status: "pass",
    detail: `Node.js ${version}`,
    remediation: null,
  };
}

function checkBinary(
  probe: PreflightProbe,
  spec: {
    readonly id: string;
    readonly name: string;
    readonly cmd: string;
    readonly args: ReadonlyArray<string>;
    readonly remediation: string;
    readonly tier?: PreflightRequirementTier;
    readonly category?: PreflightCheckResult["category"];
  },
): PreflightCheckResult {
  const res = probe.runCommand(spec.cmd, spec.args);
  const firstLine = res.stdout.trim().split("\n")[0] ?? "";
  if (res.exitCode !== 0) {
    return {
      id: spec.id,
      name: spec.name,
      category: spec.category ?? "toolchain",
      tier: spec.tier ?? "required",
      status: spec.tier === "device_preview" ? "warn" : "fail",
      detail: `${spec.name} is missing or not executable (${res.stderr.trim() || "not found"}).`,
      remediation: spec.remediation,
    };
  }
  return {
    id: spec.id,
    name: spec.name,
    category: spec.category ?? "toolchain",
    tier: spec.tier ?? "required",
    status: "pass",
    detail: firstLine || `${spec.cmd} available`,
    remediation: null,
  };
}

function checkVp(probe: PreflightProbe): PreflightCheckResult {
  const direct = probe.runCommand("vp", ["--version"]);
  if (direct.exitCode === 0) {
    return {
      id: "vp",
      name: "Vite+ (vp)",
      category: "toolchain",
      tier: "required",
      status: "pass",
      detail: direct.stdout.trim().split("\n")[0] || "vp available",
      remediation: null,
    };
  }
  const viaPnpm = probe.runCommand("pnpm", ["exec", "vp", "--version"]);
  if (viaPnpm.exitCode === 0) {
    return {
      id: "vp",
      name: "Vite+ (vp)",
      category: "toolchain",
      tier: "required",
      status: "pass",
      detail: `via pnpm exec (${viaPnpm.stdout.trim().split("\n")[0] || "vp"})`,
      remediation: null,
    };
  }
  return {
    id: "vp",
    name: "Vite+ (vp)",
    category: "toolchain",
    tier: "required",
    status: "fail",
    detail: "Vite+ (`vp`) is not available on PATH or via `pnpm exec vp`.",
    remediation:
      "Run `pnpm install --frozen-lockfile` in the repository root or install Vite+ globally (`pnpm add -g vite-plus`).",
  };
}

function checkXcode(probe: PreflightProbe): PreflightCheckResult {
  const clt = probe.runCommand("xcode-select", ["-p"]);
  const xcode = probe.runCommand("xcodebuild", ["-version"]);
  if (clt.exitCode !== 0 || xcode.exitCode !== 0) {
    return {
      id: "xcode",
      name: "Xcode & Command Line Tools",
      category: "toolchain",
      tier: "required",
      status: "fail",
      detail:
        clt.exitCode !== 0
          ? "Xcode Command Line Tools path is not configured (`xcode-select -p` failed)."
          : `\`xcodebuild -version\` failed (${xcode.stderr.trim() || "Xcode missing"}).`,
      remediation:
        "Install full Xcode from the App Store, then run `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer && sudo xcodebuild -license accept`.",
    };
  }
  const versionLine = xcode.stdout.trim().split("\n")[0] ?? "Xcode installed";
  return {
    id: "xcode",
    name: "Xcode & Command Line Tools",
    category: "toolchain",
    tier: "required",
    status: "pass",
    detail: `${versionLine} (${clt.stdout.trim()})`,
    remediation: null,
  };
}

function checkChromium(probe: PreflightProbe): PreflightCheckResult {
  const explicit = probe.env.CHROME_PATH?.trim() || probe.env.CHROMIUM_PATH?.trim();
  if (explicit && probe.fileExists(explicit)) {
    return {
      id: "chromium",
      name: "Chromium / Chrome browser",
      category: "toolchain",
      tier: "required",
      status: "pass",
      detail: `Found via env at ${explicit}`,
      remediation: null,
    };
  }

  const macCandidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    NodePath.join(probe.homeDir, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    NodePath.join(probe.homeDir, "Applications/Chromium.app/Contents/MacOS/Chromium"),
  ];
  for (const candidate of macCandidates) {
    if (probe.fileExists(candidate)) {
      return {
        id: "chromium",
        name: "Chromium / Chrome browser",
        category: "toolchain",
        tier: "required",
        status: "pass",
        detail: `Found at ${candidate}`,
        remediation: null,
      };
    }
  }

  for (const bin of ["chromium", "google-chrome"] as const) {
    const res = probe.runCommand("which", [bin]);
    if (res.exitCode === 0 && res.stdout.trim().length > 0) {
      return {
        id: "chromium",
        name: "Chromium / Chrome browser",
        category: "toolchain",
        tier: "required",
        status: "pass",
        detail: `Found on PATH: ${res.stdout.trim()}`,
        remediation: null,
      };
    }
  }

  return {
    id: "chromium",
    name: "Chromium / Chrome browser",
    category: "toolchain",
    tier: "required",
    status: "fail",
    detail:
      "No Chromium or Google Chrome executable found (checked CHROME_PATH, /Applications, and PATH).",
    remediation:
      "Install Google Chrome or Chromium (`brew install --cask chromium`) or set `CHROME_PATH=/path/to/chromium`.",
  };
}

function checkIosSimulatorRuntime(probe: PreflightProbe): PreflightCheckResult {
  const res = probe.runCommand("xcrun", ["simctl", "list", "runtimes", "--json"]);
  if (res.exitCode !== 0) {
    return {
      id: "ios_simulator_runtime",
      name: "iOS Simulator runtime",
      category: "ios_simulator",
      tier: "required",
      status: "fail",
      detail: `\`xcrun simctl list runtimes --json\` failed (${res.stderr.trim() || "simctl unavailable"}).`,
      remediation:
        "Install Xcode and download an iOS Simulator runtime (`xcodebuild -downloadPlatform iOS`).",
    };
  }
  try {
    const parsed = JSON.parse(res.stdout) as {
      readonly runtimes?: ReadonlyArray<{
        readonly name?: string;
        readonly identifier?: string;
        readonly isAvailable?: boolean;
        readonly platform?: string;
      }>;
    };
    const iosRuntimes = (parsed.runtimes ?? []).filter(
      (rt) =>
        rt.isAvailable !== false &&
        ((rt.platform ?? "").toLowerCase() === "ios" ||
          (rt.identifier ?? "").includes("iOS") ||
          (rt.name ?? "").includes("iOS")),
    );
    if (iosRuntimes.length === 0) {
      return {
        id: "ios_simulator_runtime",
        name: "iOS Simulator runtime",
        category: "ios_simulator",
        tier: "required",
        status: "fail",
        detail: "No available iOS Simulator runtimes found via `xcrun simctl list runtimes`.",
        remediation:
          "Download an iOS Simulator runtime via `xcodebuild -downloadPlatform iOS` or Xcode -> Settings -> Components.",
      };
    }
    const names = iosRuntimes.map((rt) => rt.name ?? rt.identifier ?? "iOS").slice(0, 3);
    return {
      id: "ios_simulator_runtime",
      name: "iOS Simulator runtime",
      category: "ios_simulator",
      tier: "required",
      status: "pass",
      detail: `${iosRuntimes.length} available (${names.join(", ")})`,
      remediation: null,
    };
  } catch (error) {
    return {
      id: "ios_simulator_runtime",
      name: "iOS Simulator runtime",
      category: "ios_simulator",
      tier: "required",
      status: "fail",
      detail: `Could not parse \`xcrun simctl list runtimes --json\` output: ${String(error)}`,
      remediation: "Verify Xcode installation with `xcrun simctl list runtimes`.",
    };
  }
}

function checkAppleSigningIdentities(
  probe: PreflightProbe,
  requireDevicePreview: boolean,
): PreflightCheckResult {
  const res = probe.runCommand("security", ["find-identity", "-v", "-p", "codesigning"]);
  const lines = res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\d+\)\s+[A-Fa-f0-9]{40}\s+"/.test(line));
  if (res.exitCode !== 0 || lines.length === 0) {
    return {
      id: "apple_signing_identity",
      name: "Apple Developer signing identity (optional for simulator; required for device previews)",
      category: "device_preview",
      tier: "device_preview",
      status: requireDevicePreview ? "fail" : "warn",
      detail:
        "No valid Apple codesigning identity found in Keychain (`security find-identity -v -p codesigning`). Optional for local iOS Simulator verification; required for installable device previews.",
      remediation:
        "Sign in with your Apple Developer account in Xcode -> Settings -> Accounts and install an Apple Development or Ad Hoc distribution certificate.",
    };
  }
  return {
    id: "apple_signing_identity",
    name: "Apple Developer signing identity (optional for simulator; required for device previews)",
    category: "device_preview",
    tier: "device_preview",
    status: "pass",
    detail: `${lines.length} valid signing identit${lines.length === 1 ? "y" : "ies"} available`,
    remediation: null,
  };
}

function checkEasCliAndToken(
  probe: PreflightProbe,
  requireDevicePreview: boolean,
): ReadonlyArray<PreflightCheckResult> {
  const easCli = probe.runCommand("eas", ["--version"]);
  const cliCheck: PreflightCheckResult =
    easCli.exitCode === 0
      ? {
          id: "eas_cli",
          name: "EAS CLI (optional for simulator; required for device previews)",
          category: "device_preview",
          tier: "device_preview",
          status: "pass",
          detail: easCli.stdout.trim().split("\n")[0] || "eas-cli installed",
          remediation: null,
        }
      : {
          id: "eas_cli",
          name: "EAS CLI (optional for simulator; required for device previews)",
          category: "device_preview",
          tier: "device_preview",
          status: requireDevicePreview ? "fail" : "warn",
          detail:
            "EAS CLI (`eas`) not found. Optional for local iOS Simulator verification; required for EAS device previews.",
          remediation: "Install EAS CLI (`pnpm add -g eas-cli` or `npm install -g eas-cli`).",
        };

  const hasEnvToken = Boolean(probe.env.EXPO_TOKEN?.trim());
  const whoami = easCli.exitCode === 0 ? probe.runCommand("eas", ["whoami"]) : null;
  const loggedIn = whoami !== null && whoami.exitCode === 0 && whoami.stdout.trim().length > 0;
  const authCheck: PreflightCheckResult =
    hasEnvToken || loggedIn
      ? {
          id: "expo_auth",
          name: "EXPO_TOKEN / EAS auth (optional for simulator; required for device previews)",
          category: "device_preview",
          tier: "device_preview",
          status: "pass",
          detail: hasEnvToken
            ? "EXPO_TOKEN is set in environment."
            : `Authenticated via eas whoami (${whoami?.stdout.trim().split("\n")[0]})`,
          remediation: null,
        }
      : {
          id: "expo_auth",
          name: "EXPO_TOKEN / EAS auth (optional for simulator; required for device previews)",
          category: "device_preview",
          tier: "device_preview",
          status: requireDevicePreview ? "fail" : "warn",
          detail:
            "EXPO_TOKEN is not set and `eas whoami` is not authenticated. Optional for local simulator verification; required for device previews.",
          remediation:
            "Run `eas login` or export `EXPO_TOKEN` from https://expo.dev/settings/access-tokens.",
        };

  return [cliCheck, authCheck];
}

function checkHarnesses(probe: PreflightProbe): ReadonlyArray<PreflightCheckResult> {
  const claudeVer = probe.runCommand("claude", ["--version"]);
  const claudeInstalled = claudeVer.exitCode === 0;
  const claudeAuthCmd = claudeInstalled ? probe.runCommand("claude", ["auth", "status"]) : null;
  const claudeAuthed =
    claudeInstalled &&
    (Boolean(probe.env.ANTHROPIC_API_KEY?.trim()) ||
      (claudeAuthCmd !== null && claudeAuthCmd.exitCode === 0) ||
      probe.fileExists(NodePath.join(probe.homeDir, ".claude", ".credentials.json")));

  const codexVer = probe.runCommand("codex", ["--version"]);
  const codexInstalled = codexVer.exitCode === 0;
  const codexAuthCmd = codexInstalled ? probe.runCommand("codex", ["login", "status"]) : null;
  const codexAuthed =
    codexInstalled &&
    (Boolean(probe.env.OPENAI_API_KEY?.trim()) ||
      (codexAuthCmd !== null && codexAuthCmd.exitCode === 0) ||
      probe.fileExists(NodePath.join(probe.homeDir, ".codex", "auth.json")));

  const anyHarnessReady = claudeAuthed || codexAuthed;

  const claudeResult: PreflightCheckResult = {
    id: "harness_claude",
    name: "Claude Code CLI & auth",
    category: "harness",
    tier: "required",
    status: claudeAuthed ? "pass" : anyHarnessReady ? "warn" : "fail",
    detail: !claudeInstalled
      ? "Claude Code CLI (`claude`) not found on PATH."
      : claudeAuthed
        ? `Claude Code ready (${claudeVer.stdout.trim().split("\n")[0]})`
        : "Claude Code CLI is installed but not authenticated (missing `ANTHROPIC_API_KEY` or `claude auth login`).",
    remediation: claudeAuthed
      ? null
      : "Install Claude Code (`npm install -g @anthropic-ai/claude-code`) and run `claude auth login` (or set `ANTHROPIC_API_KEY`).",
  };

  const codexResult: PreflightCheckResult = {
    id: "harness_codex",
    name: "Codex CLI & auth",
    category: "harness",
    tier: "required",
    status: codexAuthed ? "pass" : anyHarnessReady ? "warn" : "fail",
    detail: !codexInstalled
      ? "Codex CLI (`codex`) not found on PATH."
      : codexAuthed
        ? `Codex CLI ready (${codexVer.stdout.trim().split("\n")[0]})`
        : "Codex CLI is installed but not authenticated (missing `OPENAI_API_KEY` or `codex login`).",
    remediation: codexAuthed
      ? null
      : "Install Codex CLI (`npm install -g @openai/codex`) and run `codex login` (or set `OPENAI_API_KEY`).",
  };

  return [claudeResult, codexResult];
}

function checkStateDirAndPortability(
  probe: PreflightProbe,
  stateDir: string,
): ReadonlyArray<PreflightCheckResult> {
  const writable = probe.isWritableDir(stateDir);
  const stateCheck: PreflightCheckResult = {
    id: "state_dir",
    name: "Writable state directory",
    category: "state",
    tier: "required",
    status: writable.ok ? "pass" : "fail",
    detail: writable.detail,
    remediation: writable.ok
      ? null
      : `Create a writable state directory or set \`FACTORY_STATE_DIR="$HOME/.local/state/software-factory"\` with \`mkdir -p "$FACTORY_STATE_DIR"\`.`,
  };

  // Verify zero reliance on foreign/hardcoded host-specific user paths in env or stateDir.
  const suspicious: Array<string> = [];
  const homeNorm = NodePath.resolve(probe.homeDir);
  const inspectVars = [
    "FACTORY_STATE_DIR",
    "FACTORY_TOOL_DIR",
    "ANDURIL_HOME",
    "CLAUDE_CONFIG_DIR",
  ];
  for (const key of inspectVars) {
    const val = probe.env[key]?.trim();
    if (!val) continue;
    const resolved = NodePath.resolve(val);
    if (
      resolved.startsWith("/Users/") &&
      !resolved.startsWith(homeNorm) &&
      !probe.fileExists(resolved)
    ) {
      suspicious.push(`${key}=${val}`);
    }
  }
  const resolvedState = NodePath.resolve(stateDir);
  if (resolvedState.startsWith("/Users/") && !resolvedState.startsWith(homeNorm) && !writable.ok) {
    suspicious.push(`stateDir=${stateDir}`);
  }

  const portabilityCheck: PreflightCheckResult = {
    id: "host_portability",
    name: "Portable host paths (no machine-specific user paths)",
    category: "state",
    tier: "required",
    status: suspicious.length === 0 ? "pass" : "fail",
    detail:
      suspicious.length === 0
        ? `All factory paths resolve cleanly for current user (${homeNorm}).`
        : `Found non-portable machine-specific user paths: ${suspicious.join(", ")}.`,
    remediation:
      suspicious.length === 0
        ? null
        : "Unset hardcoded foreign user paths and configure `FACTORY_STATE_DIR` under your own `$HOME`.",
  };

  return [stateCheck, portabilityCheck];
}

export function runPreflight(options: PreflightOptions = {}): PreflightReport {
  const probe = options.probe ?? createHostPreflightProbe();
  const requireDevicePreview = options.requireDevicePreview ?? false;
  const stateDir = options.stateDir ?? resolveDefaultStateDir(probe.env, probe.homeDir);

  const checks: Array<PreflightCheckResult> = [
    checkMacOs(probe),
    checkNode(probe),
    checkBinary(probe, {
      id: "pnpm",
      name: "pnpm",
      cmd: "pnpm",
      args: ["--version"],
      remediation:
        "Install pnpm (`corepack enable && corepack prepare pnpm@latest --activate` or `brew install pnpm`).",
    }),
    checkVp(probe),
    checkBinary(probe, {
      id: "git",
      name: "git",
      cmd: "git",
      args: ["--version"],
      remediation:
        "Install Git via Xcode Command Line Tools (`xcode-select --install`) or `brew install git`.",
    }),
    checkBinary(probe, {
      id: "python3",
      name: "python3",
      cmd: "python3",
      args: ["--version"],
      remediation: "Install Python 3 (`brew install python@3.12` or `xcode-select --install`).",
    }),
    checkXcode(probe),
    checkBinary(probe, {
      id: "cocoapods",
      name: "CocoaPods (pod)",
      cmd: "pod",
      args: ["--version"],
      remediation: "Install CocoaPods (`brew install cocoapods`).",
    }),
    checkChromium(probe),
    checkIosSimulatorRuntime(probe),
    checkAppleSigningIdentities(probe, requireDevicePreview),
    ...checkEasCliAndToken(probe, requireDevicePreview),
    ...checkHarnesses(probe),
    ...checkStateDirAndPortability(probe, stateDir),
  ];

  const missingRequired = checks
    .filter((check) => check.tier === "required" && check.status === "fail")
    .map((check) => `${check.id}: ${check.name}`);

  const missingDevicePreview = checks
    .filter((check) => check.tier === "device_preview" && check.status !== "pass")
    .map((check) => `${check.id}: ${check.name}`);

  const ok =
    missingRequired.length === 0 && (!requireDevicePreview || missingDevicePreview.length === 0);

  return {
    ok,
    requireDevicePreview,
    stateDir,
    checks,
    missingRequired,
    missingDevicePreview,
  };
}

export function formatPreflightHuman(report: PreflightReport): string {
  const lines: Array<string> = [
    "Software Factory B2 Preflight Check",
    `State directory: ${report.stateDir}`,
    `Mode: ${report.requireDevicePreview ? "local + EAS device preview (strict)" : "local web + iOS Simulator (EAS device preview optional)"}`,
    "",
  ];

  const badge = (status: PreflightSeverity) =>
    status === "pass" ? "[PASS]" : status === "warn" ? "[WARN]" : "[FAIL]";

  for (const check of report.checks) {
    lines.push(`${badge(check.status)} ${check.name} (${check.id})`);
    lines.push(`       ${check.detail}`);
    if (check.remediation !== null) {
      lines.push(`       Fix: ${check.remediation}`);
    }
  }

  lines.push("");
  if (report.ok) {
    lines.push("Preflight PASSED. Ready for installation and verification.");
    if (report.missingDevicePreview.length > 0) {
      lines.push(
        `Optional device-preview prerequisites not yet configured (${report.missingDevicePreview.length}): ${report.missingDevicePreview.join(", ")}`,
      );
    }
  } else {
    const missing = report.requireDevicePreview
      ? [...report.missingRequired, ...report.missingDevicePreview]
      : report.missingRequired;
    lines.push(`Preflight FAILED. Missing prerequisites (${missing.length}):`);
    for (const item of missing) {
      lines.push(`  - ${item}`);
    }
  }

  return lines.join("\n");
}

function parseCliArgs(argv: ReadonlyArray<string>): {
  readonly json: boolean;
  readonly requireDevicePreview: boolean;
  readonly stateDir?: string;
} {
  let json = false;
  let requireDevicePreview = false;
  let stateDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--require-device-preview") {
      requireDevicePreview = true;
    } else if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = argv[i + 1];
      i += 1;
    }
  }
  return {
    json,
    requireDevicePreview,
    ...(stateDir === undefined ? {} : { stateDir }),
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return NodePath.resolve(entry).endsWith(NodePath.join("installer", "preflight.ts"));
}

if (isMainModule()) {
  const cli = parseCliArgs(process.argv.slice(2));
  const report = runPreflight(cli);
  if (cli.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatPreflightHuman(report)}\n`);
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}
