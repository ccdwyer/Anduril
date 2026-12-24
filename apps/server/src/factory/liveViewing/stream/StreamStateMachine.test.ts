// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 test frame digests.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  CaptureSourceId,
  type LiveViewingFrameMeta,
  LiveViewingSessionId,
  LiveViewingSessionView,
  type LiveViewingStreamState,
  MediaGrantId,
} from "@t3tools/contracts/factoryLiveViewing";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Schema from "effect/Schema";

import {
  STREAM_STATE_LABELS,
  applyCaptureSourceAuthorization,
  applyFramePush,
  applySessionTermination,
  applyStreamEvent,
  createInitialSession,
  getStreamStateLabel,
  isTerminalStreamState,
} from "./StreamStateMachine.ts";

const isValidSessionView = Schema.is(LiveViewingSessionView);

const sha256 = (value: string) =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const PROJECT_ID = ProjectId.make("proj-lv-sm");
const RUN_ID = FactoryRunId.make("run-lv-sm-1");
const VIEWER_ID = SteeringAuthorId.make("viewer:sm-1");
const GRANT_ID = MediaGrantId.make("grant-lv-sm-1");
const SESSION_ID = LiveViewingSessionId.make("sess-lv-sm-1");
const SOURCE_A = CaptureSourceId.make("display:primary");
const SOURCE_B = CaptureSourceId.make("window:secondary");

const makeFrame = (options: {
  readonly frameSeq: number;
  readonly seed: string;
  readonly capturedAtMs: number;
  readonly captureSourceId?: CaptureSourceId;
}): LiveViewingFrameMeta => ({
  frameSeq: options.frameSeq,
  contentSha256: sha256(options.seed),
  capturedAtMs: options.capturedAtMs,
  receivedAtMs: options.capturedAtMs + 25,
  captureSourceId: options.captureSourceId ?? SOURCE_A,
  mimeType: TrimmedNonEmptyString.make("image/jpeg"),
  byteLength: 8_192,
  width: 1280,
  height: 720,
  isFallbackFrame: false,
  label: null,
});

const makeBaseSession = () =>
  createInitialSession({
    sessionId: SESSION_ID,
    projectId: PROJECT_ID,
    runId: RUN_ID,
    viewerId: VIEWER_ID,
    grantId: GRANT_ID,
    networkPath: "local",
    authorizedCaptureSourceId: SOURCE_A,
    startedAtMs: 1_000,
  });

describe("StreamStateMachine (LV-3 / LV-4 deterministic transitions)", () => {
  it("defines exact human-readable labels for all 9 LiveViewingStreamState values", () => {
    const expected: Readonly<Record<LiveViewingStreamState, string>> = {
      active: "Live stream active",
      lost_capture_permission: "Capture permission lost",
      source_asleep: "Capture host asleep",
      reconnecting: "Reconnecting live stream",
      source_change_stopped: "Stream stopped — capture source changed (authorization required)",
      frozen_not_updating: "Stream not updating (frozen frame)",
      disconnected_fallback: "Stream disconnected — showing last timestamped frame",
      revoked: "Viewer session revoked",
      disabled_by_project: "Live viewing disabled for project",
    };

    for (const [state, label] of Object.entries(expected) as ReadonlyArray<
      [LiveViewingStreamState, string]
    >) {
      assert.strictEqual(STREAM_STATE_LABELS[state], label);
      assert.strictEqual(getStreamStateLabel(state), label);
      assert.strictEqual(
        isTerminalStreamState(state),
        state === "revoked" || state === "disabled_by_project",
      );
    }
  });

  it("stops immediately on capture-source mismatch, preserves lastFrame, and rejects frames until authorized", () => {
    const initial = makeBaseSession();
    assert.isTrue(isValidSessionView(initial));
    assert.strictEqual(initial.stateLabel, "Live stream active");

    const frame1 = makeFrame({ frameSeq: 1, seed: "frame-1", capturedAtMs: 2_000 });
    const r1 = applyFramePush(initial, { frame: frame1, nowMs: 2_050 });
    assert.strictEqual(r1._tag, "Accepted");
    if (r1._tag !== "Accepted") return;
    assert.strictEqual(r1.frameChanged, true);
    assert.strictEqual(r1.nextSession.lastFrame?.contentSha256, frame1.contentSha256);

    // Push frame from unauthorized SOURCE_B -> immediately stops & rejects.
    const unauthorizedFrame = makeFrame({
      frameSeq: 2,
      seed: "secret-window-frame",
      capturedAtMs: 3_000,
      captureSourceId: SOURCE_B,
    });
    const r2 = applyFramePush(r1.nextSession, { frame: unauthorizedFrame, nowMs: 3_050 });
    assert.strictEqual(r2._tag, "Rejected");
    if (r2._tag !== "Rejected") return;
    assert.strictEqual(r2.error.reason, "source_change_requires_authorization");
    assert.strictEqual(r2.stateChanged, true);
    assert.strictEqual(r2.nextSession.state, "source_change_stopped");
    assert.strictEqual(
      r2.nextSession.stateLabel,
      "Stream stopped — capture source changed (authorization required)",
    );
    assert.strictEqual(r2.nextSession.pendingCaptureSourceId, SOURCE_B);
    assert.strictEqual(r2.nextSession.lastFrame?.contentSha256, frame1.contentSha256);
    assert.strictEqual(r2.nextSession.lastFrame?.isFallbackFrame, true);
    assert.strictEqual(r2.nextSession.activityPanelPreserved, true);

    // Even subsequent frames from SOURCE_A are rejected until explicit authorization runs.
    const followUp = makeFrame({
      frameSeq: 3,
      seed: "follow-up-from-a",
      capturedAtMs: 3_500,
      captureSourceId: SOURCE_A,
    });
    const r3 = applyFramePush(r2.nextSession, { frame: followUp, nowMs: 3_550 });
    assert.strictEqual(r3._tag, "Rejected");
    if (r3._tag !== "Rejected") return;
    assert.strictEqual(r3.error.reason, "source_change_requires_authorization");
    assert.strictEqual(r3.nextSession.state, "source_change_stopped");
    assert.strictEqual(r3.nextSession.lastFrame?.contentSha256, frame1.contentSha256);

    // Reconnect and frame_resumed events cannot bypass source_change_stopped.
    const reconnected = applyStreamEvent(r3.nextSession, { kind: "reconnected", nowMs: 3_600 });
    assert.strictEqual(reconnected._tag, "Accepted");
    if (reconnected._tag === "Accepted") {
      assert.strictEqual(reconnected.nextSession.state, "source_change_stopped");
    }
    const resumed = applyStreamEvent(r3.nextSession, { kind: "frame_resumed", nowMs: 3_650 });
    assert.strictEqual(resumed._tag, "Accepted");
    if (resumed._tag === "Accepted") {
      assert.strictEqual(resumed.nextSession.state, "source_change_stopped");
    }

    // Explicit authorization switches to SOURCE_B and resumes active stream.
    const authorized = applyCaptureSourceAuthorization(r3.nextSession, {
      captureSourceId: SOURCE_B,
      nowMs: 4_000,
    });
    assert.strictEqual(authorized._tag, "Accepted");
    if (authorized._tag !== "Accepted") return;
    assert.strictEqual(authorized.nextSession.state, "active");
    assert.strictEqual(authorized.nextSession.authorizedCaptureSourceId, SOURCE_B);
    assert.strictEqual(authorized.nextSession.pendingCaptureSourceId, null);

    // Subsequent frame from SOURCE_B is now accepted.
    const authorizedFrame = makeFrame({
      frameSeq: 4,
      seed: "authorized-b-frame",
      capturedAtMs: 4_500,
      captureSourceId: SOURCE_B,
    });
    const r4 = applyFramePush(authorized.nextSession, { frame: authorizedFrame, nowMs: 4_550 });
    assert.strictEqual(r4._tag, "Accepted");
    if (r4._tag === "Accepted") {
      assert.strictEqual(r4.nextSession.state, "active");
      assert.strictEqual(r4.nextSession.lastFrame?.contentSha256, authorizedFrame.contentSha256);
    }
  });

  it("detects frozen/static frames after threshold, anchors lastChangedFrameAtMs, and recovers on fresh frame", () => {
    const initial = makeBaseSession();
    const first = applyFramePush(initial, {
      frame: makeFrame({ frameSeq: 1, seed: "static-hash", capturedAtMs: 10_000 }),
      nowMs: 10_050,
    });
    assert.strictEqual(first._tag, "Accepted");
    if (first._tag !== "Accepted") return;
    assert.strictEqual(first.nextSession.lastChangedFrameAtMs, 10_000);
    assert.strictEqual(first.nextSession.repeatedFrameCount, 0);

    // Repeat 1 & 2 stay active below default threshold 3.
    const rep1 = applyFramePush(first.nextSession, {
      frame: makeFrame({ frameSeq: 2, seed: "static-hash", capturedAtMs: 11_000 }),
      nowMs: 11_050,
    });
    assert.strictEqual(rep1._tag, "Accepted");
    if (rep1._tag !== "Accepted") return;
    assert.strictEqual(rep1.nextSession.state, "active");
    assert.strictEqual(rep1.nextSession.repeatedFrameCount, 1);
    assert.strictEqual(rep1.nextSession.isFrozen, false);

    const rep2 = applyFramePush(rep1.nextSession, {
      frame: makeFrame({ frameSeq: 3, seed: "static-hash", capturedAtMs: 12_000 }),
      nowMs: 12_050,
    });
    assert.strictEqual(rep2._tag, "Accepted");
    if (rep2._tag !== "Accepted") return;
    assert.strictEqual(rep2.nextSession.state, "active");
    assert.strictEqual(rep2.nextSession.repeatedFrameCount, 2);

    // Repeat 3 triggers frozen_not_updating.
    const rep3 = applyFramePush(rep2.nextSession, {
      frame: makeFrame({ frameSeq: 4, seed: "static-hash", capturedAtMs: 13_000 }),
      nowMs: 13_050,
    });
    assert.strictEqual(rep3._tag, "Accepted");
    if (rep3._tag !== "Accepted") return;
    assert.strictEqual(rep3.nextSession.state, "frozen_not_updating");
    assert.strictEqual(rep3.nextSession.stateLabel, "Stream not updating (frozen frame)");
    assert.strictEqual(rep3.nextSession.isFrozen, true);
    assert.strictEqual(rep3.nextSession.repeatedFrameCount, 3);
    assert.strictEqual(rep3.nextSession.lastChangedFrameAtMs, 10_000);
    assert.strictEqual(rep3.nextSession.lastFrame?.capturedAtMs, 10_000);

    // Fresh hash clears frozen_not_updating and advances lastChangedFrameAtMs.
    const fresh = applyFramePush(rep3.nextSession, {
      frame: makeFrame({ frameSeq: 5, seed: "fresh-hash", capturedAtMs: 14_000 }),
      nowMs: 14_050,
    });
    assert.strictEqual(fresh._tag, "Accepted");
    if (fresh._tag !== "Accepted") return;
    assert.strictEqual(fresh.nextSession.state, "active");
    assert.strictEqual(fresh.nextSession.isFrozen, false);
    assert.strictEqual(fresh.nextSession.repeatedFrameCount, 0);
    assert.strictEqual(fresh.nextSession.lastChangedFrameAtMs, 14_000);
    assert.strictEqual(fresh.nextSession.lastFrame?.capturedAtMs, 14_000);

    // Explicit static_frame_detected & frame_resumed events also toggle frozen state.
    const staticEvent = applyStreamEvent(fresh.nextSession, {
      kind: "static_frame_detected",
      nowMs: 15_000,
    });
    assert.strictEqual(staticEvent._tag, "Accepted");
    if (staticEvent._tag !== "Accepted") return;
    assert.strictEqual(staticEvent.nextSession.state, "frozen_not_updating");
    assert.strictEqual(staticEvent.nextSession.isFrozen, true);
    assert.strictEqual(staticEvent.nextSession.lastChangedFrameAtMs, 14_000);

    const resumedEvent = applyStreamEvent(staticEvent.nextSession, {
      kind: "frame_resumed",
      nowMs: 16_000,
    });
    assert.strictEqual(resumedEvent._tag, "Accepted");
    if (resumedEvent._tag === "Accepted") {
      assert.strictEqual(resumedEvent.nextSession.state, "active");
      assert.strictEqual(resumedEvent.nextSession.isFrozen, false);
      assert.strictEqual(resumedEvent.nextSession.repeatedFrameCount, 0);
    }
  });

  it("preserves lastFrame (with original timestamp/hash/seq) and activityPanelPreserved across all degraded and fallback states", () => {
    const initial = makeBaseSession();
    const frame = makeFrame({ frameSeq: 9, seed: "preserved-frame", capturedAtMs: 25_000 });
    const pushed = applyFramePush(initial, { frame, nowMs: 25_010 });
    assert.strictEqual(pushed._tag, "Accepted");
    if (pushed._tag !== "Accepted") return;

    const lostPerm = applyStreamEvent(pushed.nextSession, {
      kind: "lost_capture_permission",
      nowMs: 26_000,
    });
    assert.strictEqual(lostPerm._tag, "Accepted");
    if (lostPerm._tag !== "Accepted") return;
    assert.strictEqual(lostPerm.nextSession.state, "lost_capture_permission");
    assert.strictEqual(lostPerm.nextSession.stateLabel, "Capture permission lost");
    assert.strictEqual(lostPerm.nextSession.lastFrame?.isFallbackFrame, true);
    assert.strictEqual(lostPerm.nextSession.lastFrame?.capturedAtMs, 25_000);
    assert.strictEqual(lostPerm.nextSession.lastFrame?.frameSeq, 9);
    assert.strictEqual(lostPerm.nextSession.activityPanelPreserved, true);

    const asleep = applyStreamEvent(lostPerm.nextSession, { kind: "sleep", nowMs: 27_000 });
    assert.strictEqual(asleep._tag, "Accepted");
    if (asleep._tag !== "Accepted") return;
    assert.strictEqual(asleep.nextSession.state, "source_asleep");
    assert.strictEqual(asleep.nextSession.stateLabel, "Capture host asleep");
    assert.strictEqual(asleep.nextSession.lastFrame?.isFallbackFrame, true);
    assert.strictEqual(asleep.nextSession.activityPanelPreserved, true);

    const reconnecting = applyStreamEvent(asleep.nextSession, {
      kind: "disconnect",
      nowMs: 28_000,
    });
    assert.strictEqual(reconnecting._tag, "Accepted");
    if (reconnecting._tag !== "Accepted") return;
    assert.strictEqual(reconnecting.nextSession.state, "reconnecting");
    assert.strictEqual(reconnecting.nextSession.stateLabel, "Reconnecting live stream");
    assert.strictEqual(reconnecting.nextSession.lastFrame?.isFallbackFrame, true);

    const fallback = applyStreamEvent(asleep.nextSession, {
      kind: "disconnect",
      fallbackToLastFrame: true,
      nowMs: 29_000,
    });
    assert.strictEqual(fallback._tag, "Accepted");
    if (fallback._tag !== "Accepted") return;
    assert.strictEqual(fallback.nextSession.state, "disconnected_fallback");
    assert.strictEqual(
      fallback.nextSession.stateLabel,
      "Stream disconnected — showing last timestamped frame",
    );
    assert.strictEqual(fallback.nextSession.lastFrame?.isFallbackFrame, true);
    assert.strictEqual(fallback.nextSession.lastFrame?.contentSha256, frame.contentSha256);
    assert.strictEqual(fallback.nextSession.lastFrame?.capturedAtMs, 25_000);
    assert.strictEqual(fallback.nextSession.lastFrame?.frameSeq, 9);
    assert.strictEqual(fallback.nextSession.activityPanelPreserved, true);
  });

  it("rejects frames, events, and capture-source authorizations once in a terminal state (revoked or disabled_by_project)", () => {
    for (const reason of ["revoked", "disabled_by_project"] as const) {
      const terminated = applySessionTermination(makeBaseSession(), {
        reason,
        detail: `ended:${reason}`,
        nowMs: 50_000,
      });
      assert.strictEqual(terminated.state, reason);
      assert.strictEqual(terminated.stateLabel, STREAM_STATE_LABELS[reason]);
      assert.strictEqual(terminated.endedAtMs, 50_000);
      assert.strictEqual(terminated.endReason, `ended:${reason}`);
      assert.isTrue(isValidSessionView(terminated));

      const frameRes = applyFramePush(terminated, {
        frame: makeFrame({ frameSeq: 1, seed: "after-end", capturedAtMs: 51_000 }),
        nowMs: 51_000,
      });
      assert.strictEqual(frameRes._tag, "Rejected");
      if (frameRes._tag === "Rejected") {
        assert.strictEqual(frameRes.error.reason, "session_ended");
      }

      const eventRes = applyStreamEvent(terminated, { kind: "reconnected", nowMs: 51_100 });
      assert.strictEqual(eventRes._tag, "Rejected");
      if (eventRes._tag === "Rejected") {
        assert.strictEqual(eventRes.error.reason, "session_ended");
      }

      const authRes = applyCaptureSourceAuthorization(terminated, {
        captureSourceId: SOURCE_B,
        nowMs: 51_200,
      });
      assert.strictEqual(authRes._tag, "Rejected");
      if (authRes._tag === "Rejected") {
        assert.strictEqual(authRes.error.reason, "session_ended");
      }
    }
  });

  it("S4-12 & S4-24: enforces sticky sourceChangeLocked across disconnect/reconnected/sleep, requires matching pendingCaptureSourceId, and clears isFallbackFrame on recovery", () => {
    const initial = makeBaseSession();
    const pushed = applyFramePush(initial, {
      frame: makeFrame({ frameSeq: 1, seed: "frame-initial", capturedAtMs: 2_000 }),
      nowMs: 2_010,
    });
    assert.strictEqual(pushed._tag, "Accepted");
    if (pushed._tag !== "Accepted") return;

    // capture_source_changed with no ID rejects invalid_input AND locks source_change_stopped.
    const missingId = applyStreamEvent(pushed.nextSession, {
      kind: "capture_source_changed",
      nowMs: 2_100,
    });
    assert.strictEqual(missingId._tag, "Rejected");
    if (missingId._tag !== "Rejected") return;
    assert.strictEqual(missingId.error.reason, "invalid_input");
    assert.strictEqual(missingId.sourceChangeLocked, true);
    assert.strictEqual(missingId.nextSession.state, "source_change_stopped");

    // Subsequent disconnect -> reconnected -> sleep -> frame from old source MUST all remain source_change_stopped.
    const afterDisc = applyStreamEvent(missingId.nextSession, { kind: "disconnect", nowMs: 2_200 });
    assert.strictEqual(afterDisc._tag, "Accepted");
    if (afterDisc._tag !== "Accepted") return;
    assert.strictEqual(afterDisc.nextSession.state, "source_change_stopped");

    const afterReconn = applyStreamEvent(afterDisc.nextSession, {
      kind: "reconnected",
      nowMs: 2_300,
    });
    assert.strictEqual(afterReconn._tag, "Accepted");
    if (afterReconn._tag !== "Accepted") return;
    assert.strictEqual(afterReconn.nextSession.state, "source_change_stopped");

    const afterSleep = applyStreamEvent(afterReconn.nextSession, { kind: "sleep", nowMs: 2_400 });
    assert.strictEqual(afterSleep._tag, "Accepted");
    if (afterSleep._tag !== "Accepted") return;
    assert.strictEqual(afterSleep.nextSession.state, "source_change_stopped");

    const frameOldSource = applyFramePush(afterSleep.nextSession, {
      frame: makeFrame({ frameSeq: 2, seed: "old-source-frame", capturedAtMs: 2_500 }),
      nowMs: 2_510,
    });
    assert.strictEqual(frameOldSource._tag, "Rejected");
    if (frameOldSource._tag !== "Rejected") return;
    assert.strictEqual(frameOldSource.nextSession.state, "source_change_stopped");

    // When pendingCaptureSourceId is set to SOURCE_B, authorizing SOURCE_A must be rejected.
    const withPendingB = applyStreamEvent(pushed.nextSession, {
      kind: "capture_source_changed",
      captureSourceId: SOURCE_B,
      nowMs: 3_000,
    });
    assert.strictEqual(withPendingB._tag, "Accepted");
    if (withPendingB._tag !== "Accepted") return;
    const mismatchAuth = applyCaptureSourceAuthorization(withPendingB.nextSession, {
      captureSourceId: SOURCE_A,
      nowMs: 3_100,
    });
    assert.strictEqual(mismatchAuth._tag, "Rejected");
    if (mismatchAuth._tag === "Rejected") {
      assert.strictEqual(mismatchAuth.error.reason, "source_change_requires_authorization");
    }

    // Source B must start without source A’s frame or timing history.
    const matchedAuth = applyCaptureSourceAuthorization(withPendingB.nextSession, {
      captureSourceId: SOURCE_B,
      nowMs: 3_200,
    });
    assert.strictEqual(matchedAuth._tag, "Accepted");
    if (matchedAuth._tag !== "Accepted") return;
    assert.strictEqual(matchedAuth.nextSession.state, "active");
    assert.strictEqual(matchedAuth.sourceChangeLocked, false);
    assert.isNull(matchedAuth.nextSession.lastFrame);
    assert.isNull(matchedAuth.nextSession.lastChangedFrameAtMs);
    assert.strictEqual(
      applyCaptureSourceAuthorization(matchedAuth.nextSession, {
        captureSourceId: SOURCE_A,
        nowMs: 3_300,
      })._tag,
      "Rejected",
    );

    // S4-24: degraded -> repeated non-frozen frame clears isFallbackFrame on healthy recovery.
    const asleep = applyStreamEvent(pushed.nextSession, { kind: "sleep", nowMs: 4_000 });
    assert.strictEqual(asleep._tag, "Accepted");
    if (asleep._tag !== "Accepted") return;
    assert.strictEqual(asleep.nextSession.lastFrame?.isFallbackFrame, true);
    const recoveredRepeat = applyFramePush(asleep.nextSession, {
      frame: makeFrame({ frameSeq: 2, seed: "frame-initial", capturedAtMs: 4_100 }),
      nowMs: 4_110,
    });
    assert.strictEqual(recoveredRepeat._tag, "Accepted");
    if (recoveredRepeat._tag === "Accepted") {
      assert.strictEqual(recoveredRepeat.nextSession.state, "active");
      assert.strictEqual(recoveredRepeat.nextSession.lastFrame?.isFallbackFrame, false);
    }
  });
});
