import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  CaptureSourceId,
  type FactoryLiveViewingError,
  type FactoryLiveViewingErrorReason,
  FactoryRunId,
  LiveViewingSessionId,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { makeFakeLiveViewingPorts } from "../fakes/FakeLiveViewingPorts.ts";
import { LiveViewingRpcGateway, type LiveViewingRpcSession } from "../ports/LiveViewingGateways.ts";
import { LiveViewingPolicyPort } from "../ports/LiveViewingPolicyPort.ts";
import { layer as sessionManagerLayer } from "../stream/LiveViewingSessionManager.ts";
import { layer as rpcLayer, layerWith as rpcLayerWith } from "./LiveViewingRpc.ts";

const PROJECT_ID = ProjectId.make("proj-lv-rpc");
const RUN_ID = FactoryRunId.make("run-lv-rpc-1");
const OWNER_SESSION: LiveViewingRpcSession = {
  subject: "owner:rpc",
  scopes: [AuthOrchestrationReadScope],
};
const VIEWER_SESSION: LiveViewingRpcSession = {
  subject: "viewer:rpc-bob",
  scopes: [AuthOrchestrationReadScope],
};
const BLANK_SESSION: LiveViewingRpcSession = {
  subject: "   ",
  scopes: [AuthOrchestrationReadScope],
};
const VIEWER_ID = SteeringAuthorId.make("viewer:rpc-bob");
const OWNER_ID = SteeringAuthorId.make("owner:rpc");
const SOURCE_1 = CaptureSourceId.make("display:primary");
const SOURCE_2 = CaptureSourceId.make("window:preview");

const assertReason = (
  exit: Exit.Exit<unknown, unknown>,
  expected: FactoryLiveViewingErrorReason,
) => {
  assert.isTrue(Exit.isFailure(exit));
  if (Exit.isFailure(exit)) {
    const first = exit.cause.reasons[0];
    assert.strictEqual(first?._tag, "Fail");
    if (first?._tag === "Fail") {
      assert.strictEqual((first.error as FactoryLiveViewingError).reason, expected);
    }
  }
};

const makeTestLayer = () => {
  const fake = makeFakeLiveViewingPorts();
  const policyLayer = Layer.succeed(LiveViewingPolicyPort, fake.policy);
  const streamLayer = sessionManagerLayer.pipe(Layer.provide(policyLayer));
  const gatewayLayer = rpcLayer.pipe(Layer.provide(Layer.mergeAll(policyLayer, streamLayer)));
  return Layer.mergeAll(policyLayer, streamLayer, gatewayLayer);
};

describe("LiveViewingRpc (all 8 factory.liveViewing.* WS RPC methods)", () => {
  it.effect(
    "executes full project setting, grant issuance, session lifecycle, source auth, stream events, and revocation over RPC",
    () =>
      Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const rpc = yield* LiveViewingRpcGateway;

        // 1. getProjectSetting defaults to enabled=false.
        const initialSetting = yield* rpc.getProjectSetting(
          { projectId: PROJECT_ID },
          OWNER_SESSION,
        );
        assert.strictEqual(initialSetting.setting.enabled, false);

        // 2. setProjectEnabled enables live viewing for project.
        const enabled = yield* rpc.setProjectEnabled(
          { projectId: PROJECT_ID, enabled: true },
          OWNER_SESSION,
        );
        assert.strictEqual(enabled.setting.enabled, true);
        assert.strictEqual(enabled.terminatedSessionCount, 0);

        // Authorize viewer for run in policy store.
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_ID,
          runId: RUN_ID,
          viewerId: VIEWER_ID,
          grantedBy: OWNER_ID,
        });

        // 3. issueViewerGrant defaults viewerId to caller subject when omitted.
        const issued = yield* rpc.issueViewerGrant(
          { projectId: PROJECT_ID, runId: RUN_ID, networkPath: "local" },
          VIEWER_SESSION,
        );
        assert.strictEqual(issued.grant.viewerId, VIEWER_ID);
        assert.strictEqual(issued.grant.viewerOnly, true);

        // 4. startSession consumes grant and starts active session.
        const started = yield* rpc.startSession(
          {
            grantId: issued.grant.grantId,
            accessToken: issued.grant.accessToken,
            captureSourceId: SOURCE_1,
          },
          VIEWER_SESSION,
        );
        assert.strictEqual(started.session.state, "active");
        assert.strictEqual(started.session.stateLabel, "Live stream active");

        // 5. reportStreamEvent transitions state (e.g. capture_source_changed -> source_change_stopped).
        const stopped = yield* rpc.reportStreamEvent(
          {
            sessionId: started.session.sessionId,
            kind: "capture_source_changed",
            captureSourceId: SOURCE_2,
          },
          VIEWER_SESSION,
        );
        assert.strictEqual(stopped.session.state, "source_change_stopped");
        assert.strictEqual(stopped.session.pendingCaptureSourceId, SOURCE_2);

        // 6. authorizeCaptureSource authorizes SOURCE_2 and resumes active stream.
        const authorized = yield* rpc.authorizeCaptureSource(
          { sessionId: started.session.sessionId, captureSourceId: SOURCE_2 },
          OWNER_SESSION,
        );
        assert.strictEqual(authorized.session.state, "active");
        assert.strictEqual(authorized.session.authorizedCaptureSourceId, SOURCE_2);

        // 7. getSessionState returns current session view and fails with session_not_found for unknown ID.
        const fetched = yield* rpc.getSessionState(
          { sessionId: started.session.sessionId },
          VIEWER_SESSION,
        );
        assert.strictEqual(fetched.session.sessionId, started.session.sessionId);
        assert.strictEqual(fetched.session.authorizedCaptureSourceId, SOURCE_2);

        assertReason(
          yield* Effect.exit(
            rpc.getSessionState(
              { sessionId: LiveViewingSessionId.make("sess-does-not-exist") },
              VIEWER_SESSION,
            ),
          ),
          "session_not_found",
        );

        // 8. revokeViewer immediately terminates the active session via revocation subscription.
        const revoked = yield* rpc.revokeViewer(
          {
            projectId: PROJECT_ID,
            runId: RUN_ID,
            viewerId: VIEWER_ID,
            reason: TrimmedNonEmptyString.make("revoked_via_rpc"),
          },
          OWNER_SESSION,
        );
        assert.strictEqual(revoked.terminatedSessionCount, 1);

        const afterRevoke = yield* rpc.getSessionState(
          { sessionId: started.session.sessionId },
          VIEWER_SESSION,
        );
        assert.strictEqual(afterRevoke.session.state, "revoked");
        assert.strictEqual(afterRevoke.session.endReason, "revoked_via_rpc");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "rejects blank session subjects with unauthorized and forwards custom role resolvers",
    () => {
      const fake = makeFakeLiveViewingPorts();
      const policyLayer = Layer.succeed(LiveViewingPolicyPort, fake.policy);
      const streamLayer = sessionManagerLayer.pipe(Layer.provide(policyLayer));
      const gatewayLayer = rpcLayerWith({
        resolveActorRoles: (session) =>
          Effect.succeed(session.subject === "viewer:rpc-bob" ? ["pm"] : ["owner"]),
      }).pipe(Layer.provide(Layer.mergeAll(policyLayer, streamLayer)));

      return Effect.gen(function* () {
        const rpc = yield* LiveViewingRpcGateway;

        assertReason(
          yield* Effect.exit(
            rpc.setProjectEnabled({ projectId: PROJECT_ID, enabled: true }, BLANK_SESSION),
          ),
          "unauthorized",
        );

        // PM role cannot toggle project live viewing.
        assertReason(
          yield* Effect.exit(
            rpc.setProjectEnabled({ projectId: PROJECT_ID, enabled: true }, VIEWER_SESSION),
          ),
          "unauthorized",
        );

        // Owner role succeeds.
        const enabled = yield* rpc.setProjectEnabled(
          { projectId: PROJECT_ID, enabled: true },
          OWNER_SESSION,
        );
        assert.strictEqual(enabled.setting.enabled, true);
      }).pipe(Effect.provide(Layer.mergeAll(policyLayer, streamLayer, gatewayLayer)));
    },
  );
});
