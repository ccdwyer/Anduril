// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 frame digests for E2E tests.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, FactoryRunId } from "@t3tools/contracts/factory";
import {
  CaptureSourceId,
  LIVE_VIEWING_TRIAL_TARGET_P95_MS,
  type LiveViewingFrameMeta,
  LiveViewingSessionId,
  type LiveViewingSessionView,
} from "@t3tools/contracts/factoryLiveViewing";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerHttp from "../../http.ts";
import { hasPendingMigrations, runMigrations } from "../../persistence/Migrations.ts";
import * as B2Runtime from "../verification/VerificationRuntime.ts";
import { layerEnvironmentAuthTest } from "../../auth/EnvironmentAuth.testkit.ts";
import * as C1Runtime from "../fleet/FleetRuntime.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as C2Runtime from "../intake/IntakeRuntime.ts";
import * as DRuntime from "../authoring/AuthoringRuntime.ts";
import * as ERuntime from "../ops/OpsRuntime.ts";
import * as FRuntime from "../improvement/ImprovementRuntime.ts";
import { DecisionRetrievalPort } from "../memory/DecisionRetrievalPort.ts";
import * as AuditLogStore from "../ops/audit/AuditLogStore.ts";
import { ProjectRoleStore, sessionPrincipalSubject } from "../roles/ProjectRoleStore.ts";
import * as OrgRolePolicyEngine from "../org/policies/OrgRolePolicyEngine.ts";
import {
  hasPendingLiveViewingMigrations,
  runLiveViewingMigrations,
} from "./LiveViewingMigrations.ts";
import * as LiveViewingRuntime from "./LiveViewingRuntime.ts";
import { LiveViewingPolicyService } from "./auth/LiveViewingPolicyService.ts";
import {
  LiveViewingHttpGateway,
  LiveViewingRpcGateway,
  type LiveViewingRpcSession,
} from "./ports/LiveViewingGateways.ts";
import { LiveViewingRelayPort } from "./ports/LiveViewingRelayPort.ts";
import { LiveViewingStreamPort } from "./ports/LiveViewingStreamPort.ts";
import { LiveViewingSessionManager } from "./stream/LiveViewingSessionManager.ts";
import { startLoopbackRelayServer } from "./transport/LiveViewingRelayService.ts";

const sha256 = (value: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const assertFailureReason = <A, E extends { readonly reason: string }>(
  exit: Exit.Exit<A, E>,
  expectedReason: E["reason"],
): void => {
  assert.isTrue(Exit.isFailure(exit));
  if (Exit.isFailure(exit)) {
    const err = Cause.findErrorOption(exit.cause);
    assert.isTrue(Option.isSome(err));
    if (Option.isSome(err)) {
      assert.strictEqual(err.value.reason, expectedReason);
    }
  }
};

const PROJECT_ALPHA = ProjectId.make("project:lv-e2e-alpha");
const PROJECT_BETA = ProjectId.make("project:lv-e2e-beta");
const RUN_1 = FactoryRunId.make("run:lv-e2e-1");
const RUN_2 = FactoryRunId.make("run:lv-e2e-2");

const OWNER_ALPHA = SteeringAuthorId.make("owner:lv-alpha");
const VIEWER_ALPHA = SteeringAuthorId.make("viewer:lv-alpha");
const DEV_ALPHA = SteeringAuthorId.make("dev:lv-alpha");
const VIEWER_BETA = SteeringAuthorId.make("viewer:lv-beta");

const SOURCE_PRIMARY = CaptureSourceId.make("display:primary-1");
const SOURCE_SECONDARY = CaptureSourceId.make("window:secondary-2");

const makeSession = (subject: string): LiveViewingRpcSession => ({
  subject,
  scopes: [AuthOrchestrationReadScope],
});

const makeFrame = (options: {
  readonly frameSeq: number;
  readonly seed?: string;
  readonly payloadBytes?: Uint8Array;
  readonly capturedAtMs: number;
  readonly captureSourceId?: CaptureSourceId;
  readonly mimeType?: string;
}): LiveViewingFrameMeta => {
  const digest =
    options.payloadBytes !== undefined
      ? sha256(options.payloadBytes)
      : sha256(options.seed ?? `frame-${options.frameSeq}`);
  return {
    frameSeq: options.frameSeq,
    contentSha256: digest,
    capturedAtMs: options.capturedAtMs,
    receivedAtMs: options.capturedAtMs + 10,
    captureSourceId: options.captureSourceId ?? SOURCE_PRIMARY,
    mimeType: TrimmedNonEmptyString.make(options.mimeType ?? "image/jpeg"),
    byteLength: options.payloadBytes?.byteLength ?? 16,
    width: 1280,
    height: 720,
    isFallbackFrame: false,
    label: null,
  };
};

const authenticateIntegrationHttp = (request: {
  readonly headers: Readonly<Record<string, string | undefined>>;
}): Effect.Effect<Option.Option<LiveViewingRpcSession>> =>
  Effect.sync(() => {
    const subject = request.headers["x-test-subject"];
    if (subject === undefined || subject.trim().length === 0) {
      return Option.none();
    }
    const scopes =
      request.headers["x-test-operate"] === "true"
        ? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope]
        : [AuthOrchestrationReadScope];
    return Option.some({ subject, scopes });
  });

/**
 * Mirrors the exact non-circular live `B2..F + LV` runtime layer composition in
 * `apps/server/src/orchestration-v2/runtimeLayer.ts` against a real in-memory SQLite database.
 */
const makeFullLiveStack = (options?: {
  readonly liveViewing?: LiveViewingRuntime.LiveViewingRuntimeOptions;
}) => {
  const baseInfra = Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-lv-e2e-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
  const b2Layer = B2Runtime.layer.pipe(Layer.provide(baseInfra));
  const c1Layer = C1Runtime.layerWith({ leaseReaper: { enabled: false } }).pipe(
    Layer.provide(layerEnvironmentAuthTest),
    Layer.provide(baseInfra),
  );
  const c2Layer = C2Runtime.layerWith({ backgroundWorkers: { enabled: false } }).pipe(
    Layer.provide(baseInfra),
  );
  const auditLayer = AuditLogStore.layer.pipe(Layer.provide(baseInfra));
  const orgPolicyLayer = OrgRolePolicyEngine.layer.pipe(
    Layer.provide(Layer.mergeAll(baseInfra, c1Layer, auditLayer)),
  );
  const eFoundation = Layer.mergeAll(auditLayer, orgPolicyLayer);
  const fMemoryLayer = FRuntime.layerMemory.pipe(
    Layer.provide(Layer.mergeAll(baseInfra, eFoundation)),
  );
  const eLayer = ERuntime.layer.pipe(
    Layer.provide(Layer.mergeAll(baseInfra, c1Layer, eFoundation, fMemoryLayer)),
  );
  const dTargetStores = DRuntime.layerTargetStores.pipe(Layer.provide(baseInfra));
  const fLayer = FRuntime.layer.pipe(
    Layer.provide(Layer.mergeAll(baseInfra, c1Layer, eLayer, fMemoryLayer, dTargetStores)),
  );
  const dLayer = DRuntime.layer.pipe(
    Layer.provide(Layer.mergeAll(baseInfra, c1Layer, c2Layer, fLayer, dTargetStores)),
  );
  const lvLayer = LiveViewingRuntime.layerWith({
    ...options?.liveViewing,
    sessionPruner: { enabled: false, ...options?.liveViewing?.sessionPruner },
    http: {
      authenticateRequest: authenticateIntegrationHttp,
      ...options?.liveViewing?.http,
    },
  }).pipe(Layer.provide(Layer.mergeAll(baseInfra, c1Layer, eFoundation)));

  return Layer.mergeAll(baseInfra, b2Layer, c1Layer, c2Layer, dLayer, eLayer, fLayer, lvLayer);
};

const makeWebHandler = (httpGateway: LiveViewingHttpGateway["Service"]) =>
  HttpRouter.toWebHandler(
    ServerHttp.layerFactoryLiveViewingRoutes.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(LiveViewingHttpGateway, httpGateway),
          Layer.mock(EnvironmentAuth.EnvironmentAuth, {
            authenticateHttpRequest: (request) =>
              authenticateIntegrationHttp(request).pipe(
                Effect.flatMap((opt) =>
                  Option.isSome(opt)
                    ? Effect.succeed({
                        sessionId: AuthSessionId.make(
                          request.headers["x-test-session"] ?? "lv-e2e-session",
                        ),
                        subject: opt.value.subject,
                        method: "bearer-access-token" as const,
                        scopes: opt.value.scopes,
                      })
                    : Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({})),
                ),
              ),
          }),
        ),
      ),
    ),
    { disableLogger: true },
  );

describe("Optional Release · Live Viewing Wave 2 real-SQLite + real-HTTP/SSE E2E integration", () => {
  it.effect(
    "1. runs full runMigrations() (A..F + LV), creates LV tables/ledger, and keeps hasPendingLiveViewingMigrations read-only under PRAGMA query_only = ON",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        assert.isTrue(yield* hasPendingMigrations());
        assert.isTrue(yield* hasPendingLiveViewingMigrations());

        yield* runMigrations();

        assert.isFalse(yield* hasPendingMigrations());
        assert.isFalse(yield* hasPendingLiveViewingMigrations());
        assert.deepStrictEqual(yield* runLiveViewingMigrations(), []);

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table'
        `;
        const tableSet = new Set(tables.map((row) => row.name));
        assert.isTrue(tableSet.has("factory_live_viewing_sql_migrations"));
        assert.isTrue(tableSet.has("factory_live_viewing_project_settings"));
        assert.isTrue(tableSet.has("factory_live_viewing_run_viewers"));
        assert.isTrue(tableSet.has("factory_live_viewing_media_grants"));
        assert.isTrue(tableSet.has("factory_live_viewing_revocation_log"));

        // Verify strictly read-only recheck under PRAGMA query_only = ON.
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingLiveViewingMigrations());
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "2. LV-5 off-by-default & core-gate independence: fresh project defaults disabled, refuses grants, while B2..F runtime operates cleanly",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();

        const roles = yield* ProjectRolePort;
        const retrieval = yield* DecisionRetrievalPort;
        const policy = yield* LiveViewingPolicyService;
        const rpc = yield* LiveViewingRpcGateway;

        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: OWNER_ALPHA, role: "owner" });
        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: VIEWER_ALPHA, role: "pm" });

        // Fresh project defaults to enabled: false.
        const initial = yield* rpc.getProjectSetting(
          { projectId: PROJECT_ALPHA },
          makeSession(VIEWER_ALPHA),
        );
        assert.isFalse(initial.setting.enabled);
        assert.isNull(initial.setting.updatedBy);

        // Even with run viewer access pre-granted, grant issuance is refused with disabled_by_project.
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          viewerId: VIEWER_ALPHA,
          grantedBy: OWNER_ALPHA,
        });
        const disabledGrantExit = yield* Effect.exit(
          rpc.issueViewerGrant(
            {
              projectId: PROJECT_ALPHA,
              runId: RUN_1,
              viewerId: VIEWER_ALPHA,
              networkPath: "local",
            },
            makeSession(VIEWER_ALPHA),
          ),
        );
        assertFailureReason(disabledGrantExit, "disabled_by_project");

        // Core B2..F operations (e.g., Milestone F scoped decision memory) work cleanly with LV off.
        yield* retrieval.indexDecision({
          decisionId: SteeringDecisionId.make("dec-lv5-independence"),
          projectId: PROJECT_ALPHA,
          ownerId: OWNER_ALPHA,
          rationale: TrimmedNonEmptyString.make(
            "Core factory execution stays completely independent of optional live viewing",
          ),
          alternativesConsidered: [],
          scopeKeys: ["factory"],
          sourceThreadId: ThreadId.make("thread-lv5-independence"),
          intentRevision: FactoryIntentRevision.make(1),
          protectionLevel: "project_standard",
          state: "current",
          supersededBy: null,
          conflictGroupKey: null,
          decidedAtMs: NonNegativeInt.make(1_765_000_000_000),
        });
        const retrieved = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: OWNER_ALPHA,
        });
        assert.strictEqual(retrieved.currentDecisions.length, 1);

        // Live Viewing remains off by default.
        const stillDisabled = yield* rpc.getProjectSetting(
          { projectId: PROJECT_ALPHA },
          makeSession(OWNER_ALPHA),
        );
        assert.isFalse(stillDisabled.setting.enabled);
      }).pipe(Effect.provide(makeFullLiveStack())),
  );

  it.effect(
    "3. LV-1 end-to-end: per-run auth, hash-only SQLite grants, expiry/reuse/tamper rejection, viewer-only 403, live SSE active-session revocation, and project-disable termination",
    () =>
      // Set the clock before the stack's schedulers start. setTime after they are
      // sleeping replays every tick from epoch to this instant and never finishes.
      TestClock.setTime(1_765_000_000_000).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            yield* runMigrations();

            const sql = yield* SqlClient.SqlClient;
            const roles = yield* ProjectRolePort;
            const policy = yield* LiveViewingPolicyService;
            const stream = yield* LiveViewingStreamPort;
            const manager = yield* LiveViewingSessionManager;
            const rpc = yield* LiveViewingRpcGateway;
            const httpGateway = yield* LiveViewingHttpGateway;

            yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: OWNER_ALPHA, role: "owner" });
            yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: VIEWER_ALPHA, role: "pm" });
            yield* roles.setRole({
              projectId: PROJECT_ALPHA,
              actorId: DEV_ALPHA,
              role: "developer",
            });
            yield* roles.setRole({ projectId: PROJECT_BETA, actorId: VIEWER_BETA, role: "owner" });

            // Non-admin cannot toggle live viewing.
            const nonAdminToggleExit = yield* Effect.exit(
              rpc.setProjectEnabled(
                { projectId: PROJECT_ALPHA, enabled: true },
                makeSession(DEV_ALPHA),
              ),
            );
            assertFailureReason(nonAdminToggleExit, "unauthorized");

            // Admin enables live viewing for PROJECT_ALPHA.
            const enabledRes = yield* rpc.setProjectEnabled(
              { projectId: PROJECT_ALPHA, enabled: true },
              makeSession(OWNER_ALPHA),
            );
            assert.isTrue(enabledRes.setting.enabled);
            assert.strictEqual(enabledRes.terminatedSessionCount, 0);

            // Unauthorized viewer (no per-run grant) and cross-project viewer are denied.
            const unauthorizedExit = yield* Effect.exit(
              rpc.issueViewerGrant(
                {
                  projectId: PROJECT_ALPHA,
                  runId: RUN_1,
                  viewerId: DEV_ALPHA,
                  networkPath: "local",
                },
                makeSession(DEV_ALPHA),
              ),
            );
            assertFailureReason(unauthorizedExit, "viewer_not_authorized_for_run");

            yield* policy.grantRunViewerAccess({
              projectId: PROJECT_ALPHA,
              runId: RUN_1,
              viewerId: VIEWER_BETA,
              grantedBy: OWNER_ALPHA,
            });
            const crossProjectExit = yield* Effect.exit(
              rpc.issueViewerGrant(
                {
                  projectId: PROJECT_ALPHA,
                  runId: RUN_1,
                  viewerId: VIEWER_BETA,
                  networkPath: "local",
                },
                makeSession(VIEWER_BETA),
              ),
            );
            assertFailureReason(crossProjectExit, "viewer_not_authorized_for_run");

            // Authorized viewer receives short-lived single-use HMAC grant; SQLite persists ONLY hash.
            yield* policy.grantRunViewerAccess({
              projectId: PROJECT_ALPHA,
              runId: RUN_1,
              viewerId: VIEWER_ALPHA,
              grantedBy: OWNER_ALPHA,
            });
            const { grant } = yield* rpc.issueViewerGrant(
              {
                projectId: PROJECT_ALPHA,
                runId: RUN_1,
                viewerId: VIEWER_ALPHA,
                networkPath: "local",
                ttlMs: 30_000,
              },
              makeSession(VIEWER_ALPHA),
            );
            assert.isTrue(grant.viewerOnly);
            assert.isAbove(grant.expiresAtMs, grant.issuedAtMs);

            const [persistedGrant] = yield* sql<{
              readonly grant_id: string;
              readonly token_hash_sha256: string;
            }>`
          SELECT grant_id, token_hash_sha256
          FROM factory_live_viewing_media_grants
          WHERE grant_id = ${grant.grantId}
        `;
            assert.isDefined(persistedGrant);
            assert.match(persistedGrant!.token_hash_sha256, /^[0-9a-f]{64}$/);
            assert.notStrictEqual(persistedGrant!.token_hash_sha256, grant.accessToken);
            const [rawGrantMatch] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM factory_live_viewing_media_grants
          WHERE token_hash_sha256 = ${grant.accessToken}
        `;
            assert.strictEqual(rawGrantMatch?.count, 0);

            // Expired grant rejected (`grant_expired`).
            const { grant: shortGrant } = yield* rpc.issueViewerGrant(
              {
                projectId: PROJECT_ALPHA,
                runId: RUN_1,
                viewerId: VIEWER_ALPHA,
                networkPath: "local",
                ttlMs: 15,
              },
              makeSession(VIEWER_ALPHA),
            );
            const locked = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const holder = yield* sql
              .withTransaction(
                Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
              )
              .pipe(Effect.forkChild);
            yield* Deferred.await(locked);
            const queued = yield* Effect.forkChild(
              stream
                .startSession({
                  grantId: shortGrant.grantId,
                  accessToken: shortGrant.accessToken,
                  captureSourceId: SOURCE_PRIMARY,
                  expectedViewerId: VIEWER_ALPHA,
                })
                .pipe(Effect.exit),
              { startImmediately: true },
            );
            yield* TestClock.adjust(Duration.millis(15));
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(holder);
            assertFailureReason(yield* Fiber.join(queued), "grant_expired");
            const expiredExit = yield* Effect.exit(
              rpc.startSession(
                {
                  grantId: shortGrant.grantId,
                  accessToken: shortGrant.accessToken,
                  captureSourceId: SOURCE_PRIMARY,
                },
                makeSession(VIEWER_ALPHA),
              ),
            );
            assertFailureReason(expiredExit, "grant_expired");

            // Tampered token rejected (`grant_invalid`).
            const tamperedExit = yield* Effect.exit(
              rpc.startSession(
                {
                  grantId: grant.grantId,
                  accessToken: TrimmedNonEmptyString.make(`${grant.accessToken}tampered`),
                  captureSourceId: SOURCE_PRIMARY,
                },
                makeSession(VIEWER_ALPHA),
              ),
            );
            assertFailureReason(tamperedExit, "grant_invalid");

            // Start session with valid grant, then verify single-use reuse is rejected (`grant_already_used`).
            const { session } = yield* rpc.startSession(
              {
                grantId: grant.grantId,
                accessToken: grant.accessToken,
                captureSourceId: SOURCE_PRIMARY,
              },
              makeSession(VIEWER_ALPHA),
            );
            assert.strictEqual(session.state, "active");
            assert.isTrue(session.viewerOnly);

            const reusedExit = yield* Effect.exit(
              rpc.startSession(
                {
                  grantId: grant.grantId,
                  accessToken: grant.accessToken,
                  captureSourceId: SOURCE_PRIMARY,
                },
                makeSession(VIEWER_ALPHA),
              ),
            );
            assertFailureReason(reusedExit, "grant_already_used");
            // Viewer-only enforcement via BOTH LiveViewingStreamPort and real HTTP POST /input.
            const portInputExit = yield* Effect.exit(
              stream.rejectViewerInput({
                sessionId: session.sessionId,
                viewerId: VIEWER_ALPHA,
                attemptedInputKind: "keyboard_keydown",
              }),
            );
            assertFailureReason(portInputExit, "viewer_input_forbidden");

            const webHandler = makeWebHandler(httpGateway);
            try {
              const httpInputRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/input`,
                    {
                      method: "POST",
                      headers: {
                        "content-type": "application/json",
                        "x-test-subject": VIEWER_ALPHA,
                        "x-test-operate": "true",
                      },
                      body: JSON.stringify({
                        attemptedInputKind: "mouse_click",
                      }),
                    },
                  ),
                ),
              );
              assert.strictEqual(httpInputRes.status, 403);
              const httpInputBody = (yield* Effect.promise(() => httpInputRes.json())) as {
                readonly error: string;
              };
              assert.strictEqual(httpInputBody.error, "viewer_input_forbidden");
              assert.strictEqual(yield* manager.getRejectedViewerInputCount(), 2);

              // Live active-session revocation over real SSE stream.
              const sseResponse = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/stream`,
                    { method: "GET", headers: { "x-test-subject": VIEWER_ALPHA } },
                  ),
                ),
              );
              assert.strictEqual(sseResponse.status, 200);
              assert.include(sseResponse.headers.get("content-type") ?? "", "text/event-stream");
              const reader = sseResponse.body?.getReader();
              assert.isDefined(reader);
              if (reader === undefined) return;
              const decoder = new TextDecoder();

              const initialChunk = yield* Effect.promise(() => reader.read());
              assert.isFalse(initialChunk.done);
              let sseText = decoder.decode(initialChunk.value, { stream: true });

              // Push a live frame through HTTP /frames and then immediately revoke via RPC.
              const liveFrameBytes = new Uint8Array([
                0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0x04,
              ]);
              const pushRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                    {
                      method: "POST",
                      headers: {
                        "content-type": "application/json",
                        "x-test-subject": OWNER_ALPHA,
                        "x-test-operate": "true",
                      },
                      body: JSON.stringify({
                        frame: makeFrame({
                          frameSeq: 1,
                          payloadBytes: liveFrameBytes,
                          capturedAtMs: 50_000,
                        }),
                        publisherId: "00000000-0000-4000-8000-000000000001",
                        payloadBase64: Buffer.from(liveFrameBytes).toString("base64"),
                      }),
                    },
                  ),
                ),
              );
              assert.strictEqual(pushRes.status, 200);

              const frameChunk = yield* Effect.promise(() => reader.read());
              assert.isFalse(frameChunk.done);
              sseText += decoder.decode(frameChunk.value, { stream: true });
              assert.include(sseText, "event: frame\n");
              const revokeRes = yield* rpc.revokeViewer(
                {
                  projectId: PROJECT_ALPHA,
                  runId: RUN_1,
                  viewerId: VIEWER_ALPHA,
                  reason: "e2e_mid_stream_revoke",
                },
                makeSession(OWNER_ALPHA),
              );
              assert.strictEqual(revokeRes.terminatedSessionCount, 1);

              // SSE stream delivers frame + revoked termination event and closes immediately.
              while (true) {
                const next = yield* Effect.promise(() => reader.read());
                if (next.done) break;
                sseText += decoder.decode(next.value, { stream: true });
              }
              sseText += decoder.decode();
              assert.include(sseText, "event: snapshot\n");
              assert.include(sseText, "event: frame\n");
              assert.include(sseText, "event: revoked\n");
              assert.include(sseText, '"state":"revoked"');

              // Session immediately transitioned to revoked; subsequent frame push fails with session_ended.
              const afterRevoke = yield* rpc.getSessionState(
                { sessionId: session.sessionId },
                makeSession(OWNER_ALPHA),
              );
              assert.strictEqual(afterRevoke.session.state, "revoked");

              const postRevokePushExit = yield* Effect.exit(
                stream.pushFrame({
                  sessionId: session.sessionId,
                  frame: makeFrame({ frameSeq: 2, seed: "after-revoke", capturedAtMs: 51_000 }),
                }),
              );
              assertFailureReason(postRevokePushExit, "session_ended");

              const postRevokeFrameBytes = new Uint8Array([
                0xff, 0xd8, 0xff, 0xe0, 0x05, 0x06, 0x07, 0x08,
              ]);
              const postRevokeHttpRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                    {
                      method: "POST",
                      headers: {
                        "content-type": "application/json",
                        "x-test-subject": OWNER_ALPHA,
                        "x-test-operate": "true",
                      },
                      body: JSON.stringify({
                        frame: makeFrame({
                          frameSeq: 2,
                          payloadBytes: postRevokeFrameBytes,
                          capturedAtMs: 51_000,
                        }),
                        publisherId: "00000000-0000-4000-8000-000000000001",
                        payloadBase64: Buffer.from(postRevokeFrameBytes).toString("base64"),
                      }),
                    },
                  ),
                ),
              );
              assert.strictEqual(postRevokeHttpRes.status, 409);
              const postRevokeBody = (yield* Effect.promise(() => postRevokeHttpRes.json())) as {
                readonly error: string;
              };
              assert.strictEqual(postRevokeBody.error, "session_ended");

              // Project disable rollback: start another live session, then disable project -> immediately terminates!
              yield* policy.grantRunViewerAccess({
                projectId: PROJECT_ALPHA,
                runId: RUN_2,
                viewerId: VIEWER_ALPHA,
                grantedBy: OWNER_ALPHA,
              });
              const { grant: grant2 } = yield* rpc.issueViewerGrant(
                {
                  projectId: PROJECT_ALPHA,
                  runId: RUN_2,
                  viewerId: VIEWER_ALPHA,
                  networkPath: "local",
                },
                makeSession(VIEWER_ALPHA),
              );
              const { session: session2 } = yield* rpc.startSession(
                {
                  grantId: grant2.grantId,
                  accessToken: grant2.accessToken,
                  captureSourceId: SOURCE_PRIMARY,
                },
                makeSession(VIEWER_ALPHA),
              );
              assert.strictEqual(session2.state, "active");

              const sse2 = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://localhost/api/factory/live-viewing/sessions/${session2.sessionId}/stream`,
                    { method: "GET", headers: { "x-test-subject": VIEWER_ALPHA } },
                  ),
                ),
              );
              const reader2 = sse2.body?.getReader();
              assert.isDefined(reader2);
              if (reader2 === undefined) return;
              const firstChunk2 = yield* Effect.promise(() => reader2.read());
              assert.isFalse(firstChunk2.done);
              let sseText2 = decoder.decode(firstChunk2.value, { stream: true });

              yield* TestClock.adjust(Duration.millis(10));
              const disableRes = yield* rpc.setProjectEnabled(
                { projectId: PROJECT_ALPHA, enabled: false },
                makeSession(OWNER_ALPHA),
              );
              assert.isFalse(disableRes.setting.enabled);
              assert.strictEqual(disableRes.terminatedSessionCount, 1);

              while (true) {
                const next = yield* Effect.promise(() => reader2.read());
                if (next.done) break;
                sseText2 += decoder.decode(next.value, { stream: true });
              }
              sseText2 += decoder.decode();
              assert.include(sseText2, "event: disabled_by_project\n");
              assert.include(sseText2, '"state":"disabled_by_project"');

              const afterDisable = yield* rpc.getSessionState(
                { sessionId: session2.sessionId },
                makeSession(OWNER_ALPHA),
              );
              assert.strictEqual(afterDisable.session.state, "disabled_by_project");

              // Audit revocation log persisted both events with exact terminated counts.
              const revocationLog = yield* policy.listRevocationLog(PROJECT_ALPHA);
              assert.strictEqual(revocationLog.length, 2);
              assert.strictEqual(revocationLog[0]!.kind, "viewer_revoked");
              assert.strictEqual(revocationLog[0]!.terminatedSessionCount, 1);
              assert.strictEqual(revocationLog[1]!.kind, "project_disabled");
              assert.strictEqual(revocationLog[1]!.terminatedSessionCount, 1);
            } finally {
              yield* Effect.promise(() => webHandler.dispose());
            }
          }).pipe(Effect.provide(makeFullLiveStack())),
        ),
      ),
  );

  it.effect(
    "4. LV-2 local & HMAC-verified loopback relayed paths: pushes frames over both paths and meets p95 < 3,000 ms independently",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => startLoopbackRelayServer()),
        (relayServer) =>
          Effect.gen(function* () {
            yield* runMigrations();

            const roles = yield* ProjectRolePort;
            const policy = yield* LiveViewingPolicyService;
            const relay = yield* LiveViewingRelayPort;
            const rpc = yield* LiveViewingRpcGateway;
            const httpGateway = yield* LiveViewingHttpGateway;

            yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: OWNER_ALPHA, role: "owner" });
            yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: VIEWER_ALPHA, role: "pm" });
            yield* rpc.setProjectEnabled(
              { projectId: PROJECT_ALPHA, enabled: true },
              makeSession(OWNER_ALPHA),
            );
            yield* policy.grantRunViewerAccess({
              projectId: PROJECT_ALPHA,
              runId: RUN_1,
              viewerId: VIEWER_ALPHA,
              grantedBy: OWNER_ALPHA,
            });

            const { grant: localGrant } = yield* rpc.issueViewerGrant(
              {
                projectId: PROJECT_ALPHA,
                runId: RUN_1,
                viewerId: VIEWER_ALPHA,
                networkPath: "local",
              },
              makeSession(VIEWER_ALPHA),
            );
            const { session: localSession } = yield* rpc.startSession(
              {
                grantId: localGrant.grantId,
                accessToken: localGrant.accessToken,
                captureSourceId: SOURCE_PRIMARY,
              },
              makeSession(VIEWER_ALPHA),
            );

            const { grant: relayedGrant } = yield* rpc.issueViewerGrant(
              {
                projectId: PROJECT_ALPHA,
                runId: RUN_1,
                viewerId: VIEWER_ALPHA,
                networkPath: "relayed",
              },
              makeSession(VIEWER_ALPHA),
            );
            const { session: relayedSession } = yield* rpc.startSession(
              {
                grantId: relayedGrant.grantId,
                accessToken: relayedGrant.accessToken,
                captureSourceId: SOURCE_PRIMARY,
              },
              makeSession(VIEWER_ALPHA),
            );

            const webHandler = makeWebHandler(httpGateway);
            try {
              const localFrameBytes = new Uint8Array([
                0xff, 0xd8, 0xff, 0xe0, 0x10, 0x20, 0x30, 0x40,
              ]);
              const localPushRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://localhost/api/factory/live-viewing/sessions/${localSession.sessionId}/frames`,
                    {
                      method: "POST",
                      headers: {
                        "content-type": "application/json",
                        "x-test-subject": OWNER_ALPHA,
                        "x-test-operate": "true",
                      },
                      body: JSON.stringify({
                        frame: makeFrame({
                          frameSeq: 1,
                          payloadBytes: localFrameBytes,
                          capturedAtMs: 60_000,
                        }),
                        publisherId: "00000000-0000-4000-8000-000000000001",
                        payloadBase64: Buffer.from(localFrameBytes).toString("base64"),
                        networkPath: "local",
                      }),
                    },
                  ),
                ),
              );
              assert.strictEqual(localPushRes.status, 200);
              const localPushBody = (yield* Effect.promise(() => localPushRes.json())) as {
                readonly delivery: {
                  readonly networkPath: string;
                  readonly relayHopCount: number;
                  readonly relayId: string | null;
                };
              };
              assert.strictEqual(localPushBody.delivery.networkPath, "local");
              assert.strictEqual(localPushBody.delivery.relayHopCount, 0);
              assert.isNull(localPushBody.delivery.relayId);

              const relayedFrameBytes = new Uint8Array([
                0xff, 0xd8, 0xff, 0xe0, 0x50, 0x60, 0x70, 0x80,
              ]);
              const relayedPushRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://localhost/api/factory/live-viewing/sessions/${relayedSession.sessionId}/frames`,
                    {
                      method: "POST",
                      headers: {
                        "content-type": "application/json",
                        "x-test-subject": OWNER_ALPHA,
                        "x-test-operate": "true",
                      },
                      body: JSON.stringify({
                        frame: makeFrame({
                          frameSeq: 1,
                          payloadBytes: relayedFrameBytes,
                          capturedAtMs: 60_500,
                        }),
                        publisherId: "00000000-0000-4000-8000-000000000001",
                        payloadBase64: Buffer.from(relayedFrameBytes).toString("base64"),
                        networkPath: "relayed",
                      }),
                    },
                  ),
                ),
              );
              assert.strictEqual(relayedPushRes.status, 200);
              const relayedPushBody = (yield* Effect.promise(() => relayedPushRes.json())) as {
                readonly delivery: {
                  readonly networkPath: string;
                  readonly relayHopCount: number;
                  readonly relayId: string | null;
                };
              };
              assert.strictEqual(relayedPushBody.delivery.networkPath, "relayed");
              assert.strictEqual(relayedPushBody.delivery.relayHopCount, 1);
              assert.strictEqual(relayedPushBody.delivery.relayId, relayServer.relayId);
              assert.strictEqual(relayServer.getVerifiedCount(), 1);
              assert.strictEqual(relayServer.getRejectedCount(), 0);
            } finally {
              yield* Effect.promise(() => webHandler.dispose());
            }

            // Measure independent local & relayed path latencies (30 samples each) against LV-2 p95 < 3,000 ms.
            const localLatency = yield* relay.measurePathLatency({
              networkPath: "local",
              sampleCount: 30,
              sessionId: localSession.sessionId,
              captureSourceId: SOURCE_PRIMARY,
            });
            const relayedLatency = yield* relay.measurePathLatency({
              networkPath: "relayed",
              sampleCount: 30,
              sessionId: relayedSession.sessionId,
              captureSourceId: SOURCE_PRIMARY,
            });

            assert.isTrue(localLatency.passed);
            assert.strictEqual(localLatency.includedSamples, 30);
            assert.strictEqual(localLatency.missCount, 0);
            assert.isBelow(localLatency.p95Ms, LIVE_VIEWING_TRIAL_TARGET_P95_MS);

            assert.isTrue(relayedLatency.passed);
            assert.strictEqual(relayedLatency.includedSamples, 30);
            assert.strictEqual(relayedLatency.missCount, 0);
            assert.isBelow(relayedLatency.p95Ms, LIVE_VIEWING_TRIAL_TARGET_P95_MS);
            assert.strictEqual(relayServer.getVerifiedCount(), 31);
            assert.strictEqual(relayServer.getRejectedCount(), 0);
          }).pipe(
            Effect.provide(
              makeFullLiveStack({
                liveViewing: {
                  relay: {
                    relayEndpointUrl: relayServer.forwardUrl,
                    signingSecret: relayServer.signingSecret,
                  },
                },
              }),
            ),
          ),
        (relayServer) => Effect.promise(() => relayServer.close()),
      ),
  );

  it.effect("keeps paired users with the same credential class separate across RPC and HTTP", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const roles = yield* ProjectRoleStore;
      const rpc = yield* LiveViewingRpcGateway;
      const paired = (id: string) => ({
        ...makeSession("one-time-token"),
        sessionId: AuthSessionId.make(id),
      });
      const alice = paired("alice-browser");
      const bob = paired("bob-browser");
      yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: OWNER_ALPHA, role: "owner" });
      yield* rpc.setProjectEnabled(
        { projectId: PROJECT_ALPHA, enabled: true },
        makeSession(OWNER_ALPHA),
      );
      for (const [who, actorId] of [
        [alice, VIEWER_ALPHA],
        [bob, DEV_ALPHA],
      ] as const) {
        yield* roles.registerPrincipal({
          subject: sessionPrincipalSubject(who.sessionId),
          actorId,
          displayName: actorId,
        });
        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId, role: "pm" });
        yield* rpc.grantRunViewer(
          { projectId: PROJECT_ALPHA, runId: RUN_1, viewerId: actorId },
          makeSession(OWNER_ALPHA),
        );
      }
      const issue = { projectId: PROJECT_ALPHA, runId: RUN_1, networkPath: "local" as const };
      assertFailureReason(
        yield* Effect.exit(rpc.issueViewerGrant(issue, paired("unbound"))),
        "unauthorized",
      );
      const { grant } = yield* rpc.issueViewerGrant(issue, alice);
      assert.strictEqual(grant.viewerId, VIEWER_ALPHA);
      const { session } = yield* rpc.startSession(
        { grantId: grant.grantId, accessToken: grant.accessToken, captureSourceId: SOURCE_PRIMARY },
        alice,
      );
      assertFailureReason(
        yield* Effect.exit(rpc.getSessionState({ sessionId: session.sessionId }, bob)),
        "unauthorized",
      );
      const web = makeWebHandler(yield* LiveViewingHttpGateway);
      try {
        const read = (who: typeof alice) =>
          Effect.promise(() =>
            web.handler(
              new Request(
                "http://localhost/api/factory/live-viewing/sessions/" +
                  session.sessionId +
                  "/state",
                { headers: { "x-test-session": who.sessionId, "x-test-subject": who.subject } },
              ),
            ),
          );
        assert.strictEqual((yield* read(alice)).status, 200);
        assert.strictEqual((yield* read(bob)).status, 403);
        assert.strictEqual((yield* read(paired("unbound"))).status, 403);
        assert.strictEqual(
          (yield* read({ ...paired("unbound"), subject: VIEWER_ALPHA })).status,
          403,
        );
      } finally {
        yield* Effect.promise(() => web.dispose());
      }
    }).pipe(Effect.provide(makeFullLiveStack())),
  );

  it.effect(
    "delivers one upload to independently authorized local and relayed viewers, isolates revocation and viewer departure",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => startLoopbackRelayServer()),
        (relayServer) =>
          Effect.gen(function* () {
            yield* runMigrations();
            const roles = yield* ProjectRolePort;
            const rpc = yield* LiveViewingRpcGateway;
            const stream = yield* LiveViewingStreamPort;
            yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: OWNER_ALPHA, role: "owner" });
            yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: VIEWER_ALPHA, role: "pm" });
            yield* roles.setRole({
              projectId: PROJECT_ALPHA,
              actorId: DEV_ALPHA,
              role: "developer",
            });
            yield* rpc.setProjectEnabled(
              { projectId: PROJECT_ALPHA, enabled: true },
              makeSession(OWNER_ALPHA),
            );
            const join = Effect.fn("test.join")(function* (
              viewerId: SteeringAuthorId,
              runId: FactoryRunId,
              source: CaptureSourceId,
              networkPath: "local" | "relayed",
            ) {
              yield* rpc.grantRunViewer(
                { projectId: PROJECT_ALPHA, runId, viewerId },
                makeSession(OWNER_ALPHA),
              );
              const { grant } = yield* rpc.issueViewerGrant(
                { projectId: PROJECT_ALPHA, runId, networkPath },
                makeSession(viewerId),
              );
              return (yield* rpc.startSession(
                { grantId: grant.grantId, accessToken: grant.accessToken, captureSourceId: source },
                makeSession(viewerId),
              )).session;
            });
            const a = yield* join(VIEWER_ALPHA, RUN_1, SOURCE_PRIMARY, "local");
            const b = yield* join(DEV_ALPHA, RUN_1, SOURCE_SECONDARY, "relayed");
            const outside = yield* join(DEV_ALPHA, RUN_2, SOURCE_SECONDARY, "local");
            assert.notStrictEqual(a.grantId, b.grantId);
            const web = makeWebHandler(yield* LiveViewingHttpGateway);
            const path = (session: LiveViewingSessionView) =>
              "http://localhost/api/factory/live-viewing/sessions/" +
              encodeURIComponent(session.sessionId);
            const payload = (seq: number) => new Uint8Array([255, 216, 255, 224, seq]);
            const publish = (
              targets: readonly LiveViewingSessionView[],
              seq = 7,
              actor = OWNER_ALPHA,
            ) =>
              Effect.promise(() =>
                web.handler(
                  new Request(path(a) + "/frames", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "x-test-operate": "true",
                      "x-test-subject": actor,
                    },
                    body: JSON.stringify({
                      publisherId: "00000000-0000-4000-8000-000000000001",
                      targets,
                      networkPath: "local",
                      frame: makeFrame({
                        frameSeq: seq,
                        payloadBytes: payload(seq),
                        capturedAtMs: 65000 + seq,
                      }),
                      payloadBase64: Buffer.from(payload(seq)).toString("base64"),
                    }),
                  }),
                ),
              );
            const get = (session: LiveViewingSessionView, actor = session.viewerId) =>
              Effect.promise(() =>
                web.handler(
                  new Request(path(session) + "/last-frame?format=binary", {
                    headers: { "x-test-subject": actor },
                  }),
                ),
              );
            const leave = (actor: SteeringAuthorId) =>
              Effect.promise(() =>
                web.handler(
                  new Request(path(b) + "/leave", {
                    method: "POST",
                    headers: { "x-test-subject": actor },
                  }),
                ),
              );
            const read = Effect.fn("test.read")(function* (session: LiveViewingSessionView) {
              const res = yield* get(session);
              assert.strictEqual(res.status, 200);
              return new Uint8Array(yield* Effect.promise(() => res.arrayBuffer()));
            });
            const send = Effect.fn("test.send")(function* (
              targets: readonly LiveViewingSessionView[],
              seq: number,
            ) {
              const res = yield* publish(targets, seq);
              assert.strictEqual(res.status, 200);
              return (yield* Effect.promise(() => res.json())) as {
                sessions: LiveViewingSessionView[];
                rejectedSessionIds: string[];
              };
            });
            try {
              assert.strictEqual((yield* publish([a, b], 7, DEV_ALPHA)).status, 403);
              assert.strictEqual((yield* publish([])).status, 400);
              assert.strictEqual((yield* publish([a, a])).status, 400);
              assert.strictEqual((yield* publish([a, outside])).status, 400);
              assert.strictEqual(
                (yield* publish([
                  a,
                  ...Array.from({ length: 16 }, (_, i) => ({
                    ...b,
                    sessionId: LiveViewingSessionId.make("unused-" + i),
                  })),
                ])).status,
                400,
              );
              assert.isNull(Option.getOrThrow(yield* stream.getSession(a.sessionId)).lastFrame);
              const filtered = yield* send(
                [a, { ...b, viewerId: VIEWER_ALPHA }, { ...outside, runId: RUN_1 }],
                6,
              );
              assert.deepStrictEqual(filtered.rejectedSessionIds, [b.sessionId, outside.sessionId]);
              assert.strictEqual(relayServer.getVerifiedCount(), 0);
              assert.isNull(
                Option.getOrThrow(yield* stream.getSession(outside.sessionId)).lastFrame,
              );
              const c = yield* join(
                DEV_ALPHA,
                RUN_1,
                CaptureSourceId.make("window:third"),
                "local",
              );
              const receipt = yield* send([a, b, c], 7);
              assert.deepStrictEqual(receipt.rejectedSessionIds, []);
              assert.deepStrictEqual(
                receipt.sessions.map((s) => s.lastFrame?.captureSourceId),
                [SOURCE_PRIMARY, SOURCE_SECONDARY, c.authorizedCaptureSourceId],
              );
              assert.strictEqual(relayServer.getVerifiedCount(), 1);
              assert.deepStrictEqual(yield* read(a), payload(7));
              assert.deepStrictEqual(yield* read(b), payload(7));
              assert.deepStrictEqual(yield* read(c), payload(7));
              // The host can drop one tile while the same viewer continues in another.
              const stopped = yield* Effect.promise(() =>
                web.handler(
                  new Request(path(c) + "/stop", {
                    method: "POST",
                    headers: {
                      "x-test-subject": OWNER_ALPHA,
                      "x-test-operate": "true",
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({ publisherId: "00000000-0000-4000-8000-000000000001" }),
                  }),
                ),
              );
              assert.strictEqual(stopped.status, 200);
              assert.strictEqual((yield* get(c)).status, 410);
              assert.deepStrictEqual(yield* read(b), payload(7));
              assert.strictEqual((yield* get(b, VIEWER_ALPHA)).status, 403);
              assert.strictEqual((yield* leave(VIEWER_ALPHA)).status, 403);
              assert.strictEqual((yield* leave(OWNER_ALPHA)).status, 403);
              yield* rpc.revokeViewer(
                {
                  projectId: PROJECT_ALPHA,
                  runId: RUN_1,
                  viewerId: VIEWER_ALPHA,
                  reason: "viewer removed",
                },
                makeSession(OWNER_ALPHA),
              );
              const next = yield* send([a, b], 8);
              assert.deepStrictEqual(next.rejectedSessionIds, [a.sessionId]);
              assert.deepStrictEqual(
                next.sessions.map((s) => s.sessionId),
                [b.sessionId],
              );
              assert.strictEqual((yield* get(a)).status, 410);
              assert.deepStrictEqual(yield* read(b), payload(8));
              assert.strictEqual((yield* leave(DEV_ALPHA)).status, 204);
              assert.strictEqual((yield* leave(DEV_ALPHA)).status, 204);
              assert.strictEqual((yield* get(b)).status, 410);
              assert.deepStrictEqual((yield* send([a, b], 9)).rejectedSessionIds, [
                a.sessionId,
                b.sessionId,
              ]);
              assert.strictEqual(relayServer.getVerifiedCount(), 2);
              assert.strictEqual(
                Option.getOrThrow(yield* stream.getSession(outside.sessionId)).state,
                "active",
              );
            } finally {
              yield* Effect.promise(() => web.dispose());
            }
          }).pipe(
            Effect.provide(
              makeFullLiveStack({
                liveViewing: {
                  relay: {
                    relayEndpointUrl: relayServer.forwardUrl,
                    signingSecret: relayServer.signingSecret,
                  },
                },
              }),
            ),
          ),
        (relayServer) => Effect.promise(() => relayServer.close()),
      ),
  );

  it.effect(
    "5. LV-3 all 5 failure modes & LV-4 fallback: preserves last timestamped frame bytes + metadata and activityPanelPreserved on drop",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();

        const roles = yield* ProjectRolePort;
        const policy = yield* LiveViewingPolicyService;
        const stream = yield* LiveViewingStreamPort;
        const rpc = yield* LiveViewingRpcGateway;
        const httpGateway = yield* LiveViewingHttpGateway;

        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: OWNER_ALPHA, role: "owner" });
        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: VIEWER_ALPHA, role: "pm" });
        yield* rpc.setProjectEnabled(
          { projectId: PROJECT_ALPHA, enabled: true },
          makeSession(OWNER_ALPHA),
        );
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          viewerId: VIEWER_ALPHA,
          grantedBy: OWNER_ALPHA,
        });
        const { grant } = yield* rpc.issueViewerGrant(
          {
            projectId: PROJECT_ALPHA,
            runId: RUN_1,
            viewerId: VIEWER_ALPHA,
            networkPath: "local",
          },
          makeSession(VIEWER_ALPHA),
        );
        const { session } = yield* rpc.startSession(
          {
            grantId: grant.grantId,
            accessToken: grant.accessToken,
            captureSourceId: SOURCE_PRIMARY,
          },
          makeSession(VIEWER_ALPHA),
        );

        const webHandler = makeWebHandler(httpGateway);
        try {
          // Seed an initial authorized frame so fallback always has a timestamped frame.
          const initialFrameBytes = new Uint8Array([
            0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33, 0x44,
          ]);
          const initialFrame = makeFrame({
            frameSeq: 1,
            payloadBytes: initialFrameBytes,
            capturedAtMs: 70_000,
            captureSourceId: SOURCE_PRIMARY,
          });
          const seedRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "x-test-subject": OWNER_ALPHA,
                    "x-test-operate": "true",
                  },
                  body: JSON.stringify({
                    frame: initialFrame,
                    publisherId: "00000000-0000-4000-8000-000000000001",
                    payloadBase64: Buffer.from(initialFrameBytes).toString("base64"),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(seedRes.status, 200);

          // LV-3 Case 1: lost_capture_permission
          const lostPerm = yield* rpc.reportStreamEvent(
            {
              sessionId: session.sessionId,
              kind: "lost_capture_permission",
              detail: "OS screen capture permission revoked",
            },
            makeSession(OWNER_ALPHA),
          );
          assert.strictEqual(lostPerm.session.state, "lost_capture_permission");

          // LV-3 Case 2: sleep -> source_asleep
          const asleep = yield* rpc.reportStreamEvent(
            {
              sessionId: session.sessionId,
              kind: "sleep",
              detail: "Host entered sleep",
            },
            makeSession(OWNER_ALPHA),
          );
          assert.strictEqual(asleep.session.state, "source_asleep");

          // LV-3 Case 3: disconnect -> reconnecting
          const reconnecting = yield* rpc.reportStreamEvent(
            {
              sessionId: session.sessionId,
              kind: "disconnect",
              detail: "Transient transport drop",
            },
            makeSession(OWNER_ALPHA),
          );
          assert.strictEqual(reconnecting.session.state, "reconnecting");

          // LV-3 Case 4: capture_source_changed -> source_change_stopped, refusing unauthorized source until explicitly authorized.
          const changed = yield* rpc.reportStreamEvent(
            {
              sessionId: session.sessionId,
              kind: "capture_source_changed",
              captureSourceId: SOURCE_SECONDARY,
              detail: "Window focus switched",
            },
            makeSession(OWNER_ALPHA),
          );
          assert.strictEqual(changed.session.state, "source_change_stopped");
          assert.strictEqual(changed.session.pendingCaptureSourceId, SOURCE_SECONDARY);

          const unauthorizedSourceBytes = new Uint8Array([
            0xff, 0xd8, 0xff, 0xe0, 0x90, 0xa0, 0xb0, 0xc0,
          ]);
          const unauthorizedSourcePush = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "x-test-subject": OWNER_ALPHA,
                    "x-test-operate": "true",
                  },
                  body: JSON.stringify({
                    frame: makeFrame({
                      frameSeq: 2,
                      payloadBytes: unauthorizedSourceBytes,
                      capturedAtMs: 71_000,
                      captureSourceId: SOURCE_SECONDARY,
                    }),
                    publisherId: "00000000-0000-4000-8000-000000000001",
                    payloadBase64: Buffer.from(unauthorizedSourceBytes).toString("base64"),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(unauthorizedSourcePush.status, 409);
          const unauthorizedSourceBody = (yield* Effect.promise(() =>
            unauthorizedSourcePush.json(),
          )) as { readonly error: string };
          assert.strictEqual(unauthorizedSourceBody.error, "source_change_requires_authorization");

          // Explicitly authorize SOURCE_SECONDARY, then frames from SOURCE_SECONDARY succeed.
          const authorized = yield* rpc.authorizeCaptureSource(
            {
              sessionId: session.sessionId,
              captureSourceId: SOURCE_SECONDARY,
            },
            makeSession(OWNER_ALPHA),
          );
          assert.strictEqual(authorized.session.state, "active");
          assert.strictEqual(authorized.session.authorizedCaptureSourceId, SOURCE_SECONDARY);

          // LV-3 Case 5: repeated identical frame hashes -> frozen_not_updating (isFrozen: true), clears on new hash!
          const frozenSeedBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xaa, 0xbb, 0xcc, 0xdd]);
          for (let seq = 3; seq <= 6; seq += 1) {
            const res = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                  {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "x-test-subject": OWNER_ALPHA,
                      "x-test-operate": "true",
                    },
                    body: JSON.stringify({
                      frame: makeFrame({
                        frameSeq: seq,
                        payloadBytes: frozenSeedBytes,
                        capturedAtMs: 72_000 + seq * 100,
                        captureSourceId: SOURCE_SECONDARY,
                      }),
                      publisherId: "00000000-0000-4000-8000-000000000001",
                      payloadBase64: Buffer.from(frozenSeedBytes).toString("base64"),
                    }),
                  },
                ),
              ),
            );
            assert.strictEqual(res.status, 200);
          }

          const frozenState = yield* rpc.getSessionState(
            { sessionId: session.sessionId },
            makeSession(VIEWER_ALPHA),
          );
          assert.strictEqual(frozenState.session.state, "frozen_not_updating");
          assert.isTrue(frozenState.session.isFrozen);
          assert.include(frozenState.session.stateLabel.toLowerCase(), "not updating");

          // A fresh distinct frame hash clears frozen_not_updating and becomes the preserved last frame.
          const finalFrameBytes = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef,
          ]);
          const finalCapturedAtMs = 75_500;
          const finalFrame = makeFrame({
            frameSeq: 7,
            payloadBytes: finalFrameBytes,
            capturedAtMs: finalCapturedAtMs,
            captureSourceId: SOURCE_SECONDARY,
            mimeType: "image/png",
          });
          const recoverRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/frames`,
                {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "x-test-subject": OWNER_ALPHA,
                    "x-test-operate": "true",
                  },
                  body: JSON.stringify({
                    frame: finalFrame,
                    publisherId: "00000000-0000-4000-8000-000000000001",
                    payloadBase64: Buffer.from(finalFrameBytes).toString("base64"),
                  }),
                },
              ),
            ),
          );
          assert.strictEqual(recoverRes.status, 200);
          const recoverBody = (yield* Effect.promise(() => recoverRes.json())) as {
            readonly session: LiveViewingSessionView;
          };
          assert.strictEqual(recoverBody.session.state, "active");
          assert.isFalse(recoverBody.session.isFrozen);

          // LV-4 Fallback: stream drops with fallbackToLastFrame: true -> BOTH /state and /last-frame
          // preserve the last timestamped frame, original capturedAtMs, contentSha256, exact bytes, and activityPanelPreserved: true!
          const dropped = yield* stream.reportStreamEvent({
            sessionId: session.sessionId,
            kind: "disconnect",
            fallbackToLastFrame: true,
            detail: "Network dropped; activating LV-4 fallback",
            nowMs: 76_000,
          });
          assert.strictEqual(dropped.state, "disconnected_fallback");
          assert.isTrue(dropped.activityPanelPreserved);
          assert.isNotNull(dropped.lastFrame);
          assert.isTrue(dropped.lastFrame!.isFallbackFrame);

          const stateRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/state`,
                { method: "GET", headers: { "x-test-subject": VIEWER_ALPHA } },
              ),
            ),
          );
          assert.strictEqual(stateRes.status, 200);
          const stateBody = (yield* Effect.promise(() =>
            stateRes.json(),
          )) as LiveViewingSessionView;
          assert.strictEqual(stateBody.state, "disconnected_fallback");
          assert.isTrue(stateBody.activityPanelPreserved);
          assert.isNotNull(stateBody.lastFrame);
          assert.isTrue(stateBody.lastFrame!.isFallbackFrame);
          assert.strictEqual(stateBody.lastFrame!.capturedAtMs, finalCapturedAtMs);
          assert.strictEqual(stateBody.lastFrame!.contentSha256, finalFrame.contentSha256);

          const lastFrameJsonRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/last-frame`,
                { method: "GET", headers: { "x-test-subject": VIEWER_ALPHA } },
              ),
            ),
          );
          assert.strictEqual(lastFrameJsonRes.status, 200);
          assert.strictEqual(
            lastFrameJsonRes.headers.get("x-live-viewing-frame-captured-at"),
            String(finalCapturedAtMs),
          );
          const lastFrameJson = (yield* Effect.promise(() => lastFrameJsonRes.json())) as {
            readonly isFallbackFrame: boolean;
            readonly activityPanelPreserved: boolean;
            readonly frame: LiveViewingFrameMeta;
            readonly payloadBase64: string | null;
          };
          assert.isTrue(lastFrameJson.isFallbackFrame);
          assert.isTrue(lastFrameJson.activityPanelPreserved);
          assert.isTrue(lastFrameJson.frame.isFallbackFrame);
          assert.strictEqual(lastFrameJson.frame.capturedAtMs, finalCapturedAtMs);
          assert.strictEqual(lastFrameJson.frame.contentSha256, finalFrame.contentSha256);
          assert.strictEqual(
            lastFrameJson.payloadBase64,
            Buffer.from(finalFrameBytes).toString("base64"),
          );

          const lastFrameBinaryRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://localhost/api/factory/live-viewing/sessions/${session.sessionId}/last-frame?format=binary`,
                { method: "GET", headers: { "x-test-subject": VIEWER_ALPHA } },
              ),
            ),
          );
          assert.strictEqual(lastFrameBinaryRes.status, 200);
          const binaryBuf = new Uint8Array(
            yield* Effect.promise(() => lastFrameBinaryRes.arrayBuffer()),
          );
          assert.deepStrictEqual(Array.from(binaryBuf), Array.from(finalFrameBytes));
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }).pipe(Effect.provide(makeFullLiveStack())),
  );
});
