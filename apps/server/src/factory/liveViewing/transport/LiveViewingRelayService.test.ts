// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 test digests.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Isolated loopback test receiver.
import * as NodeHttp from "node:http";

import { assert, describe, it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  CaptureSourceId,
  type FactoryLiveViewingError,
  LIVE_VIEWING_TRIAL_TARGET_P95_MS,
  type LiveViewingFrameMeta,
  LiveViewingPathMeasurement,
  LiveViewingSessionId,
} from "@t3tools/contracts/factoryLiveViewing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { LiveViewingRelayPort } from "../ports/LiveViewingRelayPort.ts";
import {
  DEFAULT_RELAY_ID,
  computeNearestRankP95,
  layer as relayLayer,
  layerWith as relayLayerWith,
  signRelayEnvelope,
  startLoopbackRelayServer,
  startRelayReceiver,
  signRelayReceipt,
  verifyRelayEnvelope,
} from "./LiveViewingRelayService.ts";

const isValidPathMeasurement = Schema.is(LiveViewingPathMeasurement);

const sha256 = (value: string) =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const SESSION_ID = LiveViewingSessionId.make("sess-relay-test-1");
const SOURCE_ID = CaptureSourceId.make("display:primary");

const makeFrame = (seq: number, capturedAtMs: number): LiveViewingFrameMeta => ({
  frameSeq: seq,
  contentSha256: sha256(`relay-frame-${seq}`),
  capturedAtMs,
  receivedAtMs: capturedAtMs,
  captureSourceId: SOURCE_ID,
  mimeType: TrimmedNonEmptyString.make("image/jpeg"),
  byteLength: Buffer.byteLength(`relay-frame-${seq}`),
  width: 1280,
  height: 720,
  isFallbackFrame: false,
  label: null,
});

describe("LiveViewingRelayService (LV-2 local & relayed transports)", () => {
  it("computes exact nearest-rank p95 and verifies HMAC-SHA256 relay envelopes", () => {
    // 20 values: 1..20 -> ceil(0.95 * 20) = 19th element (index 18) = 19.
    const seq20 = Array.from({ length: 20 }, (_, i) => i + 1);
    assert.strictEqual(computeNearestRankP95(seq20), 19);
    // 100 values: 1..100 -> ceil(0.95 * 100) = 95th element (index 94) = 95.
    const seq100 = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.strictEqual(computeNearestRankP95(seq100), 95);
    assert.strictEqual(computeNearestRankP95([]), 0);

    const secret = "test-relay-hmac-secret";
    const envelope = signRelayEnvelope(
      {
        envelopeSeq: 1,
        relayId: DEFAULT_RELAY_ID,
        sessionId: SESSION_ID,
        frame: makeFrame(1, 10_000),
        nonce: "nonce",
        payloadBase64: Buffer.from("relay-frame-1").toString("base64"),
        payloadSha256: sha256("relay-frame-1"),
        payloadByteLength: Buffer.byteLength("relay-frame-1"),
        visibleActionAtMs: 10_000,
        sentAtMs: 10_001,
      },
      secret,
    );
    assert.isTrue(verifyRelayEnvelope(envelope, secret));
    assert.isFalse(verifyRelayEnvelope(envelope, "wrong-secret"));
    assert.isFalse(
      verifyRelayEnvelope(
        {
          ...envelope,
          payload: { ...envelope.payload, envelopeSeq: 999 },
        },
        secret,
      ),
    );
  });

  it.effect(
    "delivers frames on local (0 hops) and relayed (1 hop, HMAC-verified) paths and enforces relay availability",
    () => {
      let available = true;
      const customLayer = relayLayerWith({
        relayId: DEFAULT_RELAY_ID,
        isRelayAvailable: () => available,
        relayForwarder: (envelope) =>
          Effect.succeed({
            relayId: DEFAULT_RELAY_ID,
            deliveredAtMs: envelope.payload.visibleActionAtMs,
            relayHopCount: 1,
            verifiedHmac: true,
          }),
      });

      return Effect.gen(function* () {
        const relay = yield* LiveViewingRelayPort;

        const localRes = yield* relay.deliverFrame({
          sessionId: SESSION_ID,
          networkPath: "local",
          frame: makeFrame(1, 20_000),
          visibleActionAtMs: 20_000,
        });
        assert.strictEqual(localRes.networkPath, "local");
        assert.strictEqual(localRes.relayHopCount, 0);
        assert.strictEqual(localRes.relayId, null);

        const relayedRes = yield* relay.deliverFrame({
          sessionId: SESSION_ID,
          networkPath: "relayed",
          frame: makeFrame(2, 20_500),
          payloadBytes: Buffer.from("relay-frame-2"),
          visibleActionAtMs: 20_500,
        });
        assert.strictEqual(relayedRes.networkPath, "relayed");
        assert.strictEqual(relayedRes.relayHopCount, 1);
        assert.strictEqual(relayedRes.relayId, DEFAULT_RELAY_ID);

        // When relay is unavailable, relayed fails cleanly while local continues working.
        available = false;
        const failedExit = yield* Effect.exit(
          relay.deliverFrame({
            sessionId: SESSION_ID,
            networkPath: "relayed",
            frame: makeFrame(3, 21_000),
            payloadBytes: Buffer.from("relay-frame-3"),
            visibleActionAtMs: 21_000,
          }),
        );
        assert.isTrue(Exit.isFailure(failedExit));
        if (Exit.isFailure(failedExit)) {
          const first = failedExit.cause.reasons[0];
          assert.strictEqual(first?._tag, "Fail");
          if (first?._tag === "Fail") {
            assert.strictEqual(
              (first.error as FactoryLiveViewingError).reason,
              "relay_unavailable",
            );
          }
        }

        const localStillOk = yield* relay.deliverFrame({
          sessionId: SESSION_ID,
          networkPath: "local",
          frame: makeFrame(4, 21_500),
          visibleActionAtMs: 21_500,
        });
        assert.strictEqual(localStillOk.networkPath, "local");
      }).pipe(Effect.provide(customLayer));
    },
  );

  it.effect(
    "forwards signed envelopes over a real loopback HTTP relay server and measures independent local/relayed path latencies",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() =>
          startLoopbackRelayServer({
            relayId: "relay-loopback-http-test",
            signingSecret: "loopback-test-secret",
          }),
        ),
        (server) => {
          const customLayer = relayLayerWith({
            relayId: "relay-loopback-http-test",
            signingSecret: "loopback-test-secret",
            relayEndpointUrl: server.forwardUrl,
            shouldExcludeTrial: (path, idx) =>
              path === "relayed" && idx === 5 ? "intentional_disconnect" : null,
          });

          return Effect.gen(function* () {
            const relay = yield* LiveViewingRelayPort;

            const localReport = yield* relay.measurePathLatency({
              networkPath: "local",
              sampleCount: 15,
              targetP95Ms: LIVE_VIEWING_TRIAL_TARGET_P95_MS,
              clockOffsetMs: 4,
            });
            const relayedReport = yield* relay.measurePathLatency({
              networkPath: "relayed",
              sampleCount: 16,
              targetP95Ms: LIVE_VIEWING_TRIAL_TARGET_P95_MS,
              clockOffsetMs: -8,
            });

            assert.isTrue(isValidPathMeasurement(localReport));
            assert.isTrue(isValidPathMeasurement(relayedReport));

            assert.strictEqual(localReport.networkPath, "local");
            assert.strictEqual(localReport.includedSamples, 15);
            assert.strictEqual(localReport.excludedCount, 0);
            assert.strictEqual(localReport.passed, true);
            assert.isBelow(localReport.p95Ms, LIVE_VIEWING_TRIAL_TARGET_P95_MS);

            assert.strictEqual(relayedReport.networkPath, "relayed");
            assert.strictEqual(relayedReport.totalTrials, 16);
            assert.strictEqual(relayedReport.includedSamples, 15);
            assert.strictEqual(relayedReport.excludedCount, 1);
            assert.strictEqual(relayedReport.exclusionsByReason["intentional_disconnect"], 1);
            assert.strictEqual(relayedReport.passed, true);
            assert.isBelow(relayedReport.p95Ms, LIVE_VIEWING_TRIAL_TARGET_P95_MS);

            // Real loopback HTTP relay server verified all 15 included relayed frames.
            assert.strictEqual(server.getVerifiedCount(), 15);
            assert.strictEqual(server.getRejectedCount(), 0);
          }).pipe(Effect.provide(customLayer));
        },
        (server) => Effect.promise(() => server.close()),
      ),
  );

  it.effect(
    "records individual misses with traceIds and sets passed=false when p95Ms >= targetP95Ms",
    () => {
      const simulatedDelays = [100, 200, 3_200, 3_500, 3_800];
      let idx = 0;
      const customLayer = relayLayerWith({
        relayForwarder: (envelope) =>
          Effect.sync(() => {
            const delay = simulatedDelays[idx % simulatedDelays.length] ?? 3_500;
            idx += 1;
            return {
              deliveredAtMs: envelope.payload.visibleActionAtMs + delay,
              relayHopCount: 1,
              relayId: DEFAULT_RELAY_ID,
              verifiedHmac: true,
            };
          }),
      });

      return Effect.gen(function* () {
        const relay = yield* LiveViewingRelayPort;
        const report = yield* relay.measurePathLatency({
          networkPath: "relayed",
          sampleCount: 5,
          targetP95Ms: LIVE_VIEWING_TRIAL_TARGET_P95_MS,
        });
        assert.isTrue(isValidPathMeasurement(report));
        assert.strictEqual(report.passed, false);
        assert.strictEqual(report.p95Ms, 3_800);
        assert.strictEqual(report.maxMs, 3_800);
        assert.strictEqual(report.missCount, 3);
        assert.strictEqual(report.misses.length, 3);
        for (const miss of report.misses) {
          assert.isAbove(miss.latencyMs, LIVE_VIEWING_TRIAL_TARGET_P95_MS);
          assert.include(miss.traceId, "lv-trace-relayed-");
        }
      }).pipe(Effect.provide(customLayer));
    },
  );

  it.live(
    "returns verified media from the standalone receiver and rejects missing configuration or corrupt frames",
    () =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startRelayReceiver({
              relayId: "receiver-test",
              signingSecret: NodeCrypto.randomBytes(32).toString("hex"),
              port: 0,
            }),
          ),
          (server) => Effect.promise(() => server.close()),
        );
        const input = {
          sessionId: SESSION_ID,
          networkPath: "relayed" as const,
          frame: makeFrame(1, 10_000),
          payloadBytes: Buffer.from("relay-frame-1"),
          visibleActionAtMs: 10_000,
        };
        const send = Effect.gen(function* () {
          const relay = yield* LiveViewingRelayPort;
          return yield* relay.deliverFrame(input);
        });
        yield* Effect.gen(function* () {
          const relay = yield* LiveViewingRelayPort;
          const delivered = yield* send;
          assert.deepStrictEqual(delivered.payloadBytes, input.payloadBytes);
          assert.notStrictEqual(delivered.payloadBytes, input.payloadBytes);
          const corrupt = yield* Effect.flip(
            relay.deliverFrame({ ...input, payloadBytes: Buffer.from("relay-frame-2") }),
          );
          assert.strictEqual(corrupt.reason, "invalid_input");
          assert.strictEqual(server.getVerifiedCount(), 1);
        }).pipe(
          Effect.provide(
            relayLayerWith({
              relayEndpointUrl: server.forwardUrl,
              signingSecret: server.signingSecret,
              relayId: server.relayId,
            }),
          ),
        );
        const missing = yield* Effect.flip(send).pipe(Effect.provide(relayLayer));
        assert.strictEqual(missing.reason, "relay_unavailable");
      }),
  );

  it.live("rejects forged, replayed and media-substituted relay acknowledgements", () =>
    Effect.gen(function* () {
      const signingSecret = NodeCrypto.randomBytes(32).toString("hex");
      let previous = "";
      let count = 0;
      const server = NodeHttp.createServer((req, res) => {
        let raw = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          raw += chunk;
        });
        req.on("end", () => {
          const envelope = JSON.parse(raw) as Parameters<typeof verifyRelayEnvelope>[0];
          const receipt = signRelayReceipt(
            {
              relayId: DEFAULT_RELAY_ID,
              relayHopCount: 1,
              deliveredAtMs: 10_000,
              verifiedHmac: true,
            },
            envelope,
            signingSecret,
          );
          const cases = [
            JSON.stringify({ ...receipt, receiptHmacSha256: "0".repeat(64) }),
            previous,
            JSON.stringify({
              ...receipt,
              payloadBase64: Buffer.from("relay-frame-2").toString("base64"),
            }),
          ];
          res.end(cases[count++]);
          previous = JSON.stringify(receipt);
        });
      });
      yield* Effect.acquireRelease(
        Effect.promise(
          () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
        ),
        () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback port");
      yield* Effect.gen(function* () {
        const relay = yield* LiveViewingRelayPort;
        for (let i = 0; i < 3; i++) {
          const failure = yield* Effect.flip(
            relay.deliverFrame({
              sessionId: SESSION_ID,
              networkPath: "relayed",
              frame: makeFrame(1, 10_000),
              payloadBytes: Buffer.from("relay-frame-1"),
              visibleActionAtMs: 10_000,
            }),
          );
          assert.strictEqual(failure.reason, "relay_unavailable");
        }
        assert.strictEqual(count, 3);
      }).pipe(
        Effect.provide(
          relayLayerWith({
            relayEndpointUrl: `http://127.0.0.1:${address.port}/relay/forward`,
            signingSecret,
          }),
        ),
      );
    }),
  );

  it.effect("default layer works out of the box", () =>
    Effect.gen(function* () {
      const relay = yield* LiveViewingRelayPort;
      const report = yield* relay.measurePathLatency({
        networkPath: "local",
        sampleCount: 5,
      });
      assert.strictEqual(report.passed, true);
      assert.strictEqual(report.includedSamples, 5);
    }).pipe(Effect.provide(relayLayer)),
  );

  it.effect(
    "S4-22: default relay layer never signs envelopes with a hardcoded static secret",
    () => {
      let capturedEnvelope: Parameters<typeof verifyRelayEnvelope>[0] | undefined;
      const customLayer = relayLayerWith({
        relayForwarder: (envelope) =>
          Effect.sync(() => {
            capturedEnvelope = envelope;
            return {
              deliveredAtMs: envelope.payload.visibleActionAtMs + 1,
              relayHopCount: 1,
              relayId: DEFAULT_RELAY_ID,
              verifiedHmac: true,
            };
          }),
      });

      return Effect.gen(function* () {
        const relay = yield* LiveViewingRelayPort;
        yield* relay.deliverFrame({
          sessionId: SESSION_ID,
          networkPath: "relayed",
          frame: makeFrame(1, 30_000),
          payloadBytes: Buffer.from("relay-frame-1"),
          visibleActionAtMs: 30_000,
        });
        assert.isDefined(capturedEnvelope);
        assert.isFalse(
          verifyRelayEnvelope(capturedEnvelope!, "t3-live-viewing-local-loopback-relay-key-v1"),
        );
      }).pipe(Effect.provide(customLayer));
    },
  );
});
