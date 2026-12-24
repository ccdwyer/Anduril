// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 test frame digests.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  CaptureSourceId,
  type FactoryLiveViewingError,
  type FactoryLiveViewingErrorReason,
  type LiveViewingFrameMeta,
} from "@t3tools/contracts/factoryLiveViewing";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeFakeLiveViewingPorts } from "../fakes/FakeLiveViewingPorts.ts";
import { LiveViewingPolicyPort } from "../ports/LiveViewingPolicyPort.ts";
import { LiveViewingStreamPort } from "../ports/LiveViewingStreamPort.ts";
import {
  LiveViewingSessionManager,
  layer as sessionManagerLayer,
  layerWith as sessionManagerLayerWith,
} from "./LiveViewingSessionManager.ts";

const sha256 = (value: string) =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const PROJECT_A = ProjectId.make("proj-lv-mgr-a");
const PROJECT_B = ProjectId.make("proj-lv-mgr-b");
const RUN_1 = FactoryRunId.make("run-lv-mgr-1");
const OWNER = SteeringAuthorId.make("owner:mgr");
const VIEWER_A = SteeringAuthorId.make("viewer:mgr-a");
const VIEWER_B = SteeringAuthorId.make("viewer:mgr-b");
const SOURCE_1 = CaptureSourceId.make("display:primary");
const SOURCE_2 = CaptureSourceId.make("window:private");

const makeFrame = (options: {
  readonly frameSeq: number;
  readonly seed: string;
  readonly capturedAtMs: number;
  readonly captureSourceId?: CaptureSourceId;
}): LiveViewingFrameMeta => ({
  frameSeq: options.frameSeq,
  contentSha256: sha256(options.seed),
  capturedAtMs: options.capturedAtMs,
  receivedAtMs: options.capturedAtMs + 20,
  captureSourceId: options.captureSourceId ?? SOURCE_1,
  mimeType: TrimmedNonEmptyString.make("image/jpeg"),
  byteLength: 4_096,
  width: 1280,
  height: 720,
  isFallbackFrame: false,
  label: null,
});

const assertReason = (
  exit: Exit.Exit<unknown, unknown>,
  expected: FactoryLiveViewingErrorReason,
) => {
  assert.isTrue(Exit.isFailure(exit));
  if (Exit.isFailure(exit)) {
    const first = exit.cause.reasons[0];
    assert.isDefined(first);
    assert.strictEqual(first?._tag, "Fail");
    if (first?._tag === "Fail") {
      const error = first.error as FactoryLiveViewingError;
      assert.strictEqual(error._tag, "FactoryLiveViewingError");
      assert.strictEqual(error.reason, expected);
    }
  }
};

const makeTestLayer = (staticFrameThreshold = 3) => {
  const fake = makeFakeLiveViewingPorts();
  const policyLayer = Layer.succeed(LiveViewingPolicyPort, fake.policy);
  const managerLayer =
    staticFrameThreshold === 3
      ? sessionManagerLayer.pipe(Layer.provide(policyLayer))
      : sessionManagerLayerWith({ defaultStaticFrameThreshold: staticFrameThreshold }).pipe(
          Layer.provide(policyLayer),
        );
  return Layer.mergeAll(policyLayer, managerLayer);
};

describe("LiveViewingSessionManager (LV-1 / LV-3 / LV-4)", () => {
  it.effect.each(["viewer", "project", "other viewer"] as const)(
    "respects the scope of a %s revocation during grant consumption",
    (scope) =>
      Effect.gen(function* () {
        const { policy } = makeFakeLiveViewingPorts();
        const access = { projectId: PROJECT_A, runId: RUN_1, viewerId: VIEWER_A };
        yield* policy.setProjectEnabled({ projectId: PROJECT_A, enabled: true, actorId: OWNER });
        yield* policy.grantRunViewerAccess({ ...access, grantedBy: OWNER });
        const grant = yield* policy.issueMediaGrant({ ...access, networkPath: "local" });
        const revoke =
          scope === "project"
            ? policy
                .setProjectEnabled({ projectId: PROJECT_A, enabled: false, actorId: OWNER })
                .pipe(Effect.asVoid)
            : policy
                .revokeViewer({
                  ...access,
                  viewerId: scope === "viewer" ? VIEWER_A : VIEWER_B,
                  actorId: OWNER,
                })
                .pipe(Effect.asVoid);
        const managerLayer = sessionManagerLayer.pipe(
          Layer.provide(
            Layer.succeed(LiveViewingPolicyPort, {
              ...policy,
              validateAndConsumeGrant: (input) =>
                policy.validateAndConsumeGrant(input).pipe(Effect.tap(() => revoke)),
            }),
          ),
        );
        const opened = yield* LiveViewingSessionManager.pipe(
          Effect.flatMap((manager) =>
            manager.startSession({
              grantId: grant.grantId,
              accessToken: grant.accessToken,
              captureSourceId: SOURCE_1,
            }),
          ),
          Effect.exit,
          Effect.provide(managerLayer),
        );
        if (scope === "other viewer") assert.isTrue(Exit.isSuccess(opened));
        else assertReason(opened, scope === "viewer" ? "grant_revoked" : "disabled_by_project");
      }),
  );

  it.effect(
    "expires abandoned publisher reservations and closes viewer queues before any successful delivery",
    () =>
      Effect.gen(function* () {
        const manager = yield* LiveViewingSessionManager;
        const policy = yield* LiveViewingPolicyPort;
        yield* policy.setProjectEnabled({ projectId: PROJECT_A, enabled: true, actorId: OWNER });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
        });
        const start = Effect.gen(function* () {
          const grant = yield* policy.issueMediaGrant({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
            networkPath: "local",
          });
          return yield* manager.startSession({
            grantId: grant.grantId,
            accessToken: grant.accessToken,
            captureSourceId: SOURCE_1,
          });
        });
        const publisher = { actorId: OWNER, publisherId: "first" };
        const cancelled = yield* start;
        const stopped = yield* manager.authorizePublisher(cancelled.sessionId, publisher, {
          kind: "stop",
        });
        assert.strictEqual(stopped.session.endReason, "publisher_stopped");
        const { sessionId } = yield* start;
        const queue = yield* manager.subscribeSessionQueue(sessionId);
        const frame = makeFrame({ frameSeq: 1, seed: "first", capturedAtMs: 0 });
        const delayed = yield* start;
        const switching = yield* start;
        const beforeSwitch = yield* manager.authorizePublisher(switching.sessionId, publisher, {
          kind: "frame",
          frame,
        });
        yield* manager.authorizePublisher(delayed.sessionId, publisher, { kind: "frame", frame });
        yield* manager.authorizePublisher(sessionId, publisher, { kind: "frame", frame });
        assert.isFalse(yield* manager.isPublishable(sessionId));
        assertReason(
          yield* Effect.exit(
            manager.authorizePublisher(
              sessionId,
              { ...publisher, actorId: VIEWER_A },
              { kind: "stop" },
            ),
          ),
          "source_change_requires_authorization",
        );
        yield* TestClock.adjust(Duration.seconds(29));
        yield* manager.reportStreamEvent({
          sessionId: switching.sessionId,
          kind: "capture_source_changed",
          captureSourceId: SOURCE_2,
        });
        yield* manager.authorizeCaptureSource({
          sessionId: switching.sessionId,
          captureSourceId: SOURCE_2,
          actorId: OWNER,
        });
        const staleDelivery = yield* Effect.exit(
          manager.pushFrame({
            sessionId: switching.sessionId,
            frame,
            sourceGeneration: beforeSwitch.sourceGeneration,
          }),
        );
        assertReason(staleDelivery, "source_change_requires_authorization");
        const switched = Option.getOrThrow(yield* manager.getSession(switching.sessionId));
        assert.strictEqual(switched.state, "active");
        assert.isNull(switched.pendingCaptureSourceId);
        yield* manager.reportStreamEvent({
          sessionId: switching.sessionId,
          kind: "capture_source_changed",
          captureSourceId: SOURCE_1,
        });
        yield* manager.authorizeCaptureSource({
          sessionId: switching.sessionId,
          captureSourceId: SOURCE_1,
          actorId: OWNER,
        });
        assertReason(
          yield* Effect.exit(
            manager.pushFrame({
              sessionId: switching.sessionId,
              frame,
              sourceGeneration: beforeSwitch.sourceGeneration,
            }),
          ),
          "source_change_requires_authorization",
        );
        yield* manager.reportStreamEvent({ sessionId, kind: "reconnected" });
        yield* TestClock.adjust(Duration.seconds(2));
        // A relay may finish after the publisher deadline and before the periodic sweep.
        assertReason(
          yield* Effect.exit(manager.pushFrame({ sessionId: delayed.sessionId, frame })),
          "session_ended",
        );
        yield* manager.evaluateAllSessionsAndPrune();
        const reasons = yield* Effect.forEach([sessionId, switching.sessionId], (id) =>
          manager.getSession(id).pipe(Effect.map((s) => Option.getOrThrow(s).endReason)),
        );
        assert.deepStrictEqual(reasons, ["publisher_timeout", "publisher_timeout"]);
        const events = yield* Stream.runCollect(Stream.fromQueue(queue));
        assert.deepStrictEqual(
          events.map((event) => event.kind),
          ["terminated"],
        );
        assert.strictEqual(events[0]?.session.endReason, "publisher_timeout");
        assertReason(
          yield* Effect.exit(
            manager.authorizePublisher(sessionId, publisher, { kind: "frame", frame }),
          ),
          "session_ended",
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "LV-1: enforces viewer-only input rejection and immediately terminates active sessions + live subscribers on viewer revocation",
    () =>
      Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const stream = yield* LiveViewingStreamPort;
        const manager = yield* LiveViewingSessionManager;

        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          nowMs: 10_000,
        });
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

        const grantA = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 10_100,
        });
        const grantB = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          networkPath: "relayed",
          nowMs: 10_150,
        });

        const sessionA = yield* stream.startSession({
          grantId: grantA.grantId,
          accessToken: grantA.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 10_200,
        });
        const sessionB = yield* stream.startSession({
          grantId: grantB.grantId,
          accessToken: grantB.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 10_250,
        });

        // Strictly viewer-only: rejectViewerInput ALWAYS fails with viewer_input_forbidden.
        for (const kind of ["pointer", "keyboard", "scroll", "touch"] as const) {
          assertReason(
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
        assert.strictEqual(yield* manager.getRejectedViewerInputCount(), 4);

        // Subscribe to live events for VIEWER_A before pushing a frame and revoking.
        const eventStream = yield* manager.subscribeSessionEvents(sessionA.sessionId);
        const received = yield* Deferred.make<void>();
        const collectorFiber = yield* eventStream.pipe(
          Stream.tap((event) =>
            event.kind === "frame" ? Deferred.succeed(received, undefined) : Effect.void,
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* stream.pushFrame({
          sessionId: sessionA.sessionId,
          frame: makeFrame({ frameSeq: 1, seed: "live-1", capturedAtMs: 10_500 }),
          payloadBytes: new Uint8Array([1, 2, 3, 4]),
          nowMs: 10_510,
        });

        yield* Deferred.await(received);
        // Mid-stream viewer revocation terminates VIEWER_A immediately and ends the stream.
        const revocation = yield* policy.revokeViewer({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          actorId: OWNER,
          reason: "access_removed",
          nowMs: 11_000,
        });
        assert.strictEqual(revocation.terminatedSessionCount, 1);

        const collected = yield* Fiber.join(collectorFiber);
        const kinds = collected.map((e) => e.kind);
        assert.include(kinds, "snapshot");
        assert.include(kinds, "frame");
        assert.strictEqual(collected.at(-1)?.kind, "terminated");
        assert.strictEqual(collected.at(-1)?.session.state, "revoked");
        assert.strictEqual(collected.at(-1)?.session.endReason, "access_removed");

        // VIEWER_A session is revoked, while VIEWER_B remains active.
        const sessionBState = yield* stream.getSession(sessionB.sessionId);
        assert.isTrue(Option.isSome(sessionBState));
        if (Option.isSome(sessionBState)) {
          assert.strictEqual(sessionBState.value.state, "active");
        }
        assert.strictEqual((yield* stream.listActiveSessionsForViewer(RUN_1, VIEWER_A)).length, 0);
        assert.strictEqual((yield* stream.listActiveSessionsForViewer(RUN_1, VIEWER_B)).length, 1);

        // Further frames to revoked session fail with session_ended.
        assertReason(
          yield* Effect.exit(
            stream.pushFrame({
              sessionId: sessionA.sessionId,
              frame: makeFrame({ frameSeq: 2, seed: "after-revoke", capturedAtMs: 11_100 }),
              nowMs: 11_110,
            }),
          ),
          "session_ended",
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "LV-5: project disable immediately terminates all sessions for that project while preserving other projects",
    () =>
      Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const stream = yield* LiveViewingStreamPort;
        const manager = yield* LiveViewingSessionManager;

        for (const projectId of [PROJECT_A, PROJECT_B] as const) {
          yield* policy.setProjectEnabled({
            projectId,
            enabled: true,
            actorId: OWNER,
            nowMs: 20_000,
          });
          yield* policy.grantRunViewerAccess({
            projectId,
            runId: RUN_1,
            viewerId: VIEWER_A,
            grantedBy: OWNER,
          });
        }
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          grantedBy: OWNER,
        });

        const gA1 = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 20_100,
        });
        const gA2 = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          networkPath: "relayed",
          nowMs: 20_100,
        });
        const gB1 = yield* policy.issueMediaGrant({
          projectId: PROJECT_B,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 20_100,
        });

        const sA1 = yield* stream.startSession({
          grantId: gA1.grantId,
          accessToken: gA1.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 20_200,
        });
        const sA2 = yield* stream.startSession({
          grantId: gA2.grantId,
          accessToken: gA2.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 20_200,
        });
        const sB1 = yield* stream.startSession({
          grantId: gB1.grantId,
          accessToken: gB1.accessToken,
          captureSourceId: SOURCE_1,
          nowMs: 20_200,
        });

        const streamA1 = yield* manager.subscribeSessionEvents(sA1.sessionId);
        const collectorA1 = yield* Stream.runCollect(streamA1).pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        const disabled = yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: false,
          actorId: OWNER,
          nowMs: 21_000,
        });
        assert.strictEqual(disabled.terminatedSessionCount, 2);

        const eventsA1 = yield* Fiber.join(collectorA1);
        assert.strictEqual(eventsA1.at(-1)?.kind, "terminated");
        assert.strictEqual(eventsA1.at(-1)?.session.state, "disabled_by_project");

        const stateA2 = yield* stream.getSession(sA2.sessionId);
        assert.isTrue(Option.isSome(stateA2));
        if (Option.isSome(stateA2)) {
          assert.strictEqual(stateA2.value.state, "disabled_by_project");
        }

        // Project B session remains untouched and active.
        assert.strictEqual((yield* stream.listActiveSessionsForProject(PROJECT_A)).length, 0);
        assert.strictEqual((yield* stream.listActiveSessionsForProject(PROJECT_B)).length, 1);
        const stateB1 = yield* stream.getSession(sB1.sessionId);
        assert.isTrue(Option.isSome(stateB1));
        if (Option.isSome(stateB1)) {
          assert.strictEqual(stateB1.value.state, "active");
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "LV-3 & LV-4: enforces source-change stop without overwriting payload, frozen detection, and fallback last-frame preservation",
    () =>
      Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const stream = yield* LiveViewingStreamPort;
        const manager = yield* LiveViewingSessionManager;

        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          nowMs: 30_000,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
        });
        const grant = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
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

        // Push frame 1 with payload bytes.
        const authorizedBytes = new Uint8Array([10, 20, 30, 40]);
        const frame1 = makeFrame({ frameSeq: 1, seed: "auth-frame-1", capturedAtMs: 31_000 });
        yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: frame1,
          payloadBytes: authorizedBytes,
          nowMs: 31_010,
        });

        // Push unauthorized source frame -> rejected, stored bytes MUST NOT be overwritten.
        assertReason(
          yield* Effect.exit(
            stream.pushFrame({
              sessionId: session.sessionId,
              frame: makeFrame({
                frameSeq: 2,
                seed: "leaked-frame",
                capturedAtMs: 31_500,
                captureSourceId: SOURCE_2,
              }),
              payloadBytes: new Uint8Array([99, 99, 99]),
              nowMs: 31_510,
            }),
          ),
          "source_change_requires_authorization",
        );

        const storedAfterStop = yield* manager.getLastFramePayload(session.sessionId);
        assert.isTrue(Option.isSome(storedAfterStop));
        if (Option.isSome(storedAfterStop)) {
          assert.strictEqual(storedAfterStop.value.session.state, "source_change_stopped");
          // Server recomputes contentSha256 from payloadBytes (S4-14).
          assert.strictEqual(
            storedAfterStop.value.frame.contentSha256,
            NodeCrypto.createHash("sha256").update(authorizedBytes).digest("hex"),
          );
          assert.strictEqual(storedAfterStop.value.frame.isFallbackFrame, true);
          assert.deepStrictEqual(
            Array.from(storedAfterStop.value.payloadBytes ?? []),
            [10, 20, 30, 40],
          );
        }

        // Re-authorize SOURCE_2, push static frames -> frozen_not_updating.
        yield* stream.authorizeCaptureSource({
          sessionId: session.sessionId,
          captureSourceId: SOURCE_2,
          actorId: OWNER,
          nowMs: 32_000,
        });

        assert.isTrue(Option.isNone(yield* manager.getLastFramePayload(session.sessionId)));
        const staticBytes = new Uint8Array([5, 6, 7]);
        yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: makeFrame({
            frameSeq: 3,
            seed: "frozen-seed-a",
            capturedAtMs: 33_000,
            captureSourceId: SOURCE_2,
          }),
          payloadBytes: staticBytes,
          nowMs: 33_010,
        });
        // Even with differing producer-declared hashes, identical bytes freeze (S4-14)!
        yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: makeFrame({
            frameSeq: 4,
            seed: "frozen-seed-b",
            capturedAtMs: 33_500,
            captureSourceId: SOURCE_2,
          }),
          payloadBytes: staticBytes,
          nowMs: 33_510,
        });
        const frozen = yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: makeFrame({
            frameSeq: 5,
            seed: "frozen-seed-c",
            capturedAtMs: 34_000,
            captureSourceId: SOURCE_2,
          }),
          payloadBytes: staticBytes,
          nowMs: 34_010,
        });
        assert.strictEqual(frozen.state, "frozen_not_updating");
        assert.strictEqual(frozen.isFrozen, true);
        assert.strictEqual(frozen.lastChangedFrameAtMs, 33_000);

        // The last changed image is sequence 3, but 4 and 5 have also been delivered.
        for (const frameSeq of [4, 5]) {
          assertReason(
            yield* Effect.exit(
              stream.pushFrame({
                sessionId: session.sessionId,
                frame: makeFrame({
                  frameSeq,
                  seed: "late",
                  captureSourceId: SOURCE_2,
                  capturedAtMs: 33_500,
                }),
                payloadBytes: new Uint8Array([99]),
              }),
            ),
            "invalid_input",
          );
        }

        // Disconnect with fallback preserves last timestamped frame and activity panel.
        const disconnected = yield* stream.reportStreamEvent({
          sessionId: session.sessionId,
          kind: "disconnect",
          fallbackToLastFrame: true,
          nowMs: 35_000,
        });
        assert.strictEqual(disconnected.state, "disconnected_fallback");
        assert.strictEqual(disconnected.activityPanelPreserved, true);
        assert.strictEqual(disconnected.lastFrame?.isFallbackFrame, true);
        assert.strictEqual(disconnected.lastFrame?.capturedAtMs, 33_000);

        const fallbackPayload = yield* manager.getLastFramePayload(session.sessionId);
        assert.isTrue(Option.isSome(fallbackPayload));
        if (Option.isSome(fallbackPayload)) {
          assert.deepStrictEqual(Array.from(fallbackPayload.value.payloadBytes ?? []), [5, 6, 7]);
        }
        yield* stream.reportStreamEvent({
          sessionId: session.sessionId,
          kind: "capture_source_changed",
          captureSourceId: SOURCE_1,
        });
        yield* stream.authorizeCaptureSource({
          sessionId: session.sessionId,
          captureSourceId: SOURCE_1,
          actorId: OWNER,
        });
        const restarted = yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: makeFrame({ frameSeq: 0, seed: "restarted", capturedAtMs: 36_000 }),
        });
        assert.strictEqual(restarted.lastFrame?.frameSeq, 0);
      }).pipe(Effect.provide(makeTestLayer(2))),
  );

  it.effect(
    "S4-01, S4-13 & S4-14: generates 128-bit random session IDs, clears payload bytes on revoke, and transitions stalled sessions to disconnected_fallback",
    () => {
      const fake = makeFakeLiveViewingPorts();
      const policyLayer = Layer.succeed(LiveViewingPolicyPort, fake.policy);
      const managerLayer = sessionManagerLayerWith({
        stallTimeoutMs: 5_000,
        maxSessionLifetimeMs: 60_000,
        terminalRetentionMs: 10_000,
      }).pipe(Layer.provide(policyLayer));
      const fullLayer = Layer.mergeAll(policyLayer, managerLayer);

      return Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const stream = yield* LiveViewingStreamPort;
        const manager = yield* LiveViewingSessionManager;

        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
        });
        const grant = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
        });
        const session = yield* stream.startSession({
          grantId: grant.grantId,
          accessToken: grant.accessToken,
          captureSourceId: SOURCE_1,
        });
        // 128-bit hex random session ID (never sequential lv-session-1).
        assert.match(session.sessionId, /^lv-session-[0-9a-f]{32}$/);

        yield* stream.pushFrame({
          sessionId: session.sessionId,
          frame: makeFrame({ frameSeq: 1, seed: "stall-1", capturedAtMs: 0 }),
          payloadBytes: new Uint8Array([1, 2, 3, 4]),
        });

        // Advance TestClock past stallTimeoutMs -> transitions to disconnected_fallback.
        yield* TestClock.adjust(Duration.seconds(6));
        const stalledOpt = yield* stream.getSession(session.sessionId);
        assert.isTrue(Option.isSome(stalledOpt));
        if (Option.isSome(stalledOpt)) {
          assert.strictEqual(stalledOpt.value.state, "disconnected_fallback");
        }

        const slowViewer = yield* manager.subscribeSessionQueue(session.sessionId);
        yield* policy.revokeViewer({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          actorId: OWNER,
        });
        const pending = yield* Stream.runCollect(Stream.fromQueue(slowViewer));
        assert.deepStrictEqual(
          pending.map((event) => event.kind),
          ["terminated"],
        );
        assert.isNull(pending[0]?.session.lastFrame);
        const payloadAfterRevoke = yield* manager.getLastFramePayload(session.sessionId);
        assert.isTrue(Option.isNone(payloadAfterRevoke));

        // After terminalRetentionMs elapses, terminal session is pruned from memory.
        yield* TestClock.adjust(Duration.seconds(11));
        const pruned = yield* stream.getSession(session.sessionId);
        assert.isTrue(Option.isNone(pruned));
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "R2-S4-10: evaluateAllSessionsAndPrune publishes stall/expiry transitions to SSE subscribers, prunes expired terminal sessions, and enforces per-viewer and per-project caps",
    () => {
      const fake = makeFakeLiveViewingPorts();
      const policyLayer = Layer.succeed(LiveViewingPolicyPort, fake.policy);
      const managerLayer = sessionManagerLayerWith({
        stallTimeoutMs: 5_000,
        maxSessionLifetimeMs: 20_000,
        terminalRetentionMs: 10_000,
        maxActiveSessionsPerViewer: 5,
        maxActiveSessionsPerProject: 6,
      }).pipe(Layer.provide(policyLayer));
      const fullLayer = Layer.mergeAll(policyLayer, managerLayer);

      return Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const stream = yield* LiveViewingStreamPort;
        const manager = yield* LiveViewingSessionManager;

        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
        });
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

        // Start 5 active sessions for VIEWER_A (at the per-viewer cap of 5).
        const sessionsA = [];
        for (let i = 0; i < 5; i += 1) {
          const g = yield* policy.issueMediaGrant({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
            networkPath: "local",
          });
          sessionsA.push(
            yield* stream.startSession({
              grantId: g.grantId,
              accessToken: g.accessToken,
              captureSourceId: SOURCE_1,
            }),
          );
        }

        // 6th session for VIEWER_A is rejected by per-viewer cap.
        const gA6 = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
        });
        assertReason(
          yield* Effect.exit(
            stream.startSession({
              grantId: gA6.grantId,
              accessToken: gA6.accessToken,
              captureSourceId: SOURCE_1,
            }),
          ),
          "invalid_input",
        );

        // VIEWER_B can start 1 session (reaching project cap of 6), then a 2nd fails per-project cap.
        const gB1 = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          networkPath: "local",
        });
        const sessionB1 = yield* stream.startSession({
          grantId: gB1.grantId,
          accessToken: gB1.accessToken,
          captureSourceId: SOURCE_1,
        });
        const gB2 = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          networkPath: "local",
        });
        assertReason(
          yield* Effect.exit(
            stream.startSession({
              grantId: gB2.grantId,
              accessToken: gB2.accessToken,
              captureSourceId: SOURCE_1,
            }),
          ),
          "invalid_input",
        );

        // Subscribe to sessionB1 SSE stream and verify sweep pushes stall & expiry transitions!
        const sseStream = yield* manager.subscribeSessionEvents(sessionB1.sessionId);
        const collector = yield* Stream.runCollect(sseStream).pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        yield* TestClock.adjust(Duration.seconds(6));
        const stallSweep = yield* manager.evaluateAllSessionsAndPrune();
        assert.strictEqual(stallSweep.stalledCount, 6);
        assert.strictEqual(stallSweep.expiredCount, 0);
        assert.isTrue(yield* manager.isPublishable(sessionB1.sessionId));

        yield* TestClock.adjust(Duration.seconds(15));
        assert.isFalse(yield* manager.isPublishable(sessionB1.sessionId));
        assertReason(
          yield* Effect.exit(
            stream.reportStreamEvent({
              sessionId: sessionB1.sessionId,
              kind: "reconnected",
            }),
          ),
          "session_ended",
        );
        const expireSweep = yield* manager.evaluateAllSessionsAndPrune();
        assert.strictEqual(expireSweep.expiredCount, 5);

        const events = yield* Fiber.join(collector);
        assert.isTrue(
          events.some((e) => e.kind === "state" && e.session.state === "disconnected_fallback"),
        );
        assert.strictEqual(events.at(-1)?.kind, "terminated");
        assert.strictEqual(events.at(-1)?.session.endReason, "session_ttl_expired");

        // After terminal retention elapses, sweep prunes all 6 sessions.
        yield* TestClock.adjust(Duration.seconds(11));
        const pruneSweep = yield* manager.evaluateAllSessionsAndPrune();
        assert.strictEqual(pruneSweep.prunedCount, 6);
      }).pipe(Effect.provide(fullLayer));
    },
  );
});
