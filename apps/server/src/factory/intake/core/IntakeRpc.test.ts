import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { defineIntakePlugin } from "@t3tools/factory-intake-sdk";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { makeFakePluginHost } from "../../b2/fakes/FakeB2Ports.ts";
import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import { makeFakeProjectRoleStore } from "../../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import type { C2RpcSession } from "../../c2/ports/C2Gateways.ts";
import * as ManualPmPushPlugin from "../manual/ManualPmPushPlugin.ts";
import * as PayloadRedactor from "../redaction/PayloadRedactor.ts";
import { runIntakeMigrations } from "./IntakeMigrations.ts";
import * as IntakePluginRegistry from "./IntakePluginRegistry.ts";
import * as IntakePollerScheduler from "./IntakePollerScheduler.ts";
import { IntakeRpc, layer } from "./IntakeRpc.ts";
import * as IntakeStore from "./IntakeStore.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("project-beta");

const PM_ALICE_SESSION: C2RpcSession = {
  subject: "user:pm-alice",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const OPERATOR_SESSION: C2RpcSession = {
  subject: "user:op-root",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const MCP_SESSION: C2RpcSession = {
  subject: MCP_CLIENT_SUBJECT,
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

describe("C2-3 IntakeRpc", () => {
  it.effect(
    "implements listWorkItems, getWorkItem, submitManualPush, listCursors, triggerPollNow with project-role scoping",
    () => {
      let nowMs = 1_700_000_000_000;
      const pollPlugin = defineIntakePlugin({
        manifest: {
          name: "factory.intake.rpc-poll",
          version: "1.0.0",
          kind: "intake",
          capabilities: ["intake.poll"],
          secretNames: [],
          configSchema: {},
        },
        keyDerivation: {
          incidentKeyField: "id",
          incidentKeyRule: "ID",
          occurrenceKeyRule: "initial:1",
          triggerRules: { first_seen: "first", reopened: "reopen", manual: "manual" },
        },
        signatureScheme: { kind: "none", reason: "Poll only" },
        poll: (ctx) => ({
          events: [
            {
              source: "rpc-poll",
              incidentKey: "POLL-1",
              occurrenceKey: "initial:1",
              trigger: "first_seen",
              summary: "Polled incident",
              sourceRecordUrl: null,
              severity: "medium",
              observedAtMs: ctx.nowMs,
              vendorEventId: "evt-p1",
              rawPayload: { ok: true },
            },
          ],
          nextCursorToken: "rpc-cur-1",
          hasMore: false,
        }),
      });

      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const pluginHost = makeFakePluginHost({ now: () => nowMs });
      const pluginHostLayer = Layer.succeed(PluginHostPort, PluginHostPort.of(pluginHost));
      const roles = makeFakeProjectRoleStore({ now: () => nowMs });
      const rolesLayer = Layer.succeed(ProjectRolePort, ProjectRolePort.of(roles.service));
      const storeLayer = IntakeStore.layerWith({ now: () => nowMs }).pipe(Layer.provide(sqlite));
      const registryLayer = IntakePluginRegistry.layerWith({
        initialAdapters: [ManualPmPushPlugin.manualPmPushPlugin, pollPlugin],
      }).pipe(Layer.provide(pluginHostLayer));
      const manualLayer = ManualPmPushPlugin.layerWith({
        installationId: "inst-rpc",
        now: () => nowMs,
      }).pipe(Layer.provide(Layer.mergeAll(storeLayer, PayloadRedactor.layer)));
      const pollerLayer = IntakePollerScheduler.layerWith({
        installationId: "inst-rpc",
        now: () => nowMs,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer, pluginHostLayer),
        ),
      );
      const rpcLayer = layer.pipe(
        Layer.provide(Layer.mergeAll(storeLayer, manualLayer, pollerLayer, rolesLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        pluginHostLayer,
        rolesLayer,
        storeLayer,
        registryLayer,
        PayloadRedactor.layer,
        manualLayer,
        pollerLayer,
        rpcLayer,
      );

      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const host = yield* PluginHostPort;
        const rpc = yield* IntakeRpc;

        // Bind alice as PM on alpha, op-root as operator on alpha & beta.
        roles.registerPrincipal({
          subject: PM_ALICE_SESSION.subject,
          actorId: SteeringAuthorId.make("pm-alice"),
          displayName: "PM Alice",
        });
        roles.registerPrincipal({
          subject: OPERATOR_SESSION.subject,
          actorId: SteeringAuthorId.make("op-root"),
          displayName: "Operator Root",
        });
        yield* roles.service.setRole({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("pm-alice"),
          role: "pm",
        });
        yield* roles.service.setRole({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("op-root"),
          role: "operator",
        });
        yield* roles.service.setRole({
          projectId: PROJECT_BETA,
          actorId: SteeringAuthorId.make("op-root"),
          role: "operator",
        });

        yield* host.bindProject({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.rpc-poll",
          enabled: true,
          config: {},
        });

        // MCP sessions are rejected.
        const mcpErr = yield* rpc.listWorkItems({}, MCP_SESSION).pipe(Effect.flip);
        assert.strictEqual(mcpErr.reason, "not_permitted");

        // PM Alice submits manual push on Alpha and cannot submit on Beta.
        const manualAlpha = yield* rpc.submitManualPush(
          {
            projectId: PROJECT_ALPHA,
            title: TrimmedNonEmptyString.make("Checkout regression"),
            summary: "Discount code resets cart total",
            severity: "high",
            targetPlatforms: [TrimmedNonEmptyString.make("web")],
            clientSubmissionId: TrimmedNonEmptyString.make("sub-alpha-1"),
          },
          PM_ALICE_SESSION,
        );
        assert.isFalse(manualAlpha.deduplicated);

        const forbiddenBeta = yield* rpc
          .submitManualPush(
            {
              projectId: PROJECT_BETA,
              title: TrimmedNonEmptyString.make("Unauthorized"),
              summary: "Should fail",
              severity: "low",
              targetPlatforms: [],
              clientSubmissionId: TrimmedNonEmptyString.make("sub-beta-1"),
            },
            PM_ALICE_SESSION,
          )
          .pipe(Effect.flip);
        assert.strictEqual(forbiddenBeta.reason, "not_permitted");

        // Operator submits on Beta and triggers poll on Alpha.
        const manualBeta = yield* rpc.submitManualPush(
          {
            projectId: PROJECT_BETA,
            title: TrimmedNonEmptyString.make("Beta item"),
            summary: "Scoped to beta",
            severity: "low",
            targetPlatforms: [],
            clientSubmissionId: TrimmedNonEmptyString.make("sub-beta-ok"),
          },
          OPERATOR_SESSION,
        );

        nowMs += 1_000;
        const pollRes = yield* rpc.triggerPollNow(
          {
            projectId: PROJECT_ALPHA,
            pluginName: TrimmedNonEmptyString.make("factory.intake.rpc-poll"),
          },
          OPERATOR_SESSION,
        );
        assert.strictEqual(pollRes.ingestedCount, 1);
        assert.strictEqual(pollRes.cursor.cursorToken, "rpc-cur-1");

        // Alice only sees Alpha work items and cursors (never Beta).
        const aliceList = yield* rpc.listWorkItems({}, PM_ALICE_SESSION);
        assert.strictEqual(aliceList.workItems.length, 2);
        assert.isTrue(aliceList.workItems.every((item) => item.projectId === PROJECT_ALPHA));

        // R2-S2-21: Newer Beta items must NOT crowd out Alice's visible Alpha items when `limit` is specified.
        nowMs += 5_000;
        yield* rpc.submitManualPush(
          {
            projectId: PROJECT_BETA,
            title: TrimmedNonEmptyString.make("Newer Beta item 2"),
            summary: "Newer than Alpha items",
            severity: "high",
            targetPlatforms: [],
            clientSubmissionId: TrimmedNonEmptyString.make("sub-beta-newer-2"),
          },
          OPERATOR_SESSION,
        );
        nowMs += 5_000;
        yield* rpc.submitManualPush(
          {
            projectId: PROJECT_BETA,
            title: TrimmedNonEmptyString.make("Newer Beta item 3"),
            summary: "Newest Beta item",
            severity: "high",
            targetPlatforms: [],
            clientSubmissionId: TrimmedNonEmptyString.make("sub-beta-newer-3"),
          },
          OPERATOR_SESSION,
        );
        const aliceLimited = yield* rpc.listWorkItems({ limit: 2 }, PM_ALICE_SESSION);
        assert.strictEqual(aliceLimited.workItems.length, 2);
        assert.isTrue(aliceLimited.workItems.every((item) => item.projectId === PROJECT_ALPHA));

        const aliceGetAlpha = yield* rpc.getWorkItem(
          { workItemId: manualAlpha.workItem.workItemId },
          PM_ALICE_SESSION,
        );
        assert.strictEqual(aliceGetAlpha.workItem.workItemId, manualAlpha.workItem.workItemId);

        const aliceGetBetaErr = yield* rpc
          .getWorkItem({ workItemId: manualBeta.workItem.workItemId }, PM_ALICE_SESSION)
          .pipe(Effect.flip);
        assert.strictEqual(aliceGetBetaErr.reason, "not_permitted");

        const aliceCursors = yield* rpc.listCursors({}, PM_ALICE_SESSION);
        assert.isTrue(aliceCursors.cursors.every((c) => c.projectId === PROJECT_ALPHA));

        // Disabling plugin causes triggerPollNow to fail with plugin_disabled.
        yield* host.setEnabled(PROJECT_ALPHA, "factory.intake.rpc-poll", false);
        const disabledErr = yield* rpc
          .triggerPollNow(
            {
              projectId: PROJECT_ALPHA,
              pluginName: TrimmedNonEmptyString.make("factory.intake.rpc-poll"),
            },
            OPERATOR_SESSION,
          )
          .pipe(Effect.flip);
        assert.strictEqual(disabledErr.reason, "plugin_disabled");
      }).pipe(Effect.provide(testLayer));
    },
  );
});
