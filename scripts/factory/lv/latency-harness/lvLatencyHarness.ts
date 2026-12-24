// oxlint-disable effecttsgo/node-builtin-import -- Drives REAL LiveViewingSessionManager, LiveViewingRelayService, and LiveViewingHttpHandler over loopback HTTP for § 3.8 LV-2 latency evidence.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeURL from "node:url";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  CaptureSourceId,
  FACTORY_LIVE_VIEWING_HTTP_PREFIX,
  FactoryLiveViewingError,
  LIVE_VIEWING_TRIAL_TARGET_P95_MS,
  type LiveViewingFrameMeta,
  type LiveViewingLatencySample,
  type LiveViewingNetworkPath,
  LiveViewingPathMeasurement,
  LiveViewingSessionView,
} from "@t3tools/contracts/factoryLiveViewing";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

export const DEFAULT_LV2_INCLUDED_SAMPLES_PER_PATH = 100 as const;
export const DEFAULT_LV2_INTENTIONAL_DISCONNECT_TRIALS_PER_PATH = 3 as const;
export const DEFAULT_LV2_RELAY_ID = "relay-local-loopback-1" as const;

const isValidPathMeasurement = Schema.is(LiveViewingPathMeasurement);

const ClockSyncResponseSchema = Schema.Struct({
  serverReceivedAtMs: Schema.Number,
  serverSentAtMs: Schema.Number,
});
const decodeClockSyncJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ClockSyncResponseSchema),
);
const encodeClockSyncJson = Schema.encodeSync(Schema.fromJsonString(ClockSyncResponseSchema));

export interface LvClockSyncMeasurement {
  readonly networkPath: LiveViewingNetworkPath;
  readonly probes: number;
  readonly offsetMs: number;
  readonly rttMs: number;
}

const decodePush = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ session: LiveViewingSessionView })),
);
const decodeDiscovery = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      sessions: Schema.Array(Schema.Struct({ sessionId: Schema.String, viewerId: Schema.String })),
    }),
  ),
);
export interface LvLatencyHarnessOptions {
  readonly captureFrames?: readonly { bytes: Uint8Array; width: number; height: number }[];
  /** Included sample count required independently on EACH path (default: 100). */
  readonly includedSamplesPerPath?: number;
  /** Intentional-disconnect trials excluded per path per § 3.8 (default: 3). */
  readonly intentionalDisconnectTrialsPerPath?: number;
  /** Glass-to-glass p95 latency target in ms (default: 3000). */
  readonly targetP95Ms?: number;
  /** Ambient JPEG frame payload size in bytes sent across loopback HTTP (default: 16384). */
  readonly framePayloadBytes?: number;
  /** Logical relay identifier for the loopback two-hop relay server. */
  readonly relayId?: string;
  /** Optional simulated extra delay (ms) added inside the relay hop for miss/failure tests. */
  readonly relayHopSimulatedDelayMs?: number;
  /** Number of NTP-style loopback clock-sync probes per session (default: 5). */
  readonly clockSyncProbes?: number;
}

export interface LvLatencyHarnessReport {
  readonly certificationStatus: "LOCAL_ONLY";
  readonly externalTrialsStatus: "PENDING_EXTERNAL";
  readonly releaseGateClaimed: false;
  readonly usesProductionServices: true;
  readonly intentionalDisconnectsExecuted: number;
  readonly targetP95Ms: number;
  readonly local: LiveViewingPathMeasurement;
  readonly relayed: LiveViewingPathMeasurement;
  readonly localClockSync: LvClockSyncMeasurement;
  readonly relayedClockSync: LvClockSyncMeasurement;
  readonly relayId: string;
  readonly relayVerifiedFrames: number;
  readonly relayRejectedFrames: number;
  readonly viewerVerifiedFrames: number;
  readonly independentDistributionsVerified: boolean;
  readonly passed: boolean;
  readonly evidenceMarkdown: string;
  readonly evidenceSha256: string;
}

const round3 = (value: number): number => Math.round(value * 1_000) / 1_000;

const wallNowMs = (): number =>
  NodePerfHooks.performance.timeOrigin + NodePerfHooks.performance.now();

const sha256Hex = (value: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

/** Nearest-rank p95 (`sorted[Math.ceil(0.95 * n) - 1]`) per § 3.8. */
export const computeNearestRankP95 = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(0.95 * sorted.length));
  return round3(sorted[Math.min(sorted.length - 1, rank - 1)] ?? 0);
};

const importServerModule = async <T>(segments: ReadonlyArray<string>): Promise<T> => {
  const relativeSpecifier = ["..", "..", "..", "..", "apps", "server", "src", ...segments].join(
    "/",
  );
  const resolvedPath = NodeURL.fileURLToPath(new URL(relativeSpecifier, import.meta.url));
  return (await import(/* @vite-ignore */ resolvedPath)) as T;
};

const readBody = (req: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const httpRequestLoopback = (
  urlString: string,
  method: "GET" | "POST",
  agent: NodeHttp.Agent,
  options?: {
    readonly jsonBody?: string;
    readonly extraHeaders?: Readonly<Record<string, string>>;
  },
): Promise<{
  readonly statusCode: number;
  readonly body: string;
  readonly bytes: Buffer;
  readonly mime: string | undefined;
}> =>
  new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const headers: Record<string, string | number> = {
      connection: "keep-alive",
      ...options?.extraHeaders,
    };
    if (options?.jsonBody !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(options.jsonBody, "utf8");
    }
    const req = NodeHttp.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        agent,
        headers,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        });
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({
            statusCode: res.statusCode ?? 500,
            body: res.headers["content-type"]?.startsWith("image/") ? "" : bytes.toString("utf8"),
            bytes,
            mime: res.headers["content-type"],
          });
        });
      },
    );
    req.on("error", reject);
    if (options?.jsonBody !== undefined) {
      req.write(options.jsonBody);
    }
    req.end();
  });

/**
 * Executes a real aborted TCP connection against the live HTTP server for § 3.8 intentional
 * disconnect trials (S4-07: never a skipped `continue` loop index!).
 */
const executeRealIntentionalDisconnect = (
  urlString: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<boolean> =>
  new Promise((resolve) => {
    const parsed = new URL(urlString);
    const req = NodeHttp.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: {
          connection: "close",
          ...extraHeaders,
        },
      },
      (res) => {
        // Immediately destroy the socket on first response headers/data to simulate an abrupt client disconnect.
        res.destroy();
        req.destroy();
        resolve(true);
      },
    );
    req.on("error", () => {
      resolve(true);
    });
    req.end();
  });

const listenEphemeralLoopback = (server: NodeHttp.Server): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        reject(new Error("Loopback server did not bind a TCP port."));
        return;
      }
      resolve(addr.port);
    });
  });

const closeServer = (server: NodeHttp.Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
  });

const measureSessionClockOffset = async (
  clockSyncUrl: string,
  networkPath: LiveViewingNetworkPath,
  probes: number,
  agent: NodeHttp.Agent,
): Promise<LvClockSyncMeasurement> => {
  const offsets: Array<number> = [];
  const rtts: Array<number> = [];

  for (let i = 0; i < probes; i += 1) {
    const t1 = wallNowMs();
    const res = await httpRequestLoopback(clockSyncUrl, "GET", agent);
    const t4 = wallNowMs();
    if (res.statusCode !== 200) {
      throw new Error(`Clock sync probe failed with HTTP ${res.statusCode}.`);
    }
    const { serverReceivedAtMs: t2, serverSentAtMs: t3 } = decodeClockSyncJson(res.body);
    const offset = (t2 - t1 + (t3 - t4)) / 2;
    const rtt = Math.max(0, t4 - t1 - (t3 - t2));
    offsets.push(offset);
    rtts.push(rtt);
  }

  offsets.sort((a, b) => a - b);
  rtts.sort((a, b) => a - b);
  const mid = Math.floor(offsets.length / 2);
  return {
    networkPath,
    probes,
    offsetMs: round3(offsets[mid] ?? 0),
    rttMs: round3(rtts[mid] ?? 0),
  };
};

const computeIntentionalDisconnectIndices = (
  totalTrials: number,
  disconnectCount: number,
): ReadonlySet<number> => {
  const indices = new Set<number>();
  if (disconnectCount <= 0) return indices;
  const stride = Math.max(1, Math.floor(totalTrials / (disconnectCount + 1)));
  for (let i = 1; i <= disconnectCount; i += 1) {
    const candidate = Math.min(totalTrials - 1, i * stride);
    indices.add(candidate);
  }
  let fallbackIdx = totalTrials - 1;
  while (indices.size < Math.min(disconnectCount, totalTrials) && fallbackIdx >= 0) {
    indices.add(fallbackIdx);
    fallbackIdx -= 1;
  }
  return indices;
};

/** Builds a valid JPEG-magic-byte payload buffer of `size` bytes with unique per-frame entropy. */
const makeJpegPayload = (size: number, frameSeq: number): Uint8Array => {
  const effectiveSize = Math.max(16, size);
  const buf = new Uint8Array(effectiveSize);
  // JPEG SOI + APP0 magic bytes (0xFF 0xD8 0xFF 0xE0)
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  // Embed frameSeq so each frame produces a distinct SHA-256 (avoiding frozen_not_updating).
  buf[4] = (frameSeq >>> 24) & 0xff;
  buf[5] = (frameSeq >>> 16) & 0xff;
  buf[6] = (frameSeq >>> 8) & 0xff;
  buf[7] = frameSeq & 0xff;
  // JPEG EOI marker at the end
  buf[effectiveSize - 2] = 0xff;
  buf[effectiveSize - 1] = 0xd9;
  return buf;
};

/**
 * Renders a sanitized § 3.8 Live Viewing Latency Evidence Markdown report.
 * Explicitly marked `LOCAL_ONLY` with external WAN/TURN & OS capture trials `PENDING_EXTERNAL`.
 */
export const renderLvLatencyEvidenceMarkdown = (
  report: Omit<LvLatencyHarnessReport, "evidenceMarkdown" | "evidenceSha256">,
): string => {
  const formatExclusions = (exclusionsByReason: Readonly<Record<string, number>>): string => {
    const entries = Object.entries(exclusionsByReason);
    if (entries.length === 0) return "none";
    return entries.map(([reason, count]) => `${reason}=${count}`).join(", ");
  };

  const rows = [
    {
      measurement: report.local,
      sync: report.localClockSync,
      hops: "0 (LiveViewingHttpHandler + LiveViewingSessionManager direct)",
    },
    {
      measurement: report.relayed,
      sync: report.relayedClockSync,
      hops: `1 (LiveViewingRelayService HMAC loopback relay: ${report.relayId})`,
    },
  ];

  const allMisses: ReadonlyArray<LiveViewingLatencySample> = [
    ...report.local.misses,
    ...report.relayed.misses,
  ];

  const lines: Array<string> = [
    "# Optional Release · Live Viewing (LV-2) § 3.8 Latency Evidence",
    "",
    `- **Certification Status:** \`${report.certificationStatus}\``,
    `- **External Trials (Real WAN/TURN Relay & Real OS Screen Capture):** \`${report.externalTrialsStatus}\``,
    `- **Release Gate Claimed:** \`${String(report.releaseGateClaimed)}\``,
    `- **Production Services Exercised:** \`LiveViewingPolicyService\`, \`LiveViewingSessionManager\`, \`LiveViewingRelayService\`, \`LiveViewingHttpHandler\``,
    `- **Glass-to-Glass Target (Nearest-Rank p95):** \`< ${report.targetP95Ms} ms\``,
    `- **Independent Local vs Relayed Distributions Verified:** \`${String(report.independentDistributionsVerified)}\``,
    `- **Relay HMAC Verification:** \`${report.relayVerifiedFrames} verified / ${report.relayRejectedFrames} rejected\``,
    `- **Real Aborted Intentional-Disconnect Trials Executed:** \`${report.intentionalDisconnectsExecuted}\``,
    "",
    "## Independent Path Latency Distributions",
    "",
    "| Network Path | Transport Hops | Total Trials | Included Samples | Excluded | Exclusions Breakdown | Clock Offset (ms) | Clock Sync RTT (ms) | Nearest-Rank p95 (ms) | Max (ms) | Misses (> target) | Local Trial Verdict |",
    "| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ];

  for (const row of rows) {
    const m = row.measurement;
    lines.push(
      `| \`${m.networkPath}\` | ${row.hops} | ${m.totalTrials} | ${m.includedSamples} | ${m.excludedCount} | ${formatExclusions(m.exclusionsByReason)} | ${row.sync.offsetMs} | ${row.sync.rttMs} | ${m.p95Ms} | ${m.maxMs} | ${m.missCount} | ${m.passed ? "PASS (LOCAL_ONLY)" : "FAIL (LOCAL_ONLY)"} |`,
    );
  }

  lines.push("", "## Individual Misses (`latencyMs > targetP95Ms`)", "");
  if (allMisses.length === 0) {
    lines.push("None (0 misses across both independent local and relayed trial distributions).");
  } else {
    lines.push("| Network Path | Sample Index | Trace ID | Latency (ms) | Clock Offset (ms) |");
    lines.push("| --- | ---: | --- | ---: | ---: |");
    for (const miss of allMisses) {
      lines.push(
        `| \`${miss.networkPath}\` | ${miss.sampleIndex} | \`${miss.traceId}\` | ${miss.latencyMs} | ${miss.clockOffsetMs} |`,
      );
    }
  }

  lines.push(
    "",
    "> **Scope Notice:** This harness drives the real shipped `LiveViewingSessionManager`, `LiveViewingRelayService`, and `LiveViewingHttpHandler` over in-process TCP loopback HTTP (`LOCAL_ONLY`). Real WAN/TURN relay network trials and real OS screen-capture trials remain `PENDING_EXTERNAL`; no release or milestone gate is claimed passed.",
    "",
  );

  return lines.join("\n");
};

/**
 * Executes the § 3.8 LV-2 independent Local vs Relayed latency harness through the REAL shipped
 * `LiveViewingPolicyService`, `LiveViewingSessionManager`, `LiveViewingRelayService`, and
 * `LiveViewingHttpHandler` over real in-process loopback TCP HTTP servers, including real
 * dropped connections for intentional disconnect exclusions (`S4-07`).
 */
export const runLvLatencyHarness = async (
  options: LvLatencyHarnessOptions = {},
): Promise<LvLatencyHarnessReport> => {
  const includedSamplesPerPath =
    options.includedSamplesPerPath ?? DEFAULT_LV2_INCLUDED_SAMPLES_PER_PATH;
  const intentionalDisconnectTrialsPerPath =
    options.intentionalDisconnectTrialsPerPath ??
    DEFAULT_LV2_INTENTIONAL_DISCONNECT_TRIALS_PER_PATH;
  const targetP95Ms = options.targetP95Ms ?? LIVE_VIEWING_TRIAL_TARGET_P95_MS;
  const framePayloadBytes = options.framePayloadBytes ?? 16_384;
  const relayId = options.relayId ?? DEFAULT_LV2_RELAY_ID;
  const relayHopSimulatedDelayMs = options.relayHopSimulatedDelayMs ?? 0;
  const clockSyncProbes = options.clockSyncProbes ?? 5;

  type DynamicServiceLayer = Layer.Layer<never, FactoryLiveViewingError, never>;

  const yieldDynamicService = <S>(tag: unknown): Effect.Effect<S> => tag as Effect.Effect<S>;

  const asDynamicLayer = (layer: unknown): DynamicServiceLayer => layer as DynamicServiceLayer;

  const [
    authMigrationsMod,
    policyServiceMod,
    sessionManagerMod,
    relayServiceMod,
    httpHandlerMod,
    gatewaysMod,
    streamPortMod,
    policyPortMod,
    fakeOpsPortsMod,
  ] = await Promise.all([
    importServerModule<{
      readonly runLiveViewingAuthMigrations: () => Effect.Effect<void, FactoryLiveViewingError>;
    }>(["factory", "liveViewing", "auth", "LiveViewingAuthMigrations.ts"]),
    importServerModule<{
      readonly layer: DynamicServiceLayer;
    }>(["factory", "liveViewing", "auth", "LiveViewingPolicyService.ts"]),
    importServerModule<{
      readonly layer: DynamicServiceLayer;
      readonly LiveViewingSessionManager: unknown;
    }>(["factory", "liveViewing", "stream", "LiveViewingSessionManager.ts"]),
    importServerModule<{
      readonly layerWith: (opts: {
        readonly relayId?: string;
        readonly signingSecret?: string;
        readonly relayEndpointUrl?: string;
      }) => DynamicServiceLayer;
      readonly startLoopbackRelayServer: (opts?: {
        readonly relayId?: string;
        readonly extraHopDelayMs?: number;
      }) => Promise<{
        readonly relayId: string;
        readonly forwardUrl: string;
        readonly signingSecret: string;
        readonly getVerifiedCount: () => number;
        readonly getRejectedCount: () => number;
        readonly close: () => Promise<void>;
      }>;
    }>(["factory", "liveViewing", "transport", "LiveViewingRelayService.ts"]),
    importServerModule<{
      readonly layerWith: (opts: {
        readonly authenticateRequest: (
          req: HttpServerRequest.HttpServerRequest,
        ) => Effect.Effect<
          Option.Option<{ readonly subject: string; readonly scopes: ReadonlyArray<string> }>
        >;
      }) => DynamicServiceLayer;
    }>(["factory", "liveViewing", "transport", "LiveViewingHttpHandler.ts"]),
    importServerModule<{ readonly LiveViewingHttpGateway: unknown }>([
      "factory",
      "liveViewing",
      "ports",
      "LiveViewingGateways.ts",
    ]),
    importServerModule<{ readonly LiveViewingStreamPort: unknown }>([
      "factory",
      "liveViewing",
      "ports",
      "LiveViewingStreamPort.ts",
    ]),
    importServerModule<{ readonly LiveViewingPolicyPort: unknown }>([
      "factory",
      "liveViewing",
      "ports",
      "LiveViewingPolicyPort.ts",
    ]),
    importServerModule<{
      readonly makeFakeOrgRolePolicyPort: () => {
        readonly setActorRoles: (
          projectId: ProjectId,
          actorId: SteeringAuthorId,
          roles: ReadonlyArray<string>,
        ) => void;
        readonly layer: DynamicServiceLayer;
      };
    }>(["factory", "ops", "fakes", "FakeOpsPorts.ts"]),
  ]);

  // 1. Start the REAL HMAC-authenticated loopback relay server from LiveViewingRelayService.
  const relayServer = await relayServiceMod.startLoopbackRelayServer({
    relayId,
    ...(relayHopSimulatedDelayMs > 0 ? { extraHopDelayMs: relayHopSimulatedDelayMs } : {}),
  });

  const PROJECT_ID = ProjectId.make("proj-lv2-harness");
  const RUN_ID = FactoryRunId.make("run-lv2-harness-1");
  const OWNER_ID = SteeringAuthorId.make("owner:lv2-harness");
  const VIEWER_ID = SteeringAuthorId.make("viewer:lv2-harness");
  const SOURCE_ID = CaptureSourceId.make("display:lv2-harness");

  const orgPolicy = fakeOpsPortsMod.makeFakeOrgRolePolicyPort();
  orgPolicy.setActorRoles(PROJECT_ID, OWNER_ID, ["owner"]);
  orgPolicy.setActorRoles(PROJECT_ID, VIEWER_ID, ["pm"]);

  const sqliteLayer = asDynamicLayer(NodeSqliteClient.layer({ filename: ":memory:" }));
  const baseLayer = Layer.mergeAll(sqliteLayer, orgPolicy.layer);
  const policyLayer = policyServiceMod.layer.pipe(Layer.provide(baseLayer));
  const relayLayer = relayServiceMod.layerWith({
    relayId: relayServer.relayId,
    signingSecret: relayServer.signingSecret,
    relayEndpointUrl: relayServer.forwardUrl,
  });
  const managerLayer = sessionManagerMod.layer.pipe(
    Layer.provide(Layer.mergeAll(policyLayer, relayLayer)),
  );
  const httpLayer = httpHandlerMod
    .layerWith({
      authenticateRequest: (req) =>
        Effect.sync(() => {
          const subject = req.headers["x-lv-subject"];
          if (typeof subject !== "string" || subject.trim().length === 0) {
            return Option.none();
          }
          const scopes =
            req.headers["x-lv-operate"] === "true"
              ? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope]
              : [AuthOrchestrationReadScope];
          return Option.some({ subject, scopes });
        }),
    })
    .pipe(Layer.provide(Layer.mergeAll(baseLayer, managerLayer, relayLayer)));

  const fullLayer = Layer.mergeAll(baseLayer, policyLayer, relayLayer, managerLayer, httpLayer);

  const clientAgent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 8 });
  let viewerVerifiedFrames = 0;
  let intentionalDisconnectsExecuted = 0;

  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runChildPromise = Effect.runPromiseWith(yield* Effect.context<never>());
          yield* authMigrationsMod.runLiveViewingAuthMigrations();
          const policy = yield* yieldDynamicService<{
            readonly setProjectEnabled: (input: {
              readonly projectId: ProjectId;
              readonly enabled: boolean;
              readonly actorId: SteeringAuthorId;
            }) => Effect.Effect<void, FactoryLiveViewingError>;
            readonly grantRunViewerAccess: (input: {
              readonly projectId: ProjectId;
              readonly runId: FactoryRunId;
              readonly viewerId: SteeringAuthorId;
              readonly grantedBy: SteeringAuthorId;
            }) => Effect.Effect<void, FactoryLiveViewingError>;
            readonly issueMediaGrant: (input: {
              readonly projectId: ProjectId;
              readonly runId: FactoryRunId;
              readonly viewerId: SteeringAuthorId;
              readonly networkPath: LiveViewingNetworkPath;
            }) => Effect.Effect<
              { readonly grantId: string; readonly accessToken: string },
              FactoryLiveViewingError
            >;
          }>(policyPortMod.LiveViewingPolicyPort);
          const stream = yield* yieldDynamicService<{
            readonly startSession: (input: {
              readonly grantId: string;
              readonly accessToken: string;
              readonly captureSourceId: CaptureSourceId;
            }) => Effect.Effect<{ readonly sessionId: string }, FactoryLiveViewingError>;
            readonly reportStreamEvent: (input: {
              readonly sessionId: string;
              readonly kind: "disconnect" | "reconnected";
              readonly detail?: string;
            }) => Effect.Effect<void, FactoryLiveViewingError>;
          }>(streamPortMod.LiveViewingStreamPort);
          const httpGateway = yield* yieldDynamicService<{
            readonly handleRequest: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<
              Option.Option<{
                readonly status: number;
                readonly headers: Record<string, string>;
                readonly body: unknown;
              }>
            >;
          }>(gatewaysMod.LiveViewingHttpGateway);

          yield* policy.setProjectEnabled({
            projectId: PROJECT_ID,
            enabled: true,
            actorId: OWNER_ID,
          });
          yield* policy.grantRunViewerAccess({
            projectId: PROJECT_ID,
            runId: RUN_ID,
            viewerId: VIEWER_ID,
            grantedBy: OWNER_ID,
          });

          const localGrant = yield* policy.issueMediaGrant({
            projectId: PROJECT_ID,
            runId: RUN_ID,
            viewerId: VIEWER_ID,
            networkPath: "local",
          });
          const localSession = yield* stream.startSession({
            grantId: localGrant.grantId,
            accessToken: localGrant.accessToken,
            captureSourceId: SOURCE_ID,
          });

          const relayedGrant = yield* policy.issueMediaGrant({
            projectId: PROJECT_ID,
            runId: RUN_ID,
            viewerId: VIEWER_ID,
            networkPath: "relayed",
          });
          const relayedSession = yield* stream.startSession({
            grantId: relayedGrant.grantId,
            accessToken: relayedGrant.accessToken,
            captureSourceId: SOURCE_ID,
          });

          // Mount a real loopback HTTP server forwarding /api/factory/live-viewing/* directly into LiveViewingHttpGateway!
          const appServer = NodeHttp.createServer((req, res) => {
            void (async () => {
              if (req.method === "GET" && req.url === "/clock-sync") {
                const serverReceivedAtMs = wallNowMs();
                const serverSentAtMs = wallNowMs();
                res.writeHead(200, { "content-type": "application/json" });
                res.end(encodeClockSyncJson({ serverReceivedAtMs, serverSentAtMs }));
                return;
              }

              try {
                const rawBody =
                  req.method === "POST" || req.method === "PUT" ? await readBody(req) : undefined;
                const webReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
                  method: req.method ?? "GET",
                  headers: req.headers as Record<string, string>,
                  ...(rawBody !== undefined ? { body: rawBody } : {}),
                });
                const effectReq = HttpServerRequest.fromWeb(webReq);
                const maybeResp = await runChildPromise(httpGateway.handleRequest(effectReq));
                if (Option.isNone(maybeResp)) {
                  res.writeHead(404, { "content-type": "application/json" });
                  res.end('{"error":"not_found"}');
                  return;
                }
                const resp = maybeResp.value as {
                  readonly status: number;
                  readonly headers: Record<string, string>;
                  readonly body: {
                    readonly _tag?: string;
                    readonly body?: Uint8Array;
                  };
                };
                res.writeHead(resp.status, resp.headers);
                if (resp.body?._tag === "Uint8Array" && resp.body.body instanceof Uint8Array) {
                  res.end(Buffer.from(resp.body.body));
                } else {
                  res.end();
                }
              } catch (err) {
                res.writeHead(500, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "harness_server_error", message: String(err) }));
              }
            })();
          });

          const appPort = yield* Effect.promise(() => listenEphemeralLoopback(appServer));
          const appBaseUrl = `http://127.0.0.1:${appPort}`;
          const clockSyncUrl = `${appBaseUrl}/clock-sync`;

          try {
            const runPathDistribution = async (
              networkPath: LiveViewingNetworkPath,
              sessionId: string,
            ): Promise<{
              readonly measurement: LiveViewingPathMeasurement;
              readonly clockSync: LvClockSyncMeasurement;
            }> => {
              const clockSync = await measureSessionClockOffset(
                clockSyncUrl,
                networkPath,
                clockSyncProbes,
                clientAgent,
              );
              const totalTrials = includedSamplesPerPath + intentionalDisconnectTrialsPerPath;
              const disconnectIndices = computeIntentionalDisconnectIndices(
                totalTrials,
                intentionalDisconnectTrialsPerPath,
              );

              const includedLatencies: Array<number> = [];
              const misses: Array<LiveViewingLatencySample> = [];
              const exclusionsByReason: Record<string, number> = {};
              let excludedCount = 0;

              const framesUrl = `${appBaseUrl}${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/sessions/${sessionId}/frames`;
              const lastFrameUrl = `${appBaseUrl}${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/sessions/${sessionId}/last-frame?format=binary`;
              const stateUrl = `${appBaseUrl}${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/sessions/${sessionId}/state`;

              const producerHeaders = { "x-lv-subject": OWNER_ID, "x-lv-operate": "true" };
              const discovery = await httpRequestLoopback(
                appBaseUrl +
                  FACTORY_LIVE_VIEWING_HTTP_PREFIX +
                  "/publishable?" +
                  new URLSearchParams({ projectId: PROJECT_ID, runId: RUN_ID }),
                "GET",
                clientAgent,
                { extraHeaders: producerHeaders },
              );
              if (
                discovery.statusCode !== 200 ||
                !decodeDiscovery(discovery.body).sessions.some(
                  (s) => s.sessionId === sessionId && s.viewerId === VIEWER_ID,
                )
              )
                throw new Error("Missing waiting viewer " + discovery.statusCode);
              const publisherId = "00000000-0000-4000-8000-000000000001";
              for (let sampleIndex = 0; sampleIndex < totalTrials; sampleIndex += 1) {
                if (disconnectIndices.has(sampleIndex)) {
                  // S4-07: Execute a REAL aborted TCP/HTTP disconnect + real stream disconnect/reconnect lifecycle!
                  await executeRealIntentionalDisconnect(stateUrl, {
                    "x-lv-subject": VIEWER_ID,
                  });
                  await runChildPromise(
                    stream.reportStreamEvent({
                      sessionId,
                      kind: "disconnect",
                      detail: `intentional_disconnect_trial_${sampleIndex}`,
                    }),
                  );
                  await runChildPromise(
                    stream.reportStreamEvent({
                      sessionId,
                      kind: "reconnected",
                      detail: `reconnected_after_trial_${sampleIndex}`,
                    }),
                  );
                  intentionalDisconnectsExecuted += 1;
                  excludedCount += 1;
                  exclusionsByReason["intentional_disconnect"] =
                    (exclusionsByReason["intentional_disconnect"] ?? 0) + 1;
                  continue;
                }

                const traceId = TrimmedNonEmptyString.make(
                  `lv2-${networkPath}-trial-${sampleIndex}`,
                );
                const sample = options.captureFrames?.length
                  ? options.captureFrames[includedLatencies.length % options.captureFrames.length]
                  : undefined;
                const payload =
                  sample?.bytes ?? makeJpegPayload(framePayloadBytes, sampleIndex + 1);
                const payloadSha256 = sha256Hex(payload);
                const visibleActionAtMs = Math.round(wallNowMs());
                const frame: LiveViewingFrameMeta = {
                  frameSeq: sampleIndex + 1,
                  contentSha256: payloadSha256,
                  capturedAtMs: visibleActionAtMs,
                  receivedAtMs: visibleActionAtMs,
                  captureSourceId: SOURCE_ID,
                  mimeType: TrimmedNonEmptyString.make("image/jpeg"),
                  byteLength: payload.byteLength,
                  width: sample?.width ?? 1280,
                  height: sample?.height ?? 720,
                  isFallbackFrame: false,
                  label: null,
                };

                const startPerf = NodePerfHooks.performance.now();
                const pushRes = await httpRequestLoopback(framesUrl, "POST", clientAgent, {
                  jsonBody: JSON.stringify({
                    frame,
                    publisherId,
                    payloadBase64: Buffer.from(payload).toString("base64"),
                    networkPath,
                    visibleActionAtMs,
                  }),
                  extraHeaders: {
                    "x-lv-subject": OWNER_ID,
                    "x-lv-operate": "true",
                  },
                });
                if (pushRes.statusCode !== 200) {
                  throw new FactoryLiveViewingError({
                    reason: "relay_unavailable",
                    message: `${networkPath} trial ${sampleIndex} POST /frames failed with HTTP ${pushRes.statusCode}: ${pushRes.body}`,
                  });
                }

                // Viewer fetches the live served frame from real LiveViewingHttpHandler /last-frame.
                const ack = decodePush(pushRes.body).session.lastFrame;
                if (ack?.contentSha256 !== payloadSha256)
                  throw new Error("Incorrect frame acknowledgement");
                const viewRes = await httpRequestLoopback(
                  lastFrameUrl + "&seq=" + ack.frameSeq + "&sha=" + payloadSha256.slice(0, 12),
                  "GET",
                  clientAgent,
                  {
                    extraHeaders: {
                      "x-lv-subject": VIEWER_ID,
                    },
                  },
                );
                if (
                  viewRes.statusCode !== 200 ||
                  viewRes.mime?.split(";")[0] !== "image/jpeg" ||
                  !viewRes.bytes.equals(payload)
                ) {
                  throw new FactoryLiveViewingError({
                    reason: "relay_unavailable",
                    message: `${networkPath} trial ${sampleIndex} GET /last-frame failed with HTTP ${viewRes.statusCode}.`,
                  });
                }
                viewerVerifiedFrames += 1;

                const measuredLatencyMs = round3(
                  Math.max(0, NodePerfHooks.performance.now() - startPerf),
                );
                const displayedFrameAtMs = Math.max(
                  0,
                  Math.round(visibleActionAtMs + measuredLatencyMs),
                );
                includedLatencies.push(measuredLatencyMs);

                if (measuredLatencyMs > targetP95Ms) {
                  misses.push({
                    sampleIndex,
                    networkPath,
                    visibleActionAtMs,
                    displayedFrameAtMs,
                    clockOffsetMs: clockSync.offsetMs,
                    latencyMs: measuredLatencyMs,
                    excluded: false,
                    exclusionReason: null,
                    traceId,
                  });
                }
              }

              const stop = await httpRequestLoopback(
                framesUrl.replace(/frames$/, "stop"),
                "POST",
                clientAgent,
                { extraHeaders: producerHeaders, jsonBody: JSON.stringify({ publisherId }) },
              );
              const afterStop = await httpRequestLoopback(lastFrameUrl, "GET", clientAgent, {
                extraHeaders: { "x-lv-subject": VIEWER_ID },
              });
              if (
                stop.statusCode !== 200 ||
                afterStop.statusCode !== 410 ||
                afterStop.mime?.startsWith("image/")
              )
                throw new Error(
                  "Failed to retire capture " + stop.statusCode + " " + afterStop.statusCode,
                );
              const p95Ms = computeNearestRankP95(includedLatencies);
              const maxMs =
                includedLatencies.length > 0 ? round3(Math.max(...includedLatencies)) : 0;
              const measurement: LiveViewingPathMeasurement = {
                networkPath,
                targetP95Ms,
                totalTrials,
                includedSamples: includedLatencies.length,
                excludedCount,
                exclusionsByReason,
                p95Ms,
                maxMs,
                missCount: misses.length,
                misses,
                passed: includedLatencies.length > 0 && p95Ms < targetP95Ms,
              };
              if (!isValidPathMeasurement(measurement)) {
                throw new FactoryLiveViewingError({
                  reason: "invalid_input",
                  message: `Generated ${networkPath} measurement failed contract schema validation.`,
                });
              }
              return { measurement, clockSync };
            };

            const localRun = yield* Effect.promise(() =>
              runPathDistribution("local", localSession.sessionId),
            );
            const relayedRun = yield* Effect.promise(() =>
              runPathDistribution("relayed", relayedSession.sessionId),
            );

            const relayVerifiedFrames = relayServer.getVerifiedCount();
            const relayRejectedFrames = relayServer.getRejectedCount();

            const independentDistributionsVerified =
              localRun.measurement.networkPath === "local" &&
              relayedRun.measurement.networkPath === "relayed" &&
              localRun.measurement.includedSamples >= includedSamplesPerPath &&
              relayedRun.measurement.includedSamples >= includedSamplesPerPath &&
              relayVerifiedFrames === relayedRun.measurement.includedSamples &&
              relayRejectedFrames === 0 &&
              viewerVerifiedFrames ===
                localRun.measurement.includedSamples + relayedRun.measurement.includedSamples;

            const baseReport = {
              certificationStatus: "LOCAL_ONLY" as const,
              externalTrialsStatus: "PENDING_EXTERNAL" as const,
              releaseGateClaimed: false as const,
              usesProductionServices: true as const,
              intentionalDisconnectsExecuted,
              targetP95Ms,
              local: localRun.measurement,
              relayed: relayedRun.measurement,
              localClockSync: localRun.clockSync,
              relayedClockSync: relayedRun.clockSync,
              relayId: relayServer.relayId,
              relayVerifiedFrames,
              relayRejectedFrames,
              viewerVerifiedFrames,
              independentDistributionsVerified,
              passed:
                independentDistributionsVerified &&
                localRun.measurement.passed &&
                relayedRun.measurement.passed,
            };

            const evidenceMarkdown = renderLvLatencyEvidenceMarkdown(baseReport);
            const evidenceSha256 = sha256Hex(evidenceMarkdown);

            return {
              ...baseReport,
              evidenceMarkdown,
              evidenceSha256,
            } satisfies LvLatencyHarnessReport;
          } finally {
            yield* Effect.promise(() => closeServer(appServer));
          }
        }).pipe(Effect.provide(fullLayer)),
      ),
    );
  } finally {
    clientAgent.destroy();
    await relayServer.close();
  }
};
