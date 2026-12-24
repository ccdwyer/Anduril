import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  CaptureSourceId,
  type FactoryLiveViewingError,
  type FactoryLiveViewingErrorReason,
  LiveViewingSessionId,
} from "@t3tools/contracts/factoryLiveViewing";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { makeFakeAuditLogPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { makeFakeLiveViewingPorts } from "../fakes/FakeLiveViewingPorts.ts";
import { LiveViewingRpcGateway, type LiveViewingRpcSession } from "../ports/LiveViewingGateways.ts";
import { LiveViewingPolicyPort } from "../ports/LiveViewingPolicyPort.ts";
import { layer as sessionManagerLayer } from "../stream/LiveViewingSessionManager.ts";
import { makeRpcGateway, layerWith as rpcLayerWith } from "./LiveViewingRpc.ts";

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
const OTHER_VIEWER_SESSION: LiveViewingRpcSession = {
  subject: "viewer:rpc-carol",
  scopes: [AuthOrchestrationReadScope],
};
const MCP_SESSION: LiveViewingRpcSession = {
  subject: MCP_CLIENT_SUBJECT,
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
  const gatewayLayer = rpcLayerWith({
    resolveActorRoles: (session) =>
      Effect.succeed(
        session.subject === "owner:rpc"
          ? ["owner"]
          : session.subject === "viewer:rpc-bob"
            ? ["pm"]
            : session.subject === "viewer:rpc-carol"
              ? ["developer"]
              : [],
      ),
  }).pipe(Layer.provide(Layer.mergeAll(policyLayer, streamLayer)));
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

        // 4. startSession consumes grant and starts active session for the grant's viewer.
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

        // 5. reportStreamEvent requires operator/producer authority on the session's project.
        const stopped = yield* rpc.reportStreamEvent(
          {
            sessionId: started.session.sessionId,
            kind: "capture_source_changed",
            captureSourceId: SOURCE_2,
          },
          OWNER_SESSION,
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

        // 7. getSessionState returns current session view to the viewer and project admin.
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
    "S4-08 & S4-09: rejects MCP subject, cross-viewer grant theft, viewer self-authorization, and unauthorized session-scoped RPCs",
    () =>
      Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const rpc = yield* LiveViewingRpcGateway;

        yield* rpc.setProjectEnabled({ projectId: PROJECT_ID, enabled: true }, OWNER_SESSION);
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_ID,
          runId: RUN_ID,
          viewerId: VIEWER_ID,
          grantedBy: OWNER_ID,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_ID,
          runId: RUN_ID,
          viewerId: OWNER_ID,
          grantedBy: OWNER_ID,
        });

        // Blank subject & MCP subject are rejected everywhere.
        assertReason(
          yield* Effect.exit(
            rpc.setProjectEnabled({ projectId: PROJECT_ID, enabled: true }, BLANK_SESSION),
          ),
          "unauthorized",
        );
        assertReason(
          yield* Effect.exit(rpc.getProjectSetting({ projectId: PROJECT_ID }, MCP_SESSION)),
          "unauthorized",
        );
        assertReason(
          yield* Effect.exit(
            rpc.issueViewerGrant(
              { projectId: PROJECT_ID, runId: RUN_ID, viewerId: VIEWER_ID, networkPath: "local" },
              MCP_SESSION,
            ),
          ),
          "unauthorized",
        );

        // S4-08: User A requesting a grant with viewerId: B gets unauthorized.
        assertReason(
          yield* Effect.exit(
            rpc.issueViewerGrant(
              { projectId: PROJECT_ID, runId: RUN_ID, viewerId: VIEWER_ID, networkPath: "local" },
              OTHER_VIEWER_SESSION,
            ),
          ),
          "unauthorized",
        );

        // S4-08: Grant issued to VIEWER_ID cannot start a session from OTHER_VIEWER_SESSION.
        const issued = yield* rpc.issueViewerGrant(
          { projectId: PROJECT_ID, runId: RUN_ID, networkPath: "local" },
          VIEWER_SESSION,
        );
        assertReason(
          yield* Effect.exit(
            rpc.startSession(
              {
                grantId: issued.grant.grantId,
                accessToken: issued.grant.accessToken,
                captureSourceId: SOURCE_1,
              },
              OTHER_VIEWER_SESSION,
            ),
          ),
          "unauthorized",
        );

        // Legitimate viewer starts session (grant was NOT burned by the rejected hijack attempt).
        const started = yield* rpc.startSession(
          {
            grantId: issued.grant.grantId,
            accessToken: issued.grant.accessToken,
            captureSourceId: SOURCE_1,
          },
          VIEWER_SESSION,
        );

        // S4-09: Viewer cannot report stream events or revoke viewers.
        assertReason(
          yield* Effect.exit(
            rpc.reportStreamEvent(
              { sessionId: started.session.sessionId, kind: "disconnect" },
              VIEWER_SESSION,
            ),
          ),
          "unauthorized",
        );
        assertReason(
          yield* Effect.exit(
            rpc.revokeViewer({ projectId: PROJECT_ID, viewerId: VIEWER_ID }, VIEWER_SESSION),
          ),
          "unauthorized",
        );

        // S4-09: Unrelated user cannot inspect session state.
        assertReason(
          yield* Effect.exit(
            rpc.getSessionState({ sessionId: started.session.sessionId }, OTHER_VIEWER_SESSION),
          ),
          "unauthorized",
        );

        // S4-09: Viewer cannot self-authorize their own source_change_stopped session (even if owner!).
        const ownerGrant = yield* rpc.issueViewerGrant(
          { projectId: PROJECT_ID, runId: RUN_ID, networkPath: "local" },
          OWNER_SESSION,
        );
        const ownerSession = yield* rpc.startSession(
          {
            grantId: ownerGrant.grant.grantId,
            accessToken: ownerGrant.grant.accessToken,
            captureSourceId: SOURCE_1,
          },
          OWNER_SESSION,
        );
        yield* rpc.reportStreamEvent(
          {
            sessionId: ownerSession.session.sessionId,
            kind: "capture_source_changed",
            captureSourceId: SOURCE_2,
          },
          OWNER_SESSION,
        );
        assertReason(
          yield* Effect.exit(
            rpc.authorizeCaptureSource(
              { sessionId: ownerSession.session.sessionId, captureSourceId: SOURCE_2 },
              OWNER_SESSION,
            ),
          ),
          "unauthorized",
        );
        const stillStopped = yield* rpc.getSessionState(
          { sessionId: ownerSession.session.sessionId },
          OWNER_SESSION,
        );
        assert.strictEqual(stillStopped.session.state, "source_change_stopped");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "R2-S4-01, R2-S4-11, R2-S4-16: grantRunViewer authorizes owner/operator with audit, getProjectSetting enforces membership, and getSessionState rejects removed members immediately",
    () => {
      const fake = makeFakeLiveViewingPorts();
      const projectRoles = makeFakeProjectRoleStore();
      const auditLog = makeFakeAuditLogPort();
      const policyLayer = Layer.succeed(LiveViewingPolicyPort, fake.policy);
      const streamLayer = sessionManagerLayer.pipe(Layer.provide(policyLayer));
      const rolesLayer = Layer.succeed(ProjectRolePort, projectRoles.service);
      const envLayer = Layer.mergeAll(policyLayer, streamLayer, rolesLayer, auditLog.layer);

      return Effect.gen(function* () {
        const rpc = yield* makeRpcGateway();
        const outsiderSession: LiveViewingRpcSession = {
          subject: "outsider:rpc",
          scopes: [AuthOrchestrationReadScope],
        };

        yield* projectRoles.service.setRole({
          projectId: PROJECT_ID,
          actorId: OWNER_ID,
          role: "owner",
        });
        yield* projectRoles.service.setRole({
          projectId: PROJECT_ID,
          actorId: VIEWER_ID,
          role: "pm",
        });

        // R2-S4-16: Outsider cannot read project live viewing setting.
        assertReason(
          yield* Effect.exit(rpc.getProjectSetting({ projectId: PROJECT_ID }, outsiderSession)),
          "unauthorized",
        );
        // Project member can read setting.
        const settingRes = yield* rpc.getProjectSetting({ projectId: PROJECT_ID }, VIEWER_SESSION);
        assert.strictEqual(settingRes.setting.enabled, false);

        yield* rpc.setProjectEnabled({ projectId: PROJECT_ID, enabled: true }, OWNER_SESSION);

        // R2-S4-01: Non-owner/operator cannot call grantRunViewer.
        assertReason(
          yield* Effect.exit(
            rpc.grantRunViewer(
              { projectId: PROJECT_ID, runId: RUN_ID, viewerId: VIEWER_ID },
              VIEWER_SESSION,
            ),
          ),
          "unauthorized",
        );

        // Owner grants viewer access via grantRunViewer and an audit record is written.
        const granted = yield* rpc.grantRunViewer(
          { projectId: PROJECT_ID, runId: RUN_ID, viewerId: VIEWER_ID },
          OWNER_SESSION,
        );
        assert.strictEqual(granted.viewerId, VIEWER_ID);
        assert.strictEqual(granted.grantedBy, OWNER_ID);
        const auditRows = yield* auditLog.service.query({ projectId: PROJECT_ID });
        assert.isAtLeast(auditRows.length, 1);

        // Granted viewer issues grant and starts session.
        const issued = yield* rpc.issueViewerGrant(
          { projectId: PROJECT_ID, runId: RUN_ID, networkPath: "local" },
          VIEWER_SESSION,
        );
        const started = yield* rpc.startSession(
          {
            grantId: issued.grant.grantId,
            accessToken: issued.grant.accessToken,
            captureSourceId: SOURCE_1,
          },
          VIEWER_SESSION,
        );

        // R2-S4-11: Removing VIEWER_ID from project immediately blocks getSessionState on active session.
        yield* projectRoles.service.revokeRole({
          projectId: PROJECT_ID,
          actorId: VIEWER_ID,
        });
        assertReason(
          yield* Effect.exit(
            rpc.getSessionState({ sessionId: started.session.sessionId }, VIEWER_SESSION),
          ),
          "unauthorized",
        );
      }).pipe(Effect.provide(envLayer));
    },
  );
});
