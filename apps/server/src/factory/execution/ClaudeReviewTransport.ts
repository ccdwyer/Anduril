// oxlint-disable effecttsgo/node-builtin-import -- execFile bounds both pipes and kills the exact child on cancellation.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CLAUDE_NO_TOOLS } from "../../provider/Drivers/ClaudeHome.ts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { managedSettingsDir } from "../steering/SteeringClassifierModel.ts";
import {
  AgentTurnTransportError,
  AgentTurnTransportPort,
  type AgentTurnDispatchRequest,
} from "./ProviderMeteredDispatcher.ts";

export const REVIEW_INPUT_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_OPINION = 8000;
const MIN_VERSION = "2.1.350";

interface Reviewer {
  readonly binary: string;
  readonly instanceId: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly verifyGrant: (
    request: AgentTurnDispatchRequest,
  ) => Effect.Effect<boolean, AgentTurnTransportError>;
  readonly verifyPolicy: (
    request: AgentTurnDispatchRequest,
  ) => Effect.Effect<boolean, AgentTurnTransportError>;
}

const refuse = (message: string, definite = false) =>
  new AgentTurnTransportError({
    reason: "invalid_input",
    rejectedBeforeLaunch: "provider_failed",
    ...(definite ? { reviewRefused: true as const } : {}),
    message,
  });
const uncertain = () =>
  new AgentTurnTransportError({
    reason: "provider_error",
    message: "The second review did not finish with a verified receipt.",
    unresolvedReason: "The second review may have been charged. Its cost is still being checked.",
  });

const launchEnvironment = (source: NodeJS.ProcessEnv) => {
  const env: NodeJS.ProcessEnv = {
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_MAX_RETRIES: "0",
    DISABLE_AUTOUPDATER: "1",
  };
  for (const key of [
    "USER",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "CLAUDE_CONFIG_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "CLAUDE_CODE_CLIENT_CERT",
    "CLAUDE_CODE_CLIENT_KEY",
    "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
  ]) {
    if (source[key]) env[key] = source[key];
  }
  return env;
};

// Safe mode still loads built-in plugins. Reject new ones in the startup report.
const settings = JSON.stringify({
  disableAllHooks: true,
  autoMemoryEnabled: false,
  enabledPlugins: Object.fromEntries(
    ["agents-md", "telemetry", "privacy", "plugin-authoring", "flag-gate", "flag", "verbs"].map(
      (name) => [`cc-plugin-${name}@builtin`, false],
    ),
  ),
});
const flags = [
  "-p",
  "--safe-mode",
  "--restricted",
  "--setting-sources",
  "",
  "--settings",
  settings,
  ...CLAUDE_NO_TOOLS,
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--no-chrome",
  "--no-session-persistence",
  "--permission-mode",
  "dontAsk",
  "--max-turns",
  "1",
];

const invoke = (
  binary: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  stdin: string,
  timeout: number,
) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-opinion-")),
      catch: uncertain,
    }),
    (cwd) =>
      Effect.tryPromise({
        catch: uncertain,
        try: (signal) =>
          new Promise<{ stdout: string; exitCode: 0 | 1 }>((resolve, reject) => {
            const child = NodeChildProcess.execFile(
              binary,
              args,
              {
                cwd,
                env,
                signal,
                timeout,
                maxBuffer: MAX_OUTPUT_BYTES,
                killSignal: "SIGKILL",
                encoding: "utf8",
                windowsHide: true,
              },
              (error, stdout) => {
                if (error && error.code !== 1)
                  reject(new Error("Claude stopped before returning a receipt."));
                else resolve({ stdout, exitCode: error ? 1 : 0 });
              },
            );
            child.stdin?.on("error", () => child.kill("SIGKILL"));
            child.stdin?.end(stdin);
          }),
      }),
    (cwd) => Effect.promise(() => NodeFSP.rm(cwd, { recursive: true, force: true })),
  );

const probe = (...args: Parameters<typeof invoke>) =>
  invoke(...args).pipe(
    Effect.flatMap(({ stdout, exitCode }) =>
      exitCode === 0 ? Effect.succeed(stdout) : Effect.fail(uncertain()),
    ),
  );

const decodeEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal("system"),
        subtype: Schema.Literal("init"),
        claude_code_version: Schema.String,
        model: Schema.String,
        permissionMode: Schema.Literal("dontAsk"),
        tools: Schema.Tuple([]),
        skills: Schema.Tuple([]),
        plugins: Schema.Tuple([]),
        mcp_servers: Schema.Tuple([]),
        slash_commands: Schema.Tuple([]),
        hooks: Schema.optional(Schema.Tuple([])),
      }),
      Schema.Struct({ type: Schema.Literal("system"), subtype: Schema.Literal("ui_invalidate") }),
      Schema.Struct({ type: Schema.Literal("assistant"), local_command_source: Schema.String }),
      Schema.Struct({
        type: Schema.Literal("result"),
        subtype: Schema.Literal("success"),
        num_turns: Schema.Literal(0),
        total_cost_usd: Schema.Literal(0),
        is_error: Schema.Literal(false),
      }),
    ]),
  ),
);

// The CLI reports hook activity as separate system events. Reject every unrecognized event.
function isolatedStartup(listing: string, model: string, version: string) {
  let initialized = false;
  let finished = false;
  for (const line of listing.trim().split("\n")) {
    const event = decodeEvent(line);
    if (finished || event._tag === "None") return false;
    const item = event.value;
    if (item.type === "system" && item.subtype === "init") {
      if (initialized || item.model !== model || item.claude_code_version !== version) return false;
      initialized = true;
    } else if (item.type === "result") finished = initialized;
    else if (item.type === "assistant" && !initialized) return false;
  }
  return finished;
}

const binaryIdentity = (file: string) =>
  Effect.tryPromise({
    try: async () => {
      const stat = await NodeFSP.lstat(file, { bigint: true });
      return stat.isFile()
        ? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":")
        : null;
    },
    catch: () => refuse("Could not verify the Claude executable. Check Project setup."),
  });

const modelFlags = (request: AgentTurnDispatchRequest) => [
  "--model",
  request.model,
  ...(request.effort ? ["--effort", request.effort] : []),
];

const count = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const decodeReceipt = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("result"),
      num_turns: Schema.Literal(1),
      subtype: Schema.String,
      is_error: Schema.Boolean,
      result: Schema.optional(Schema.String),
      total_cost_usd: Schema.Finite,
      usage: Schema.Struct({
        input_tokens: count,
        output_tokens: count,
        cache_read_input_tokens: count,
        cache_creation_input_tokens: count,
      }),
      modelUsage: Schema.Record(
        Schema.String,
        Schema.Struct({
          inputTokens: count,
          outputTokens: count,
          cacheReadInputTokens: count,
          cacheCreationInputTokens: count,
          costUSD: Schema.Finite,
        }),
      ),
    }),
  ),
);

const signedIn = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ loggedIn: Schema.Boolean })),
);

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("result"),
      subtype: Schema.Literals(["success", "error_during_execution"]),
      api_error_status: count,
      is_error: Schema.Literal(true),
      num_turns: Schema.Literal(1),
      total_cost_usd: Schema.Literal(0),
      usage: Schema.Record(Schema.String, Schema.Json),
      modelUsage: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
);

const zero = Schema.Literal(0);
const completeZeroUsage = Schema.is(
  Schema.Struct({
    input_tokens: zero,
    output_tokens: zero,
    cache_creation_input_tokens: zero,
    cache_read_input_tokens: zero,
    output_tokens_details: Schema.Struct({ thinking_tokens: zero }),
    server_tool_use: Schema.Struct({ web_search_requests: zero, web_fetch_requests: zero }),
    cache_creation: Schema.Struct({
      ephemeral_1h_input_tokens: zero,
      ephemeral_5m_input_tokens: zero,
    }),
  }),
);

function noUsage(value: Schema.Json): boolean {
  if (typeof value === "number") return value === 0;
  if (!value || typeof value !== "object") return true;
  return Object.entries(value).every(([key, item]) =>
    /(tokens|requests)$/i.test(key) ? item === 0 : noUsage(item),
  );
}

function freeRefusal(stdout: string) {
  const decoded = decodeRefusal(stdout);
  if (decoded._tag === "None") return null;
  const { usage, modelUsage, api_error_status: status } = decoded.value;
  if ((status < 400 || status > 499) && status !== 529) return null;
  if (Object.keys(modelUsage).length || !completeZeroUsage(usage) || !noUsage(usage)) return null;
  switch (status) {
    case 429:
      return "Claude's usage limit was reached.";
    case 401:
    case 403:
      return "Claude refused the sign-in.";
    case 529:
      return "Claude was too busy.";
    default:
      return "Claude declined the second review. Nothing was charged.";
  }
}

const readReceipt = (model: string, stdout: string, exitCode: 0 | 1) => {
  if (exitCode === 1) {
    const errorMessage = freeRefusal(stdout);
    if (!errorMessage) return null;
    return {
      status: "failed" as const,
      text: "",
      errorMessage,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cancelledBeforePickup: true as const,
        providerReportedCostUsd: 0,
      },
    };
  }
  const decoded = decodeReceipt(stdout);
  if (decoded._tag === "None") return null;
  const { modelUsage, usage, total_cost_usd: cost, result, is_error, subtype } = decoded.value;
  const row = modelUsage[model];
  const inputTokens =
    usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
  if (
    !row ||
    Object.keys(modelUsage).length !== 1 ||
    row.costUSD !== cost ||
    cost <= 0 ||
    !Number.isSafeInteger(Math.round(cost * 1e6)) ||
    !Number.isSafeInteger(inputTokens) ||
    !inputTokens ||
    !usage.output_tokens ||
    row.inputTokens !== usage.input_tokens ||
    row.outputTokens !== usage.output_tokens ||
    row.cacheReadInputTokens !== usage.cache_read_input_tokens ||
    row.cacheCreationInputTokens !== usage.cache_creation_input_tokens
  )
    return null;
  const text =
    !is_error && subtype === "success" && result && result.length <= MAX_OPINION
      ? result.trim()
      : "";
  return {
    status: text ? ("completed" as const) : ("failed" as const),
    text,
    errorMessage: text ? null : "Claude did not return a usable second review.",
    usage: {
      inputTokens,
      outputTokens: usage.output_tokens,
      cachedInputTokens: usage.cache_read_input_tokens,
      providerReportedCostUsd: cost,
    },
  };
};

export const managedReviewPaths = (platform: NodeJS.Platform, username: string) => {
  const dir = managedSettingsDir(platform);
  const files = [
    NodePath.join(dir, "managed-mcp.json"),
    NodePath.join(dir, "managed-settings.json"),
    NodePath.join(dir, "managed-settings.d"),
  ];
  if (platform === "darwin")
    files.push(
      "/Library/Managed Preferences/com.anthropic.claudecode.plist",
      NodePath.join("/Library/Managed Preferences", username, "com.anthropic.claudecode.plist"),
    );
  return files;
};
const checkManaged = async (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  username: string,
) => {
  const files = managedReviewPaths(platform, username);
  const config =
    env.CLAUDE_CONFIG_DIR ?? NodePath.join(env.HOME ?? env.USERPROFILE ?? "", ".claude");
  files.push(NodePath.join(config, "remote-settings.json"));
  for (const file of files) {
    try {
      await NodeFSP.lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    return false;
  }
  return true;
};

export function makeClaudeReviewTransport(options: Reviewer): AgentTurnTransportPort["Service"] {
  const base = launchEnvironment(options.environment);
  const prepared = new WeakMap<
    object,
    { binary: string; identity: string; request: AgentTurnDispatchRequest }
  >();
  const authorize = Effect.fn("ClaudeReview.authorize")(function* (
    request: AgentTurnDispatchRequest,
  ) {
    if (!(yield* options.verifyGrant(request)) || !(yield* options.verifyPolicy(request)))
      return yield* refuse("Check the reviewer grant and project policy in Project setup.", true);
    const platform = yield* HostProcess.Platform;
    const username = yield* HostProcess.Username;
    const env = { ...base, USER: base.USER ?? username ?? undefined };
    if (
      platform === "win32" ||
      !username ||
      !(yield* Effect.tryPromise({
        try: () => checkManaged(env, platform, username),
        catch: () => refuse("Could not read managed Claude settings. Check Project setup."),
      }))
    )
      return yield* refuse(
        "Managed Claude settings prevent an isolated review. Check Project setup.",
        !!username,
      );
    return env;
  });
  return AgentTurnTransportPort.of({
    verifiesLaunch: true,
    // The launch marker is committed before spawn. A reserved row alone proves no launch.
    findReservation: Effect.fn("ClaudeReview.findReservation")(() => Effect.succeed(null)),
    preflight: Effect.fn("ClaudeReview.preflight")(function* (request) {
      if (
        !request.preparationKey ||
        request.providerFamily !== "claude" ||
        request.role !== "reviewer" ||
        request.threadId != null ||
        !NodePath.isAbsolute(options.binary) ||
        !options.instanceId ||
        !NodePath.isAbsolute(base.CLAUDE_CONFIG_DIR ?? base.HOME ?? "") ||
        !Number.isFinite(request.timeoutMs) ||
        request.timeoutMs < 1 ||
        !/^claude-[a-z0-9-]+$/.test(request.model) ||
        (request.effort !== undefined && !/^(low|medium|high|xhigh|max)$/.test(request.effort)) ||
        !request.prompt.trim() ||
        Buffer.byteLength(request.prompt) > REVIEW_INPUT_BYTES ||
        request.prompt.trimStart().startsWith("/")
      )
        return yield* refuse("Check the Claude reviewer and change size in Project setup.");
      const env = yield* authorize(request);
      const unavailable = () =>
        refuse("Could not verify the Claude reviewer. Check Project setup.");
      const binary = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(options.binary),
        catch: unavailable,
      });
      const identity = yield* binaryIdentity(binary);
      if (!identity) return yield* unavailable();
      const version = yield* probe(binary, env, ["--version"], "", 5000).pipe(
        Effect.mapError(unavailable),
      );
      const installed = /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/.exec(version.trim())?.[1];
      if (!installed || compareSemverVersions(installed, MIN_VERSION) < 0)
        return yield* refuse(
          `Update Claude Code to ${MIN_VERSION} or later for isolated reviews.`,
          !!installed,
        );
      const auth = yield* invoke(binary, env, ["auth", "status", "--json"], "", 5000).pipe(
        Effect.mapError(unavailable),
      );
      const status = signedIn(auth.stdout);
      if (status._tag === "None" || !status.value.loggedIn || auth.exitCode !== 0)
        return yield* refuse(
          "Sign in to Claude on this server.",
          status._tag === "Some" && !status.value.loggedIn,
        );
      const listing = yield* probe(
        binary,
        env,
        [
          ...flags,
          ...modelFlags(request),
          "--include-hook-events",
          "--output-format",
          "stream-json",
          "--verbose",
        ],
        "/context\n",
        10000,
      ).pipe(Effect.mapError(unavailable));
      if (
        !isolatedStartup(listing, request.model, installed) ||
        identity !== (yield* binaryIdentity(binary))
      )
        return yield* unavailable();
      prepared.set(request.preparationKey, { binary, identity, request });
      return { providerInstanceId: options.instanceId };
    }),
    dispatchTurn: Effect.fn("ClaudeReview.dispatchTurn")(function* (request) {
      const key = request.preparationKey;
      const pin = key ? prepared.get(key) : undefined;
      if (
        !key ||
        !pin ||
        !request.verifyLaunch ||
        !request.onAccepted ||
        request.providerInstanceId !== options.instanceId ||
        pin.request.dispatchId !== request.dispatchId ||
        pin.request.prompt !== request.prompt ||
        pin.request.model !== request.model ||
        pin.request.effort !== request.effort
      )
        return yield* refuse("Run the reviewer checks before starting a review.");
      prepared.delete(key);
      const env = yield* authorize(request);
      if (pin.identity !== (yield* binaryIdentity(pin.binary)))
        return yield* refuse("Claude changed during preflight. Check Project setup.");
      yield* request.verifyLaunch;
      const threadId = `factory-opinion:${request.dispatchId}`;
      const turnId = `opinion:${request.dispatchId}`;
      yield* request.onAccepted(threadId, turnId);
      const { stdout, exitCode } = yield* invoke(
        pin.binary,
        env,
        [...flags, "--output-format", "json", ...modelFlags(request)],
        request.prompt,
        Math.min(120000, request.timeoutMs),
      ).pipe(Effect.mapError(uncertain));
      const receipt = readReceipt(request.model, stdout, exitCode);
      if (!receipt) return yield* uncertain();
      return { threadId, turnId, ...receipt };
    }),
  });
}
