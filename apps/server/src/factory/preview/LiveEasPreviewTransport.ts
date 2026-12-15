// oxlint-disable effecttsgo/node-builtin-import -- Runs parameterized `eas` CLI commands via execFile without shell interpolation.
import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { OutboundSendError } from "../steering/OutboundEffectSender.ts";
import {
  DEFAULT_EAS_PREVIEW_TTL_MS,
  EAS_SUBMIT_EFFECT_TYPE,
  EAS_UPDATE_EFFECT_TYPE,
  sanitizeEasPreviewUrl,
  type EasEffectPayload,
  type EasPreviewTransport,
  type EasSubmissionRecord,
} from "./EasPreviewSender.ts";

export class LiveEasPreviewError extends Schema.TaggedError<LiveEasPreviewError>()(
  "LiveEasPreviewError",
  {
    reason: Schema.Literals([
      "invalid_config",
      "client_unavailable",
      "build_pending",
      "missing_token",
      "runtime_version_mismatch",
      "provenance_violation",
      "readback_inconclusive",
      "cli_failed",
      "invalid_response",
      "timeout",
    ]),
    message: Schema.String,
  },
) {}

export interface EasCliExecInput {
  readonly binary: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface EasCliExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type EasCliRunner = (input: EasCliExecInput) => Promise<EasCliExecResult>;

const DEFAULT_CLI_TIMEOUT_MS = 120_000;

const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const CHANNEL_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const NOT_FOUND_BRANCH_RE = /could not find branch "|branch .* not found/i;
const LISTED_MESSAGE_RE = /^"([^"]*)" \(.*\)$/s;
const asObject = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const runtimeOf = (entry: Record<string, unknown>) => {
  const runtime = entry.runtimeVersion ?? entry.runtime;
  return typeof runtime === "string" ? runtime.trim() : undefined;
};

const supportsPlatform = (entry: Record<string, unknown>, platform: string) => {
  const value = entry.platforms ?? entry.platform;
  const platforms = typeof value === "string" ? value.split(/[,\s]+/) : value;
  return (
    Array.isArray(platforms) &&
    platforms.some((p) => typeof p === "string" && p.toLowerCase() === platform)
  );
};

const receiptId = (value: unknown) =>
  typeof value === "string" &&
  /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value) &&
  !isSimulatorBinaryId(value)
    ? value
    : undefined;

/**
 * Default `eas` CLI runner using `NodeChildProcess.execFile` directly (zero shell interpolation).
 */
const defaultEasCliRunner: EasCliRunner = (input) =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      input.binary,
      [...input.args],
      {
        cwd: input.cwd,
        env: { ...input.env },
        timeout: input.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "EACCES" || error.killed) {
            reject(error);
            return;
          }
          const numericCode = typeof error.code === "number" ? error.code : 1;
          resolve({
            exitCode: numericCode,
            stdout: stdout ?? "",
            stderr: stderr || error.message,
          });
          return;
        }
        resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });

/**
 * Redacts explicit secrets and common password/token assignments from CLI stderr or preview text
 * so zero cleartext credentials ever appear in preview cards, logs, or errors.
 */
export const redactSensitivePreviewText = (
  text: string,
  secrets: ReadonlyArray<string> = [],
): string => {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(
    /((?:password|passwd|secret|expo_token|access_token|api_key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
    "$1[REDACTED]",
  );
  return out;
};

const extractFirstJson = (stdout: string): unknown => {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // EAS CLI sometimes prints warnings before the JSON payload; find first JSON array/object.
    const startIdx = trimmed.search(/[[{]/);
    if (startIdx < 0) return null;
    try {
      return JSON.parse(trimmed.slice(startIdx));
    } catch {
      return null;
    }
  }
};

const extractEntries = (payload: unknown): ReadonlyArray<Record<string, unknown>> | null => {
  const obj = asObject(payload);
  const list = Array.isArray(payload) ? payload : (obj?.currentPage ?? obj?.updates ?? obj?.builds);
  if (Array.isArray(list)) {
    return list.every((item): item is Record<string, unknown> => asObject(item) !== undefined)
      ? list
      : null;
  }
  return obj && (typeof obj.id === "string" || typeof obj.group === "string") ? [obj] : null;
};

const unwrapListedMessage = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const match = raw.match(LISTED_MESSAGE_RE);
  return match?.[1] ?? raw;
};

const isSimulatorBinaryId = (binaryId: string): boolean => {
  const lower = binaryId.trim().toLowerCase();
  return lower.startsWith("ios-sim-build:") || lower.startsWith("sim-");
};

/** Expo's fingerprint runtime policy sets the runtime version to the native fingerprint hash. */
const FINGERPRINT_RUNTIME_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const buildOperatorEnv = (
  projectDir: string,
  token: string,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> => {
  const env: Record<string, string> = {
    EXPO_TOKEN: token,
    EAS_NO_VCS: "1",
    EAS_PROJECT_ROOT: projectDir,
  };
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ"]) {
    const val = baseEnv[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
};

export interface LiveEasPreviewTransportOptions {
  /** Absolute path to the Expo project directory. */
  readonly projectDir: string;
  /** Production also requires a match against the server-owned candidate manifest. */
  readonly resolveCandidateWorkspace?: (payload: EasEffectPayload) => Effect.Effect<string | null>;
  /** Parameterized EAS project ID (never hardcoded). */
  readonly easProjectId: string;
  /** Parameterized Expo owner account slug for fallback expo.dev URL construction. */
  readonly ownerAccount?: string;
  /** Parameterized Expo project slug for fallback expo.dev URL construction. */
  readonly projectSlug?: string;
  /** Target platform (`"ios"` | `"android"`, default: `"ios"`). */
  readonly platform?: "ios" | "android";
  /** Default EAS build profile (e.g. `"factory-preview"`). */
  readonly defaultProfile?: string;
  /** Default EAS update channel / branch (e.g. `"preview"`). */
  readonly defaultChannel?: string;
  /** Target physical device `runtimeVersion` required for OTA update compatibility. */
  readonly targetDeviceRuntimeVersion?: string;
  /** Approved physical device binary ID (must NEVER be a local simulator binary ID). */
  readonly approvedBinaryId?: string;
  /** Expo operator token string or lazy supplier (never serialized into cards/logs). */
  readonly expoToken: string | (() => string | undefined);
  /** Path or binary name for `eas` CLI (default: `"eas"`). */
  readonly easBinary?: string;
  /** When `true`, passes `--skip-bundler --input-dir dist` to `eas update`. */
  readonly usePrebuiltDist?: boolean;
  /** Injectable CLI runner for deterministic unit tests (defaults to `execFile`). */
  readonly cliRunner?: EasCliRunner;
  /** CLI command timeout in ms (default: 120_000). */
  readonly cliTimeoutMs?: number;
  /** Preview URL expiration TTL in ms (default: `DEFAULT_EAS_PREVIEW_TTL_MS`). */
  readonly defaultTtlMs?: number;
  readonly nowMs?: () => number;
}

const mapEasError = (err: LiveEasPreviewError): OutboundSendError =>
  new OutboundSendError({
    operation: `eas.${err.reason}`,
    cause: err,
  });

/**
 * Parameterized live EAS preview transport (`submitBuild`, `publishUpdate`, `lookupByReadbackKey`).
 * Enforces runtimeVersion compatibility, pre-publish readback via `execFile`, strict simulator-vs-device
 * provenance separation (`deviceInstallVerified: false`), and zero cleartext credentials.
 */
export function makeLiveEasPreviewTransport(
  options: LiveEasPreviewTransportOptions,
): EasPreviewTransport {
  const cliRunner = options.cliRunner ?? defaultEasCliRunner;
  const cliTimeoutMs = options.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_EAS_PREVIEW_TTL_MS;
  const defaultPlatform = options.platform ?? "ios";
  const defaultProfile = options.defaultProfile ?? "factory-preview";
  const defaultChannel = options.defaultChannel ?? "preview";
  const easBinary = (options.easBinary ?? "eas").trim();

  const resolveToken = (): Effect.Effect<string, OutboundSendError> =>
    Effect.suspend(() => {
      const raw = typeof options.expoToken === "function" ? options.expoToken() : options.expoToken;
      const trimmed = raw?.trim() ?? "";
      if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) {
        return Effect.fail(
          mapEasError(
            new LiveEasPreviewError({
              reason: "missing_token",
              message: "EAS operator token is missing or invalid (single-line token required).",
            }),
          ),
        );
      }
      return Effect.succeed(trimmed);
    });

  const validateBaseConfig = (): Effect.Effect<void, OutboundSendError> =>
    Effect.suspend(() => {
      if (options.projectDir.trim().length === 0) {
        return Effect.fail(
          mapEasError(
            new LiveEasPreviewError({
              reason: "invalid_config",
              message: "LiveEasPreviewTransport requires a non-empty projectDir.",
            }),
          ),
        );
      }
      if (options.easProjectId.trim().length === 0) {
        return Effect.fail(
          mapEasError(
            new LiveEasPreviewError({
              reason: "invalid_config",
              message: "LiveEasPreviewTransport requires a parameterized easProjectId.",
            }),
          ),
        );
      }
      if (easBinary.length === 0 || /\s/.test(easBinary) || easBinary.includes("..")) {
        return Effect.fail(
          mapEasError(
            new LiveEasPreviewError({
              reason: "invalid_config",
              message: `Disallowed easBinary "${easBinary}".`,
            }),
          ),
        );
      }
      if (!PROFILE_RE.test(defaultProfile)) {
        return Effect.fail(
          mapEasError(
            new LiveEasPreviewError({
              reason: "invalid_config",
              message: `Invalid default EAS profile "${defaultProfile}".`,
            }),
          ),
        );
      }
      if (!CHANNEL_RE.test(defaultChannel)) {
        return Effect.fail(
          mapEasError(
            new LiveEasPreviewError({
              reason: "invalid_config",
              message: `Invalid default EAS channel "${defaultChannel}".`,
            }),
          ),
        );
      }
      return Effect.void;
    });

  const runEasCli = Effect.fn("LiveEasPreviewTransport.runEasCli")(function* (
    args: ReadonlyArray<string>,
    token: string,
    extraEnv: Readonly<Record<string, string>> = {},
  ) {
    return yield* Effect.tryPromise({
      try: () =>
        cliRunner({
          binary: easBinary,
          args,
          cwd: options.projectDir,
          env: { ...buildOperatorEnv(options.projectDir, token), ...extraEnv },
          timeoutMs: cliTimeoutMs,
        }),
      catch: (cause) =>
        mapEasError(
          new LiveEasPreviewError({
            reason: String(cause).toLowerCase().includes("timed out") ? "timeout" : "cli_failed",
            message:
              "EAS did not return a usable response. Check CLI access and reconcile the preview before retrying.",
          }),
        ),
    });
  });

  const resolvePreviewUrlFromEntry = (
    kind: "ios_device_build" | "eas_compatible_update",
    entry: Record<string, unknown>,
    id: string,
    groupId?: string,
  ): string => {
    const projectObj = asObject(entry.project) ?? asObject(entry.app);
    const ownerObj =
      projectObj?.["ownerAccount"] !== null && typeof projectObj?.["ownerAccount"] === "object"
        ? (projectObj["ownerAccount"] as Record<string, unknown>)
        : undefined;
    const owner =
      typeof ownerObj?.["name"] === "string" && SLUG_RE.test(ownerObj["name"])
        ? ownerObj["name"]
        : options.ownerAccount;
    const slug =
      typeof projectObj?.["slug"] === "string" && SLUG_RE.test(projectObj["slug"])
        ? projectObj["slug"]
        : options.projectSlug;

    if (owner !== undefined && slug !== undefined && SLUG_RE.test(owner) && SLUG_RE.test(slug)) {
      return kind === "ios_device_build"
        ? `https://expo.dev/accounts/${encodeURIComponent(owner)}/projects/${encodeURIComponent(slug)}/builds/${encodeURIComponent(id)}`
        : `https://expo.dev/accounts/${encodeURIComponent(owner)}/projects/${encodeURIComponent(slug)}/updates/${encodeURIComponent(groupId ?? id)}`;
    }
    return kind === "ios_device_build"
      ? `https://expo.dev/projects/${encodeURIComponent(options.easProjectId)}/builds/${encodeURIComponent(id)}`
      : `https://expo.dev/projects/${encodeURIComponent(options.easProjectId)}/updates/${encodeURIComponent(groupId ?? id)}`;
  };

  const failure = (reason: LiveEasPreviewError["reason"], message: string) =>
    mapEasError(new LiveEasPreviewError({ reason, message }));

  const decodeProfileFile = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
  const assertDeviceProfile = (name: string, platform: "ios" | "android") =>
    Effect.tryPromise({
      try: async () => {
        const file = NodePath.join(options.projectDir, "eas.json");
        if (!(await NodeFSP.lstat(file)).isFile()) throw new Error();
        const profiles = asObject(
          asObject(decodeProfileFile(await NodeFSP.readFile(file, "utf8")))?.build,
        );
        const seen = new Set<string>();
        let current: unknown = name;
        const chain: Array<Record<string, unknown>> = [];
        while (current !== undefined) {
          if (typeof current !== "string" || seen.has(current)) throw new Error();
          seen.add(current);
          if (!profiles || !Object.hasOwn(profiles, current)) throw new Error();
          const profile = asObject(profiles[current]);
          if (!profile) throw new Error();
          chain.push(profile);
          current = profile.extends;
        }
        const field = (key: string) => {
          for (const profile of chain) {
            const specific = asObject(profile[platform]);
            if (specific && Object.hasOwn(specific, key)) return specific[key];
          }
          return chain.find((profile) => Object.hasOwn(profile, key))?.[key];
        };
        if (
          field("developmentClient") !== true ||
          field("distribution") !== "internal" ||
          field("simulator") === true
        )
          throw new Error();
      },
      catch: () =>
        failure(
          "invalid_config",
          `Device builds are off until an owner sets up a build profile. In eas.json, give the "${name}" profile developmentClient: true and distribution: "internal" with simulator off, or set ${APP_ENV_PREFIX}FACTORY_EAS_PROFILE to a profile that has them (for apps/mobile that is "preview:dev", whose fingerprint runtime also lets it take updates).`,
        ),
    });

  const clientExpiry = (entry: Record<string, unknown>) =>
    entry.expirationDate == null
      ? Infinity
      : typeof entry.expirationDate === "string"
        ? Date.parse(entry.expirationDate)
        : Number.NaN;

  const checkBuild = (entry: Record<string, unknown>, payload: EasEffectPayload, nowMs: number) => {
    const status = String(entry.status).toLowerCase();
    if (["new", "in_queue", "in_progress", "pending_cancel"].includes(status)) {
      return failure(
        "build_pending",
        "The EAS build is still pending. Wait for it to finish, then reconcile this preview without submitting another build.",
      );
    }
    const project = asObject(entry.project) ?? asObject(entry.app);
    const artifact = asObject(entry.artifacts)?.buildUrl;
    if (!(clientExpiry(entry) > nowMs)) {
      return failure(
        "client_unavailable",
        "This EAS build has expired or has an invalid expiration date. Rebuild and install a current development client.",
      );
    }
    if (
      status !== "finished" ||
      project?.id !== options.easProjectId ||
      !receiptId(entry.id) ||
      !supportsPlatform(entry, payload.platform ?? defaultPlatform) ||
      entry.isForIosSimulator === true ||
      entry.simulator === true ||
      String(entry.distribution).toLowerCase() !== "internal" ||
      entry.developmentClient !== true ||
      typeof artifact !== "string" ||
      !URL.canParse(artifact) ||
      new URL(artifact).protocol !== "https:"
    ) {
      return failure(
        "client_unavailable",
        "Select a finished internal development client for this Expo project and device platform with a downloadable artifact. Register the iPhone before rebuilding if needed. Install the build before opening the update.",
      );
    }
    if (
      !runtimeOf(entry) ||
      (payload.runtimeVersion !== null && runtimeOf(entry) !== payload.runtimeVersion)
    ) {
      return failure(
        "runtime_version_mismatch",
        "The development client runtime is missing or differs from the candidate. Build and install a client for this runtime before opening the update.",
      );
    }
    return undefined;
  };

  const checkUpdate = (entry: Record<string, unknown>, payload: EasEffectPayload) => {
    if (!payload.runtimeVersion || runtimeOf(entry) !== payload.runtimeVersion) {
      return failure(
        "runtime_version_mismatch",
        "The update runtime is missing or differs from the candidate. Inspect the EAS update group before retrying.",
      );
    }
    if (
      (entry.projectId !== undefined && entry.projectId !== options.easProjectId) ||
      (entry.branchName !== undefined &&
        entry.branchName !== (payload.channel ?? defaultChannel)) ||
      !receiptId(entry.group) ||
      (entry.id !== undefined && !receiptId(entry.id)) ||
      !supportsPlatform(entry, payload.platform ?? defaultPlatform)
    ) {
      return failure(
        "invalid_response",
        "Verify the EAS update group and device platform before sharing this preview.",
      );
    }
    return undefined;
  };

  const recordFromBuildEntry = Effect.fn("LiveEasPreviewTransport.recordFromBuildEntry")(function* (
    entry: Record<string, unknown>,
    readbackKey: string,
    ttlMs: number,
  ) {
    const id = typeof entry["id"] === "string" ? entry["id"].trim() : "";
    if (id.length === 0) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "invalid_response",
          message: "EAS build response is missing a valid build id.",
        }),
      );
    }
    const rawUrl = resolvePreviewUrlFromEntry("ios_device_build", entry, id);
    const previewUrl = yield* sanitizeEasPreviewUrl(rawUrl);
    const now = options.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis;
    const runtimeVersion = runtimeOf(entry);
    const record: EasSubmissionRecord = {
      kind: "ios_device_build",
      easId: id,
      readbackKey,
      previewUrl,
      expiresAtMs: Math.min(now + ttlMs, clientExpiry(entry)),
      installableBinaryId: id,
      provenance: "eas_device_build",
      deviceInstallVerified: false,
      ...(runtimeVersion !== undefined ? { runtimeVersion } : {}),
    };
    return record;
  });

  const recordFromUpdateEntry = Effect.fn("LiveEasPreviewTransport.recordFromUpdateEntry")(
    function* (
      entry: Record<string, unknown>,
      readbackKey: string,
      ttlMs: number,
      clientExpiresAtMs: number,
      approvedBinaryId?: string,
    ) {
      const groupId = typeof entry["group"] === "string" ? entry["group"].trim() : undefined;
      const id =
        typeof entry["id"] === "string" && entry["id"].trim().length > 0
          ? entry["id"].trim()
          : (groupId ?? "");
      if (id.length === 0) {
        return yield* mapEasError(
          new LiveEasPreviewError({
            reason: "invalid_response",
            message: "EAS update response is missing a valid update id or group id.",
          }),
        );
      }
      const rawUrl = resolvePreviewUrlFromEntry("eas_compatible_update", entry, id, groupId);
      const previewUrl = yield* sanitizeEasPreviewUrl(rawUrl);
      const now = options.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis;
      const runtimeVersion = runtimeOf(entry);
      const record: EasSubmissionRecord = {
        kind: "eas_compatible_update",
        easId: id,
        readbackKey,
        previewUrl,
        expiresAtMs: Math.min(now + ttlMs, clientExpiresAtMs),
        provenance: "eas_ota_update",
        deviceInstallVerified: false,
        ...(runtimeVersion !== undefined ? { runtimeVersion } : {}),
        ...(groupId !== undefined && groupId.length > 0 ? { updateGroupId: groupId } : {}),
        ...(approvedBinaryId !== undefined ? { installableBinaryId: approvedBinaryId } : {}),
      };
      return record;
    },
  );

  const verifyClient = Effect.fn("LiveEasPreviewTransport.verifyClient")(function* (
    payload: EasEffectPayload,
    token: string,
  ) {
    const approvedBinaryId = options.approvedBinaryId ?? payload.approvedBinaryId;
    if (!approvedBinaryId || !receiptId(approvedBinaryId)) {
      return yield* failure(
        "client_unavailable",
        "Link the approved EAS development build to this preview. Install it on the registered device before opening the update.",
      );
    }
    const client = yield* runEasCli(["build:view", approvedBinaryId, "--json"], token);
    const build = asObject(extractFirstJson(client.stdout));
    if (client.exitCode !== 0 || !build || build.id !== approvedBinaryId) {
      return yield* failure(
        "client_unavailable",
        "Could not verify the approved development build. Check its EAS project, build ID and operator access.",
      );
    }
    if (!payload.nativeFingerprint?.trim()) {
      return yield* failure(
        "runtime_version_mismatch",
        "Verify the candidate native fingerprint against the device build before publishing an update.",
      );
    }
    const clientError = checkBuild(
      build,
      payload,
      options.nowMs?.() ?? (yield* Clock.currentTimeMillis),
    );
    if (clientError) return yield* clientError;
    // Only a fingerprint runtime changes with native code, so EAS never serves this update to a
    // binary that lacks it. An appVersion runtime is shared by builds with different native code.
    if (!FINGERPRINT_RUNTIME_RE.test(String(runtimeOf(build)))) {
      return yield* failure(
        "runtime_version_mismatch",
        'This development build\'s runtime version is not a native fingerprint, so an update could reach it without the native code it needs. Build the development client with the fingerprint runtime policy (for apps/mobile, the "preview:dev" profile), install it, then publish the update.',
      );
    }
    return clientExpiry(build);
  });

  const lookupExisting = Effect.fn("LiveEasPreviewTransport.lookupExisting")(function* (input: {
    readonly readbackKey: string;
    readonly effectType: typeof EAS_SUBMIT_EFFECT_TYPE | typeof EAS_UPDATE_EFFECT_TYPE;
    readonly payload: EasEffectPayload;
    readonly token: string;
  }) {
    const { payload, readbackKey, token } = input;
    const platform = payload.platform ?? defaultPlatform;
    const channel = payload.channel ?? defaultChannel;
    const ttlMs = payload.ttlMs ?? defaultTtlMs;
    const build = input.effectType === EAS_SUBMIT_EFFECT_TYPE;
    const project = yield* runEasCli(["project:info", "--json"], token);
    if (
      project.exitCode !== 0 ||
      asObject(extractFirstJson(project.stdout))?.id !== options.easProjectId
    ) {
      return yield* failure(
        "invalid_config",
        "Check the Expo project linked to this candidate and the operator's access. Its project ID must match the configured EAS project.",
      );
    }
    yield* assertCandidateSource(payload);
    const command = build
      ? ["build:list", "--platform", platform]
      : ["update:list", "--branch", channel];
    const response = yield* runEasCli(
      [...command, "--limit", "50", "--json", "--non-interactive"],
      token,
    );
    if (response.exitCode !== 0) {
      if (
        !build &&
        NOT_FOUND_BRANCH_RE.test(response.stderr) &&
        response.stderr.includes('"' + channel + '"')
      ) {
        return { _tag: "NotSent" } as const;
      }
      return { _tag: "Unknown" } as const;
    }
    const entries = extractEntries(extractFirstJson(response.stdout));
    if (!entries) return { _tag: "Unknown" } as const;
    if (
      entries.some(
        (entry) =>
          (!receiptId(entry.id) && !receiptId(entry.group)) ||
          (typeof entry.message !== "string" && entry.message != null),
      )
    )
      return { _tag: "Unknown" } as const;
    const matches = entries.filter((entry) =>
      unwrapListedMessage(entry.message)?.includes(readbackKey),
    );
    if (matches.length === 0) {
      return entries.length >= 50 ? ({ _tag: "Unknown" } as const) : ({ _tag: "NotSent" } as const);
    }
    const match = matches[0];
    if (
      !match ||
      matches.length !== 1 ||
      unwrapListedMessage(match.message) !== readbackKey + " " + payload.testedHead
    ) {
      return { _tag: "Unknown" } as const;
    }
    const invalid = build
      ? checkBuild(match, payload, options.nowMs?.() ?? (yield* Clock.currentTimeMillis))
      : checkUpdate(match, payload);
    if (invalid) return yield* invalid;
    if (build)
      return {
        _tag: "Found",
        record: yield* recordFromBuildEntry(match, readbackKey, ttlMs),
      } as const;
    yield* assertCandidateSource(payload);
    const clientExpiresAtMs = yield* verifyClient(payload, token);
    const record = yield* recordFromUpdateEntry(
      match,
      readbackKey,
      ttlMs,
      clientExpiresAtMs,
      options.approvedBinaryId ?? payload.approvedBinaryId,
    );
    return { _tag: "Found", record } as const;
  });

  const assertCandidateSource = Effect.fn("LiveEasPreviewTransport.assertCandidateSource")(
    function* (payload: EasEffectPayload) {
      const candidate = options.resolveCandidateWorkspace
        ? yield* options.resolveCandidateWorkspace(payload)
        : options.projectDir;
      let workspaceRemoved = false;
      yield* Effect.tryPromise({
        try: async () => {
          // Finished builds may have their workspace swept; that is not a stale input.
          workspaceRemoved =
            !!candidate &&
            (await NodeFSP.lstat(candidate).then(
              () => false,
              (error: NodeJS.ErrnoException) => error.code === "ENOENT",
            ));
          if (
            !candidate ||
            !NodePath.isAbsolute(options.projectDir) ||
            (await NodeFSP.realpath(options.projectDir)) !== (await NodeFSP.realpath(candidate))
          )
            throw new Error("Wrong candidate directory");
          const git = async (...args: string[]) =>
            (
              await NodeUtil.promisify(NodeChildProcess.execFile)(
                "git",
                ["--no-replace-objects", ...args],
                {
                  cwd: options.projectDir,
                  timeout: 10000,
                  env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: "0" },
                },
              )
            ).stdout.trim();
          // An ignored .env or an old untracked dist/ also changes Expo's export.
          const dirty = await git(
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--ignored=matching",
            "--",
            ".",
            ":(exclude)node_modules",
          );
          if (dirty || (await git("rev-parse", "--verify", "HEAD")) !== payload.testedHead) {
            throw new Error("Wrong candidate revision or modified Expo inputs");
          }
        },
        catch: () =>
          mapEasError(
            new LiveEasPreviewError({
              reason: "provenance_violation",
              message: workspaceRemoved
                ? "This build’s workspace was removed after it finished, so its preview cannot be published. Start a new build to publish a preview."
                : "This preview is stale or its Expo inputs changed. Refresh the request, verify the latest revision in a clean workspace and publish that candidate.",
            }),
          ),
      });
    },
  );

  const validateCandidatePayload = (
    payload: EasEffectPayload,
    approvedBinaryId: string | undefined,
  ): Effect.Effect<void, OutboundSendError> =>
    Effect.suspend(() => {
      if (
        (payload.channel && !CHANNEL_RE.test(payload.channel)) ||
        (payload.approvedBinaryId &&
          options.approvedBinaryId &&
          payload.approvedBinaryId !== options.approvedBinaryId)
      ) {
        return Effect.fail(
          failure(
            "provenance_violation",
            "Refresh the preview and use the approved device build and update branch.",
          ),
        );
      }
      const sha = payload.testedHead.trim();
      if (!COMMIT_SHA_RE.test(sha)) {
        return Effect.fail(
          mapEasError(
            new LiveEasPreviewError({
              reason: "invalid_config",
              message: `Candidate SHA "${payload.testedHead}" is not a valid commit hash.`,
            }),
          ),
        );
      }
      if (
        payload.easProjectId !== undefined &&
        payload.easProjectId.trim() !== options.easProjectId.trim()
      ) {
        return Effect.fail(
          mapEasError(
            new LiveEasPreviewError({
              reason: "invalid_config",
              message: `Payload easProjectId "${payload.easProjectId}" does not match configured easProjectId "${options.easProjectId}".`,
            }),
          ),
        );
      }
      if (
        approvedBinaryId !== undefined &&
        (isSimulatorBinaryId(approvedBinaryId) ||
          (isSimulatorBinaryId(payload.verifiedOnBinaryId) &&
            approvedBinaryId === payload.verifiedOnBinaryId))
      ) {
        return Effect.fail(
          mapEasError(
            new LiveEasPreviewError({
              reason: "provenance_violation",
              message: `Refusing to label simulator binary "${approvedBinaryId}" as an approved installable EAS device binary.`,
            }),
          ),
        );
      }
      return Effect.void;
    });

  const lookupByReadbackKey: EasPreviewTransport["lookupByReadbackKey"] = Effect.fn(
    "LiveEasPreviewTransport.lookupByReadbackKey",
  )(function* ({ readbackKey, effectType, payload }) {
    yield* validateBaseConfig();
    yield* validateCandidatePayload(payload, options.approvedBinaryId ?? payload.approvedBinaryId);
    yield* assertCandidateSource(payload);
    const token = yield* resolveToken();
    const result = yield* lookupExisting({ readbackKey, effectType, payload, token });
    // Absence on a provider page cannot rule out an accepted, still propagating send.
    if (result._tag !== "Found") return { _tag: "Unknown" } as const;
    yield* assertCandidateSource(payload);
    return result;
  });

  const submitBuild: EasPreviewTransport["submitBuild"] = Effect.fn(
    "LiveEasPreviewTransport.submitBuild",
  )(function* ({ readbackKey, payload }) {
    yield* validateBaseConfig();
    const token = yield* resolveToken();
    const platform = payload.platform ?? defaultPlatform;
    const profile = payload.profile ?? defaultProfile;
    const ttlMs = payload.ttlMs ?? defaultTtlMs;
    const approvedBinaryId = options.approvedBinaryId ?? payload.approvedBinaryId;

    if (!PROFILE_RE.test(profile)) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "invalid_config",
          message: `Invalid EAS build profile "${profile}".`,
        }),
      );
    }
    yield* validateCandidatePayload(payload, approvedBinaryId);

    yield* assertCandidateSource(payload);
    yield* assertDeviceProfile(profile, platform);
    // Pre-publish idempotent readback BEFORE triggering a paid EAS build.
    const existing = yield* lookupExisting({
      readbackKey,
      effectType: EAS_SUBMIT_EFFECT_TYPE,
      payload,
      token,
    });
    if (existing._tag === "Found") {
      yield* assertCandidateSource(payload);
      return { _tag: "Confirmed", record: existing.record } as const;
    }
    if (existing._tag === "Unknown") {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "readback_inconclusive",
          message: `Pre-submit eas build:list readback for "${readbackKey}" was inconclusive; refusing blind paid build submission.`,
        }),
      );
    }

    yield* assertCandidateSource(payload);
    const message = `${readbackKey} ${payload.testedHead}`;
    const res = yield* runEasCli(
      [
        "build",
        "--platform",
        platform,
        "--profile",
        profile,
        "--message",
        message,
        "--non-interactive",
        "--no-wait",
        "--json",
      ],
      token,
    );
    if (res.exitCode !== 0) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "cli_failed",
          message:
            "EAS build failed. Check operator access and reconcile the preview in Expo before retrying.",
        }),
      );
    }

    const entries = extractEntries(extractFirstJson(res.stdout));
    const buildEntry = entries?.find((entry) => supportsPlatform(entry, platform));
    if (buildEntry === undefined) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "invalid_response",
          message: `eas build returned no ${platform} build entry.`,
        }),
      );
    }

    if (buildEntry.message !== undefined && unwrapListedMessage(buildEntry.message) !== message) {
      return yield* failure(
        "invalid_response",
        "The build receipt belongs to a different revision. Reconcile the EAS build before sharing.",
      );
    }
    const invalid = checkBuild(
      buildEntry,
      payload,
      options.nowMs?.() ?? (yield* Clock.currentTimeMillis),
    );
    if (invalid) return yield* invalid;
    yield* assertCandidateSource(payload);
    const record = yield* recordFromBuildEntry(buildEntry, readbackKey, ttlMs);
    if (
      isSimulatorBinaryId(payload.verifiedOnBinaryId) &&
      record.installableBinaryId === payload.verifiedOnBinaryId
    ) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "provenance_violation",
          message: `EAS device build ID "${record.installableBinaryId}" cannot match local simulator binary "${payload.verifiedOnBinaryId}".`,
        }),
      );
    }

    return { _tag: "Confirmed", record } as const;
  });

  const publishUpdate: EasPreviewTransport["publishUpdate"] = Effect.fn(
    "LiveEasPreviewTransport.publishUpdate",
  )(function* ({ readbackKey, payload }) {
    yield* validateBaseConfig();
    const token = yield* resolveToken();
    const platform = payload.platform ?? defaultPlatform;
    const channel = payload.channel ?? defaultChannel;
    const ttlMs = payload.ttlMs ?? defaultTtlMs;
    const approvedBinaryId = options.approvedBinaryId ?? payload.approvedBinaryId;

    if (!CHANNEL_RE.test(channel)) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "invalid_config",
          message: `Invalid EAS update channel/branch "${channel}".`,
        }),
      );
    }
    yield* validateCandidatePayload(payload, approvedBinaryId);

    // Runtime version / fingerprint compatibility check BEFORE publishing an OTA update.
    if (payload.runtimeVersion === null || payload.runtimeVersion.trim().length === 0) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "runtime_version_mismatch",
          message: "Cannot publish an EAS OTA update without a concrete candidate runtimeVersion.",
        }),
      );
    }
    const targetDeviceRuntimeVersion =
      options.targetDeviceRuntimeVersion ?? payload.targetDeviceRuntimeVersion;
    if (
      targetDeviceRuntimeVersion !== undefined &&
      targetDeviceRuntimeVersion.trim().length > 0 &&
      payload.runtimeVersion.trim() !== targetDeviceRuntimeVersion.trim()
    ) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "runtime_version_mismatch",
          message: `EAS OTA runtimeVersion mismatch: candidate runtimeVersion "${payload.runtimeVersion}" does not match target device build runtimeVersion "${targetDeviceRuntimeVersion}".`,
        }),
      );
    }

    yield* assertCandidateSource(payload);
    // Pre-publish idempotent readback BEFORE triggering a new EAS update.
    const existing = yield* lookupExisting({
      readbackKey,
      effectType: EAS_UPDATE_EFFECT_TYPE,
      payload,
      token,
    });
    if (existing._tag === "Found") {
      yield* assertCandidateSource(payload);
      return { _tag: "Confirmed", record: existing.record } as const;
    }
    if (existing._tag === "Unknown") {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "readback_inconclusive",
          message: `Pre-publish eas update:list readback for "${readbackKey}" was inconclusive; refusing duplicate OTA publish.`,
        }),
      );
    }

    yield* assertCandidateSource(payload);
    const clientExpiresAtMs = yield* verifyClient(payload, token);
    yield* assertCandidateSource(payload);
    const message = `${readbackKey} ${payload.testedHead}`;
    const args: Array<string> = [
      "update",
      "--platform",
      platform,
      "--branch",
      channel,
      "--message",
      message,
      "--non-interactive",
      "--json",
    ];
    if (options.usePrebuiltDist === true) {
      args.push("--skip-bundler", "--input-dir", "dist");
    }

    // The device reports this from the running bundle; only an update bundles locally.
    const res = yield* runEasCli(args, token, {
      EXPO_PUBLIC_FACTORY_REVISION: payload.testedHead,
    });
    if (res.exitCode !== 0) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "cli_failed",
          message:
            "EAS update failed. Check operator access and reconcile the preview in Expo before retrying.",
        }),
      );
    }

    const entries = extractEntries(extractFirstJson(res.stdout));
    const updateEntry = entries?.find((entry) => supportsPlatform(entry, platform));
    if (updateEntry === undefined) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "invalid_response",
          message: `eas update returned no ${platform} update entry.`,
        }),
      );
    }

    if (updateEntry.message !== undefined && unwrapListedMessage(updateEntry.message) !== message) {
      return yield* failure(
        "invalid_response",
        "The update receipt belongs to a different revision. Reconcile the EAS update group before sharing.",
      );
    }
    const invalid = checkUpdate(updateEntry, payload);
    if (invalid) return yield* invalid;
    yield* assertCandidateSource(payload);
    const record = yield* recordFromUpdateEntry(
      updateEntry,
      readbackKey,
      ttlMs,
      clientExpiresAtMs,
      approvedBinaryId,
    );
    return { _tag: "Confirmed", record } as const;
  });

  return {
    submitBuild,
    publishUpdate,
    lookupByReadbackKey,
  };
}
