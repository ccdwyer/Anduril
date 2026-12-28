import {
  type AuthEnvironmentScope,
  AuthStandardClientScopes,
  AuthAdministrativeClientScopes,
  AuthGrantScope,
} from "@t3tools/contracts/auth";
import { PortSchema } from "@t3tools/contracts/baseSchemas";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatHostForUrl, isWildcardHost } from "@t3tools/shared/hostClassification";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import {
  buildTailscaleHttpsBaseUrl,
  DEFAULT_TAILSCALE_SERVE_PORT,
  ensureTailscaleServe,
  readTailscaleServeRootHolder,
  readTailscaleServePortIsShareable,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { acquireServeLock } from "../environment/ServeLock.ts";
import { publishedTailscaleUrl } from "../environment/DirectEndpoints.ts";
import { agentShellMarker } from "./agentShell.ts";
import { listOwners, mintRecovery } from "../factory/roles/OwnerRecovery.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { readOwnerTable } from "../factory/roles/FirstOwner.ts";
import { FIRST_OWNER_PAIRING_LABEL } from "../persistence/AuthPairingLinks.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { resolveBaseDir } from "../os-jank.ts";
import {
  type FirstOwnerSetup,
  type PersistedServerRuntimeState,
  isProcessAlive,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  buildPairingUrl,
  isLoopbackHost,
  renderTerminalQrCode,
  resolveHeadlessConnectionString,
} from "../startupAccess.ts";
import { baseDirFlag, TtlFromString } from "./config.ts";
import { resolveHostCliCommand, resolveHostCliHint } from "./invocation.ts";
import * as Prompt from "effect/cli/Prompt";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Terminal from "effect/Terminal";

const WELL_KNOWN_ENVIRONMENT_PATH = "/.well-known/t3/environment";
const PAIR_PROBE_TIMEOUT = Duration.millis(2_500);
// Tailscale's first HTTPS request may take seconds to provision a certificate.
const TAILSCALE_PROBE_ATTEMPTS = 5;
const TAILSCALE_PROBE_RETRY_DELAY = Duration.seconds(1);

export type PairStateVariant = "userdata" | "dev";

// Only devUrl's presence selects dev state; its value is unused.
const DEV_VARIANT_PLACEHOLDER_URL = new URL("http://localhost");

export class NoRunningServerError extends Schema.TaggedError<NoRunningServerError>()(
  "NoRunningServerError",
  {
    checkedStatePaths: Schema.Array(Schema.String),
    inLinkedWorktree: Schema.Boolean,
    serveCommand: Schema.String,
    connectCommand: Schema.String,
  },
) {
  override get message(): string {
    return [
      "No running Anduril server found.",
      ...this.checkedStatePaths.map((statePath) => `  checked ${statePath}`),
      ...(this.inLinkedWorktree
        ? ["In a linked worktree, pass --base-dir to pair with a server outside it."]
        : []),
      `Start one with \`${this.serveCommand}\`, or connect this machine with Anduril Connect: \`${this.connectCommand}\`.`,
    ].join("\n");
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class IncompatibleServerProtocolError extends Schema.TaggedError<IncompatibleServerProtocolError>()(
  "IncompatibleServerProtocolError",
  {
    serverVersion: Schema.String,
    serverProtocolVersion: Schema.Number,
    pairCommand: Schema.String,
    updateCommand: Schema.String,
  },
) {
  override get message(): string {
    return [
      `The server (${this.serverVersion}) uses protocol ${this.serverProtocolVersion}. This CLI uses protocol ${ORCHESTRATION_PROTOCOL_VERSION}.`,
      this.serverProtocolVersion < ORCHESTRATION_PROTOCOL_VERSION
        ? `For Anduril, update the server on the computer running it with \`${this.updateCommand}\`. Restart it if you started it in a terminal.`
        : `For Anduril, update the CLI on this computer with \`${this.updateCommand}\`.`,
      `If running from source, update the older checkout. Retry with the updated CLI using \`${this.pairCommand}\`.`,
      "If the server runs T3 Code, use its matching CLI on the server computer to pair instead.",
    ].join("\n");
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleUnavailableError extends Schema.TaggedError<TailscaleUnavailableError>()(
  "TailscaleUnavailableError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    if (this.cause === "busy")
      return "Another address setup is in progress. Wait a moment and try again.";
    return "Could not talk to Tailscale. Is tailscaled running? Try `tailscale status`.";
  }
}

export class TailscaleStoppedError extends Schema.TaggedError<TailscaleStoppedError>()(
  "TailscaleStoppedError",
  {},
) {
  override get message(): string {
    return "Tailscale is stopped. Run `tailscale up`, then run this command again.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class MagicDnsNameMissingError extends Schema.TaggedError<MagicDnsNameMissingError>()(
  "MagicDnsNameMissingError",
  {},
) {
  override get message(): string {
    return "This machine has no MagicDNS name. Run `tailscale up` and enable MagicDNS.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleServeNotEnabledError extends Schema.TaggedError<TailscaleServeNotEnabledError>()(
  "TailscaleServeNotEnabledError",
  {},
) {
  override get message(): string {
    return "Tailscale Serve is not enabled on your tailnet. Enable HTTPS certificates at https://login.tailscale.com/admin/dns, then run this command again.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ServesOtherEnvironmentError extends Schema.TaggedError<ServesOtherEnvironmentError>()(
  "ServesOtherEnvironmentError",
  { servePort: Schema.Number },
) {
  override get message(): string {
    return `Tailscale Serve on HTTPS port ${String(this.servePort)} already fronts a different Anduril server. Pass --tailscale-serve-port to publish this one on another port.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleServeFailedError extends Schema.TaggedError<TailscaleServeFailedError>()(
  "TailscaleServeFailedError",
  { servePort: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `tailscale serve failed for HTTPS port ${String(this.servePort)}. Run \`tailscale serve --https=${String(this.servePort)} --bg <local-url>\` by hand to see why.`;
  }
}

export class TailscaleOperatorRequiredError extends Schema.TaggedError<TailscaleOperatorRequiredError>()(
  "TailscaleOperatorRequiredError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Tailscale refused the Serve config because this user is not its operator. Run `sudo tailscale set --operator=$USER` once, then run this command again.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleServeTargetRefusedError extends Schema.TaggedError<TailscaleServeTargetRefusedError>()(
  "TailscaleServeTargetRefusedError",
  { localHost: Schema.String },
) {
  override get message(): string {
    return `This Tailscale install can only proxy to localhost, and the server listens on ${this.localHost}. Restart it with \`--host 127.0.0.1\` or \`--host 0.0.0.0\`, then run this command again.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ServePortOccupiedError extends Schema.TaggedError<ServePortOccupiedError>()(
  "ServePortOccupiedError",
  { servePort: Schema.Number },
) {
  override get message(): string {
    return `HTTPS port ${String(this.servePort)} on the tailnet already serves something that is not an Anduril server. Pass --tailscale-serve-port to publish this one on another port.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class FirstOwnerFlagsError extends Schema.TaggedError<FirstOwnerFlagsError>()(
  "FirstOwnerFlagsError",
  { flag: Schema.Literals(["--scope", "--ttl", "--label"]) },
) {
  override get message(): string {
    return `--first-owner cannot be combined with ${this.flag}. A first-owner link always has full access, lasts 5 minutes and is labelled "${FIRST_OWNER_PAIRING_LABEL}".`;
  }
}

const FIRST_OWNER_REFUSALS = {
  factory_off: "Factory is off on this server, so there is no owner to become.",
  identity_provider:
    "This server signs people in with an identity provider, so the first owner is named in ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT instead.",
  initial_owner:
    "This server already names its first owner in ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT, so a link cannot claim ownership.",
  unknown:
    "This server did not say whether it can take a first owner. Restart it with this version of Anduril, then run this command again.",
  missing:
    "Factory has not finished starting on this server. Wait a moment, then run this command again.",
  owned: `Factory already has an owner. Ask them to invite you, or run this command again without --first-owner to connect a device.`,
} as const;

export class FirstOwnerUnavailableError extends Schema.TaggedError<FirstOwnerUnavailableError>()(
  "FirstOwnerUnavailableError",
  {
    reason: Schema.Literals(
      Object.keys(FIRST_OWNER_REFUSALS) as Array<keyof typeof FIRST_OWNER_REFUSALS>,
    ),
  },
) {
  override get message(): string {
    return FIRST_OWNER_REFUSALS[this.reason];
  }
}

const FIRST_OWNER_LINK_TTL = Duration.minutes(5);

const resolveDirectPairingBaseUrl = (
  state: PersistedServerRuntimeState,
  platform: NodeJS.Platform,
): string =>
  state.devUrl ??
  resolveHeadlessConnectionString(state.host, state.port, {
    privateNetworkOnly: state.privateNetworkOnly,
    platform,
  });

export class DevServerNotProxiableError extends Schema.TaggedError<DevServerNotProxiableError>()(
  "DevServerNotProxiableError",
  { devUrl: Schema.String },
) {
  override get message(): string {
    return `Tailscale Serve can only proxy plain-HTTP local targets, and this dev server runs at ${this.devUrl}. Pair without --tailscale instead.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

const isDevServerNotProxiableError = Schema.is(DevServerNotProxiableError);

/** Publish the single-origin web dev port, which proxies the backend. Serve requires HTTP targets. */
const resolveTailscaleLocalTarget = (
  state: PersistedServerRuntimeState,
): { readonly localPort: number; readonly localHost?: string } | DevServerNotProxiableError => {
  if (state.devUrl !== undefined) {
    const devUrl = new URL(state.devUrl);
    if (devUrl.protocol !== "http:") {
      return new DevServerNotProxiableError({ devUrl: state.devUrl });
    }
    const localPort = devUrl.port.length > 0 ? Number.parseInt(devUrl.port, 10) : 80;
    return devUrl.hostname !== "[::1]" && isLoopbackHost(devUrl.hostname)
      ? { localPort }
      : { localPort, localHost: devUrl.hostname };
  }
  if (state.host !== undefined && !isWildcardHost(state.host)) {
    return { localPort: state.port, localHost: formatHostForUrl(state.host) };
  }
  return { localPort: state.port };
};

const formatPairOutput = (input: {
  readonly serverLabel: string;
  readonly origin: string;
  readonly pairingUrl: string;
  readonly token: string;
  readonly expiresAt: DateTime.Utc;
  readonly notes: ReadonlyArray<string>;
}): string =>
  [
    `Pairing with ${input.serverLabel} (${input.origin}).`,
    "",
    renderTerminalQrCode(input.pairingUrl),
    "",
    `Pairing URL: ${input.pairingUrl}`,
    `App link: ${buildPairingAppLink(input.pairingUrl)}`,
    `Token: ${input.token}`,
    `Expires: ${DateTime.formatIso(input.expiresAt)}`,
    ...input.notes.flatMap((note) => ["", `Note: ${note}`]),
    "",
  ].join("\n");

type EnvironmentProbeResult =
  | { readonly _tag: "descriptor"; readonly descriptor: ExecutionEnvironmentDescriptor }
  | { readonly _tag: "unreachable" }
  | { readonly _tag: "path-not-mounted" }
  | { readonly _tag: "not-a-t3-server" };

// Tailscale Serve's reply for a path without a handler. It is Go's stock one, so other servers send it too.
const GO_NOT_FOUND_BODY = "404 page not found\n";

const probeEnvironmentDescriptor: (
  baseUrl: string,
) => Effect.Effect<EnvironmentProbeResult, never, HttpClient.HttpClient> = Effect.fn(
  "pair.probeEnvironmentDescriptor",
)(
  function* (baseUrl: string) {
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.get(new URL(WELL_KNOWN_ENVIRONMENT_PATH, baseUrl).toString());
    const response = yield* client.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeout(PAIR_PROBE_TIMEOUT),
      Effect.mapError(() => ({ _tag: "unreachable" }) as const),
    );
    // Gateway errors identify stale proxy mappings that pairing may repair.
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      return { _tag: "unreachable" } as const;
    }
    if (response.status === 404) {
      const body = yield* response.text.pipe(
        Effect.timeout(PAIR_PROBE_TIMEOUT),
        Effect.orElseSucceed(() => ""),
      );
      return {
        _tag: body === GO_NOT_FOUND_BODY ? "path-not-mounted" : "not-a-t3-server",
      } as const;
    }
    const descriptor = yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
      Effect.mapError(() => ({ _tag: "not-a-t3-server" }) as const),
    );
    return { _tag: "descriptor", descriptor } as const;
  },
  Effect.catch((outcome) => Effect.succeed(outcome)),
);

interface DiscoveredPairTarget {
  readonly baseDir: string;
  readonly variant: PairStateVariant;
  readonly state: PersistedServerRuntimeState;
  readonly descriptor: ExecutionEnvironmentDescriptor;
}

const discoverPairTarget = Effect.fn("pair.discoverPairTarget")(function* (
  explicitBaseDir: string | undefined,
) {
  const bases: Array<string> = [];
  let inLinkedWorktree = false;
  const hasExplicitBaseDir = explicitBaseDir !== undefined && explicitBaseDir.trim().length > 0;
  if (hasExplicitBaseDir) {
    bases.push(yield* resolveBaseDir(explicitBaseDir));
  } else {
    // Same precedence as dev-runner: inside a linked worktree only its own
    // `.t3` counts. Minting opens the target database with this checkout's
    // migrations, so falling back to the shared home could migrate the live
    // install with unreleased schema.
    const worktreeHome = yield* resolveWorktreeT3Home(yield* HostProcess.WorkingDirectory);
    if (worktreeHome !== undefined) {
      bases.push(worktreeHome);
      inLinkedWorktree = true;
    } else {
      const envHome = yield* Config.String("T3CODE_HOME").pipe(Config.option);
      bases.push(yield* resolveBaseDir(Option.getOrUndefined(envHome)));
    }
  }

  const checkedStatePaths: Array<string> = [];
  for (const baseDir of new Set(bases)) {
    for (const variant of ["userdata", "dev"] as const) {
      const derivedPaths = yield* ServerConfig.deriveServerPaths(
        baseDir,
        variant === "dev" ? DEV_VARIANT_PLACEHOLDER_URL : undefined,
        {},
      );
      const statePath = derivedPaths.serverRuntimeStatePath;
      checkedStatePaths.push(statePath);
      const state = yield* readPersistedServerRuntimeState(statePath);
      if (Option.isNone(state)) {
        continue;
      }
      // A dead server's port may be reused; do not mint tokens in its old database for another server.
      if (!isProcessAlive(state.value.pid)) {
        continue;
      }
      const probed = yield* probeEnvironmentDescriptor(state.value.origin);
      if (probed._tag !== "descriptor") {
        continue;
      }
      return {
        baseDir,
        variant,
        state: state.value,
        descriptor: probed.descriptor,
      } satisfies DiscoveredPairTarget;
    }
  }
  const baseDirArgs = hasExplicitBaseDir ? ["--base-dir", explicitBaseDir] : [];
  return yield* new NoRunningServerError({
    checkedStatePaths,
    inLinkedWorktree,
    serveCommand: (yield* resolveHostCliCommand("serve", baseDirArgs)).command,
    connectCommand: (yield* resolveHostCliCommand("connect", baseDirArgs)).command,
  });
});

/** Use the discovered state directory, independent of ambient config variables. */
const makePairServerConfig = Effect.fn(function* (input: {
  readonly target: DiscoveredPairTarget;
  readonly logLevel: ServerConfig.ServerConfig["Service"]["logLevel"];
}) {
  const { baseDir, variant, state } = input.target;
  // Worktree dev servers can use `userdata`; only the recorded devUrl marks a dev server.
  const devUrl = state.devUrl !== undefined ? new URL(state.devUrl) : undefined;
  const derivedPaths = yield* ServerConfig.deriveServerPaths(
    baseDir,
    variant === "dev" ? DEV_VARIANT_PLACEHOLDER_URL : undefined,
    {},
  );
  return ServerConfig.make({
    logLevel: input.logLevel,
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 1_000,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    mode: "web",
    port: state.port,
    host: state.host,
    cwd: process.cwd(),
    baseDir,
    ...derivedPaths,
    staticDir: undefined,
    devUrl,
    devAllowedOrigins: [],
    noBrowser: true,
    startupPresentation: "headless",
    desktopBootstrapToken: undefined,
    desktopTelemetryFd: undefined,
    desktopBrowserFd: undefined,
    desktopBrowserControlFd: undefined,
    desktopTelemetryControlFd: undefined,
    resourceMonitorPath: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: DEFAULT_TAILSCALE_SERVE_PORT,
  });
});

const awaitEnvironmentDescriptor = Effect.fn(function* (baseUrl: string) {
  let last: EnvironmentProbeResult = { _tag: "unreachable" };
  for (let attempt = 0; attempt < TAILSCALE_PROBE_ATTEMPTS; attempt += 1) {
    last = yield* probeEnvironmentDescriptor(baseUrl);
    if (last._tag === "descriptor") {
      return last;
    }
    yield* Effect.sleep(TAILSCALE_PROBE_RETRY_DELAY);
  }
  return last;
});

const resolveTailscalePairingBase = Effect.fn("pair.resolveTailscalePairingBase")(
  function* (input: { readonly target: DiscoveredPairTarget; readonly servePort: number }) {
    yield* acquireServeLock(input.target.baseDir).pipe(
      Effect.mapError((cause) => new TailscaleUnavailableError({ cause })),
    );
    const notes: Array<string> = [];
    const status = yield* readTailscaleStatus.pipe(
      Effect.mapError((cause) => new TailscaleUnavailableError({ cause })),
    );
    if (status.stopped) {
      return yield* new TailscaleStoppedError();
    }
    if (status.magicDnsName === null) {
      return yield* new MagicDnsNameMissingError();
    }
    // Without the capability `tailscale serve` blocks on an enablement URL
    // until it times out, which names neither the setting nor where to change it.
    if (status.httpsServeEnabled === false) {
      return yield* new TailscaleServeNotEnabledError();
    }
    const baseUrl = buildTailscaleHttpsBaseUrl({
      magicDnsName: status.magicDnsName,
      servePort: input.servePort,
    });

    // Only unreachable ports, free Serve roots or this environment's mappings are safe to reconfigure.
    const existing = yield* probeEnvironmentDescriptor(baseUrl);
    if (existing._tag === "descriptor") {
      if (existing.descriptor.environmentId !== input.target.descriptor.environmentId) {
        return yield* new ServesOtherEnvironmentError({ servePort: input.servePort });
      }
      // A dev backend also answers /.well-known, but /pair needs the web origin.
      if (input.target.state.devUrl === undefined) {
        return { baseUrl, notes };
      }
    }
    if (existing._tag === "not-a-t3-server") {
      return yield* new ServePortOccupiedError({ servePort: input.servePort });
    }
    // A listener the Serve config does not show may have sent the 404, and publishing would hide it.
    // Publishing would also end another app's Funnel on this port.
    if (existing._tag === "path-not-mounted") {
      const shareable = yield* readTailscaleServePortIsShareable(input.servePort).pipe(
        Effect.mapError((cause) => new TailscaleUnavailableError({ cause })),
      );
      if (!shareable) {
        return yield* new ServePortOccupiedError({ servePort: input.servePort });
      }
    }

    const localTarget = resolveTailscaleLocalTarget(input.target.state);
    if (isDevServerNotProxiableError(localTarget)) {
      return yield* localTarget;
    }
    // The probe above fails whenever this host cannot reach its own MagicDNS name, so the Serve
    // config, not the probe, decides whether the port is free.
    const platform = yield* HostProcess.Platform;
    const holder = yield* readTailscaleServeRootHolder(input.servePort, {
      host: (localTarget.localHost ?? "127.0.0.1").replace(/^\[|\]$/gu, ""),
      port: localTarget.localPort,
    }).pipe(Effect.mapError((cause) => new TailscaleUnavailableError({ cause })));
    if (holder === "other") {
      return yield* new ServePortOccupiedError({ servePort: input.servePort });
    }
    yield* ensureTailscaleServe({
      localPort: localTarget.localPort,
      servePort: input.servePort,
      ...(localTarget.localHost !== undefined ? { localHost: localTarget.localHost } : {}),
    }).pipe(
      Effect.mapError((cause) => {
        const diagnostic =
          cause._tag === "TailscaleCommandExitError" ? cause.stderrDiagnostic : undefined;
        if (diagnostic === "unsupported-target" && localTarget.localHost !== undefined) {
          return new TailscaleServeTargetRefusedError({ localHost: localTarget.localHost });
        }
        // Only Linux tailscaled has an operator; elsewhere a denial needs another fix.
        if (diagnostic === "permission-denied" && platform === "linux") {
          return new TailscaleOperatorRequiredError({ cause });
        }
        return new TailscaleServeFailedError({ servePort: input.servePort, cause });
      }),
    );
    notes.push(
      `Tailscale Serve now maps ${baseUrl} to this server and persists across restarts. Remove it with \`tailscale serve --https=${String(input.servePort)} --set-path=/ off\`.`,
    );

    const probed = yield* awaitEnvironmentDescriptor(baseUrl);
    if (probed._tag === "descriptor") {
      if (probed.descriptor.environmentId !== input.target.descriptor.environmentId) {
        return yield* new ServesOtherEnvironmentError({ servePort: input.servePort });
      }
    } else if (probed._tag === "not-a-t3-server") {
      return yield* new ServePortOccupiedError({ servePort: input.servePort });
    } else {
      notes.push(
        "The HTTPS endpoint has not answered yet. First use can take a moment while Tailscale provisions certificates.",
      );
    }
    return { baseUrl, notes };
  },
  Effect.scoped,
);

const mintPairingLink = Effect.fn("pair.mintPairingLink")(function* (input: {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly firstOwner: FirstOwnerSetup | undefined | false;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly ttl: Option.Option<Duration.Duration>;
  readonly label: Option.Option<string>;
}) {
  return yield* Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    if (input.firstOwner === false) {
      const issued = yield* environmentAuth.createPairingLink({
        scopes: input.scopes,
        subject: "one-time-token",
        ...(Option.isSome(input.ttl) ? { ttl: input.ttl.value } : {}),
        label: Option.getOrElse(input.label, () => "t3 pair"),
      });
      // Only a hint: the claim itself checks the server again.
      const offer =
        (yield* readOwnerTable().pipe(Effect.orElseSucceed(() => "owned" as const))) === "empty";
      return { ...issued, offerFirstOwner: offer };
    }
    // Running this command needs this machine's server home, the same local access the startup
    // link proves, so it mints that link again: administrator scopes, the same short life, and the
    // same exemption from a policy that keeps clients local. The label makes redeeming it fail
    // once Factory has a principal, whatever the timing.
    if (input.firstOwner !== "eligible")
      return yield* new FirstOwnerUnavailableError({ reason: input.firstOwner ?? "unknown" });
    const owners = yield* readOwnerTable();
    if (owners !== "empty") return yield* new FirstOwnerUnavailableError({ reason: owners });
    const issued = yield* environmentAuth.createPairingLink({
      scopes: AuthAdministrativeClientScopes,
      subject: EnvironmentAuth.INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
      ttl: FIRST_OWNER_LINK_TTL,
      label: FIRST_OWNER_PAIRING_LABEL,
      purpose: "startup",
    });
    return { ...issued, offerFirstOwner: false };
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(input.config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, input.config.logLevel)),
      ),
    ),
  );
});

const ttlFlag = Flag.String("ttl").pipe(
  Flag.withSchema(TtlFromString),
  Flag.withDescription(
    "Token TTL, for example `5m`, `1h`, or `15 minutes`. Defaults to 5 minutes.",
  ),
  Flag.optional,
);

const labelFlag = Flag.String("label").pipe(
  Flag.withDescription("Optional label shown in the server's connections list."),
  Flag.optional,
);

const tailscaleFlag = Flag.Boolean("tailscale").pipe(
  Flag.withDescription(
    "Publish the server over Tailscale Serve HTTPS and pair through the tailnet URL.",
  ),
  Flag.withDefault(false),
);

const tailscaleServePortFlag = Flag.Int("tailscale-serve-port").pipe(
  Flag.withSchema(PortSchema),
  Flag.withDescription("HTTPS port for Tailscale Serve when --tailscale is enabled."),
  Flag.withDefault(DEFAULT_TAILSCALE_SERVE_PORT),
);

// Kept raw so "no --scope" comes from the parser, never from comparing scope lists.
const scopesFlag = Flag.Literals("scope", AuthGrantScope.literals).pipe(
  Flag.withDescription(
    `Authorization scope to grant. Repeat for multiple scopes; replaces the default set: ${AuthStandardClientScopes.join(", ")}.`,
  ),
  Flag.atLeast(0),
);

const firstOwnerFlag = Flag.Boolean("first-owner").pipe(
  Flag.withDescription(
    "Mint a 5-minute link that lets the browser that opens it become Factory's first owner. Works only while Factory has no owner.",
  ),
  Flag.withDefault(false),
);

class RecoveryError extends Schema.TaggedError<RecoveryError>()("RecoveryError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const recoveryError = (detail: string) => new RecoveryError({ detail });

const confirmRecovery = Effect.fn("pair.confirmRecovery")(function* (
  state: PersistedServerRuntimeState,
  config: ServerConfig.ServerConfig["Service"],
) {
  if (!state.ownerRecovery || !state.firstOwner)
    return yield* recoveryError(
      "This server does not support owner recovery. Update and restart it, then try again.",
    );
  if (state.firstOwner === "factory_off")
    return yield* recoveryError("Factory is off on this server.");
  if (state.firstOwner !== "eligible")
    return yield* recoveryError(
      state.firstOwner === "identity_provider"
        ? "Sign in with the identity provider configured on this server."
        : "Sign in as the initial owner configured on this server.",
    );
  const database = SqlitePersistence.layerCliConfig.pipe(Layer.provide(ServerConfig.layer(config)));
  const owners = yield* listOwners().pipe(
    Effect.provide(database),
    Effect.mapError(() =>
      recoveryError("Could not read project owners. Check the server and try again."),
    ),
  );
  if (!owners.length)
    return yield* recoveryError(
      "No project owner with a saved session was found. If this is a new server, replace --recover-owner with --first-owner.",
    );
  const choices = owners.map((owner) => ({
    title: [
      owner.shortId ? `${owner.displayName} (#${owner.shortId})` : owner.displayName,
      owner.titles.join(", ") || "All projects",
      ...(!owner.lastConnected || owner.shortId ? [`Signed in ${owner.issued}`] : []),
      ...(owner.lastConnected ? [`Last connected ${owner.lastConnected}`] : []),
      ...(owner.revoked
        ? [
            `This session was signed out on ${owner.revoked}. An administrator may have signed it out.`,
          ]
        : []),
    ].join(" · "),
    value: owner.snapshot,
  }));
  const selected =
    choices.length === 1
      ? choices[0]!.value
      : yield* Prompt.run(
          Prompt.Select({ message: "Whose access do you want to recover?", choices }),
        );
  const name = choices.find((choice) => choice.value === selected)!.title;
  const answer = yield* Prompt.run(
    Prompt.String({
      message: `${name}\nRecover access for this owner? Their other browsers will be signed out when the link is confirmed. Type RECOVER to continue`,
    }),
  );
  if (answer !== "RECOVER") return yield* recoveryError("Cancelled. No recovery link was created.");
  return mintRecovery(selected).pipe(
    Effect.provide(database),
    Effect.mapError(() =>
      recoveryError("Could not recover this owner. Check their access and try again."),
    ),
  );
});

export const recoveryAddresses = Effect.fn("pair.recoveryAddresses")(function* (
  state: PersistedServerRuntimeState,
  environmentId: string,
  pairingBaseUrl: string,
) {
  const addresses = new Set([
    new URL(state.devUrl ?? state.origin).origin,
    new URL(pairingBaseUrl).origin,
  ]);
  if (state.tailscaleServePort) {
    const published = yield* publishedTailscaleUrl(environmentId, state.tailscaleServePort);
    if (Option.isSome(published)) addresses.add(new URL(published.value).origin);
  }
  const tunnel = state.connectTunnel;
  if (tunnel && !tunnel.unreachable && isProcessAlive(tunnel.pid)) {
    const origin = `https://${tunnel.hostname}`;
    const probe = yield* probeEnvironmentDescriptor(origin);
    if (probe._tag === "descriptor" && probe.descriptor.environmentId === environmentId)
      addresses.add(origin);
  }
  return [...addresses];
});

const recoveryOutput = (addresses: readonly string[], credential: string) => {
  const lines = addresses.map((origin) => {
    const url = new URL("/pair", origin);
    url.hash = new URLSearchParams({ recoverOwner: credential }).toString();
    const label = isLoopbackHost(url.hostname)
      ? addresses.length === 1
        ? "This link works only on this computer"
        : "On this computer"
      : url.protocol === "https:"
        ? "Remote browser"
        : "On your trusted network";
    return `${label}  ${url.href}`;
  });
  return `Keep this private. Open one link within 5 minutes. It works once.\n${lines.join("\n")}\n`;
};

export const pairCommand = Command.make("pair", {
  baseDir: baseDirFlag,
  firstOwner: firstOwnerFlag,
  recoverOwner: Flag.Boolean("recover-owner").pipe(
    Flag.withDescription("Restore a project owner's access from the server's own terminal."),
    Flag.withDefault(false),
  ),
  scopes: scopesFlag,
  ttl: ttlFlag,
  label: labelFlag,
  tailscale: tailscaleFlag,
  tailscaleServePort: tailscaleServePortFlag,
}).pipe(
  Command.withDescription(
    "Mint a pairing token for a running Anduril server and print it as a QR code.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const cliLogLevel = yield* GlobalFlag.LogLevel;
      const logLevel = Option.getOrElse(cliLogLevel, () => "Warn" as const);

      if (flags.recoverOwner) {
        if (agentShellMarker(yield* HostProcess.Environment))
          return yield* recoveryError(
            "Owner recovery cannot run inside an agent's shell. Run it in your own terminal on the server.",
          );
        if (!(process.stdin.isTTY && process.stdout.isTTY))
          return yield* recoveryError(
            "Run owner recovery in your own terminal without redirecting input or output.",
          );
        if (
          flags.firstOwner ||
          flags.scopes.length ||
          Option.isSome(flags.ttl) ||
          Option.isSome(flags.label)
        )
          return yield* recoveryError(
            "Run this command again with --recover-owner and no other pairing options.",
          );
      }
      if (flags.firstOwner && flags.scopes.length > 0)
        return yield* new FirstOwnerFlagsError({ flag: "--scope" });
      if (flags.firstOwner && Option.isSome(flags.ttl))
        return yield* new FirstOwnerFlagsError({ flag: "--ttl" });
      if (flags.firstOwner && Option.isSome(flags.label))
        return yield* new FirstOwnerFlagsError({ flag: "--label" });

      const explicitBaseDir = Option.getOrUndefined(flags.baseDir);
      const target = yield* discoverPairTarget(explicitBaseDir);
      // Each protocol keeps auth in its own database, so a token minted here
      // for another protocol's server would never be accepted by it. Refuse
      // before any local layer opens (and migrates) that database.
      const serverProtocolVersion = target.descriptor.orchestrationProtocolVersion ?? 1;
      if (serverProtocolVersion !== ORCHESTRATION_PROTOCOL_VERSION) {
        return yield* new IncompatibleServerProtocolError({
          serverVersion: target.descriptor.serverVersion,
          serverProtocolVersion,
          pairCommand: yield* resolveHostCliHint("pair", flags.baseDir),
          updateCommand: yield* resolveHostCliHint("update", flags.baseDir),
        });
      }

      const config = yield* makePairServerConfig({ target, logLevel });
      const recovery = flags.recoverOwner
        ? yield* confirmRecovery(target.state, config)
        : undefined;
      const notes: Array<string> = [];
      let pairingBaseUrl: string;
      if (flags.tailscale) {
        // Serve stays on after this command exits, so refuse before turning it on.
        const policy = yield* ManagedPolicy.ManagedPolicy.pipe(Effect.provide(ManagedPolicy.layer));
        if (!ManagedLimits.allowsRemoteClients(policy)) {
          return yield* ManagedLimits.refuseRemoteClients(
            policy,
            "so Tailscale Serve cannot be turned on",
          );
        }
        const resolved = yield* resolveTailscalePairingBase({
          target,
          servePort: flags.tailscaleServePort,
        });
        pairingBaseUrl = resolved.baseUrl;
        notes.push(...resolved.notes);
      } else {
        pairingBaseUrl = resolveDirectPairingBaseUrl(target.state, yield* HostProcess.Platform);
        if (isLoopbackHost(new URL(pairingBaseUrl).hostname)) {
          const upCommand = yield* resolveHostCliHint(
            "up",
            Option.filter(flags.baseDir, (dir) => dir.trim().length > 0),
          );
          notes.push(
            `This URL is only reachable from this machine. To reach it from your other devices, run \`${upCommand}\`, or re-run with --tailscale.`,
          );
        } else if (target.state.privateNetworkOnly) {
          notes.push(
            "This URL works only from this machine's local network. From elsewhere, re-run with --tailscale or use Anduril Connect.",
          );
        }
        if (target.variant === "dev" && target.state.devUrl === undefined) {
          notes.push(
            "This dev server did not record its web URL; restart it so pairing can go through the web origin.",
          );
        }
      }

      if (recovery) {
        const addresses = yield* recoveryAddresses(
          target.state,
          target.descriptor.environmentId,
          pairingBaseUrl,
        );
        if (flags.tailscale) for (const note of notes) yield* Console.log(note);
        return yield* (yield* Terminal.Terminal).display(
          recoveryOutput(addresses, yield* recovery),
        );
      }
      const issued = yield* mintPairingLink({
        config,
        firstOwner: flags.firstOwner && target.state.firstOwner,
        scopes: flags.scopes.length > 0 ? [...new Set(flags.scopes)] : AuthStandardClientScopes,
        ttl: flags.ttl,
        label: flags.label,
      });
      const pairingUrl = buildPairingUrl(pairingBaseUrl, issued.credential);

      yield* Console.log(
        formatPairOutput({
          serverLabel: target.descriptor.label,
          origin: target.state.origin,
          pairingUrl,
          token: issued.credential,
          expiresAt: issued.expiresAt,
          notes: flags.firstOwner
            ? [
                "Open this link in your browser to become Factory's first owner. It works once, for 5 minutes.",
                ...notes,
              ]
            : issued.offerFirstOwner && target.state.firstOwner === "eligible"
              ? [
                  `Factory has no owner yet. To become its first owner, run \`${yield* resolveHostCliHint("pair --first-owner", flags.baseDir)}\` instead.`,
                  ...notes,
                ]
              : notes,
        }),
      );
    }),
  ),
);
