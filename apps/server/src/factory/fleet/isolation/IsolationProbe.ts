// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs local OS user and interactive slot probe commands.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Collision-free SHA-256 project slug suffixes.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Creates and inspects 0700 project boundary directories and wipes interactive slot state.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Joins normalized workspace and slot teardown paths.
import * as NodePath from "node:path";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  SlotId,
  SlotPoolKind,
  WorkerIsolationMode,
  WorkerOs,
} from "@t3tools/contracts/factoryFleet";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  IsolationProbeError,
  IsolationProbePort,
  type HostIsolationProbeResult,
  type InteractiveSlotTeardownReport,
  type PreparedProjectBoundary,
} from "./IsolationProbePort.ts";

const isIsolationProbeError = Schema.is(IsolationProbeError);

/** Credential and secret environment variables scrubbed from every prepared project boundary. */
export const DEFAULT_SCRUBBED_ENV_KEYS: ReadonlyArray<string> = [
  "ANTHROPIC_API_KEY",
  "API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "BUGSNAG_AUTH_TOKEN",
  "DATABASE_URL",
  "EXPO_TOKEN",
  "FACTORY_WORKER_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "NPM_TOKEN",
  "OPENAI_API_KEY",
  "PGPASSWORD",
  "SENTRY_AUTH_TOKEN",
  "SSH_AUTH_SOCK",
];

const SENSITIVE_ENV_NAME_PATTERN =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|AUTH|DATABASE_URL|CONNECTION_STRING|CONN_STR|PGPASS|COOKIE)/i;

const PRIVATE_DIR_MODE = 0o700;

export interface CommandProbeResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Injectable OS adapter for deterministic unit testing and live macOS/Linux host probing. */
export interface IsolationSystemAdapter {
  readonly platform: () => NodeJS.Platform;
  readonly runCommand: (command: string, args: ReadonlyArray<string>) => CommandProbeResult;
  readonly ensureDir0700: (dirPath: string) => void;
  readonly readMode: (dirPath: string) => number | null;
  readonly removePath: (targetPath: string) => void;
  readonly pathExists: (targetPath: string) => boolean;
  readonly clearClipboard: (os: WorkerOs) => boolean;
  readonly eraseSimulatorData: (os: WorkerOs, slotDir: string) => boolean;
  readonly getProcessEnv: () => Readonly<Record<string, string | undefined>>;
}

export interface IsolationProbeOptions {
  /** Base directory for prepared project boundaries and slot scratch state. */
  readonly rootDir?: string;
  readonly adapter?: IsolationSystemAdapter;
  readonly now?: () => number;
  /** Optional explicit OS override for host capability probing. */
  readonly hostOs?: WorkerOs;
}

/**
 * Converts a ProjectId into a collision-free lowercase slug with a SHA-256 hash suffix of the
 * full `projectId`, guaranteeing distinct OS usernames and directories even for identical prefixes.
 */
export function sanitizeProjectSlug(projectId: string): string {
  const hashSuffix = NodeCrypto.createHash("sha256")
    .update(projectId, "utf8")
    .digest("hex")
    .slice(0, 8);
  const normalized = projectId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 10)
    .replace(/-+$/g, "");
  const prefix = normalized.length > 0 ? normalized : "project";
  return `${prefix}-${hashSuffix}`;
}

/** Returns the deterministic per-project headless OS username (`factory-proj-<slug>`). */
export function formatProjectOsUser(projectId: ProjectId): string {
  return `factory-proj-${sanitizeProjectSlug(projectId)}`;
}

/**
 * Removes sensitive credential and token keys from an environment dictionary and returns
 * the sanitized environment alongside the sorted list of scrubbed key names.
 */
export function scrubEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  extraScrubKeys: ReadonlyArray<string> = [],
): {
  readonly sanitizedEnv: Record<string, string>;
  readonly scrubbedKeys: ReadonlyArray<string>;
} {
  const forcedSet = new Set<string>([...DEFAULT_SCRUBBED_ENV_KEYS, ...extraScrubKeys]);
  const sanitizedEnv: Record<string, string> = {};
  const scrubbedSet = new Set<string>(forcedSet);

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (forcedSet.has(key) || SENSITIVE_ENV_NAME_PATTERN.test(key)) {
      scrubbedSet.add(key);
      continue;
    }
    sanitizedEnv[key] = value;
  }

  return {
    sanitizedEnv,
    scrubbedKeys: [...scrubbedSet].toSorted(),
  };
}

const defaultRunCommand = (command: string, args: ReadonlyArray<string>): CommandProbeResult => {
  const result = NodeChildProcess.spawnSync(command, [...args], {
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    exitCode: result.status ?? 1,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
  };
};

export function createNodeIsolationSystemAdapter(): IsolationSystemAdapter {
  return {
    platform: () => Effect.runSync(HostProcess.Platform),
    runCommand: defaultRunCommand,
    ensureDir0700: (dirPath) => {
      NodeFS.mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE });
      NodeFS.chmodSync(dirPath, PRIVATE_DIR_MODE);
    },
    readMode: (dirPath) => {
      try {
        return NodeFS.statSync(dirPath).mode & 0o777;
      } catch {
        return null;
      }
    },
    removePath: (targetPath) => {
      NodeFS.rmSync(targetPath, { recursive: true, force: true });
    },
    pathExists: (targetPath) => NodeFS.existsSync(targetPath),
    clearClipboard: (os) => {
      if (os === "macos") {
        const res = NodeChildProcess.spawnSync("pbcopy", [], {
          input: "",
          encoding: "utf8",
          timeout: 3_000,
        });
        return res.status === 0;
      }
      // On Linux headless/Xvfb workers, attempt xclip or xsel; succeed cleanly when no X clipboard exists.
      const xclip = NodeChildProcess.spawnSync("xclip", ["-selection", "clipboard"], {
        input: "",
        encoding: "utf8",
        timeout: 3_000,
      });
      if (xclip.status === 0) return true;
      const xsel = NodeChildProcess.spawnSync("xsel", ["--clipboard", "--clear"], {
        encoding: "utf8",
        timeout: 3_000,
      });
      if (xsel.status === 0) return true;
      // Headless Linux with no clipboard daemon still satisfies zero-clipboard-residue.
      return process.env.DISPLAY === undefined;
    },
    eraseSimulatorData: (os, slotDir) => {
      const simDataDir = NodePath.join(slotDir, "simulator-data");
      NodeFS.rmSync(simDataDir, { recursive: true, force: true });
      if (os !== "macos") {
        return !NodeFS.existsSync(simDataDir);
      }
      const udidFile = NodePath.join(slotDir, "simulator.udid");
      if (NodeFS.existsSync(udidFile)) {
        const udid = NodeFS.readFileSync(udidFile, "utf8").trim();
        if (udid.length > 0) {
          const erase = defaultRunCommand("xcrun", ["simctl", "erase", udid]);
          if (erase.exitCode !== 0) {
            return false;
          }
        }
        NodeFS.rmSync(udidFile, { force: true });
      }
      return !NodeFS.existsSync(simDataDir);
    },
    getProcessEnv: () => process.env,
  };
}

const detectWorkerOsFromPlatform = (platform: NodeJS.Platform): WorkerOs =>
  platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";

const sanitizeSlotSlug = (slotId: string): string =>
  slotId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "slot";

/** C1-5 implementation of `IsolationProbePort` with automatic `one_worker_per_project` fallback. */
export function makeIsolationProbe(options?: IsolationProbeOptions): IsolationProbePort["Service"] {
  const adapter = options?.adapter ?? createNodeIsolationSystemAdapter();
  const rootDir =
    options?.rootDir ??
    process.env.FACTORY_ISOLATION_ROOT ??
    NodePath.join(NodeOS.tmpdir(), "factory-c1-isolation");
  const now = options?.now ?? (() => DateTime.toEpochMillis(DateTime.nowUnsafe()));
  const cachedProbeByOs = new Map<WorkerOs, HostIsolationProbeResult>();
  const interactiveDirBySlotId = new Map<SlotId, string>();

  const probeHostSync = (os: WorkerOs): HostIsolationProbeResult => {
    const details: Array<string> = [`target_os=${os}`];
    const hostPlatform = adapter.platform();
    const expectedPlatform = os === "macos" ? "darwin" : os === "windows" ? "win32" : "linux";
    const platformMatches = hostPlatform === expectedPlatform;
    details.push(`host_platform=${hostPlatform}`);

    // 1. Empirical check for per-project OS user switching capability.
    let supportsOsUserPerProject = false;
    if (!platformMatches) {
      details.push("os_user_probe=skipped_platform_mismatch");
    } else if (os === "macos") {
      const sudoCheck = adapter.runCommand("sudo", ["-n", "-l"]);
      const dsclCheck = adapter.runCommand("dscl", [".", "-list", "/Users"]);
      supportsOsUserPerProject = sudoCheck.exitCode === 0 && dsclCheck.exitCode === 0;
      details.push(`macos_sudo_noninteractive=${sudoCheck.exitCode === 0}`);
      details.push(`macos_dscl_available=${dsclCheck.exitCode === 0}`);
    } else if (os === "windows") {
      supportsOsUserPerProject = false;
      details.push("windows_os_user_switching=unsupported_default_one_worker_per_project");
    } else {
      const runuserCheck = adapter.runCommand("runuser", ["--version"]);
      const sudoCheck = adapter.runCommand("sudo", ["-n", "-l"]);
      const useraddCheck = adapter.runCommand("id", ["-u"]);
      const isRoot = useraddCheck.exitCode === 0 && useraddCheck.stdout.trim() === "0";
      supportsOsUserPerProject =
        (isRoot && runuserCheck.exitCode === 0) || sudoCheck.exitCode === 0;
      details.push(`linux_root=${isRoot}`);
      details.push(`linux_runuser=${runuserCheck.exitCode === 0}`);
      details.push(`linux_sudo_noninteractive=${sudoCheck.exitCode === 0}`);
    }

    // 2. Empirical check for 0700 boundary creation + clean interactive teardown capability.
    let supportsExclusiveInteractiveSlot = false;
    try {
      const probeDir = NodePath.join(rootDir, ".probe-slot");
      adapter.ensureDir0700(probeDir);
      const mode = adapter.readMode(probeDir);
      const dirModeStrict = mode === PRIVATE_DIR_MODE;
      const clipboardOk = adapter.clearClipboard(os);
      const simulatorToolOk =
        os === "macos" ? adapter.runCommand("xcrun", ["simctl", "help"]).exitCode === 0 : true;
      adapter.removePath(probeDir);
      const cleanupOk = !adapter.pathExists(probeDir);
      supportsExclusiveInteractiveSlot =
        platformMatches && dirModeStrict && clipboardOk && simulatorToolOk && cleanupOk;
      details.push(`dir_mode_0700=${dirModeStrict}`);
      details.push(`clipboard_clear=${clipboardOk}`);
      details.push(`simulator_teardown_tool=${simulatorToolOk}`);
      details.push(`probe_cleanup=${cleanupOk}`);
    } catch (cause) {
      details.push(`interactive_probe_error=${String(cause)}`);
      supportsExclusiveInteractiveSlot = false;
    }

    const recommendedMode: WorkerIsolationMode =
      supportsOsUserPerProject && supportsExclusiveInteractiveSlot
        ? "os_user_and_exclusive_slot"
        : "one_worker_per_project";
    details.push(`recommended_mode=${recommendedMode}`);

    const result: HostIsolationProbeResult = {
      os,
      supportsOsUserPerProject,
      supportsExclusiveInteractiveSlot,
      recommendedMode,
      details,
      probedAtMs: now(),
    };
    cachedProbeByOs.set(os, result);
    return result;
  };

  const resolveActiveProbe = (): HostIsolationProbeResult => {
    const os = options?.hostOs ?? detectWorkerOsFromPlatform(adapter.platform());
    return cachedProbeByOs.get(os) ?? probeHostSync(os);
  };

  const teardownInteractiveSlot = (slotId: SlotId) => {
    if (slotId.trim().length === 0) {
      throw new IsolationProbeError({
        reason: "invalid_input",
        message: "slotId must be a non-empty string.",
      });
    }
    const probe = resolveActiveProbe();
    // R2-S2-13: Scope interactive teardown strictly to the target slot directory (and any
    // interactive dir explicitly bound to this slotId); NEVER glob-delete other projects' dirs!
    const slotDir = NodePath.join(rootDir, "slots", sanitizeSlotSlug(slotId));
    const targetDirs = new Set<string>([slotDir]);
    const boundInteractiveDir = interactiveDirBySlotId.get(slotId);
    if (boundInteractiveDir !== undefined) {
      targetDirs.add(boundInteractiveDir);
    }

    let wipedBrowserProfile = true;
    let wipedSimulatorData = true;
    let wipedTempDir = true;

    for (const dir of targetDirs) {
      const browserProfileDir = NodePath.join(dir, "browser-profile");
      const tempDir = NodePath.join(dir, "tmp");

      adapter.removePath(browserProfileDir);
      if (adapter.pathExists(browserProfileDir)) {
        wipedBrowserProfile = false;
      }

      if (!adapter.eraseSimulatorData(probe.os, dir)) {
        wipedSimulatorData = false;
      }

      adapter.removePath(tempDir);
      if (adapter.pathExists(tempDir)) {
        wipedTempDir = false;
      }

      // Keep the simulator identity and binding until a retry confirms erasure.
      if (dir !== slotDir && wipedSimulatorData) {
        adapter.removePath(dir);
        if (adapter.pathExists(dir)) {
          wipedTempDir = false;
        }
      }
    }
    const wipedClipboard = adapter.clearClipboard(probe.os);
    const clean = wipedBrowserProfile && wipedSimulatorData && wipedClipboard && wipedTempDir;

    if (!clean) {
      throw new IsolationProbeError({
        reason: "teardown_failed",
        message: `Interactive slot ${slotId} teardown incomplete (browser=${wipedBrowserProfile}, simulator=${wipedSimulatorData}, clipboard=${wipedClipboard}, tmp=${wipedTempDir}).`,
      });
    }

    interactiveDirBySlotId.delete(slotId);
    return {
      slotId,
      wipedBrowserProfile,
      wipedSimulatorData,
      wipedClipboard,
      wipedTempDir,
      clean,
      completedAtMs: now(),
    } satisfies InteractiveSlotTeardownReport;
  };

  return IsolationProbePort.of({
    probeHost: Effect.fn("IsolationProbe.probeHost")((os: WorkerOs) =>
      Effect.try({
        try: () => probeHostSync(os),
        catch: (cause) =>
          isIsolationProbeError(cause)
            ? cause
            : new IsolationProbeError({
                reason: "unsupported_host",
                message: `Failed to probe host isolation capabilities for ${os}: ${String(cause)}`,
              }),
      }),
    ),

    prepareProjectBoundary: Effect.fn("IsolationProbe.prepareProjectBoundary")(function* (
      projectId: ProjectId,
      poolKind: SlotPoolKind,
      slotId?: SlotId,
    ) {
      let pendingWorkspaceDir: string | undefined;
      return yield* Effect.try({
        try: () => {
          if (projectId.trim().length === 0) {
            throw new IsolationProbeError({
              reason: "invalid_input",
              message: "projectId must be a non-empty string.",
            });
          }
          const probe = resolveActiveProbe();
          const slug = sanitizeProjectSlug(projectId);
          const poolDir = NodePath.join(rootDir, "projects", slug, poolKind);
          const workspaceDir =
            slotId === undefined
              ? poolDir
              : NodePath.join(
                  poolDir,
                  NodeCrypto.createHash("sha256").update(slotId).digest("hex"),
                );

          // Interactive slots perform a pre-lease clean boot wiping any stale profile/temp state.
          if (poolKind === "interactive") {
            if (slotId !== undefined && interactiveDirBySlotId.has(slotId)) {
              teardownInteractiveSlot(slotId);
            }
            if (slotId !== undefined) interactiveDirBySlotId.set(slotId, workspaceDir);
            const browser = NodePath.join(workspaceDir, "browser-profile");
            const temp = NodePath.join(workspaceDir, "tmp");
            adapter.removePath(browser);
            adapter.removePath(temp);
            const simulatorClean = adapter.eraseSimulatorData(probe.os, workspaceDir);
            const clipboardClean = adapter.clearClipboard(probe.os);
            if (
              !simulatorClean ||
              !clipboardClean ||
              adapter.pathExists(browser) ||
              adapter.pathExists(temp)
            ) {
              throw new IsolationProbeError({
                reason: "boundary_prepare_failed",
                message: "Interactive workspace cleanup was not confirmed.",
              });
            }
          }

          // A restarted agent has no in-memory binding for the previous checkout.
          // Only a leased slot owns this directory. Without a slot it is the shared pool root.
          if (slotId !== undefined) pendingWorkspaceDir = workspaceDir;
          if (slotId !== undefined && adapter.pathExists(workspaceDir)) {
            try {
              adapter.removePath(workspaceDir);
              if (adapter.pathExists(workspaceDir)) throw new Error("Workspace remains");
            } catch {
              throw new IsolationProbeError({
                reason: "boundary_prepare_failed",
                message: "The previous slot workspace could not be removed.",
              });
            }
          }
          adapter.ensureDir0700(workspaceDir);
          const mode = adapter.readMode(workspaceDir);
          if (mode !== PRIVATE_DIR_MODE) {
            throw new IsolationProbeError({
              reason: "boundary_prepare_failed",
              message: `Workspace directory ${workspaceDir} permissions expected 0700 but observed ${mode === null ? "missing" : mode.toString(8)}.`,
            });
          }

          const { scrubbedKeys } = scrubEnvironment(adapter.getProcessEnv());
          const osUser =
            probe.recommendedMode === "os_user_and_exclusive_slot" && poolKind === "headless"
              ? formatProjectOsUser(projectId)
              : null;

          return {
            projectId,
            poolKind,
            isolationMode: probe.recommendedMode,
            osUser,
            workspaceDir,
            scrubbedEnvKeys: scrubbedKeys,
            preparedAtMs: now(),
          } satisfies PreparedProjectBoundary;
        },
        catch: (cause) => {
          const error = isIsolationProbeError(cause)
            ? cause
            : new IsolationProbeError({
                reason: "boundary_prepare_failed",
                message: `Failed to prepare ${poolKind} boundary for ${projectId}: ${String(cause)}`,
              });
          return pendingWorkspaceDir === undefined
            ? error
            : new IsolationProbeError({
                reason: error.reason,
                message: error.message,
                pendingWorkspaceDir,
              });
        },
      });
    }),

    teardownInteractiveSlot: Effect.fn("IsolationProbe.teardownInteractiveSlot")((slotId: SlotId) =>
      Effect.try({
        try: () => teardownInteractiveSlot(slotId),
        catch: (cause) =>
          isIsolationProbeError(cause)
            ? cause
            : new IsolationProbeError({
                reason: "teardown_failed",
                message: `Interactive slot ${slotId} teardown failed: ${String(cause)}`,
              }),
      }),
    ),
  });
}

/** Creates an Effect Layer providing `IsolationProbePort` with optional custom options. */
export const makeLayer = (options?: IsolationProbeOptions): Layer.Layer<IsolationProbePort> =>
  Layer.succeed(IsolationProbePort, makeIsolationProbe(options));

/** Live Effect Layer providing `IsolationProbePort` for C1 Wave 2 runtime wiring. */
export const layer: Layer.Layer<IsolationProbePort> = makeLayer();
