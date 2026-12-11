// @effect-diagnostics nodeBuiltinImport:off -- Runs parameterized `eas` CLI commands via execFile without shell interpolation.
import * as NodeChildProcess from "node:child_process";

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
const STDERR_TAIL_LIMIT = 500;
const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const CHANNEL_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const NOT_FOUND_BRANCH_RE = /could not find branch "|branch .* not found/i;
const LISTED_MESSAGE_RE = /^"([^"]*)" \(.*\)$/s;
const BUILD_FAILED_STATUSES = new Set(["errored", "canceled", "cancelled"]);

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
  if (Array.isArray(payload)) {
    return payload.filter(
      (item): item is Record<string, unknown> => item !== null && typeof item === "object",
    );
  }
  if (payload !== null && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    const list = obj["currentPage"] ?? obj["updates"] ?? obj["builds"];
    if (Array.isArray(list)) {
      return list.filter(
        (item): item is Record<string, unknown> => item !== null && typeof item === "object",
      );
    }
    if (typeof obj["id"] === "string" || typeof obj["group"] === "string") {
      return [obj];
    }
  }
  return null;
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
  ) {
    return yield* Effect.tryPromise({
      try: () =>
        cliRunner({
          binary: easBinary,
          args,
          cwd: options.projectDir,
          env: buildOperatorEnv(options.projectDir, token),
          timeoutMs: cliTimeoutMs,
        }),
      catch: (cause) =>
        mapEasError(
          new LiveEasPreviewError({
            reason: String(cause).toLowerCase().includes("timed out") ? "timeout" : "cli_failed",
            message: redactSensitivePreviewText(
              `eas ${args[0] ?? ""} execution failed: ${String(cause)}`,
              [token],
            ),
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
    const projectObj =
      entry["project"] !== null && typeof entry["project"] === "object"
        ? (entry["project"] as Record<string, unknown>)
        : undefined;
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

    if (
      typeof entry["buildDetailsPageUrl"] === "string" &&
      entry["buildDetailsPageUrl"].length > 0
    ) {
      return entry["buildDetailsPageUrl"];
    }
    if (typeof entry["url"] === "string" && entry["url"].length > 0) {
      return entry["url"];
    }
    if (owner !== undefined && slug !== undefined && SLUG_RE.test(owner) && SLUG_RE.test(slug)) {
      return kind === "ios_device_build"
        ? `https://expo.dev/accounts/${encodeURIComponent(owner)}/projects/${encodeURIComponent(slug)}/builds/${encodeURIComponent(id)}`
        : `https://expo.dev/accounts/${encodeURIComponent(owner)}/projects/${encodeURIComponent(slug)}/updates/${encodeURIComponent(groupId ?? id)}`;
    }
    return kind === "ios_device_build"
      ? `https://expo.dev/projects/${encodeURIComponent(options.easProjectId)}/builds/${encodeURIComponent(id)}`
      : `https://expo.dev/projects/${encodeURIComponent(options.easProjectId)}/updates/${encodeURIComponent(groupId ?? id)}`;
  };

  const entryMatchesReadbackKey = (
    entry: Record<string, unknown>,
    readbackKey: string,
  ): boolean => {
    const candidates: Array<string | null> = [
      unwrapListedMessage(entry["message"]),
      typeof entry["gitCommitMessage"] === "string" ? entry["gitCommitMessage"] : null,
      typeof entry["description"] === "string" ? entry["description"] : null,
      typeof entry["readbackKey"] === "string" ? entry["readbackKey"] : null,
    ];
    const metadata = entry["metadata"];
    if (metadata !== null && typeof metadata === "object") {
      const metaObj = metadata as Record<string, unknown>;
      if (typeof metaObj["readbackKey"] === "string") {
        candidates.push(metaObj["readbackKey"]);
      }
      if (typeof metaObj["message"] === "string") {
        candidates.push(metaObj["message"]);
      }
    }
    return candidates.some((text) => text !== null && text.includes(readbackKey));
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
    const runtimeVersion =
      typeof entry["runtimeVersion"] === "string" && entry["runtimeVersion"].trim().length > 0
        ? entry["runtimeVersion"].trim()
        : undefined;
    const record: EasSubmissionRecord = {
      kind: "ios_device_build",
      easId: id,
      readbackKey,
      previewUrl,
      expiresAtMs: now + ttlMs,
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
      const runtimeVersion =
        typeof entry["runtimeVersion"] === "string" && entry["runtimeVersion"].trim().length > 0
          ? entry["runtimeVersion"].trim()
          : undefined;
      const record: EasSubmissionRecord = {
        kind: "eas_compatible_update",
        easId: id,
        readbackKey,
        previewUrl,
        expiresAtMs: now + ttlMs,
        provenance: "eas_ota_update",
        deviceInstallVerified: false,
        ...(runtimeVersion !== undefined ? { runtimeVersion } : {}),
        ...(groupId !== undefined && groupId.length > 0 ? { updateGroupId: groupId } : {}),
        ...(approvedBinaryId !== undefined ? { installableBinaryId: approvedBinaryId } : {}),
      };
      return record;
    },
  );

  const lookupExisting = Effect.fn("LiveEasPreviewTransport.lookupExisting")(function* (input: {
    readonly readbackKey: string;
    readonly effectType: typeof EAS_SUBMIT_EFFECT_TYPE | typeof EAS_UPDATE_EFFECT_TYPE;
    readonly platform?: "ios" | "android";
    readonly channel?: string;
    readonly ttlMs?: number;
    readonly approvedBinaryId?: string;
  }) {
    yield* validateBaseConfig();
    const token = yield* resolveToken();
    const platform = input.platform ?? defaultPlatform;
    const channel = input.channel ?? defaultChannel;
    const ttlMs = input.ttlMs ?? defaultTtlMs;

    if (input.effectType === EAS_SUBMIT_EFFECT_TYPE) {
      const cliExit = yield* Effect.result(
        runEasCli(
          ["build:list", "--platform", platform, "--limit", "50", "--json", "--non-interactive"],
          token,
        ),
      );
      if (cliExit._tag === "Failure" || cliExit.success.exitCode !== 0) {
        return { _tag: "Unknown" } as const;
      }
      const entries = extractEntries(extractFirstJson(cliExit.success.stdout));
      if (entries === null) {
        return { _tag: "Unknown" } as const;
      }
      const match = entries.find((entry) => {
        const status = typeof entry["status"] === "string" ? entry["status"].toLowerCase() : "";
        if (BUILD_FAILED_STATUSES.has(status)) return false;
        const entryPlatform =
          typeof entry["platform"] === "string" ? entry["platform"].toLowerCase() : platform;
        if (entryPlatform !== platform) return false;
        return entryMatchesReadbackKey(entry, input.readbackKey);
      });
      if (match === undefined) {
        return { _tag: "NotSent" } as const;
      }
      const record = yield* recordFromBuildEntry(match, input.readbackKey, ttlMs);
      return { _tag: "Found", record } as const;
    }

    // EAS_UPDATE_EFFECT_TYPE
    const cliExit = yield* Effect.result(
      runEasCli(
        ["update:list", "--branch", channel, "--limit", "50", "--json", "--non-interactive"],
        token,
      ),
    );
    if (cliExit._tag === "Failure") {
      return { _tag: "Unknown" } as const;
    }
    if (cliExit.success.exitCode !== 0) {
      const combined = `${cliExit.success.stderr}\n${cliExit.success.stdout}`;
      if (NOT_FOUND_BRANCH_RE.test(combined)) {
        return { _tag: "NotSent" } as const;
      }
      return { _tag: "Unknown" } as const;
    }
    const entries = extractEntries(extractFirstJson(cliExit.success.stdout));
    if (entries === null) {
      return { _tag: "Unknown" } as const;
    }
    const match = entries.find((entry) => {
      const platformsRaw = entry["platforms"] ?? entry["platform"];
      if (typeof platformsRaw === "string" && platformsRaw.length > 0) {
        const tokens = platformsRaw.toLowerCase().replace(/,/g, " ").split(/\s+/).filter(Boolean);
        if (!tokens.includes(platform)) return false;
      }
      return entryMatchesReadbackKey(entry, input.readbackKey);
    });
    if (match === undefined) {
      return { _tag: "NotSent" } as const;
    }
    const record = yield* recordFromUpdateEntry(
      match,
      input.readbackKey,
      ttlMs,
      input.approvedBinaryId,
    );
    return { _tag: "Found", record } as const;
  });

  const validateCandidatePayload = (
    payload: EasEffectPayload,
    approvedBinaryId: string | undefined,
  ): Effect.Effect<void, OutboundSendError> =>
    Effect.suspend(() => {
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

  const lookupByReadbackKey: EasPreviewTransport["lookupByReadbackKey"] = ({
    readbackKey,
    effectType,
  }) =>
    lookupExisting({
      readbackKey,
      effectType,
      ...(options.approvedBinaryId !== undefined
        ? { approvedBinaryId: options.approvedBinaryId }
        : {}),
    });

  const submitBuild: EasPreviewTransport["submitBuild"] = Effect.fn(
    "LiveEasPreviewTransport.submitBuild",
  )(function* ({ readbackKey, payload }) {
    yield* validateBaseConfig();
    const token = yield* resolveToken();
    const platform = payload.platform ?? defaultPlatform;
    const profile = payload.profile ?? defaultProfile;
    const ttlMs = payload.ttlMs ?? defaultTtlMs;
    const approvedBinaryId = payload.approvedBinaryId ?? options.approvedBinaryId;

    if (!PROFILE_RE.test(profile)) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "invalid_config",
          message: `Invalid EAS build profile "${profile}".`,
        }),
      );
    }
    yield* validateCandidatePayload(payload, approvedBinaryId);

    // Pre-publish idempotent readback BEFORE triggering a paid EAS build.
    const existing = yield* lookupExisting({
      readbackKey,
      effectType: EAS_SUBMIT_EFFECT_TYPE,
      platform,
      ttlMs,
    });
    if (existing._tag === "Found") {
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
          message: redactSensitivePreviewText(
            `eas build failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(-STDERR_TAIL_LIMIT)}`,
            [token],
          ),
        }),
      );
    }

    const entries = extractEntries(extractFirstJson(res.stdout));
    const buildEntry = entries?.find((entry) => {
      const entryPlatform =
        typeof entry["platform"] === "string" ? entry["platform"].toLowerCase() : platform;
      return entryPlatform === platform;
    });
    if (buildEntry === undefined) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "invalid_response",
          message: `eas build returned no ${platform} build entry.`,
        }),
      );
    }

    const returnedRuntime =
      typeof buildEntry["runtimeVersion"] === "string" ? buildEntry["runtimeVersion"].trim() : null;
    if (
      payload.runtimeVersion !== null &&
      returnedRuntime !== null &&
      returnedRuntime.length > 0 &&
      returnedRuntime !== payload.runtimeVersion
    ) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "runtime_version_mismatch",
          message: `EAS build runtimeVersion "${returnedRuntime}" does not match candidate runtimeVersion "${payload.runtimeVersion}".`,
        }),
      );
    }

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
    const approvedBinaryId = payload.approvedBinaryId ?? options.approvedBinaryId;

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
      payload.targetDeviceRuntimeVersion ?? options.targetDeviceRuntimeVersion;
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

    // Pre-publish idempotent readback BEFORE triggering a new EAS update.
    const existing = yield* lookupExisting({
      readbackKey,
      effectType: EAS_UPDATE_EFFECT_TYPE,
      platform,
      channel,
      ttlMs,
      ...(approvedBinaryId !== undefined ? { approvedBinaryId } : {}),
    });
    if (existing._tag === "Found") {
      if (
        existing.record.runtimeVersion !== undefined &&
        existing.record.runtimeVersion !== payload.runtimeVersion
      ) {
        return yield* mapEasError(
          new LiveEasPreviewError({
            reason: "runtime_version_mismatch",
            message: `Existing EAS update "${existing.record.easId}" has runtimeVersion "${existing.record.runtimeVersion}", expected "${payload.runtimeVersion}".`,
          }),
        );
      }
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

    const res = yield* runEasCli(args, token);
    if (res.exitCode !== 0) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "cli_failed",
          message: redactSensitivePreviewText(
            `eas update failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(-STDERR_TAIL_LIMIT)}`,
            [token],
          ),
        }),
      );
    }

    const entries = extractEntries(extractFirstJson(res.stdout));
    const updateEntry = entries?.find((entry) => {
      const entryPlatform =
        typeof entry["platform"] === "string" ? entry["platform"].toLowerCase() : platform;
      return entryPlatform === platform;
    });
    if (updateEntry === undefined) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "invalid_response",
          message: `eas update returned no ${platform} update entry.`,
        }),
      );
    }

    const returnedRuntime =
      typeof updateEntry["runtimeVersion"] === "string"
        ? updateEntry["runtimeVersion"].trim()
        : null;
    if (
      returnedRuntime !== null &&
      returnedRuntime.length > 0 &&
      returnedRuntime !== payload.runtimeVersion
    ) {
      return yield* mapEasError(
        new LiveEasPreviewError({
          reason: "runtime_version_mismatch",
          message: `Published EAS update runtimeVersion "${returnedRuntime}" does not match expected runtimeVersion "${payload.runtimeVersion}".`,
        }),
      );
    }

    const record = yield* recordFromUpdateEntry(updateEntry, readbackKey, ttlMs, approvedBinaryId);
    return { _tag: "Confirmed", record } as const;
  });

  return {
    submitBuild,
    publishUpdate,
    lookupByReadbackKey,
  };
}
