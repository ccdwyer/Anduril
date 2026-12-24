// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 test digests.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Offline WHIP/WHEP media server fixture.
import * as NodeHttp from "node:http";
import { makeSfu, sfuConfig, videoOnly } from "./Sfu.ts";

import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  CaptureSourceId,
  type LiveViewingFrameMeta,
  LiveViewingSessionId,
  MediaGrantId,
  type LiveViewingSessionView,
} from "@t3tools/contracts/factoryLiveViewing";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Clock from "effect/Clock";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../../auth/SessionStore.ts";
import * as ServerHttp from "../../../http.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { makeFakeLiveViewingPorts } from "../fakes/FakeLiveViewingPorts.ts";
import type { LiveViewingRpcSession } from "../ports/LiveViewingGateways.ts";
import { LiveViewingPolicyPort } from "../ports/LiveViewingPolicyPort.ts";
import { LiveViewingStreamPort } from "../ports/LiveViewingStreamPort.ts";
import {
  LiveViewingSessionManager,
  layer as sessionManagerLayer,
} from "../stream/LiveViewingSessionManager.ts";
import { layerWith as httpHandlerLayerWith } from "./LiveViewingHttpHandler.ts";
import {
  layer as relayLayer,
  layerWith as relayLayerWith,
  startLoopbackRelayServer,
} from "./LiveViewingRelayService.ts";

const sha256Bytes = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const sha256String = (value: string) =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const PROJECT_ID = ProjectId.make("proj-lv-http");
const RUN_ID = FactoryRunId.make("run-lv-http-1");
const OWNER = SteeringAuthorId.make("owner:http");
const VIEWER = SteeringAuthorId.make("viewer:http-1");
const OTHER_USER = SteeringAuthorId.make("viewer:http-other");
const PUBLISHER_ID = "00000000-0000-4000-8000-000000000001";
const SOURCE_1 = CaptureSourceId.make("display:primary");
const SOURCE_2 = CaptureSourceId.make("window:unauthorized");

const VALID_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

const makeFrame = (options: {
  readonly frameSeq: number;
  readonly seed?: string;
  readonly payloadBytes?: Uint8Array;
  readonly capturedAtMs: number;
  readonly captureSourceId?: CaptureSourceId;
  readonly mimeType?: string;
  readonly contentSha256Override?: string;
}): LiveViewingFrameMeta => ({
  frameSeq: options.frameSeq,
  contentSha256:
    options.contentSha256Override ??
    (options.payloadBytes !== undefined
      ? sha256Bytes(options.payloadBytes)
      : sha256String(options.seed ?? `frame-${options.frameSeq}`)),
  capturedAtMs: options.capturedAtMs,
  receivedAtMs: options.capturedAtMs + 15,
  captureSourceId: options.captureSourceId ?? SOURCE_1,
  mimeType: TrimmedNonEmptyString.make(options.mimeType ?? "image/jpeg"),
  byteLength: options.payloadBytes?.byteLength ?? 8,
  width: 1280,
  height: 720,
  isFallbackFrame: false,
  label: null,
});

const authenticateTestRequest = (request: {
  readonly headers: Readonly<Record<string, string | undefined>>;
}): Effect.Effect<Option.Option<LiveViewingRpcSession>> =>
  Effect.sync(() => {
    const authHeader = request.headers["x-test-auth"];
    if (authHeader === "viewer") {
      return Option.some({
        subject: VIEWER,
        scopes: [AuthOrchestrationReadScope],
      });
    }
    if (authHeader === "viewer-operate") {
      return Option.some({
        subject: VIEWER,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
    }
    if (authHeader === "producer") {
      return Option.some({
        subject: OWNER,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
    }
    if (authHeader === "other") {
      return Option.some({
        subject: OTHER_USER,
        scopes: [AuthOrchestrationReadScope],
      });
    }
    return Option.none();
  });

const testEnvironmentAuthLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth, {
  authenticateHttpRequest: (request) =>
    authenticateTestRequest(request).pipe(
      Effect.flatMap((opt) =>
        Option.isSome(opt)
          ? Effect.succeed({
              sessionId: AuthSessionId.make("lv-http-test-session"),
              subject: opt.value.subject,
              method: "bearer-access-token" as const,
              scopes: opt.value.scopes,
            })
          : Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({})),
      ),
    ),
});

const sdp = (direction: string) =>
  ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=" + direction, ""].join("\r\n");
async function loopbackSfu() {
  const viewerOffers: Array<(reply: () => void) => void> = [];
  const viewerDisconnects: Array<(reply: () => void) => void> = [];
  const viewerAnswers: string[] = [];
  const viewerLocations: string[] = [];
  const hostAnswers: string[] = [];
  const viewerDeletes: number[] = [];
  const hostDeletes: number[] = [];
  const requests: string[] = [];
  const server = NodeHttp.createServer((req, res) => {
    const path = req.url ?? "";
    if (
      req.headers.authorization !== "Bearer offline-canary" ||
      !/^\/factory-[a-f0-9]{32}\/wh[ie]p(?:\/peer)?$/.test(path)
    ) {
      res.writeHead(403).end();
      return;
    }
    requests.push(req.method + " " + path);
    if (req.method === "DELETE") {
      const viewer = path.includes("/whep/");
      const reply = () =>
        res.writeHead((viewer ? viewerDeletes : hostDeletes).shift() ?? 204).end();
      const gate = viewer ? viewerDisconnects.shift() : undefined;
      if (gate) gate(reply);
      else reply();
      return;
    }
    req.resume();
    const reply = () =>
      res
        .writeHead(201, {
          "content-type": "application/sdp",
          location:
            (path.endsWith("/whep") ? viewerLocations.shift() : undefined) ?? path + "/peer",
        })
        .end(
          path.endsWith("/whip")
            ? (hostAnswers.shift() ?? sdp("recvonly"))
            : (viewerAnswers.shift() ?? sdp("sendonly")),
        );
    const gate = path.endsWith("/whep") ? viewerOffers.shift() : undefined;
    if (gate) gate(reply);
    else reply();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Loopback SFU unavailable");
  return {
    requests,
    viewerOffers,
    viewerDisconnects,
    viewerDeletes,
    viewerAnswers,
    viewerLocations,
    hostAnswers,
    hostDeletes,
    config: { origin: "http://127.0.0.1:" + address.port, token: "offline-canary" },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

it("disables untrusted signaling origins and rejects audio, input and duplex channels", () => {
  for (const url of [
    "http://external.example",
    "https://user:pass@example.test",
    "https://example.test/other",
    "file:///tmp/foo",
  ])
    assert.isUndefined(sfuConfig({ FACTORY_LIVE_SFU_URL: url, FACTORY_LIVE_SFU_TOKEN: "canary" }));
  for (const line of [
    "m=audio 9 UDP/TLS/RTP/SAVPF 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "a=sendrecv",
  ])
    assert.isFalse(videoOnly(sdp("recvonly") + line, "recvonly"));
});

describe("LiveViewingHttpHandler (/api/factory/live-viewing/*)", () => {
  it.effect(
    "serves state, frames (local/relayed), LV-4 last-frame fallback with CSP/Content-Disposition, HTTP 403 viewer input rejection, and 404 unknown subpaths",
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

        const relayServer = yield* Effect.acquireRelease(
          Effect.promise(() => startLoopbackRelayServer()),
          (server) => Effect.promise(() => server.close()),
        );
        const sfu = yield* Effect.acquireRelease(Effect.promise(loopbackSfu), (fixture) =>
          Effect.promise(fixture.close),
        );
        const webHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryLiveViewingRoutes.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                testEnvironmentAuthLayer,
                httpHandlerLayerWith({
                  sfu: sfu.config,
                  authenticateRequest: authenticateTestRequest,
                  allowMissingRolePolicyForTests: true,
                }).pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.succeed(LiveViewingPolicyPort, policy),
                      Layer.succeed(LiveViewingStreamPort, stream),
                      Layer.succeed(LiveViewingSessionManager, manager),
                      relayLayerWith({
                        relayEndpointUrl: relayServer.forwardUrl,
                        signingSecret: relayServer.signingSecret,
                        relayId: relayServer.relayId,
                      }),
                    ),
                  ),
                ),
              ),
            ),
          ),
          { disableLogger: true },
        );

        try {
          // 0. S4-01: Unauthenticated requests on all endpoints return 401; other authenticated user returns 403.
          for (const [method, suffix] of [
            ["GET", "state"],
            ["GET", "last-frame"],
            ["GET", "stream"],
            ["POST", "frames"],
            ["POST", "input"],
            ["POST", "rtc"],
          ] as const) {
            const unauthRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/${suffix}`,
                  { method },
                ),
              ),
            );
            assert.strictEqual(unauthRes.status, 401, `${method} /${suffix} must return 401`);
          }
          // Counter was NOT incremented by unauthenticated POST /input (S4-24).
          assert.strictEqual(yield* manager.getRejectedViewerInputCount(), 0);

          const otherUserStateRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/state`,
                { method: "GET", headers: { "x-test-auth": "other" } },
              ),
            ),
          );
          assert.strictEqual(otherUserStateRes.status, 403);

          // Viewer without operate scope cannot push frames (403).
          const viewerPushRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json", "x-test-auth": "viewer" },
                  body: JSON.stringify({
                    publisherId: PUBLISHER_ID,
                    frame: makeFrame({
                      frameSeq: 1,
                      payloadBytes: VALID_JPEG_BYTES,
                      capturedAtMs: 5_000,
                    }),
                    payloadBase64: Buffer.from(VALID_JPEG_BYTES).toString("base64"),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(viewerPushRes.status, 403);

          // S4-02: Disallowed MIME types (text/html, image/svg+xml) return 400; SHA mismatch returns 422.
          const htmlPushRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json", "x-test-auth": "producer" },
                  body: JSON.stringify({
                    publisherId: PUBLISHER_ID,
                    frame: makeFrame({
                      frameSeq: 1,
                      seed: "xss",
                      capturedAtMs: 5_000,
                      mimeType: "text/html",
                    }),
                    payloadBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(htmlPushRes.status, 400);

          const badHashRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json", "x-test-auth": "producer" },
                  body: JSON.stringify({
                    publisherId: PUBLISHER_ID,
                    frame: makeFrame({
                      frameSeq: 1,
                      payloadBytes: VALID_JPEG_BYTES,
                      capturedAtMs: 5_000,
                      contentSha256Override: sha256String("wrong-digest"),
                    }),
                    payloadBase64: Buffer.from(VALID_JPEG_BYTES).toString("base64"),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(badHashRes.status, 422);

          // 1. GET /state returns LiveViewingSessionView with security headers for authenticated viewer.
          const stateRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/state`,
                { method: "GET", headers: { "x-test-auth": "viewer" } },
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
          const pushRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json", "x-test-auth": "producer" },
                  body: JSON.stringify({
                    publisherId: PUBLISHER_ID,
                    video: true,
                    frame: makeFrame({
                      frameSeq: 1,
                      payloadBytes: VALID_JPEG_BYTES,
                      capturedAtMs: 5_000,
                    }),
                    payloadBase64: Buffer.from(VALID_JPEG_BYTES).toString("base64"),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(pushRes.status, 200);
          const pushJson = (yield* Effect.promise(() => pushRes.json())) as {
            readonly videoRoom: string;
            readonly session: {
              readonly state: string;
              readonly lastFrame: { readonly capturedAtMs: number };
            };
            readonly delivery: { readonly networkPath: string; readonly relayHopCount: number };
          };
          assert.isFalse("payloadBytes" in pushJson.delivery);
          assert.strictEqual(pushJson.delivery.networkPath, "relayed");
          assert.strictEqual(pushJson.delivery.relayHopCount, 1);
          assert.strictEqual(pushJson.session.lastFrame.capturedAtMs, 5_000);

          assert.match(pushJson.videoRoom, /^[0-9a-f]{32}$/);
          const rtc = (actor: string, fields: object) =>
            Effect.promise(() =>
              webHandler.handler(
                new Request(
                  "http://localhost/api/factory/live-viewing/sessions/" +
                    session.sessionId +
                    "/rtc",
                  {
                    method: "POST",
                    headers: { "content-type": "application/json", "x-test-auth": actor },
                    body: JSON.stringify({
                      connection: NodeCrypto.randomUUID(),
                      room: pushJson.videoRoom,
                      ...fields,
                    }),
                  },
                ),
              ),
            );
          const host = { action: "publish", publisherId: PUBLISHER_ID, offer: sdp("sendonly") };
          const watch = { action: "watch", offer: sdp("recvonly") };
          assert.strictEqual((yield* rtc("viewer", host)).status, 403);
          assert.strictEqual(
            (yield* rtc("producer", { ...host, publisherId: NodeCrypto.randomUUID() })).status,
            403,
          );
          assert.strictEqual((yield* rtc("producer", host)).status, 200);
          assert.strictEqual((yield* rtc("other", watch)).status, 403);
          assert.strictEqual(
            (yield* rtc("viewer", { ...watch, offer: sdp("sendrecv") })).status,
            400,
          );
          const answer = yield* rtc("viewer", watch);
          assert.strictEqual(answer.status, 200);
          assert.deepStrictEqual(yield* Effect.promise(() => answer.json()), {
            answer: sdp("sendonly"),
          });
          assert.strictEqual(sfu.requests.length, 2);
          assert.strictEqual(sfu.requests[0]?.replace("whip", "whep"), sfu.requests[1]);
          const frameResponse = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                "http://localhost/api/factory/live-viewing/sessions/" +
                  session.sessionId +
                  "/last-frame?format=binary",
                { headers: { "x-test-auth": "viewer" } },
              ),
            ),
          );
          assert.strictEqual(frameResponse.headers.get("x-factory-video-room"), pushJson.videoRoom);

          // Unauthorized capture source push returns 409 source_change_requires_authorization.
          const unauthPushRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json", "x-test-auth": "producer" },
                  body: JSON.stringify({
                    publisherId: PUBLISHER_ID,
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
          assert.strictEqual((yield* rtc("viewer", watch)).status, 409);
          assert.strictEqual((yield* rtc("producer", host)).status, 409);
          assert.strictEqual(relayServer.getVerifiedCount(), 1);
          assert.strictEqual(relayServer.getRejectedCount(), 0);

          const staleFrame = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/last-frame?format=binary&seq=0`,
                { headers: { "x-test-auth": "viewer" } },
              ),
            ),
          );
          assert.strictEqual(staleFrame.status, 409);
          assert.strictEqual((yield* Effect.promise(() => staleFrame.arrayBuffer())).byteLength, 0);

          // 3. GET /last-frame returns LV-4 fallback frame metadata + base64 payload & CSP/Content-Disposition headers.
          const lastFrameRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/last-frame`,
                { method: "GET", headers: { "x-test-auth": "viewer" } },
              ),
            ),
          );
          assert.strictEqual(lastFrameRes.status, 200);
          assert.isNull(lastFrameRes.headers.get("x-factory-video-room"));
          assert.strictEqual(lastFrameRes.headers.get("cache-control"), "private, no-store");
          assert.strictEqual(lastFrameRes.headers.get("x-content-type-options"), "nosniff");
          assert.strictEqual(
            lastFrameRes.headers.get("content-security-policy"),
            "sandbox; default-src 'none'",
          );
          assert.strictEqual(
            lastFrameRes.headers.get("content-disposition"),
            'inline; filename="frame"',
          );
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
          assert.strictEqual(
            lastFrameJson.payloadBase64,
            Buffer.from(VALID_JPEG_BYTES).toString("base64"),
          );

          // Binary format returns exact raw bytes + CSP headers.
          const lastFrameBinRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/last-frame?format=binary`,
                { method: "GET", headers: { "x-test-auth": "viewer" } },
              ),
            ),
          );
          assert.strictEqual(lastFrameBinRes.status, 200);
          assert.strictEqual(
            lastFrameBinRes.headers.get("content-security-policy"),
            "sandbox; default-src 'none'",
          );
          const binBody = new Uint8Array(
            yield* Effect.promise(() => lastFrameBinRes.arrayBuffer()),
          );
          assert.deepStrictEqual(Array.from(binBody), Array.from(VALID_JPEG_BYTES));

          // 4. POST /input ALWAYS returns HTTP 403 viewer_input_forbidden for authenticated viewer.
          const inputRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/input`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json", "x-test-auth": "viewer-operate" },
                  body: JSON.stringify({ attemptedInputKind: "keyboard" }),
                },
              ),
            ),
          );
          assert.strictEqual(inputRes.status, 403);
          const inputJson = (yield* Effect.promise(() => inputRes.json())) as {
            readonly error: string;
          };
          assert.strictEqual(inputJson.error, "viewer_input_forbidden");
          assert.strictEqual(yield* manager.getRejectedViewerInputCount(), 1);

          // S4-13: After revokeViewer, GET /last-frame returns 410 Gone and stored payload is cleared.
          yield* policy.revokeViewer({
            projectId: PROJECT_ID,
            runId: RUN_ID,
            viewerId: VIEWER,
            actorId: OWNER,
            nowMs: 6_000,
          });
          const goneRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/last-frame`,
                { method: "GET", headers: { "x-test-auth": "viewer" } },
              ),
            ),
          );
          assert.strictEqual(goneRes.status, 410);
          assert.isTrue(Option.isNone(yield* manager.getLastFramePayload(session.sessionId)));

          // 5. Unknown subpaths return Option.none() -> 404 from http.ts route seam when authenticated.
          const unknownRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://localhost/api/factory/live-viewing/unknown/subpath", {
                method: "GET",
                headers: { "x-test-auth": "viewer" },
              }),
            ),
          );
          assert.strictEqual(unknownRes.status, 404);
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
          assert.strictEqual(sfu.requests.filter((req) => req.startsWith("DELETE ")).length, 2);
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

        let member = true;
        let revokeOnRead = false;
        const webHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryLiveViewingRoutes.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                testEnvironmentAuthLayer,
                httpHandlerLayerWith({
                  authenticateRequest: authenticateTestRequest,
                  heartbeatIntervalMs: 50,
                  allowMissingRolePolicyForTests: true,
                }).pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.succeed(LiveViewingPolicyPort, {
                        ...policy,
                        isViewerAuthorizedForRun: () =>
                          Effect.gen(function* () {
                            if (revokeOnRead) {
                              revokeOnRead = false;
                              yield* policy.revokeViewer({
                                projectId: PROJECT_ID,
                                runId: RUN_ID,
                                viewerId: VIEWER,
                                actorId: OWNER,
                                reason: "sse_revocation_test",
                                nowMs: 10_600,
                              });
                            }
                            return member;
                          }),
                      }),
                      Layer.succeed(LiveViewingStreamPort, stream),
                      Layer.succeed(LiveViewingSessionManager, manager),
                      relayLayer,
                    ),
                  ),
                ),
              ),
            ),
          ),
          { disableLogger: true },
        );

        try {
          for (const sendFrame of [false, true]) {
            const membershipResponse = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/stream`,
                  { headers: { "x-test-auth": "viewer" } },
                ),
              ),
            );
            const membershipReader = membershipResponse.body!.getReader();
            const snapshot = yield* Effect.promise(() => membershipReader.read());
            assert.include(new TextDecoder().decode(snapshot.value), "event: snapshot");
            member = false;
            if (sendFrame) {
              yield* stream.pushFrame({
                sessionId: session.sessionId,
                frame: makeFrame({ frameSeq: 0, seed: "in-flight", capturedAtMs: 10_400 }),
              });
            }
            const denied = yield* Effect.promise(() => membershipReader.read());
            assert.strictEqual(
              new TextDecoder().decode(denied.value),
              "event: access_lost\ndata: {}\n\n",
            );
            assert.isTrue((yield* Effect.promise(() => membershipReader.read())).done);
            member = true;
          }

          const sseResponse = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/stream`,
                { method: "GET", headers: { "x-test-auth": "viewer" } },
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
          const frameChunk = yield* Effect.promise(() => reader.read());
          assert.isFalse(frameChunk.done);
          sseText += decoder.decode(frameChunk.value, { stream: true });
          assert.include(sseText, "event: frame\n");
          // The next frame leaves the queue before revocation completes during its access check.
          revokeOnRead = true;
          yield* stream.pushFrame({
            sessionId: session.sessionId,
            frame: makeFrame({ frameSeq: 2, seed: "sse-frame-2", capturedAtMs: 10_550 }),
            nowMs: 10_560,
          });

          // Drain until the stream closes cleanly right after the revoked event.
          while (true) {
            const nextChunk = yield* Effect.promise(() => reader.read());
            if (nextChunk.done) break;
            sseText += decoder.decode(nextChunk.value, { stream: true });
          }
          sseText += decoder.decode();
          assert.include(sseText, "event: snapshot\n");
          assert.lengthOf(sseText.match(/event: frame\n/g) ?? [], 1);
          assert.include(sseText, "event: revoked\n");
          assert.include(sseText, '"state":"revoked"');
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "R8: fails closed with HTTP 403 on POST .../frames when no OrgRolePolicyPort or ProjectRolePort is mounted",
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
          nowMs: 20_000,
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
          nowMs: 20_100,
        });
        const session = yield* stream.startSession({
          grantId: grant.grantId,
          accessToken: grant.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 20_200,
        });

        const webHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryLiveViewingRoutes.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                testEnvironmentAuthLayer,
                httpHandlerLayerWith({
                  authenticateRequest: authenticateTestRequest,
                }).pipe(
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
          ),
          { disableLogger: true },
        );

        try {
          const resp = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: {
                    "x-test-auth": "producer",
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({
                    publisherId: PUBLISHER_ID,
                    frame: makeFrame({
                      frameSeq: 1,
                      payloadBytes: VALID_JPEG_BYTES,
                      capturedAtMs: 20_300,
                    }),
                    payloadBase64: Buffer.from(VALID_JPEG_BYTES).toString("base64"),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(resp.status, 403);
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "R2-S4-11 & R2-S4-18: rejects metadata-only frames when requirePayloadBytes is enabled and blocks removed project members on read/stream endpoints immediately",
    () => {
      const fake = makeFakeLiveViewingPorts();
      const projectRoles = makeFakeProjectRoleStore();
      let revokeDuringDelivery: SteeringAuthorId | undefined;
      let duringViewerCheck: Effect.Effect<void> | undefined;
      const policyLayer = Layer.succeed(LiveViewingPolicyPort, fake.policy);
      const streamLayer = sessionManagerLayer.pipe(Layer.provide(policyLayer));
      const rolesLayer = Layer.succeed(ProjectRolePort, projectRoles.service);
      const fullLayer = Layer.mergeAll(policyLayer, streamLayer, relayLayer, rolesLayer);

      return Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const stream = yield* LiveViewingStreamPort;
        const manager = yield* LiveViewingSessionManager;

        yield* projectRoles.service.setRole({
          projectId: PROJECT_ID,
          actorId: OWNER,
          role: "owner",
        });
        yield* projectRoles.service.setRole({
          projectId: PROJECT_ID,
          actorId: VIEWER,
          role: "pm",
        });
        yield* policy.setProjectEnabled({
          projectId: PROJECT_ID,
          enabled: true,
          actorId: OWNER,
          nowMs: 30_000,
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
          nowMs: 30_100,
        });
        const session = yield* stream.startSession({
          grantId: grant.grantId,
          accessToken: grant.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 30_200,
        });

        const webHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryLiveViewingRoutes.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                testEnvironmentAuthLayer,
                httpHandlerLayerWith({
                  authenticateRequest: authenticateTestRequest,
                  requirePayloadBytes: true,
                }).pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.succeed(LiveViewingPolicyPort, {
                        ...policy,
                        isViewerAuthorizedForRun: (input) =>
                          Effect.gen(function* () {
                            const pending = duringViewerCheck;
                            duringViewerCheck = undefined;
                            if (pending) yield* pending;
                            return yield* policy.isViewerAuthorizedForRun(input);
                          }),
                      }),
                      Layer.succeed(LiveViewingStreamPort, stream),
                      Layer.succeed(LiveViewingSessionManager, manager),
                      rolesLayer,
                      relayLayerWith({
                        localForwarder: () =>
                          revokeDuringDelivery === undefined
                            ? Effect.succeed({})
                            : projectRoles.service
                                .revokeRole({
                                  projectId: PROJECT_ID,
                                  actorId: revokeDuringDelivery,
                                })
                                .pipe(Effect.orDie, Effect.as({})),
                      }),
                    ),
                  ),
                ),
              ),
            ),
          ),
          { disableLogger: true },
        );

        try {
          const base = "http://localhost/api/factory/live-viewing";
          let frameSeq = 0;
          const discover = (auth = "producer", runId: string = RUN_ID) =>
            Effect.promise(() =>
              webHandler.handler(
                new Request(`${base}/publishable?projectId=${PROJECT_ID}&runId=${runId}`, {
                  headers: { "x-test-auth": auth },
                }),
              ),
            );
          const post = (
            id: string,
            action: "frames" | "stop",
            publisherId: string,
            networkPath = "local",
            auth = "producer",
          ) =>
            Effect.promise(() =>
              webHandler.handler(
                new Request(`${base}/sessions/${id}/${action}`, {
                  method: "POST",
                  headers: { "x-test-auth": auth, "content-type": "application/json" },
                  body: JSON.stringify(
                    action === "stop"
                      ? { publisherId }
                      : {
                          publisherId,
                          networkPath,
                          frame: makeFrame({
                            frameSeq: ++frameSeq,
                            capturedAtMs: 30_300,
                            payloadBytes: VALID_JPEG_BYTES,
                          }),
                          payloadBase64: Buffer.from(VALID_JPEG_BYTES).toString("base64"),
                        },
                  ),
                }),
              ),
            );
          assert.strictEqual((yield* discover("viewer-operate")).status, 403);
          const wrongRun = yield* discover("producer", "other-run");
          assert.deepStrictEqual(yield* Effect.promise(() => wrongRun.json()), { sessions: [] });
          const available = yield* discover();
          assert.deepStrictEqual(yield* Effect.promise(() => available.json()), {
            sessions: [
              {
                sessionId: session.sessionId,
                viewerId: VIEWER,
                runId: RUN_ID,
                projectId: PROJECT_ID,
                authorizedCaptureSourceId: SOURCE_1,
                networkPath: "local",
              },
            ],
          });
          const other = "00000000-0000-4000-8000-000000000002";
          assert.strictEqual(
            (yield* post(session.sessionId, "frames", other, "relayed")).status,
            400,
          );
          assert.strictEqual((yield* post(session.sessionId, "frames", "bad")).status, 400);
          const changeSource = (captureSourceId: CaptureSourceId) =>
            Effect.gen(function* () {
              yield* manager.reportStreamEvent({
                sessionId: session.sessionId,
                kind: "capture_source_changed",
                captureSourceId,
              });
              yield* manager.authorizeCaptureSource({
                sessionId: session.sessionId,
                captureSourceId,
                actorId: OWNER,
              });
            }).pipe(Effect.orDie);
          duringViewerCheck = changeSource(SOURCE_2);
          const switched = yield* discover();
          assert.deepStrictEqual(yield* Effect.promise(() => switched.json()), { sessions: [] });
          const readState = Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/state`,
                { method: "GET", headers: { "x-test-auth": "viewer" } },
              ),
            ),
          );
          duringViewerCheck = changeSource(SOURCE_1);
          const state = yield* readState;
          assert.strictEqual(state.status, 200);
          assert.include(yield* Effect.promise(() => state.json()), {
            authorizedCaptureSourceId: SOURCE_1,
          });
          duringViewerCheck = post(session.sessionId, "frames", PUBLISHER_ID).pipe(
            Effect.map((response) => assert.strictEqual(response.status, 200)),
          );
          const claimedDuringDiscovery = yield* discover();
          assert.deepStrictEqual(yield* Effect.promise(() => claimedDuringDiscovery.json()), {
            sessions: [],
          });
          const occupied = yield* discover();
          assert.deepStrictEqual(yield* Effect.promise(() => occupied.json()), { sessions: [] });
          duringViewerCheck = manager
            .reportStreamEvent({
              sessionId: session.sessionId,
              kind: "disconnect",
              fallbackToLastFrame: true,
            })
            .pipe(Effect.orDie, Effect.asVoid);
          const fallback = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`${base}/sessions/${session.sessionId}/last-frame`, {
                headers: { "x-test-auth": "viewer" },
              }),
            ),
          );
          assert.strictEqual(fallback.status, 200);
          assert.strictEqual(
            fallback.headers.get("X-Live-Viewing-Stream-State"),
            "disconnected_fallback",
          );
          assert.include(yield* Effect.promise(() => fallback.json()), {
            state: "disconnected_fallback",
            isFallbackFrame: true,
            isLive: false,
          });
          assert.strictEqual((yield* post(session.sessionId, "frames", other)).status, 409);
          assert.strictEqual((yield* post(session.sessionId, "stop", other)).status, 409);
          assert.strictEqual(
            (yield* post(session.sessionId, "stop", PUBLISHER_ID, "local", "viewer-operate"))
              .status,
            403,
          );
          // R2-S4-18: Metadata-only frame push (no payloadBase64) is rejected with 400 invalid_input.
          const metaOnlyRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: {
                    "x-test-auth": "producer",
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({
                    publisherId: PUBLISHER_ID,
                    frame: makeFrame({
                      frameSeq: 1,
                      seed: "metadata-only",
                      capturedAtMs: 30_300,
                    }),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(metaOnlyRes.status, 400);
          const metaOnlyBody = (yield* Effect.promise(() => metaOnlyRes.json())) as {
            readonly error: string;
          };
          assert.strictEqual(metaOnlyBody.error, "invalid_input");

          // R2-S4-11: Viewer can read /state while a project member...
          const okStateRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/state`,
                { method: "GET", headers: { "x-test-auth": "viewer" } },
              ),
            ),
          );
          assert.strictEqual(okStateRes.status, 200);

          revokeDuringDelivery = OWNER;
          const removedPublisher = yield* post(session.sessionId, "frames", PUBLISHER_ID);
          yield* projectRoles.service.setRole({
            projectId: PROJECT_ID,
            actorId: OWNER,
            role: "owner",
          });
          revokeDuringDelivery = VIEWER;
          const removedViewer = yield* post(session.sessionId, "frames", PUBLISHER_ID);
          assert.deepStrictEqual([removedPublisher.status, removedViewer.status], [403, 403]);
          const deniedStateRes = yield* readState;
          assert.strictEqual(deniedStateRes.status, 403);
          assert.strictEqual((yield* post(session.sessionId, "frames", PUBLISHER_ID)).status, 403);
          assert.strictEqual((yield* post(session.sessionId, "stop", PUBLISHER_ID)).status, 200);
          assert.isTrue(Option.isNone(yield* manager.getLastFramePayload(session.sessionId)));
          const stopped = yield* stream.getSession(session.sessionId);
          assert.strictEqual(Option.getOrThrow(stopped).endReason, "publisher_stopped");
          assert.isNull(Option.getOrThrow(stopped).lastFrame);
          assert.strictEqual((yield* post(session.sessionId, "frames", PUBLISHER_ID)).status, 409);
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }).pipe(Effect.provide(fullLayer));
    },
  );
});

const roomFixture = Effect.gen(function* () {
  const upstream = yield* Effect.acquireRelease(Effect.promise(loopbackSfu), (instance) =>
    Effect.promise(instance.close),
  );
  let now = 1000;
  const clock = yield* Clock.Clock;
  // Move wall time without running the periodic sweep to exercise the renewal boundary.
  const service = yield* makeSfu(upstream.config, () => Effect.succeed(true)).pipe(
    Effect.provideService(Clock.Clock, { ...clock, currentTimeMillisUnsafe: () => now }),
  );
  const id = LiveViewingSessionId.make("fixture-session");
  const view: LiveViewingSessionView = {
    sessionId: id,
    projectId: PROJECT_ID,
    runId: RUN_ID,
    viewerId: VIEWER,
    grantId: MediaGrantId.make("fixture-grant"),
    networkPath: "relayed",
    viewerOnly: true,
    state: "active",
    stateLabel: TrimmedNonEmptyString.make("Active"),
    authorizedCaptureSourceId: SOURCE_1,
    pendingCaptureSourceId: null,
    isFrozen: false,
    repeatedFrameCount: 0,
    lastFrame: makeFrame({ frameSeq: 1, capturedAtMs: 1000 }),
    lastChangedFrameAtMs: 1000,
    activityPanelPreserved: true,
    startedAtMs: 1000,
    updatedAtMs: 1000,
    endedAtMs: null,
    endReason: null,
  };
  const publisher = {
    actorId: OWNER,
    session: {
      subject: OWNER,
      sessionId: AuthSessionId.make("producer"),
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    },
  };
  const viewer = {
    actorId: VIEWER,
    session: {
      subject: VIEWER,
      sessionId: AuthSessionId.make("viewer"),
      scopes: [AuthOrchestrationReadScope],
    },
  };
  const observe = () => service.observed(view, publisher, PUBLISHER_ID);
  const room = observe();
  const host = {
    action: "publish",
    publisherId: PUBLISHER_ID,
    connection: NodeCrypto.randomUUID(),
    room,
    offer: sdp("sendonly"),
  };
  const watch = {
    action: "watch",
    connection: NodeCrypto.randomUUID(),
    room,
    offer: sdp("recvonly"),
  };
  assert.strictEqual((yield* service.signal(id, publisher, host)).status, 200);
  assert.strictEqual((yield* service.signal(id, viewer, watch)).status, 200);
  return {
    room,
    observe,
    host,
    publisher,
    service,
    viewer,
    id,
    watch,
    upstream,
    advance: (ms: number) => {
      now += ms;
    },
  };
});

it.effect(
  "rotates the video room when the producer returns after its frame lease expires before a sweep",
  () =>
    Effect.gen(function* () {
      const f = yield* roomFixture;
      f.advance(5000);
      const next = f.observe();
      assert.isString(next);
      assert.notStrictEqual(next, f.room);
    }),
);

it.effect("does not revive a viewer lease with a late frame read before the sweep", () =>
  Effect.gen(function* () {
    const f = yield* roomFixture;
    f.advance(4000);
    assert.strictEqual(f.observe(), f.room);
    f.advance(1000);
    assert.isUndefined(f.service.available(f.id, f.viewer));
    assert.notStrictEqual(f.observe(), f.room);
  }),
);

it.effect("binds video teardown to the paired session that opened the connection", () =>
  Effect.gen(function* () {
    const f = yield* roomFixture;
    const other = {
      ...f.viewer,
      session: { ...f.viewer.session, sessionId: AuthSessionId.make("another-device") },
    };
    const close = { action: "close", connection: f.watch.connection, room: f.room };
    yield* f.service.signal(f.id, other, close);
    assert.strictEqual((yield* f.service.signal(f.id, f.viewer, f.watch)).status, 409);
    yield* f.service.signal(f.id, f.viewer, close);
    assert.strictEqual((yield* f.service.signal(f.id, f.viewer, f.watch)).status, 200);
  }),
);

it.effect(
  "retries a transient viewer disconnect once and retires the room on unconfirmed teardown",
  () =>
    Effect.gen(function* () {
      const f = yield* roomFixture;
      const close = { action: "close", connection: f.watch.connection, room: f.room };
      const deletes = () =>
        f.upstream.requests.filter((r) => r.startsWith("DELETE ") && r.includes("/whep/"));
      f.upstream.viewerDeletes.push(503, 204);
      assert.strictEqual((yield* f.service.signal(f.id, f.viewer, close)).status, 204);
      assert.strictEqual(deletes().length, 2);
      assert.strictEqual(deletes()[0], deletes()[1]);
      assert.strictEqual(f.observe(), f.room);
      assert.strictEqual((yield* f.service.signal(f.id, f.viewer, f.watch)).status, 200);
      f.upstream.viewerDeletes.push(503, 503);
      assert.strictEqual((yield* f.service.signal(f.id, f.viewer, close)).status, 503);
      assert.strictEqual(deletes().length, 4);
      assert.isUndefined(f.service.available(f.id, f.viewer));
      assert.notStrictEqual(f.observe(), f.room);
    }),
);

it.effect("retires a room when a failed viewer negotiation leaves an unconfirmed peer", () =>
  Effect.gen(function* () {
    const f = yield* roomFixture;
    const close = { action: "close", connection: f.watch.connection, room: f.room };
    assert.strictEqual((yield* f.service.signal(f.id, f.viewer, close)).status, 204);
    f.upstream.viewerAnswers.push("incomplete answer");
    f.upstream.viewerDeletes.push(503, 503);
    assert.strictEqual((yield* f.service.signal(f.id, f.viewer, f.watch)).status, 503);
    assert.isUndefined(f.service.available(f.id, f.viewer));
    assert.notStrictEqual(f.observe(), f.room);
    assert.deepStrictEqual(f.upstream.viewerDeletes, []);
  }),
);

it.effect.each(["publisher", "viewer"] as const)(
  "does not confirm %s close before a pending viewer resource is known",
  (caller) =>
    Effect.gen(function* () {
      const f = yield* roomFixture;
      const close = { action: "close", connection: f.watch.connection, room: f.room };
      assert.strictEqual((yield* f.service.signal(f.id, f.viewer, close)).status, 204);
      const offer = Promise.withResolvers<() => void>();
      f.upstream.viewerOffers.push(offer.resolve);
      f.upstream.viewerDeletes.push(503, 503);
      const pending = yield* Effect.forkChild(f.service.signal(f.id, f.viewer, f.watch));
      const reply = yield* Effect.promise(() => offer.promise);
      const response = yield* f.service.signal(f.id, f[caller], {
        ...close,
        connection: caller === "publisher" ? f.host.connection : f.watch.connection,
      });
      reply();
      assert.strictEqual((yield* Fiber.join(pending)).status, 503);
      assert.strictEqual(response.status, 503);
      assert.deepStrictEqual(f.upstream.viewerDeletes, []);
      assert.notStrictEqual(f.observe(), f.room);
    }),
);

it.effect("rotates a failed publisher connection even when the upstream issued a resource", () =>
  Effect.gen(function* () {
    const f = yield* roomFixture;
    f.service.stop(f.id);
    const room = f.observe();
    f.upstream.hostAnswers.push("invalid answer");
    const failed = yield* f.service.signal(f.id, f.publisher, { ...f.host, room });
    assert.strictEqual(failed.status, 503);
    assert.notStrictEqual(f.observe(), room);
  }),
);

it.effect("retires the upstream if a created viewer has no usable removal location", () =>
  Effect.gen(function* () {
    const f = yield* roomFixture;
    const close = { action: "close", connection: f.watch.connection, room: f.room };
    assert.strictEqual((yield* f.service.signal(f.id, f.viewer, close)).status, 204);
    f.upstream.viewerLocations.push("");
    assert.strictEqual((yield* f.service.signal(f.id, f.viewer, f.watch)).status, 503);
    assert.isUndefined(f.service.available(f.id, f.viewer));
    assert.notStrictEqual(f.observe(), f.room);
  }),
);

it.effect("keeps a disconnecting viewer bound until the upstream confirms removal", () =>
  Effect.gen(function* () {
    const f = yield* roomFixture;
    const deletion = Promise.withResolvers<() => void>();
    f.upstream.viewerDisconnects.push(deletion.resolve);
    f.upstream.viewerDeletes.push(503, 503);
    const close = { action: "close", connection: f.watch.connection, room: f.room };
    const first = yield* Effect.forkChild(f.service.signal(f.id, f.viewer, close));
    const reply = yield* Effect.promise(() => deletion.promise);
    const duplicate = yield* Effect.forkChild(f.service.signal(f.id, f.viewer, close), {
      startImmediately: true,
    });
    const reconnect = yield* f.service.signal(f.id, f.viewer, f.watch);
    reply();
    assert.strictEqual((yield* Fiber.join(first)).status, 503);
    assert.strictEqual((yield* Fiber.join(duplicate)).status, 503);
    assert.strictEqual(reconnect.status, 409);
    assert.deepStrictEqual(f.upstream.viewerDeletes, []);
    assert.notStrictEqual(f.observe(), f.room);
  }),
);

it.effect("confirms publisher close only when host and viewer teardown both settle", () =>
  Effect.gen(function* () {
    for (const failed of ["host", "viewer", "neither"]) {
      const f = yield* roomFixture;
      f.upstream.hostDeletes.push(503, failed === "host" ? 503 : 204);
      f.upstream.viewerDeletes.push(503, failed === "viewer" ? 503 : 404);
      const close = { action: "close", connection: f.host.connection, room: f.room };
      const response = yield* f.service.signal(f.id, f.publisher, close);
      assert.strictEqual(response.status, failed === "neither" ? 204 : 503);
      const deletes = f.upstream.requests.filter((r) => r.startsWith("DELETE "));
      assert.strictEqual(deletes.length, 4);
      assert.strictEqual(new Set(deletes).size, 2);
      assert.isUndefined(f.service.available(f.id, f.viewer));
      assert.notStrictEqual(f.observe(), f.room);
    }
  }),
);

it.effect("ends a viewer's stream as soon as their paired session is revoked", () => {
  const fake = makeFakeLiveViewingPorts();
  const policyLayer = Layer.succeed(LiveViewingPolicyPort, fake.policy);
  const streamLayer = sessionManagerLayer.pipe(Layer.provide(policyLayer));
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
    const revoked = yield* Deferred.make<void>();
    const watched: Array<string> = [];
    const webHandler = HttpRouter.toWebHandler(
      ServerHttp.layerFactoryLiveViewingRoutes.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            testEnvironmentAuthLayer,
            httpHandlerLayerWith({
              heartbeatIntervalMs: 3_600_000,
              allowMissingRolePolicyForTests: true,
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  testEnvironmentAuthLayer,
                  Layer.mock(SessionStore.SessionStore, {
                    cookieName: "t3-session",
                    legacyCookieName: undefined,
                    awaitInvalidation: (sessionId) => {
                      watched.push(sessionId);
                      return Deferred.await(revoked);
                    },
                  }),
                  Layer.succeed(LiveViewingPolicyPort, policy),
                  Layer.succeed(LiveViewingStreamPort, stream),
                  Layer.succeed(LiveViewingSessionManager, manager),
                  relayLayer,
                ),
              ),
            ),
          ),
        ),
      ),
      { disableLogger: true },
    );
    try {
      const response = yield* Effect.promise(() =>
        webHandler.handler(
          new Request(
            `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/stream`,
            { headers: { "x-test-auth": "viewer" } },
          ),
        ),
      );
      assert.strictEqual(response.status, 200);
      const reader = response.body!.getReader();
      const snapshot = yield* Effect.promise(() => reader.read());
      assert.include(new TextDecoder().decode(snapshot.value), "event: snapshot");
      assert.deepStrictEqual(watched, ["lv-http-test-session"]);
      yield* Deferred.succeed(revoked, undefined);
      assert.isTrue((yield* Effect.promise(() => reader.read())).done);
    } finally {
      yield* Effect.promise(() => webHandler.dispose());
    }
  }).pipe(Effect.provide(Layer.mergeAll(policyLayer, streamLayer, relayLayer)));
});
