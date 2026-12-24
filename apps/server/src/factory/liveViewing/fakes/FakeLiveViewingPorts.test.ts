// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 test frame digests.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  CaptureSourceId,
  type FactoryLiveViewingError,
  type FactoryLiveViewingErrorReason,
  LIVE_VIEWING_TRIAL_TARGET_P95_MS,
  type LiveViewingFrameMeta,
  LiveViewingSessionId,
  MediaGrantId,
} from "@t3tools/contracts/factoryLiveViewing";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as ServerHttp from "../../../http.ts";
import {
  hasPendingLiveViewingMigrations,
  runLiveViewingMigrations,
} from "../LiveViewingMigrations.ts";
import {
  LiveViewingHttpGateway,
  LiveViewingRpcGateway,
  type LiveViewingRpcSession,
  layerHttpStub,
  layerRpcStub,
} from "../ports/LiveViewingGateways.ts";
import { LiveViewingPolicyPort } from "../ports/LiveViewingPolicyPort.ts";
import { LiveViewingStreamPort } from "../ports/LiveViewingStreamPort.ts";
import { makeFakeLiveViewingPorts } from "./FakeLiveViewingPorts.ts";

const sha256 = (value: string) =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const PROJECT_A = ProjectId.make("proj-lv-alpha");
const PROJECT_B = ProjectId.make("proj-lv-beta");
const RUN_1 = FactoryRunId.make("run-lv-1");
const RUN_2 = FactoryRunId.make("run-lv-2");
const OWNER = SteeringAuthorId.make("owner:alice");
const VIEWER_A = SteeringAuthorId.make("viewer:bob");
const VIEWER_B = SteeringAuthorId.make("viewer:carol");
const SOURCE_1 = CaptureSourceId.make("display:primary");
const SOURCE_2 = CaptureSourceId.make("window:preview-alt");

const makeFrame = (options: {
  readonly frameSeq: number;
  readonly seed: string;
  readonly capturedAtMs: number;
  readonly captureSourceId?: CaptureSourceId;
}): LiveViewingFrameMeta => ({
  frameSeq: options.frameSeq,
  contentSha256: sha256(options.seed),
  capturedAtMs: options.capturedAtMs,
  receivedAtMs: options.capturedAtMs + 40,
  captureSourceId: options.captureSourceId ?? SOURCE_1,
  mimeType: TrimmedNonEmptyString.make("image/jpeg"),
  byteLength: 16_384,
  width: 1280,
  height: 720,
  isFallbackFrame: false,
  label: null,
});

const assertLiveViewingFailure = (
  exit: Exit.Exit<unknown, unknown>,
  expectedReason: FactoryLiveViewingErrorReason,
) => {
  assert.isTrue(Exit.isFailure(exit));
  if (Exit.isFailure(exit)) {
    const firstReason = exit.cause.reasons[0];
    assert.isDefined(firstReason);
    assert.strictEqual(firstReason?._tag, "Fail");
    if (firstReason?._tag === "Fail") {
      const error = firstReason.error as FactoryLiveViewingError;
      assert.strictEqual(error._tag, "FactoryLiveViewingError");
      assert.strictEqual(error.reason, expectedReason);
    }
  }
};

describe("FakeLiveViewingPorts (LV-1..LV-5 Wave 0 reference invariants)", () => {
  it.effect(
    "LV-5: defaults to off per project, enforces per-project isolation, and terminates active sessions when disabled",
    () => {
      const fake = makeFakeLiveViewingPorts();
      return Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const stream = yield* LiveViewingStreamPort;

        // Off by default for every project.
        const defaultA = yield* policy.getProjectSetting(PROJECT_A);
        const defaultB = yield* policy.getProjectSetting(PROJECT_B);
        assert.strictEqual(defaultA.enabled, false);
        assert.strictEqual(defaultA.updatedBy, null);
        assert.strictEqual(defaultB.enabled, false);

        // Viewer authorization alone does not allow grant issuance while project is disabled.
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
        });
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.issueMediaGrant({
              projectId: PROJECT_A,
              runId: RUN_1,
              viewerId: VIEWER_A,
              networkPath: "local",
              nowMs: 10_000,
            }),
          ),
          "disabled_by_project",
        );

        // Non-privileged role cannot toggle project live viewing.
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.setProjectEnabled({
              projectId: PROJECT_A,
              enabled: true,
              actorId: VIEWER_A,
              actorRoles: ["pm"],
            }),
          ),
          "unauthorized",
        );

        // Enable Project A only; Project B stays disabled.
        const enabledA = yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          actorRoles: ["owner"],
          nowMs: 11_000,
        });
        assert.strictEqual(enabledA.setting.enabled, true);
        assert.strictEqual(enabledA.terminatedSessionCount, 0);
        assert.strictEqual((yield* policy.getProjectSetting(PROJECT_B)).enabled, false);

        // Start active session in Project A.
        const grant = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 11_100,
        });
        const session = yield* stream.startSession({
          grantId: grant.grantId,
          accessToken: grant.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 11_200,
        });
        assert.strictEqual(session.state, "active");
        assert.strictEqual((yield* stream.listActiveSessionsForProject(PROJECT_A)).length, 1);

        // Disabling Project A immediately terminates playing sessions and blocks new frames.
        const disabledA = yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: false,
          actorId: OWNER,
          actorRoles: ["owner"],
          nowMs: 12_000,
        });
        assert.strictEqual(disabledA.setting.enabled, false);
        assert.strictEqual(disabledA.terminatedSessionCount, 1);

        const afterDisable = yield* stream.getSession(session.sessionId);
        assert.isTrue(Option.isSome(afterDisable));
        if (Option.isSome(afterDisable)) {
          assert.strictEqual(afterDisable.value.state, "disabled_by_project");
          assert.strictEqual(afterDisable.value.endedAtMs, 12_000);
          assert.strictEqual(afterDisable.value.activityPanelPreserved, true);
        }
        assert.strictEqual((yield* stream.listActiveSessionsForProject(PROJECT_A)).length, 0);
        assert.strictEqual(fake.getRevocationLog().at(-1)?.kind, "project_disabled");

        assertLiveViewingFailure(
          yield* Effect.exit(
            stream.pushFrame({
              sessionId: session.sessionId,
              frame: makeFrame({ frameSeq: 1, seed: "after-disable", capturedAtMs: 12_100 }),
              nowMs: 12_100,
            }),
          ),
          "session_ended",
        );
      }).pipe(Effect.provide(fake.layer));
    },
  );

  it.effect(
    "LV-1: enforces run viewer authorization, viewer-only input rejection, grant expiry/non-reuse, and live viewer revocation",
    () =>
      Effect.gen(function* () {
        const fake = makeFakeLiveViewingPorts({ defaultGrantTtlMs: 5_000 });
        const { policy, stream } = fake;

        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          nowMs: 20_000,
        });

        // Unauthorized viewer cannot obtain a media grant.
        assert.strictEqual(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
          }),
          false,
        );
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.issueMediaGrant({
              projectId: PROJECT_A,
              runId: RUN_1,
              viewerId: VIEWER_A,
              networkPath: "local",
              nowMs: 20_100,
            }),
          ),
          "viewer_not_authorized_for_run",
        );

        // Grant run viewer access to VIEWER_A and VIEWER_B.
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          grantedBy: OWNER,
        });

        // Expired grant must be rejected with grant_expired.
        const shortGrant = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          ttlMs: 2_000,
          nowMs: 21_000,
        });
        assertLiveViewingFailure(
          yield* Effect.exit(
            stream.startSession({
              grantId: shortGrant.grantId,
              accessToken: shortGrant.accessToken,
              captureSourceId: SOURCE_1,
              nowMs: 23_000,
            }),
          ),
          "grant_expired",
        );

        // Invalid token must fail with grant_invalid.
        const validGrantA = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 24_000,
        });
        assertLiveViewingFailure(
          yield* Effect.exit(
            stream.startSession({
              grantId: validGrantA.grantId,
              accessToken: "wrong-token",
              captureSourceId: SOURCE_1,
              nowMs: 24_100,
            }),
          ),
          "grant_invalid",
        );

        // Valid grant succeeds once and rejects replay with grant_already_used.
        const sessionA = yield* stream.startSession({
          grantId: validGrantA.grantId,
          accessToken: validGrantA.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 24_200,
        });
        assert.strictEqual(sessionA.viewerOnly, true);

        assertLiveViewingFailure(
          yield* Effect.exit(
            stream.startSession({
              grantId: validGrantA.grantId,
              accessToken: validGrantA.accessToken,
              captureSourceId: SOURCE_1,
              nowMs: 24_300,
            }),
          ),
          "grant_already_used",
        );

        // Viewer input is unconditionally forbidden (LV-1 viewer-only enforcement).
        for (const kind of ["pointer", "keyboard", "scroll", "clipboard"] as const) {
          assertLiveViewingFailure(
            yield* Effect.exit(
              stream.rejectViewerInput({
                sessionId: sessionA.sessionId,
                viewerId: VIEWER_A,
                attemptedInputKind: kind,
              }),
            ),
            "viewer_input_forbidden",
          );
        }
        assert.strictEqual(fake.getRejectedInputLog().length, 4);

        // Start a second viewer's session on the same run so we prove revocation is viewer-scoped.
        const validGrantB = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          networkPath: "relayed",
          nowMs: 24_400,
        });
        const sessionB = yield* stream.startSession({
          grantId: validGrantB.grantId,
          accessToken: validGrantB.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 24_500,
        });

        // Issue an unconsumed second grant for VIEWER_A, then revoke VIEWER_A.
        const unconsumedGrantA = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 24_600,
        });
        const revocation = yield* policy.revokeViewer({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          actorId: OWNER,
          reason: "removed_from_run",
          nowMs: 25_000,
        });
        assert.strictEqual(revocation.terminatedSessionCount, 1);
        assert.isAbove(revocation.revokedGrantCount, 0);

        // VIEWER_A's active session is immediately terminated; VIEWER_B remains active.
        const sessionAAfter = yield* stream.getSession(sessionA.sessionId);
        const sessionBAfter = yield* stream.getSession(sessionB.sessionId);
        assert.isTrue(Option.isSome(sessionAAfter));
        assert.isTrue(Option.isSome(sessionBAfter));
        if (Option.isSome(sessionAAfter) && Option.isSome(sessionBAfter)) {
          assert.strictEqual(sessionAAfter.value.state, "revoked");
          assert.strictEqual(sessionAAfter.value.endReason, "removed_from_run");
          assert.strictEqual(sessionBAfter.value.state, "active");
        }
        assert.strictEqual((yield* stream.listActiveSessionsForViewer(RUN_1, VIEWER_A)).length, 0);
        assert.strictEqual((yield* stream.listActiveSessionsForViewer(RUN_1, VIEWER_B)).length, 1);

        // Unconsumed grant issued before revocation is rejected with grant_revoked.
        assertLiveViewingFailure(
          yield* Effect.exit(
            stream.startSession({
              grantId: unconsumedGrantA.grantId,
              accessToken: unconsumedGrantA.accessToken,
              captureSourceId: SOURCE_1,
              nowMs: 25_100,
            }),
          ),
          "grant_revoked",
        );
      }),
  );

  it.effect(
    "LV-3 & LV-4: handles all 5 failure states, stops immediately on capture source change until authorized, labels frozen streams, and preserves last frame + activity panel on fallback",
    () =>
      Effect.gen(function* () {
        const { policy, stream } = makeFakeLiveViewingPorts({ defaultStaticFrameThreshold: 3 });

        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          nowMs: 30_000,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_2,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
        });
        const grant = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_2,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 30_100,
        });
        const session = yield* stream.startSession({
          grantId: grant.grantId,
          accessToken: grant.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 30_200,
        });

        // Push initial changing frame.
        const frame1 = makeFrame({ frameSeq: 1, seed: "frame-1", capturedAtMs: 31_000 });
        const s1 = yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: frame1,
          nowMs: 31_050,
        });
        assert.strictEqual(s1.state, "active");
        assert.strictEqual(s1.lastFrame?.contentSha256, frame1.contentSha256);
        assert.strictEqual(s1.lastChangedFrameAtMs, 31_000);

        // 1) lost_capture_permission
        const lostPerm = yield* stream.reportStreamEvent({
          sessionId: session.sessionId,
          kind: "lost_capture_permission",
          nowMs: 31_100,
        });
        assert.strictEqual(lostPerm.state, "lost_capture_permission");
        assert.strictEqual(lostPerm.activityPanelPreserved, true);

        // 2) sleep -> source_asleep
        const asleep = yield* stream.reportStreamEvent({
          sessionId: session.sessionId,
          kind: "sleep",
          nowMs: 31_200,
        });
        assert.strictEqual(asleep.state, "source_asleep");
        assert.strictEqual(asleep.activityPanelPreserved, true);

        // 3) disconnect -> reconnecting, then second disconnect -> disconnected_fallback (LV-4)
        const reconnecting = yield* stream.reportStreamEvent({
          sessionId: session.sessionId,
          kind: "disconnect",
          nowMs: 31_300,
        });
        assert.strictEqual(reconnecting.state, "reconnecting");
        assert.strictEqual(reconnecting.activityPanelPreserved, true);

        const fallback = yield* stream.reportStreamEvent({
          sessionId: session.sessionId,
          kind: "disconnect",
          nowMs: 31_400,
        });
        assert.strictEqual(fallback.state, "disconnected_fallback");
        assert.strictEqual(fallback.activityPanelPreserved, true);
        assert.isNotNull(fallback.lastFrame);
        assert.strictEqual(fallback.lastFrame?.isFallbackFrame, true);
        assert.strictEqual(fallback.lastFrame?.capturedAtMs, 31_000);
        assert.strictEqual(fallback.lastFrame?.contentSha256, frame1.contentSha256);

        // Reconnect resumes active stream.
        const resumed = yield* stream.reportStreamEvent({
          sessionId: session.sessionId,
          kind: "reconnected",
          nowMs: 31_500,
        });
        assert.strictEqual(resumed.state, "active");

        // 4) Capture source change via frame push IMMEDIATELY stops stream & rejects frame.
        const unauthorizedFrame = makeFrame({
          frameSeq: 2,
          seed: "wrong-source",
          capturedAtMs: 32_000,
          captureSourceId: SOURCE_2,
        });
        assertLiveViewingFailure(
          yield* Effect.exit(
            stream.pushFrame({
              sessionId: session.sessionId,
              frame: unauthorizedFrame,
              nowMs: 32_050,
            }),
          ),
          "source_change_requires_authorization",
        );
        const stoppedOpt = yield* stream.getSession(session.sessionId);
        assert.isTrue(Option.isSome(stoppedOpt));
        if (Option.isSome(stoppedOpt)) {
          assert.strictEqual(stoppedOpt.value.state, "source_change_stopped");
          assert.strictEqual(stoppedOpt.value.pendingCaptureSourceId, SOURCE_2);
          // Old lastFrame preserved; unauthorized frame was NOT stored.
          assert.strictEqual(stoppedOpt.value.lastFrame?.contentSha256, frame1.contentSha256);
        }

        // Reconnect cannot bypass unapproved capture source change.
        const stillStopped = yield* stream.reportStreamEvent({
          sessionId: session.sessionId,
          kind: "reconnected",
          nowMs: 32_100,
        });
        assert.strictEqual(stillStopped.state, "source_change_stopped");

        // Explicit authorization resumes stream on SOURCE_2.
        const authorized = yield* stream.authorizeCaptureSource({
          sessionId: session.sessionId,
          captureSourceId: SOURCE_2,
          actorId: OWNER,
          nowMs: 32_200,
        });
        assert.strictEqual(authorized.state, "active");
        assert.strictEqual(authorized.authorizedCaptureSourceId, SOURCE_2);
        assert.strictEqual(authorized.pendingCaptureSourceId, null);

        // 5) Repeated identical frames trigger frozen_not_updating with explicit "not updating" label.
        const baseStaticFrame = makeFrame({
          frameSeq: 3,
          seed: "static-screen",
          capturedAtMs: 33_000,
          captureSourceId: SOURCE_2,
        });
        yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: baseStaticFrame,
          nowMs: 33_050,
        });
        yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: makeFrame({
            frameSeq: 4,
            seed: "static-screen",
            capturedAtMs: 33_500,
            captureSourceId: SOURCE_2,
          }),
          nowMs: 33_550,
        });
        yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: makeFrame({
            frameSeq: 5,
            seed: "static-screen",
            capturedAtMs: 34_000,
            captureSourceId: SOURCE_2,
          }),
          nowMs: 34_050,
        });
        const frozen = yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: makeFrame({
            frameSeq: 6,
            seed: "static-screen",
            capturedAtMs: 34_500,
            captureSourceId: SOURCE_2,
          }),
          nowMs: 34_550,
        });
        assert.strictEqual(frozen.state, "frozen_not_updating");
        assert.strictEqual(frozen.isFrozen, true);
        assert.strictEqual(frozen.repeatedFrameCount, 3);
        assert.include(frozen.stateLabel.toLowerCase(), "not updating");
        assert.strictEqual(frozen.lastChangedFrameAtMs, 33_000);

        // A genuinely new frame clears frozen_not_updating and updates lastChangedFrameAtMs.
        const unfrozen = yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: makeFrame({
            frameSeq: 7,
            seed: "fresh-frame",
            capturedAtMs: 35_000,
            captureSourceId: SOURCE_2,
          }),
          nowMs: 35_050,
        });
        assert.strictEqual(unfrozen.state, "active");
        assert.strictEqual(unfrozen.isFrozen, false);
        assert.strictEqual(unfrozen.repeatedFrameCount, 0);
        assert.strictEqual(unfrozen.lastChangedFrameAtMs, 35_000);
      }),
  );

  it.effect(
    "LV-2: measures independent local and relayed paths, tracks exclusions and misses, and fails cleanly when relay is unavailable",
    () =>
      Effect.gen(function* () {
        const fake = makeFakeLiveViewingPorts({
          localLatenciesMs: [90, 120, 150, 180, 210],
          relayedLatenciesMs: [450, 620, 780, 910, 1_150],
        });
        const { relay } = fake;

        const sessionId = LiveViewingSessionId.make("lv-session-latency");
        const localDelivery = yield* relay.deliverFrame({
          sessionId,
          networkPath: "local",
          frame: makeFrame({ frameSeq: 1, seed: "local-1", capturedAtMs: 40_000 }),
          visibleActionAtMs: 40_000,
        });
        assert.strictEqual(localDelivery.networkPath, "local");
        assert.strictEqual(localDelivery.relayHopCount, 0);
        assert.strictEqual(localDelivery.relayId, null);

        const relayedDelivery = yield* relay.deliverFrame({
          sessionId,
          networkPath: "relayed",
          frame: makeFrame({ frameSeq: 2, seed: "relayed-1", capturedAtMs: 41_000 }),
          visibleActionAtMs: 41_000,
        });
        assert.strictEqual(relayedDelivery.networkPath, "relayed");
        assert.strictEqual(relayedDelivery.relayHopCount, 1);
        assert.isNotNull(relayedDelivery.relayId);

        // Measure both paths independently with an exclusion on relayed trial index 2.
        fake.setExcludedSamples("relayed", new Map([[2, "source_asleep"]]));

        const localReport = yield* relay.measurePathLatency({
          networkPath: "local",
          sampleCount: 10,
          targetP95Ms: LIVE_VIEWING_TRIAL_TARGET_P95_MS,
          clockOffsetMs: 12,
        });
        const relayedReport = yield* relay.measurePathLatency({
          networkPath: "relayed",
          sampleCount: 10,
          targetP95Ms: LIVE_VIEWING_TRIAL_TARGET_P95_MS,
          clockOffsetMs: -25,
        });

        assert.strictEqual(localReport.networkPath, "local");
        assert.strictEqual(localReport.totalTrials, 10);
        assert.strictEqual(localReport.includedSamples, 10);
        assert.strictEqual(localReport.excludedCount, 0);
        assert.strictEqual(localReport.passed, true);
        assert.isBelow(localReport.p95Ms, LIVE_VIEWING_TRIAL_TARGET_P95_MS);

        assert.strictEqual(relayedReport.networkPath, "relayed");
        assert.strictEqual(relayedReport.totalTrials, 10);
        assert.strictEqual(relayedReport.includedSamples, 9);
        assert.strictEqual(relayedReport.excludedCount, 1);
        assert.strictEqual(relayedReport.exclusionsByReason["source_asleep"], 1);
        assert.strictEqual(relayedReport.passed, true);
        assert.isAbove(relayedReport.p95Ms, localReport.p95Ms);

        // Inject misses exceeding p95 target -> passed becomes false and misses are recorded.
        fake.setExcludedSamples("relayed", new Map());
        fake.setSimulatedLatencyMs("relayed", [3_400, 3_600, 3_800]);
        const slowRelayed = yield* relay.measurePathLatency({
          networkPath: "relayed",
          sampleCount: 5,
          targetP95Ms: LIVE_VIEWING_TRIAL_TARGET_P95_MS,
        });
        assert.strictEqual(slowRelayed.passed, false);
        assert.strictEqual(slowRelayed.missCount, 5);
        assert.strictEqual(slowRelayed.misses.length, 5);

        // Relay outage fails relayed delivery with relay_unavailable while local still works.
        fake.setRelayAvailable(false);
        assertLiveViewingFailure(
          yield* Effect.exit(
            relay.deliverFrame({
              sessionId,
              networkPath: "relayed",
              frame: makeFrame({ frameSeq: 3, seed: "relay-down", capturedAtMs: 42_000 }),
              visibleActionAtMs: 42_000,
            }),
          ),
          "relay_unavailable",
        );
        const localStillWorks = yield* relay.deliverFrame({
          sessionId,
          networkPath: "local",
          frame: makeFrame({ frameSeq: 4, seed: "local-ok", capturedAtMs: 42_500 }),
          visibleActionAtMs: 42_500,
        });
        assert.strictEqual(localStillWorks.networkPath, "local");
        assert.isAbove(fake.getDeliveredFrames().length, 0);
      }),
  );

  it.effect(
    "Wave 0 stubs & live migrations: RPC stub returns unimplemented, HTTP route seam delegates to LiveViewingHttpGateway, and migrations run cleanly + stay read-only under PRAGMA query_only = ON",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.strictEqual(yield* hasPendingLiveViewingMigrations(), true);
        yield* runLiveViewingMigrations();
        assert.strictEqual(yield* hasPendingLiveViewingMigrations(), false);
        yield* sql`PRAGMA query_only = ON`;
        assert.strictEqual(yield* hasPendingLiveViewingMigrations(), false);

        const rpc = yield* LiveViewingRpcGateway;
        const session: LiveViewingRpcSession = {
          subject: "owner:alice",
          scopes: [AuthOrchestrationReadScope],
        };

        const rpcExits: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
          yield* Effect.exit(rpc.getProjectSetting({ projectId: PROJECT_A }, session)),
          yield* Effect.exit(
            rpc.setProjectEnabled({ projectId: PROJECT_A, enabled: true }, session),
          ),
          yield* Effect.exit(
            rpc.issueViewerGrant(
              { projectId: PROJECT_A, runId: RUN_1, networkPath: "local" },
              session,
            ),
          ),
          yield* Effect.exit(
            rpc.revokeViewer({ projectId: PROJECT_A, viewerId: VIEWER_A }, session),
          ),
          yield* Effect.exit(
            rpc.startSession(
              {
                grantId: MediaGrantId.make("g-1"),
                accessToken: TrimmedNonEmptyString.make("tok"),
                captureSourceId: SOURCE_1,
              },
              session,
            ),
          ),
          yield* Effect.exit(
            rpc.authorizeCaptureSource(
              { sessionId: LiveViewingSessionId.make("s-1"), captureSourceId: SOURCE_2 },
              session,
            ),
          ),
          yield* Effect.exit(
            rpc.reportStreamEvent(
              { sessionId: LiveViewingSessionId.make("s-1"), kind: "sleep" },
              session,
            ),
          ),
          yield* Effect.exit(
            rpc.getSessionState({ sessionId: LiveViewingSessionId.make("s-1") }, session),
          ),
        ];
        for (const exit of rpcExits) {
          assertLiveViewingFailure(exit, "unimplemented");
        }

        const mockEnvAuth = Layer.mock(EnvironmentAuth.EnvironmentAuth, {
          authenticateHttpRequest: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("lv-fake-session"),
              subject: VIEWER_A,
              method: "bearer-access-token" as const,
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
        });

        // HTTP Wave 0 stub returns 501 cleanly on /api/factory/live-viewing/*
        const stubHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryLiveViewingRoutes.pipe(
            Layer.provideMerge(Layer.mergeAll(layerHttpStub, mockEnvAuth)),
          ),
          { disableLogger: true },
        );
        try {
          const stubResp = yield* Effect.promise(() =>
            stubHandler.handler(
              new Request("http://localhost/api/factory/live-viewing/sessions/s-1/frame", {
                method: "GET",
              }),
            ),
          );
          assert.strictEqual(stubResp.status, 501);
        } finally {
          yield* Effect.promise(() => stubHandler.dispose());
        }

        // Custom HTTP gateway returning Option.some / Option.none yields custom response / 404.
        const customGateway = Layer.succeed(
          LiveViewingHttpGateway,
          LiveViewingHttpGateway.of({
            handleRequest: (request) =>
              request.url.endsWith("/health")
                ? Effect.succeedSome(HttpServerResponse.jsonUnsafe({ ok: true }, { status: 200 }))
                : Effect.succeedNone,
          }),
        );
        const customHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryLiveViewingRoutes.pipe(
            Layer.provideMerge(Layer.mergeAll(customGateway, mockEnvAuth)),
          ),
          { disableLogger: true },
        );
        try {
          const okResp = yield* Effect.promise(() =>
            customHandler.handler(
              new Request("http://localhost/api/factory/live-viewing/health", { method: "GET" }),
            ),
          );
          assert.strictEqual(okResp.status, 200);

          const notFoundResp = yield* Effect.promise(() =>
            customHandler.handler(
              new Request("http://localhost/api/factory/live-viewing/unknown", { method: "GET" }),
            ),
          );
          assert.strictEqual(notFoundResp.status, 404);
        } finally {
          yield* Effect.promise(() => customHandler.dispose());
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(layerRpcStub, NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
  );
});
