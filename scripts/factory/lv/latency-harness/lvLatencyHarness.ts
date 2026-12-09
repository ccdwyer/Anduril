// @effect-diagnostics nodeBuiltinImport:off -- Executes real in-process loopback TCP HTTP direct and two-hop HMAC-authenticated relay trials for § 3.8 LV-2 latency evidence.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodePerfHooks from "node:perf_hooks";

import {
  LIVE_VIEWING_TRIAL_TARGET_P95_MS,
  type LiveViewingLatencySample,
  type LiveViewingNetworkPath,
  LiveViewingPathMeasurement,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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

const ViewerDeliverRequestSchema = Schema.Struct({
  trialIndex: Schema.Number,
  networkPath: Schema.Literals(["local", "relayed"]),
  traceId: Schema.String,
  visibleActionAtMs: Schema.Number,
  payloadSha256: Schema.String,
  payloadBase64: Schema.String,
  relayHopCount: Schema.Number,
  relayId: Schema.NullOr(Schema.String),
});

const ViewerDeliverReceiptSchema = Schema.Struct({
  displayedFrameAtMs: Schema.Number,
  verifiedBytes: Schema.Number,
  relayHopCount: Schema.Number,
  relayId: Schema.NullOr(Schema.String),
});
type ViewerDeliverReceipt = typeof ViewerDeliverReceiptSchema.Type;

const RelayEnvelopePayloadSchema = Schema.Struct({
  envelopeSeq: Schema.Number,
  relayId: Schema.String,
  trialIndex: Schema.Number,
  traceId: Schema.String,
  visibleActionAtMs: Schema.Number,
  payloadSha256: Schema.String,
  payloadBase64: Schema.String,
});
type RelayEnvelopePayload = typeof RelayEnvelopePayloadSchema.Type;

const SignedRelayEnvelopeSchema = Schema.Struct({
  payload: RelayEnvelopePayloadSchema,
  hmacSha256: Schema.String,
});
type SignedRelayEnvelope = typeof SignedRelayEnvelopeSchema.Type;

const encodeViewerDeliverRequest = Schema.encodeSync(
  Schema.fromJsonString(ViewerDeliverRequestSchema),
);
const decodeViewerDeliverRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(ViewerDeliverRequestSchema),
);
const encodeViewerDeliverReceipt = Schema.encodeSync(
  Schema.fromJsonString(ViewerDeliverReceiptSchema),
);
const decodeViewerDeliverReceipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(ViewerDeliverReceiptSchema),
);
const encodeRelayPayload = Schema.encodeSync(Schema.fromJsonString(RelayEnvelopePayloadSchema));
const encodeSignedEnvelope = Schema.encodeSync(Schema.fromJsonString(SignedRelayEnvelopeSchema));
const decodeSignedEnvelope = Schema.decodeUnknownSync(
  Schema.fromJsonString(SignedRelayEnvelopeSchema),
);

export interface LvClockSyncMeasurement {
  readonly networkPath: LiveViewingNetworkPath;
  readonly probes: number;
  readonly offsetMs: number;
  readonly rttMs: number;
}

export interface LvLatencyHarnessOptions {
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

const signEnvelope = (payload: RelayEnvelopePayload, secret: string): SignedRelayEnvelope => {
  const canonical = encodeRelayPayload(payload);
  const hmacSha256 = NodeCrypto.createHmac("sha256", secret)
    .update(canonical, "utf8")
    .digest("hex");
  return { payload, hmacSha256 };
};

const verifyEnvelope = (envelope: SignedRelayEnvelope, secret: string): boolean => {
  if (!/^[0-9a-f]{64}$/i.test(envelope.hmacSha256)) return false;
  const canonical = encodeRelayPayload(envelope.payload);
  const expected = NodeCrypto.createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
  const expectedBuf = Buffer.from(expected, "hex");
  const actualBuf = Buffer.from(envelope.hmacSha256, "hex");
  return (
    expectedBuf.length === actualBuf.length && NodeCrypto.timingSafeEqual(expectedBuf, actualBuf)
  );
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
  jsonBody?: string,
): Promise<{ readonly statusCode: number; readonly body: string }> =>
  new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const headers: Record<string, string | number> = {
      connection: "keep-alive",
    };
    if (jsonBody !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(jsonBody, "utf8");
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
          resolve({
            statusCode: res.statusCode ?? 500,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (jsonBody !== undefined) {
      req.write(jsonBody);
    }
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
    { measurement: report.local, sync: report.localClockSync, hops: "0 (direct loopback HTTP)" },
    {
      measurement: report.relayed,
      sync: report.relayedClockSync,
      hops: `1 (HMAC loopback relay: ${report.relayId})`,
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
    `- **Glass-to-Glass Target (Nearest-Rank p95):** \`< ${report.targetP95Ms} ms\``,
    `- **Independent Local vs Relayed Distributions Verified:** \`${String(report.independentDistributionsVerified)}\``,
    `- **Relay HMAC Verification:** \`${report.relayVerifiedFrames} verified / ${report.relayRejectedFrames} rejected\``,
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
    "> **Scope Notice:** This harness measures real in-process TCP loopback HTTP direct and two-hop HMAC-authenticated relay delivery (`LOCAL_ONLY`). Real WAN/TURN relay network trials and real OS screen-capture trials remain `PENDING_EXTERNAL`; no release or milestone gate is claimed passed.",
    "",
  );

  return lines.join("\n");
};

/**
 * Executes the § 3.8 LV-2 independent Local vs Relayed latency harness over real in-process
 * loopback TCP HTTP servers (direct 0-hop local delivery AND two-hop HMAC-verified relay delivery),
 * including explicit session clock-offset measurement and § 3.8 intentional-disconnect exclusions.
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
  const signingSecret = NodeCrypto.randomBytes(32).toString("hex");

  const samplePayload = NodeCrypto.randomBytes(framePayloadBytes);
  const samplePayloadBase64 = samplePayload.toString("base64");
  const samplePayloadSha256 = sha256Hex(samplePayload);

  let viewerVerifiedFrames = 0;
  let relayVerifiedFrames = 0;
  let relayRejectedFrames = 0;

  const clientAgent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 8 });
  const relayToViewerAgent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 8 });

  // 1. Viewer receiver loopback HTTP server (handles both /clock-sync and /viewer/deliver).
  const viewerServer = NodeHttp.createServer((req, res) => {
    void (async () => {
      if (req.method === "GET" && req.url === "/clock-sync") {
        const serverReceivedAtMs = wallNowMs();
        const serverSentAtMs = wallNowMs();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(encodeClockSyncJson({ serverReceivedAtMs, serverSentAtMs }));
        return;
      }

      if (req.method === "POST" && req.url === "/viewer/deliver") {
        try {
          const raw = await readBody(req);
          const decoded = decodeViewerDeliverRequest(raw);
          const bytes = Buffer.from(decoded.payloadBase64, "base64");
          if (sha256Hex(bytes) !== decoded.payloadSha256) {
            res.writeHead(422, { "content-type": "application/json" });
            res.end('{"error":"payload_digest_mismatch"}');
            return;
          }
          viewerVerifiedFrames += 1;
          const receipt: ViewerDeliverReceipt = {
            displayedFrameAtMs: Math.round(wallNowMs()),
            verifiedBytes: bytes.byteLength,
            relayHopCount: decoded.relayHopCount,
            relayId: decoded.relayId,
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(encodeViewerDeliverReceipt(receipt));
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end('{"error":"invalid_viewer_delivery_request"}');
        }
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end('{"error":"not_found"}');
    })();
  });

  const viewerPort = await listenEphemeralLoopback(viewerServer);
  const viewerBaseUrl = `http://127.0.0.1:${viewerPort}`;
  const viewerClockSyncUrl = `${viewerBaseUrl}/clock-sync`;
  const viewerDeliverUrl = `${viewerBaseUrl}/viewer/deliver`;

  // 2. Two-hop HMAC-authenticated loopback relay server forwarding verified frames to viewerServer.
  const relayServer = NodeHttp.createServer((req, res) => {
    void (async () => {
      if (req.method !== "POST" || req.url !== "/relay/forward") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end('{"error":"not_found"}');
        return;
      }

      try {
        const raw = await readBody(req);
        const envelope = decodeSignedEnvelope(raw);
        if (!verifyEnvelope(envelope, signingSecret)) {
          relayRejectedFrames += 1;
          res.writeHead(403, { "content-type": "application/json" });
          res.end('{"error":"invalid_relay_hmac"}');
          return;
        }

        if (relayHopSimulatedDelayMs > 0) {
          await Effect.runPromise(Effect.sleep(Duration.millis(relayHopSimulatedDelayMs)));
        }

        relayVerifiedFrames += 1;
        const forwardBody = encodeViewerDeliverRequest({
          trialIndex: envelope.payload.trialIndex,
          networkPath: "relayed",
          traceId: envelope.payload.traceId,
          visibleActionAtMs: envelope.payload.visibleActionAtMs,
          payloadSha256: envelope.payload.payloadSha256,
          payloadBase64: envelope.payload.payloadBase64,
          relayHopCount: 1,
          relayId,
        });
        const downstream = await httpRequestLoopback(
          viewerDeliverUrl,
          "POST",
          relayToViewerAgent,
          forwardBody,
        );
        res.writeHead(downstream.statusCode, { "content-type": "application/json" });
        res.end(downstream.body);
      } catch {
        relayRejectedFrames += 1;
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"error":"malformed_relay_envelope"}');
      }
    })();
  });

  let relayPort = 0;
  try {
    relayPort = await listenEphemeralLoopback(relayServer);
    const relayForwardUrl = `http://127.0.0.1:${relayPort}/relay/forward`;

    const runPathDistribution = async (
      networkPath: LiveViewingNetworkPath,
    ): Promise<{
      readonly measurement: LiveViewingPathMeasurement;
      readonly clockSync: LvClockSyncMeasurement;
    }> => {
      const clockSync = await measureSessionClockOffset(
        viewerClockSyncUrl,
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

      for (let sampleIndex = 0; sampleIndex < totalTrials; sampleIndex += 1) {
        if (disconnectIndices.has(sampleIndex)) {
          excludedCount += 1;
          exclusionsByReason["intentional_disconnect"] =
            (exclusionsByReason["intentional_disconnect"] ?? 0) + 1;
          continue;
        }

        const traceId = TrimmedNonEmptyString.make(`lv2-${networkPath}-trial-${sampleIndex}`);
        const visibleActionAtMs = Math.round(wallNowMs());
        const startPerf = NodePerfHooks.performance.now();

        let receipt: ViewerDeliverReceipt;
        if (networkPath === "local") {
          const requestBody = encodeViewerDeliverRequest({
            trialIndex: sampleIndex,
            networkPath: "local",
            traceId,
            visibleActionAtMs,
            payloadSha256: samplePayloadSha256,
            payloadBase64: samplePayloadBase64,
            relayHopCount: 0,
            relayId: null,
          });
          const res = await httpRequestLoopback(viewerDeliverUrl, "POST", clientAgent, requestBody);
          if (res.statusCode !== 200) {
            throw new Error(`Local trial ${sampleIndex} failed with HTTP ${res.statusCode}.`);
          }
          receipt = decodeViewerDeliverReceipt(res.body);
        } else {
          const envelope = signEnvelope(
            {
              envelopeSeq: sampleIndex + 1,
              relayId,
              trialIndex: sampleIndex,
              traceId,
              visibleActionAtMs,
              payloadSha256: samplePayloadSha256,
              payloadBase64: samplePayloadBase64,
            },
            signingSecret,
          );
          const res = await httpRequestLoopback(
            relayForwardUrl,
            "POST",
            clientAgent,
            encodeSignedEnvelope(envelope),
          );
          if (res.statusCode !== 200) {
            throw new Error(`Relayed trial ${sampleIndex} failed with HTTP ${res.statusCode}.`);
          }
          receipt = decodeViewerDeliverReceipt(res.body);
        }

        const measuredLatencyMs = round3(Math.max(0, NodePerfHooks.performance.now() - startPerf));
        const displayedFrameAtMs = Math.max(
          0,
          Math.round(Math.max(receipt.displayedFrameAtMs, visibleActionAtMs + measuredLatencyMs)),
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

      const p95Ms = computeNearestRankP95(includedLatencies);
      const maxMs = includedLatencies.length > 0 ? round3(Math.max(...includedLatencies)) : 0;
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
        throw new Error(`Generated ${networkPath} measurement failed contract schema validation.`);
      }
      return { measurement, clockSync };
    };

    // Measure local and relayed distributions completely independently.
    const localRun = await runPathDistribution("local");
    const relayedRun = await runPathDistribution("relayed");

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
      targetP95Ms,
      local: localRun.measurement,
      relayed: relayedRun.measurement,
      localClockSync: localRun.clockSync,
      relayedClockSync: relayedRun.clockSync,
      relayId,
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
    };
  } finally {
    clientAgent.destroy();
    relayToViewerAgent.destroy();
    if (relayPort > 0) {
      await closeServer(relayServer);
    }
    await closeServer(viewerServer);
  }
};
