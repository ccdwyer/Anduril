// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto HMAC-SHA256 envelope signing, node:http loopback relay server, and node:perf_hooks monotonic timing.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodePerfHooks from "node:perf_hooks";

import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  CaptureSourceId,
  FactoryLiveViewingError,
  LIVE_VIEWING_TRIAL_TARGET_P95_MS,
  LiveViewingFrameMeta,
  type LiveViewingLatencySample,
  type LiveViewingNetworkPath,
  type LiveViewingPathMeasurement,
  LiveViewingSessionId,
} from "@t3tools/contracts/factoryLiveViewing";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  type DeliverLiveViewingFrameInput,
  type DeliverLiveViewingFrameResult,
  LiveViewingRelayPort,
  type MeasureLiveViewingPathLatencyInput,
} from "../ports/LiveViewingRelayPort.ts";

export const DEFAULT_RELAY_ID = "relay-local-loopback-1" as const;

const generateEphemeralRelaySecret = (): string => NodeCrypto.randomBytes(32).toString("hex");

const RelayEnvelopePayloadSchema = Schema.Struct({
  envelopeSeq: NonNegativeInt,
  nonce: Schema.String,
  payloadBase64: Schema.String,
  relayId: Schema.String,
  sessionId: LiveViewingSessionId,
  frame: LiveViewingFrameMeta,
  payloadSha256: Schema.String,
  payloadByteLength: NonNegativeInt,
  visibleActionAtMs: NonNegativeInt,
  sentAtMs: NonNegativeInt,
});
export type RelayEnvelopePayload = typeof RelayEnvelopePayloadSchema.Type;

const SignedRelayEnvelopeSchema = Schema.Struct({
  payload: RelayEnvelopePayloadSchema,
  hmacSha256: Schema.String,
});
export type SignedRelayEnvelope = typeof SignedRelayEnvelopeSchema.Type;

const RelayForwardReceiptSchema = Schema.Struct({
  deliveredAtMs: NonNegativeInt,
  relayHopCount: NonNegativeInt,
  relayId: Schema.String,
  verifiedHmac: Schema.Boolean,
});
export type RelayForwardReceipt = typeof RelayForwardReceiptSchema.Type;

const SignedRelayReceiptSchema = Schema.Struct({
  ...RelayForwardReceiptSchema.fields,
  payloadBase64: Schema.String,
  receiptHmacSha256: Schema.String,
});

const LocalForwardRequestSchema = Schema.Struct({
  payloadBase64: Schema.String,
  sessionId: LiveViewingSessionId,
  frame: LiveViewingFrameMeta,
  visibleActionAtMs: NonNegativeInt,
});

const LocalForwardReceiptSchema = Schema.Struct({
  deliveredAtMs: NonNegativeInt,
});

const encodeRelayPayloadJson = Schema.encodeSync(Schema.fromJsonString(RelayEnvelopePayloadSchema));
const encodeSignedEnvelopeJson = Schema.encodeSync(
  Schema.fromJsonString(SignedRelayEnvelopeSchema),
);
const decodeSignedEnvelopeJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(SignedRelayEnvelopeSchema),
);
const encodeRelayReceiptJson = Schema.encodeSync(Schema.fromJsonString(SignedRelayReceiptSchema));
const decodeRelayReceiptJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(SignedRelayReceiptSchema),
);
const encodeLocalForwardJson = Schema.encodeSync(Schema.fromJsonString(LocalForwardRequestSchema));
const decodeLocalReceiptJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(LocalForwardReceiptSchema),
);

const sha256Hex = (input: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(input).digest("hex");

const round3 = (value: number): number => Math.round(value * 1_000) / 1_000;

/**
 * Nearest-rank p95 (`sorted[Math.ceil(0.95 * n) - 1]`) per § 3.8.
 */
export const computeNearestRankP95 = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(0.95 * sorted.length));
  return round3(sorted[Math.min(sorted.length - 1, rank - 1)] ?? 0);
};

export const signRelayEnvelope = (
  payload: RelayEnvelopePayload,
  signingSecret: string,
): SignedRelayEnvelope => {
  const canonical = encodeRelayPayloadJson(payload);
  const hmacSha256 = NodeCrypto.createHmac("sha256", signingSecret)
    .update(canonical, "utf8")
    .digest("hex");
  return { payload, hmacSha256 };
};

export const verifyRelayEnvelope = (
  envelope: SignedRelayEnvelope,
  signingSecret: string,
): boolean => {
  if (!/^[0-9a-f]{64}$/i.test(envelope.hmacSha256)) {
    return false;
  }
  const canonical = encodeRelayPayloadJson(envelope.payload);
  const expectedHex = NodeCrypto.createHmac("sha256", signingSecret)
    .update(canonical, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const actualBuf = Buffer.from(envelope.hmacSha256, "hex");
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  if (!NodeCrypto.timingSafeEqual(expectedBuf, actualBuf)) return false;
  const payload = envelope.payload;
  const bytes = Buffer.from(payload.payloadBase64, "base64");
  return (
    bytes.length > 0 &&
    bytes.length === payload.payloadByteLength &&
    bytes.length === payload.frame.byteLength &&
    bytes.toString("base64") === payload.payloadBase64 &&
    sha256Hex(bytes) === payload.payloadSha256 &&
    payload.frame.contentSha256.toLowerCase() === payload.payloadSha256
  );
};

// Bind the receipt to this exact request (including its random nonce) and domain-separate
// the signatures so a request signature can never serve as a delivery acknowledgement.
export const signRelayReceipt = (
  receipt: RelayForwardReceipt,
  envelope: SignedRelayEnvelope,
  signingSecret: string,
): typeof SignedRelayReceiptSchema.Type => ({
  ...receipt,
  payloadBase64: envelope.payload.payloadBase64,
  receiptHmacSha256: NodeCrypto.createHmac("sha256", signingSecret)
    .update(
      JSON.stringify([
        "live-viewing-receipt-v1",
        envelope.hmacSha256,
        receipt.relayId,
        receipt.relayHopCount,
        receipt.deliveredAtMs,
        receipt.verifiedHmac,
      ]),
    )
    .digest("hex"),
});

export interface LoopbackRelayServerOptions {
  readonly relayId?: string;
  readonly signingSecret?: string;
  /** Optional downstream viewer HTTP endpoint URL to forward verified envelopes to (two-hop loopback). */
  readonly downstreamEndpointUrl?: string;
  /** Optional artificial delay (ms) added at the relay hop for testing. */
  readonly extraHopDelayMs?: number;
}

export interface LoopbackRelayServerHandle {
  readonly relayId: string;
  readonly baseUrl: string;
  readonly forwardUrl: string;
  readonly signingSecret: string;
  readonly getVerifiedCount: () => number;
  readonly getRejectedCount: () => number;
  readonly close: () => Promise<void>;
}

const readHttpRequestBody = (req: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) {
        reject(new Error("Oversized relay request."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const postJson = (
  urlString: string,
  jsonBody: string,
  signal?: AbortSignal,
  responseLimit = 16_384,
): Promise<{ readonly statusCode: number; readonly body: string }> =>
  new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const loopback = parsed.protocol === "http:" && parsed.hostname === "127.0.0.1";
    if (
      (!loopback && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.hash
    ) {
      reject(new Error("Invalid delivery endpoint."));
      return;
    }
    const transport = loopback ? NodeHttp : NodeHttps;
    const timeout = AbortSignal.timeout(10_000);
    const req = transport.request(
      parsed,
      {
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(jsonBody, "utf8"),
          connection: "keep-alive",
        },
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > responseLimit) {
            res.destroy(new Error("Oversized relay receipt."));
            return;
          }
          chunks.push(chunk);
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
    req.write(jsonBody);
    req.end();
  });

/**
 * Starts a real loopback HTTP relay server bound to `127.0.0.1:0` that verifies HMAC-SHA256
 * relay envelopes with constant-time comparison and optionally forwards them to a downstream
 * viewer endpoint.
 */
export const startLoopbackRelayServer = (
  options: LoopbackRelayServerOptions = {},
): Promise<LoopbackRelayServerHandle> => startReceiver(options, 0, false);

export const startRelayReceiver = (options: {
  readonly relayId: string;
  readonly signingSecret: string;
  readonly port: number;
}): Promise<LoopbackRelayServerHandle> => {
  if (!options.relayId.trim() || !options.signingSecret.trim()) {
    throw new Error("Relay ID and signing secret are required.");
  }
  return startReceiver(options, options.port, true);
};

const startReceiver = async (
  options: LoopbackRelayServerOptions,
  port: number,
  enforceFreshness: boolean,
): Promise<LoopbackRelayServerHandle> => {
  const relayId = options.relayId ?? DEFAULT_RELAY_ID;
  const signingSecret = options.signingSecret ?? generateEphemeralRelaySecret();
  const extraHopDelayMs = options.extraHopDelayMs ?? 0;

  const recentRequests = new Map<string, number>();
  let verifiedCount = 0;
  let rejectedCount = 0;

  const server = NodeHttp.createServer((req, res) => {
    void (async () => {
      if (req.method !== "POST" || req.url !== "/relay/forward") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end('{"error":"not_found"}');
        return;
      }

      try {
        const rawBody = await readHttpRequestBody(req);
        const envelope = decodeSignedEnvelopeJson(rawBody);
        if (envelope.payload.relayId !== relayId || !verifyRelayEnvelope(envelope, signingSecret)) {
          rejectedCount += 1;
          res.writeHead(403, { "content-type": "application/json" });
          res.end('{"error":"invalid_relay_signature"}');
          return;
        }

        if (enforceFreshness) {
          const now = Math.floor(
            NodePerfHooks.performance.timeOrigin + NodePerfHooks.performance.now(),
          );
          for (const [nonce, expiresAt] of recentRequests) {
            if (expiresAt >= now) break;
            recentRequests.delete(nonce);
          }
          if (
            Math.abs(now - envelope.payload.sentAtMs) > 30_000 ||
            recentRequests.has(envelope.payload.nonce) ||
            recentRequests.size >= 100_000
          ) {
            rejectedCount += 1;
            res.writeHead(403);
            res.end();
            return;
          }
          recentRequests.set(envelope.payload.nonce, now + 60_000);
        }

        if (extraHopDelayMs > 0) {
          await Effect.runPromise(Effect.sleep(Duration.millis(extraHopDelayMs)));
        }

        let deliveredAtMs = Math.max(
          envelope.payload.visibleActionAtMs,
          Math.floor(NodePerfHooks.performance.timeOrigin + NodePerfHooks.performance.now()),
        );
        if (options.downstreamEndpointUrl !== undefined) {
          const downstreamPayload = encodeLocalForwardJson({
            payloadBase64: envelope.payload.payloadBase64,
            sessionId: envelope.payload.sessionId,
            frame: envelope.payload.frame,
            visibleActionAtMs: envelope.payload.visibleActionAtMs,
          });
          const downstreamRes = await postJson(options.downstreamEndpointUrl, downstreamPayload);
          if (downstreamRes.statusCode < 200 || downstreamRes.statusCode >= 300) {
            rejectedCount += 1;
            res.writeHead(502, { "content-type": "application/json" });
            res.end('{"error":"downstream_unavailable"}');
            return;
          }
          const downstreamReceipt = decodeLocalReceiptJson(downstreamRes.body);
          deliveredAtMs = Math.max(deliveredAtMs, downstreamReceipt.deliveredAtMs);
        }

        verifiedCount += 1;
        const receipt: RelayForwardReceipt = {
          deliveredAtMs,
          relayHopCount: 1,
          relayId,
          verifiedHmac: true,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(encodeRelayReceiptJson(signRelayReceipt(receipt, envelope, signingSecret)));
      } catch {
        rejectedCount += 1;
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"error":"malformed_relay_envelope"}');
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Loopback relay server failed to bind an ephemeral TCP port.");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    relayId,
    baseUrl,
    forwardUrl: `${baseUrl}/relay/forward`,
    signingSecret,
    getVerifiedCount: () => verifiedCount,
    getRejectedCount: () => rejectedCount,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
};

export interface LiveViewingRelayServiceOptions {
  readonly relayId?: string;
  readonly signingSecret?: string;
  /** HTTPS relay POST URL. Direct injection also permits HTTP on 127.0.0.1 for tests. */
  readonly relayEndpointUrl?: string;
  /** Optional real loopback HTTP direct-local endpoint URL (`POST /local/deliver`). */
  readonly localEndpointUrl?: string;
  /** Trusted test transport for deterministic latency simulations. */
  readonly relayForwarder?: (
    envelope: SignedRelayEnvelope,
  ) => Effect.Effect<RelayForwardReceipt, FactoryLiveViewingError>;
  /** Optional custom local delivery handler (for deterministic unit/latency tests). */
  readonly localForwarder?: (
    input: DeliverLiveViewingFrameInput,
  ) => Effect.Effect<
    { readonly deliveredAtMs?: number; readonly measuredLatencyMs?: number },
    FactoryLiveViewingError
  >;
  /** Availability predicate for the `"relayed"` path; defaults to `true`. */
  readonly isRelayAvailable?: () => boolean;
  /** Optional § 3.8 trial exclusion oracle returning an exclusion reason or `null`. */
  readonly shouldExcludeTrial?: (
    networkPath: LiveViewingNetworkPath,
    sampleIndex: number,
  ) => string | null;
}

const makeRelayService = (options: LiveViewingRelayServiceOptions = {}) => {
  const relayId = options.relayId ?? DEFAULT_RELAY_ID;
  const signingSecret = options.signingSecret ?? generateEphemeralRelaySecret();
  const isRelayAvailable = options.isRelayAvailable ?? (() => true);
  let envelopeSeq = 0;

  const forwardRelayed = Effect.fn("LiveViewingRelayService.forwardRelayed")(function* (
    envelope: SignedRelayEnvelope,
  ): Effect.fn.Return<
    RelayForwardReceipt & { readonly payloadBytes?: Uint8Array },
    FactoryLiveViewingError
  > {
    if (!isRelayAvailable()) {
      return yield* new FactoryLiveViewingError({
        reason: "relay_unavailable",
        sessionId: envelope.payload.sessionId,
        message: `Live viewing relay (${relayId}) is currently unavailable.`,
      });
    }

    if (options.relayForwarder !== undefined) {
      const receipt = yield* options.relayForwarder(envelope);
      if (!receipt.verifiedHmac) {
        return yield* new FactoryLiveViewingError({
          reason: "relay_unavailable",
          sessionId: envelope.payload.sessionId,
          message: `Relay hop (${receipt.relayId}) rejected envelope HMAC verification.`,
        });
      }
      return receipt;
    }

    const endpointUrl = options.relayEndpointUrl;
    if (!endpointUrl || !options.signingSecret?.trim()) {
      return yield* new FactoryLiveViewingError({
        reason: "relay_unavailable",
        sessionId: envelope.payload.sessionId,
        message: "Live viewing relay is not configured.",
      });
    }

    return yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await postJson(
          endpointUrl,
          encodeSignedEnvelopeJson(envelope),
          signal,
          envelope.payload.payloadBase64.length + 16_384,
        );
        if (response.statusCode < 200 || response.statusCode >= 300) {
          throw new Error("Relay rejected delivery.");
        }
        const receipt = decodeRelayReceiptJson(response.body);
        const expected = signRelayReceipt(receipt, envelope, signingSecret);
        if (
          !receipt.verifiedHmac ||
          receipt.payloadBase64 !== envelope.payload.payloadBase64 ||
          receipt.relayId !== relayId ||
          receipt.relayHopCount < 1 ||
          !/^[0-9a-f]{64}$/.test(receipt.receiptHmacSha256) ||
          !NodeCrypto.timingSafeEqual(
            Buffer.from(receipt.receiptHmacSha256, "hex"),
            Buffer.from(expected.receiptHmacSha256, "hex"),
          )
        ) {
          throw new Error("Invalid relay receipt.");
        }
        return { ...receipt, payloadBytes: Buffer.from(receipt.payloadBase64, "base64") };
      },
      catch: () =>
        new FactoryLiveViewingError({
          reason: "relay_unavailable",
          sessionId: envelope.payload.sessionId,
          message: "Live viewing relay did not acknowledge this frame.",
        }),
    });
  });

  const deliverFrameInternal = Effect.fn("LiveViewingRelayService.deliverFrameInternal")(function* (
    input: DeliverLiveViewingFrameInput,
  ): Effect.fn.Return<
    { readonly result: DeliverLiveViewingFrameResult; readonly measuredLatencyMs: number },
    FactoryLiveViewingError
  > {
    const startPerf = NodePerfHooks.performance.now();

    if (input.networkPath === "local") {
      if (options.localForwarder !== undefined) {
        const custom = yield* options.localForwarder(input);
        const elapsedMs = round3(Math.max(0, NodePerfHooks.performance.now() - startPerf));
        const measuredLatencyMs =
          custom.measuredLatencyMs !== undefined
            ? round3(Math.max(0, custom.measuredLatencyMs))
            : custom.deliveredAtMs !== undefined
              ? round3(Math.max(0, custom.deliveredAtMs - input.visibleActionAtMs))
              : elapsedMs;
        const deliveredAtMs =
          custom.deliveredAtMs ?? Math.round(input.visibleActionAtMs + measuredLatencyMs);
        return {
          result: {
            deliveredAtMs,
            networkPath: "local",
            relayHopCount: 0,
            relayId: null,
          },
          measuredLatencyMs,
        };
      }

      if (options.localEndpointUrl !== undefined) {
        const encoded = encodeLocalForwardJson({
          payloadBase64: Buffer.from(input.payloadBytes ?? []).toString("base64"),
          sessionId: input.sessionId,
          frame: input.frame,
          visibleActionAtMs: input.visibleActionAtMs,
        });
        const endpointUrl = options.localEndpointUrl;
        const response = yield* Effect.tryPromise({
          try: (signal) => postJson(endpointUrl, encoded, signal),
          catch: (cause) =>
            new FactoryLiveViewingError({
              reason: "relay_unavailable",
              sessionId: input.sessionId,
              message: `Local loopback delivery failed (${String(cause)}).`,
            }),
        });
        if (response.statusCode < 200 || response.statusCode >= 300) {
          return yield* new FactoryLiveViewingError({
            reason: "relay_unavailable",
            sessionId: input.sessionId,
            message: `Local loopback delivery rejected with HTTP ${response.statusCode}.`,
          });
        }
        const elapsedMs = round3(Math.max(0, NodePerfHooks.performance.now() - startPerf));
        const deliveredAtMs = Math.max(
          input.visibleActionAtMs,
          Math.round(input.visibleActionAtMs + elapsedMs),
        );
        return {
          result: {
            deliveredAtMs,
            networkPath: "local",
            relayHopCount: 0,
            relayId: null,
          },
          measuredLatencyMs: elapsedMs,
        };
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const elapsedMs = round3(Math.max(0, NodePerfHooks.performance.now() - startPerf));
      const deliveredAtMs = Math.max(input.visibleActionAtMs, nowMs);
      return {
        result: {
          deliveredAtMs,
          networkPath: "local",
          relayHopCount: 0,
          relayId: null,
        },
        measuredLatencyMs: elapsedMs,
      };
    }

    // Relayed path: wrap in HMAC-SHA256 authenticated envelope and forward through relay hop.
    const sentAtMs = yield* Clock.currentTimeMillis;
    envelopeSeq += 1;
    const bytes = input.payloadBytes;
    if (
      !bytes?.byteLength ||
      bytes.byteLength !== input.frame.byteLength ||
      sha256Hex(bytes) !== input.frame.contentSha256.toLowerCase()
    ) {
      return yield* new FactoryLiveViewingError({
        reason: "invalid_input",
        sessionId: input.sessionId,
        message: "Relayed frame bytes must match the declared size and SHA-256.",
      });
    }
    const envelope = signRelayEnvelope(
      {
        envelopeSeq,
        relayId,
        sessionId: input.sessionId,
        frame: input.frame,
        nonce: NodeCrypto.randomUUID(),
        payloadBase64: Buffer.from(bytes).toString("base64"),
        payloadSha256: input.frame.contentSha256.toLowerCase(),
        payloadByteLength: bytes.byteLength,
        visibleActionAtMs: input.visibleActionAtMs,
        sentAtMs,
      },
      signingSecret,
    );

    const receipt = yield* forwardRelayed(envelope);
    const elapsedMs = round3(Math.max(0, NodePerfHooks.performance.now() - startPerf));
    // If a custom forwarder simulated an explicit future deliveredAtMs, respect that delta;
    // otherwise use actual monotonic elapsed delivery duration.
    const measuredLatencyMs =
      options.relayForwarder !== undefined
        ? round3(Math.max(0, receipt.deliveredAtMs - input.visibleActionAtMs))
        : elapsedMs;
    const deliveredAtMs = receipt.deliveredAtMs;

    return {
      result: {
        deliveredAtMs,
        networkPath: "relayed",
        ...(receipt.payloadBytes ? { payloadBytes: receipt.payloadBytes } : {}),
        relayHopCount: Math.max(1, receipt.relayHopCount),
        relayId: receipt.relayId,
      },
      measuredLatencyMs,
    };
  });

  const deliverFrame: LiveViewingRelayPort["Service"]["deliverFrame"] = Effect.fn(
    "LiveViewingRelayService.deliverFrame",
  )(function* (input: DeliverLiveViewingFrameInput) {
    const { result } = yield* deliverFrameInternal(input);
    return result;
  });

  const measurePathLatency: LiveViewingRelayPort["Service"]["measurePathLatency"] = Effect.fn(
    "LiveViewingRelayService.measurePathLatency",
  )(function* (input: MeasureLiveViewingPathLatencyInput) {
    if (!Number.isSafeInteger(input.sampleCount) || input.sampleCount < 1) {
      return yield* new FactoryLiveViewingError({
        reason: "invalid_input",
        message: `sampleCount must be a positive integer (received ${input.sampleCount}).`,
      });
    }

    const targetP95Ms = input.targetP95Ms ?? LIVE_VIEWING_TRIAL_TARGET_P95_MS;
    if (!Number.isSafeInteger(targetP95Ms) || targetP95Ms < 1) {
      return yield* new FactoryLiveViewingError({
        reason: "invalid_input",
        message: `targetP95Ms must be a positive integer (received ${targetP95Ms}).`,
      });
    }

    const clockOffsetMs = input.clockOffsetMs ?? 0;
    const baseMs = yield* Clock.currentTimeMillis;
    const sessionId = input.sessionId ?? LiveViewingSessionId.make(`lv-trial-${input.networkPath}`);
    const captureSourceId =
      input.captureSourceId ?? CaptureSourceId.make(`display:trial-${input.networkPath}`);

    const includedLatencies: Array<number> = [];
    const misses: Array<LiveViewingLatencySample> = [];
    const exclusionsByReason: Record<string, number> = {};
    let excludedCount = 0;

    // Send actual image bytes on the same path as frame delivery.
    const trialBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    for (let sampleIndex = 0; sampleIndex < input.sampleCount; sampleIndex += 1) {
      const exclusionReason = options.shouldExcludeTrial?.(input.networkPath, sampleIndex) ?? null;

      if (exclusionReason !== null) {
        excludedCount += 1;
        exclusionsByReason[exclusionReason] = (exclusionsByReason[exclusionReason] ?? 0) + 1;
        continue;
      }

      const visibleActionAtMs = baseMs + sampleIndex * 100;
      const frame: LiveViewingFrameMeta = {
        frameSeq: sampleIndex,
        contentSha256: sha256Hex(trialBytes),
        capturedAtMs: visibleActionAtMs,
        receivedAtMs: visibleActionAtMs,
        captureSourceId,
        mimeType: TrimmedNonEmptyString.make("image/png"),
        byteLength: trialBytes.length,
        width: 1,
        height: 1,
        isFallbackFrame: false,
        label: null,
      };

      const { measuredLatencyMs } = yield* deliverFrameInternal({
        sessionId,
        networkPath: input.networkPath,
        payloadBytes: trialBytes,
        frame,
        visibleActionAtMs,
      });

      const displayedFrameAtMs = Math.max(
        0,
        Math.round(visibleActionAtMs + measuredLatencyMs + clockOffsetMs),
      );
      includedLatencies.push(measuredLatencyMs);

      if (measuredLatencyMs > targetP95Ms) {
        const missSample: LiveViewingLatencySample = {
          sampleIndex,
          networkPath: input.networkPath,
          visibleActionAtMs,
          displayedFrameAtMs,
          clockOffsetMs,
          latencyMs: measuredLatencyMs,
          excluded: false,
          exclusionReason: null,
          traceId: TrimmedNonEmptyString.make(`lv-trace-${input.networkPath}-${sampleIndex}`),
        };
        misses.push(missSample);
      }
    }

    const p95Ms = computeNearestRankP95(includedLatencies);
    const maxMs = includedLatencies.length > 0 ? round3(Math.max(...includedLatencies)) : 0;
    const measurement: LiveViewingPathMeasurement = {
      networkPath: input.networkPath,
      targetP95Ms,
      totalTrials: input.sampleCount,
      includedSamples: includedLatencies.length,
      excludedCount,
      exclusionsByReason,
      p95Ms,
      maxMs,
      missCount: misses.length,
      misses,
      passed: includedLatencies.length > 0 && p95Ms < targetP95Ms,
    };
    return measurement;
  });

  return LiveViewingRelayPort.of({
    deliverFrame,
    measurePathLatency,
  });
};

export const layerWith = (
  options: LiveViewingRelayServiceOptions = {},
): Layer.Layer<LiveViewingRelayPort> =>
  Layer.sync(LiveViewingRelayPort, () => makeRelayService(options));

export const layer: Layer.Layer<LiveViewingRelayPort> = layerWith();
