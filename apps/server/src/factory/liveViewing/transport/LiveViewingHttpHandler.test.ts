// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deterministic SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import {
  CaptureSourceId,
  FactoryRunId,
  type LiveViewingFrameMeta,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";

import * as ServerHttp from "../../../http.ts";
import { makeFakeLiveViewingPorts } from "../fakes/FakeLiveViewingPorts.ts";
import { LiveViewingPolicyPort } from "../ports/LiveViewingPolicyPort.ts";
import { LiveViewingStreamPort } from "../ports/LiveViewingStreamPort.ts";
import {
  LiveViewingSessionManager,
  layer as sessionManagerLayer,
} from "../stream/LiveViewingSessionManager.ts";
import { layer as httpHandlerLayer } from "./LiveViewingHttpHandler.ts";
import { layer as relayLayer } from "./LiveViewingRelayService.ts";

const sha256 = (value: string) =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const PROJECT_ID = ProjectId.make("proj-lv-http");
const RUN_ID = FactoryRunId.make("run-lv-http-1");
const OWNER = SteeringAuthorId.make("owner:http");
const VIEWER = SteeringAuthorId.make("viewer:http-1");
const SOURCE_1 = CaptureSourceId.make("display:primary");
const SOURCE_2 = CaptureSourceId.make("window:unauthorized");

const makeFrame = (options: {
  readonly frameSeq: number;
  readonly seed: string;
  readonly capturedAtMs: number;
  readonly captureSourceId?: CaptureSourceId;
}): LiveViewingFrameMeta => ({
  frameSeq: options.frameSeq,
  contentSha256: sha256(options.seed),
  capturedAtMs: options.capturedAtMs,
  receivedAtMs: options.capturedAtMs + 15,
  captureSourceId: options.captureSourceId ?? SOURCE_1,
  mimeType: TrimmedNonEmptyString.make("image/jpeg"),
  byteLength: 4,
  width: 1280,
  height: 720,
  isFallbackFrame: false,
  label: null,
});

describe("LiveViewingHttpHandler (/api/factory/live-viewing/*)", () => {
  it.effect(
    "serves state, frames (local/relayed), LV-4 last-frame fallback, HTTP 403 viewer input rejection, and 404 unknown subpaths",
    () => {
      const fake = makeFakeLiveViewingPorts();
      const policyLayer = Layer.succeed(LiveViewingPolicyPort, fake.policy);
      const streamLayer = sessionManagerLayer.pipe(Layer.provide(policyLayer));
      const gatewayLayer = httpHandlerLayer.pipe(
        Layer.provide(Layer.mergeAll(streamLayer, relayLayer)),
      );
      const fullLayer = Layer.mergeAll(policyLayer, streamLayer, relayLayer, gatewayLayer);

      return Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const stream = yield* LiveViewingStreamPort;
        const manager = yield* LiveViewingSessionManager;

        yield* policy.setProjectEnabled({
          projectId: PROJECT_ID,
          enabled: true,
          actorId: OWNER,
          nowMs: 1_000,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_ID,
          runId: RUN_ID,
          viewerId: VIEWER,
          grantedBy: OWNER,
        });
        const grant = yield* policy.issueMediaGrant({
          projectId: PROJECT_ID,
          runId: RUN_ID,
          viewerId: VIEWER,
          networkPath: "relayed",
          nowMs: 1_100,
        });
        const session = yield* stream.startSession({
          grantId: grant.grantId,
          accessToken: grant.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 1_200,
        });

        const webHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryLiveViewingRoutes.pipe(
            Layer.provideMerge(
              httpHandlerLayer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(LiveViewingStreamPort, stream),
                    Layer.succeed(LiveViewingSessionManager, manager),
                    relayLayer,
                  ),
                ),
              ),
            ),
          ),
          { disableLogger: true },
        );

        try {
          // 1. GET /state returns LiveViewingSessionView with security headers.
          const stateRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/state`,
                { method: "GET" },
              ),
            ),
          );
          assert.strictEqual(stateRes.status, 200);
          assert.strictEqual(stateRes.headers.get("cache-control"), "private, no-store");
          assert.strictEqual(stateRes.headers.get("x-content-type-options"), "nosniff");
          const stateJson = (yield* Effect.promise(() => stateRes.json())) as {
            readonly state: string;
            readonly viewerOnly: boolean;
          };
          assert.strictEqual(stateJson.state, "active");
          assert.strictEqual(stateJson.viewerOnly, true);

          // 2. POST /frames routes via LiveViewingRelayPort ("relayed") + pushFrame.
          const rawBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
          const pushRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    frame: makeFrame({ frameSeq: 1, seed: "http-frame-1", capturedAtMs: 5_000 }),
                    payloadBase64: Buffer.from(rawBytes).toString("base64"),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(pushRes.status, 200);
          const pushJson = (yield* Effect.promise(() => pushRes.json())) as {
            readonly session: {
              readonly state: string;
              readonly lastFrame: { readonly capturedAtMs: number };
            };
            readonly delivery: { readonly networkPath: string; readonly relayHopCount: number };
          };
          assert.strictEqual(pushJson.delivery.networkPath, "relayed");
          assert.strictEqual(pushJson.delivery.relayHopCount, 1);
          assert.strictEqual(pushJson.session.lastFrame.capturedAtMs, 5_000);

          // Unauthorized capture source push returns 409 source_change_requires_authorization.
          const unauthPushRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    frame: makeFrame({
                      frameSeq: 2,
                      seed: "unauth-frame",
                      capturedAtMs: 5_500,
                      captureSourceId: SOURCE_2,
                    }),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(unauthPushRes.status, 409);

          // 3. GET /last-frame returns LV-4 fallback frame metadata + base64 payload & required headers.
          const lastFrameRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/last-frame`,
                { method: "GET" },
              ),
            ),
          );
          assert.strictEqual(lastFrameRes.status, 200);
          assert.strictEqual(lastFrameRes.headers.get("cache-control"), "private, no-store");
          assert.strictEqual(lastFrameRes.headers.get("x-content-type-options"), "nosniff");
          assert.strictEqual(lastFrameRes.headers.get("x-live-viewing-frame-captured-at"), "5000");
          assert.strictEqual(
            lastFrameRes.headers.get("x-live-viewing-stream-state"),
            "source_change_stopped",
          );
          const lastFrameJson = (yield* Effect.promise(() => lastFrameRes.json())) as {
            readonly isLive: boolean;
            readonly isFallbackFrame: boolean;
            readonly activityPanelPreserved: boolean;
            readonly payloadBase64: string;
          };
          assert.strictEqual(lastFrameJson.isLive, false);
          assert.strictEqual(lastFrameJson.isFallbackFrame, true);
          assert.strictEqual(lastFrameJson.activityPanelPreserved, true);
          assert.strictEqual(lastFrameJson.payloadBase64, Buffer.from(rawBytes).toString("base64"));

          // Binary format returns exact raw bytes + same headers.
          const lastFrameBinRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/last-frame?format=binary`,
                { method: "GET" },
              ),
            ),
          );
          assert.strictEqual(lastFrameBinRes.status, 200);
          assert.strictEqual(
            lastFrameBinRes.headers.get("x-live-viewing-frame-captured-at"),
            "5000",
          );
          const binBody = new Uint8Array(
            yield* Effect.promise(() => lastFrameBinRes.arrayBuffer()),
          );
          assert.deepStrictEqual(Array.from(binBody), [0xde, 0xad, 0xbe, 0xef]);

          // 4. POST /input ALWAYS returns HTTP 403 viewer_input_forbidden.
          const inputRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/input`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ attemptedInputKind: "keyboard" }),
                },
              ),
            ),
          );
          assert.strictEqual(inputRes.status, 403);
          assert.strictEqual(inputRes.headers.get("cache-control"), "private, no-store");
          assert.strictEqual(inputRes.headers.get("x-content-type-options"), "nosniff");
          const inputJson = (yield* Effect.promise(() => inputRes.json())) as {
            readonly error: string;
          };
          assert.strictEqual(inputJson.error, "viewer_input_forbidden");
          assert.strictEqual(yield* manager.getRejectedViewerInputCount(), 1);

          // 5. Unknown subpaths return Option.none() -> 404 from http.ts route seam.
          const unknownRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://localhost/api/factory/live-viewing/unknown/subpath", {
                method: "GET",
              }),
            ),
          );
          assert.strictEqual(unknownRes.status, 404);
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "streams SSE events on GET /stream and immediately emits revoked event + closes stream on viewer revocation",
    () => {
      const fake = makeFakeLiveViewingPorts();
      const policyLayer = Layer.succeed(LiveViewingPolicyPort, fake.policy);
      const streamLayer = sessionManagerLayer.pipe(Layer.provide(policyLayer));
      const fullLayer = Layer.mergeAll(policyLayer, streamLayer, relayLayer);

      return Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const stream = yield* LiveViewingStreamPort;
        const manager = yield* LiveViewingSessionManager;

        yield* policy.setProjectEnabled({
          projectId: PROJECT_ID,
          enabled: true,
          actorId: OWNER,
          nowMs: 10_000,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_ID,
          runId: RUN_ID,
          viewerId: VIEWER,
          grantedBy: OWNER,
        });
        const grant = yield* policy.issueMediaGrant({
          projectId: PROJECT_ID,
          runId: RUN_ID,
          viewerId: VIEWER,
          networkPath: "local",
          nowMs: 10_100,
        });
        const session = yield* stream.startSession({
          grantId: grant.grantId,
          accessToken: grant.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 10_200,
        });

        const webHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryLiveViewingRoutes.pipe(
            Layer.provideMerge(
              httpHandlerLayer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(LiveViewingStreamPort, stream),
                    Layer.succeed(LiveViewingSessionManager, manager),
                    relayLayer,
                  ),
                ),
              ),
            ),
          ),
          { disableLogger: true },
        );

        try {
          const sseResponse = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/stream`,
                { method: "GET" },
              ),
            ),
          );
          assert.strictEqual(sseResponse.status, 200);
          assert.include(sseResponse.headers.get("content-type") ?? "", "text/event-stream");
          assert.strictEqual(sseResponse.headers.get("cache-control"), "private, no-store");
          assert.strictEqual(sseResponse.headers.get("x-content-type-options"), "nosniff");

          const reader = sseResponse.body?.getReader();
          assert.isDefined(reader);
          if (reader === undefined) return;
          const decoder = new TextDecoder();

          // Wait deterministically for the initial snapshot SSE chunk before pushing + revoking.
          const firstChunk = yield* Effect.promise(() => reader.read());
          assert.isFalse(firstChunk.done);
          let sseText = decoder.decode(firstChunk.value, { stream: true });

          // Push a frame, then immediately revoke viewer mid-stream.
          yield* stream.pushFrame({
            sessionId: session.sessionId,
            frame: makeFrame({ frameSeq: 1, seed: "sse-frame-1", capturedAtMs: 10_500 }),
            nowMs: 10_510,
          });
          yield* policy.revokeViewer({
            projectId: PROJECT_ID,
            runId: RUN_ID,
            viewerId: VIEWER,
            actorId: OWNER,
            reason: "sse_revocation_test",
            nowMs: 10_600,
          });

          // Drain until the stream closes cleanly right after the revoked event.
          while (true) {
            const nextChunk = yield* Effect.promise(() => reader.read());
            if (nextChunk.done) break;
            sseText += decoder.decode(nextChunk.value, { stream: true });
          }
          sseText += decoder.decode();
          assert.include(sseText, "event: snapshot\n");
          assert.include(sseText, "event: frame\n");
          assert.include(sseText, "event: revoked\n");
          assert.include(sseText, '"state":"revoked"');
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }).pipe(Effect.provide(fullLayer));
    },
  );
});
