// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deterministic SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CaptureSourceId,
  FactoryRunId,
  type LiveViewingFrameMeta,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as ServerHttp from "../../../http.ts";
import { makeFakeProjectRoleStore } from "../../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { makeFakeLiveViewingPorts } from "../fakes/FakeLiveViewingPorts.ts";
import type { LiveViewingRpcSession } from "../ports/LiveViewingGateways.ts";
import { LiveViewingPolicyPort } from "../ports/LiveViewingPolicyPort.ts";
import { LiveViewingStreamPort } from "../ports/LiveViewingStreamPort.ts";
import {
  LiveViewingSessionManager,
  layer as sessionManagerLayer,
} from "../stream/LiveViewingSessionManager.ts";
import { layerWith as httpHandlerLayerWith } from "./LiveViewingHttpHandler.ts";
import { layer as relayLayer } from "./LiveViewingRelayService.ts";

const sha256Bytes = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const sha256String = (value: string) =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const PROJECT_ID = ProjectId.make("proj-lv-http");
const RUN_ID = FactoryRunId.make("run-lv-http-1");
const OWNER = SteeringAuthorId.make("owner:http");
const VIEWER = SteeringAuthorId.make("viewer:http-1");
const OTHER_USER = SteeringAuthorId.make("viewer:http-other");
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

        const webHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryLiveViewingRoutes.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                testEnvironmentAuthLayer,
                httpHandlerLayerWith({
                  authenticateRequest: authenticateTestRequest,
                  allowMissingRolePolicyForTests: true,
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
          // 0. S4-01: Unauthenticated requests on all endpoints return 401; other authenticated user returns 403.
          for (const [method, suffix] of [
            ["GET", "state"],
            ["GET", "last-frame"],
            ["GET", "stream"],
            ["POST", "frames"],
            ["POST", "input"],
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
                  headers: { "content-type": "application/json", "x-test-auth": "producer" },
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
              Layer.mergeAll(
                testEnvironmentAuthLayer,
                httpHandlerLayerWith({
                  authenticateRequest: authenticateTestRequest,
                  allowMissingRolePolicyForTests: true,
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
                      Layer.succeed(LiveViewingPolicyPort, policy),
                      Layer.succeed(LiveViewingStreamPort, stream),
                      Layer.succeed(LiveViewingSessionManager, manager),
                      rolesLayer,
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

          // ...and immediately loses access (403) when removed from the project.
          yield* projectRoles.service.revokeRole({
            projectId: PROJECT_ID,
            actorId: VIEWER,
          });
          const deniedStateRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/state`,
                { method: "GET", headers: { "x-test-auth": "viewer" } },
              ),
            ),
          );
          assert.strictEqual(deniedStateRes.status, 403);
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }).pipe(Effect.provide(fullLayer));
    },
  );
});
